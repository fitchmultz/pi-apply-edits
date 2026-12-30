import type { BigIntStats } from "node:fs";
import { link, lstat, open, rename } from "node:fs/promises";
import { join } from "node:path";
import { temporaryPath, unlinkOwnedPath } from "./cleanup.ts";
import { errorMessage, fallbackAllowed, isCode } from "./errors.ts";
import { sameIdentity, volumeCacheKey } from "./observation.ts";
import { assertAndroidPublicationSupport } from "./platform.ts";
import { notifyUnsupportedFilesystem } from "./support.ts";

interface VolumeSupport {
  /** How the filesystem breaks the file identity that publication verifies, if it does. */
  readonly incoherent?: string | undefined;
  readonly links: boolean;
}

const volumes = new Map<string, Promise<VolumeSupport>>();
/**
 * Hard-link publication verifies inode identity and link counts. Filesystems such as FAT,
 * exFAT, and Docker Desktop's VirtioFS do not keep them, so their files are refused before
 * any staging. Each device is probed once per process.
 */
export async function assertPublicationFilesystem(
  directory: string,
  label: string,
  requireLinks: boolean,
): Promise<void> {
  if (process.platform === "android") {
    await assertAndroidPublicationSupport(directory, label);
    return;
  }
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return;
  }
  const volume = await volumeSupport(directory, label);
  const limitation =
    volume.incoherent ??
    (requireLinks && !volume.links ? "does not support hard links" : undefined);
  if (limitation === undefined) {
    return;
  }
  notifyUnsupportedFilesystem();
  throw new Error(
    `Cannot publish ${label}: the filesystem at ${directory} ${limitation}, which verified publication requires. No changes were written. Pi's built-in edit and write tools write in place and can change files on this filesystem.`,
  );
}

async function volumeSupport(directory: string, label: string): Promise<VolumeSupport> {
  try {
    const key = await volumeCacheKey(directory);
    let probe = volumes.get(key);
    if (probe === undefined) {
      probe = probeVolume(directory);
      volumes.set(key, probe);
    }
    try {
      return await probe;
    } catch (error) {
      // Failed observations are not cached. Other waiters may already have installed a retry.
      if (volumes.get(key) === probe) {
        volumes.delete(key);
      }
      throw error;
    }
  } catch (error) {
    throw volumeCheckError(directory, label, error);
  }
}

function volumeCheckError(directory: string, label: string, error: unknown): Error {
  if (hasCapabilityCause(error)) {
    notifyUnsupportedFilesystem();
  }
  return new Error(
    `Could not check the filesystem at ${directory} before publishing ${label}: ${errorMessage(error)}. No changes were written.`,
    { cause: error },
  );
}

function hasCapabilityCause(error: unknown): boolean {
  if (
    isCode(error, "EISDIR") ||
    isCode(error, "ENOTSUP") ||
    isCode(error, "EOPNOTSUPP") ||
    isCode(error, "ENOSYS")
  ) {
    return true;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "cause" in error &&
    hasCapabilityCause(error.cause)
  );
}

async function probeVolume(directory: string): Promise<VolumeSupport> {
  const owned = new Map<string, BigIntStats>();
  let result: VolumeSupport | undefined;
  let failure: unknown;
  try {
    result = await observeVolume(directory, owned);
  } catch (error) {
    failure = error;
  }
  for (const [path, stats] of owned) {
    try {
      await unlinkOwnedPath(path, stats, "Filesystem probe file");
    } catch (error) {
      failure ??= error;
    }
  }
  if (result === undefined || failure !== undefined) {
    throw new Error(errorMessage(failure), { cause: failure });
  }
  return result;
}

interface ProbeFile {
  readonly created: BigIntStats;
  readonly stable: boolean;
}

async function createProbeFile(path: string, owned: Map<string, BigIntStats>): Promise<ProbeFile> {
  const handle = await open(path, "wx", 0o600);
  let opened: BigIntStats;
  let written: BigIntStats;
  try {
    opened = await handle.stat({ bigint: true });
    owned.set(path, opened);
    await handle.writeFile("probe");
    written = await handle.stat({ bigint: true });
  } finally {
    await handle.close();
  }
  const created = await lstat(path, { bigint: true });
  owned.set(path, created);
  return { created, stable: sameIdentity(opened, written) && sameIdentity(written, created) };
}

function independentProbeEntries(original: ProbeFile, replacement: ProbeFile): boolean {
  return (
    replacement.stable &&
    original.created.nlink === 1n &&
    replacement.created.nlink === 1n &&
    !sameIdentity(original.created, replacement.created)
  );
}

/** Repeat replacement publication's steps on private files: write, link, and rename over. */
async function observeVolume(
  directory: string,
  owned: Map<string, BigIntStats>,
): Promise<VolumeSupport> {
  const source = temporaryPath(join(directory, "probe"));
  const original = await createProbeFile(source, owned);
  if (!original.stable) {
    return { incoherent: "changes a new file's identity while it is written", links: false };
  }
  const recovery = temporaryPath(source);
  let links = true;
  try {
    await link(source, recovery);
    owned.set(recovery, original.created);
  } catch (error) {
    if (!fallbackAllowed(error)) {
      throw error;
    }
    links = false;
  }
  let linked: BigIntStats | undefined;
  if (links) {
    linked = await lstat(recovery, { bigint: true });
    owned.set(recovery, linked);
  }
  const replacementPath = temporaryPath(source);
  const replacement = await createProbeFile(replacementPath, owned);
  await rename(replacementPath, source);
  owned.set(source, replacement.created);
  owned.delete(replacementPath);
  const published = await lstat(source, { bigint: true });
  owned.set(source, published);
  let retained: BigIntStats | undefined;
  if (links) {
    retained = await lstat(recovery, { bigint: true });
    owned.set(recovery, retained);
  }
  if (
    !independentProbeEntries(original, replacement) ||
    !sameIdentity(replacement.created, published) ||
    published.nlink !== 1n ||
    (linked !== undefined && (!sameIdentity(original.created, linked) || linked.nlink !== 2n)) ||
    (retained !== undefined && (!sameIdentity(original.created, retained) || retained.nlink !== 1n))
  ) {
    return {
      incoherent: "does not keep file identity and link counts consistent across a rename",
      links,
    };
  }
  return { links };
}
