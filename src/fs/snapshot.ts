import { constants, type BigIntStats, type Dirent } from "node:fs";
import { access, lstat, open, readdir, readlink, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { foldName } from "../editing/text.ts";
import { assertFileAddress, nativeRealpath, operationPath } from "../native-path.ts";
import { assertEntryDeletePathBudget, assertPlannedPathBudget } from "../path-budget.ts";
import type {
  EntrySnapshot,
  FileSnapshot,
  ReadonlyEntrySnapshot,
  ReadonlyFileSnapshot,
} from "./contracts.ts";
import { assertDirectoryWritableForPublish } from "./planning.ts";
import { assertPublicationFilesystem } from "./volume-support.ts";
import { isCode, throwIfAborted } from "./errors.ts";
import {
  sameIdentity,
  sameLinkedSnapshot,
  sameSnapshotStats,
  withOpenHandle,
} from "./observation.ts";
import {
  assertNoLinuxCapabilities,
  readPreservableAndroidMetadata,
  replacementSupportInfo,
} from "./platform.ts";

function optionalOpenFlag(flag: number | undefined): number {
  return flag ?? 0;
}

const SNAPSHOT_OPEN_FLAGS =
  constants.O_RDONLY |
  optionalOpenFlag(constants.O_NONBLOCK) |
  optionalOpenFlag(constants.O_NOFOLLOW);

const androidMetadataBySnapshot = new WeakMap<FileSnapshot, string>();

function isFileAccessError(error: unknown): boolean {
  return isCode(error, "ENOTDIR") || isCode(error, "EACCES") || isCode(error, "EPERM");
}

function isSnapshotPathError(error: unknown): boolean {
  return isFileAccessError(error) || isCode(error, "ENOENT") || isCode(error, "ELOOP");
}

export function filePathAccessError(
  path: string,
  requireWritable: boolean,
  cause: unknown,
): Error | undefined {
  if (isCode(cause, "ELOOP")) {
    return new Error(
      `Cannot read ${path}: a symbolic-link loop was detected. No changes were written.`,
      { cause },
    );
  }
  if (!isFileAccessError(cause)) {
    return;
  }
  const message = isCode(cause, "ENOTDIR")
    ? `Cannot access ${path}: a parent path is not a directory`
    : `File must be readable${requireWritable ? " and writable" : ""}: ${path}`;
  return new Error(`${message}. No changes were written.`, { cause });
}

export function androidMetadataForSnapshot(snapshot: ReadonlyFileSnapshot): string | undefined {
  return androidMetadataBySnapshot.get(snapshot);
}

/** Bind the parent but retain a final symlink as an entry instead of following its target. */
export async function captureEntrySnapshot(
  path: string,
  requireWritable = true,
): Promise<EntrySnapshot | undefined> {
  const inputPath = operationPath(path);
  assertFileAddress(inputPath);
  assertPlannedPathBudget(inputPath, [inputPath]);
  const inputStats = await readInputStats(inputPath, requireWritable);
  if (!inputStats) {
    return;
  }
  if (!inputStats.isFile() && !inputStats.isSymbolicLink()) {
    throw new Error(`Entry is not a regular file or symbolic link: ${inputPath}`);
  }
  const entry = await readEntry(inputPath, inputStats).catch((error: unknown) => {
    const accessError = filePathAccessError(inputPath, requireWritable, error);
    if (accessError !== undefined) {
      throw accessError;
    }
    if (isCode(error, "ENOENT") || isCode(error, "EINVAL")) {
      throw new Error(`Entry changed while reading ${inputPath}`, { cause: error });
    }
    throw error;
  });
  if (requireWritable) {
    assertEntryDeletePathBudget(entry.actualPath, inputPath);
    await assertDirectoryWritableForPublish(entry.parentPath, inputPath);
  }
  await assertEntryCurrent(entry);
  return entry;
}

async function readEntry(inputPath: string, inputStats: BigIntStats): Promise<EntrySnapshot> {
  const parentPath = await nativeRealpath(dirname(inputPath));
  const parentStats = await stat(parentPath, { bigint: true });
  const candidate = join(parentPath, basename(inputPath));
  const candidateStats = await lstat(candidate, { bigint: true });
  if (!sameSnapshotStats(inputStats, candidateStats)) {
    throw new Error(`Entry changed while reading ${inputPath}`);
  }
  const symbolicLink = candidateStats.isSymbolicLink();
  const actualPath = symbolicLink
    ? await storedSymlinkPath(candidate, candidateStats)
    : await nativeRealpath(candidate);
  const stats =
    actualPath === candidate ? candidateStats : await lstat(actualPath, { bigint: true });
  if (!sameSnapshotStats(inputStats, stats)) {
    throw new Error(`Entry changed while reading ${inputPath}`);
  }
  return {
    inputPath,
    actualPath,
    stats,
    parentPath,
    parentStats,
    symbolicLink,
    ...(symbolicLink ? { linkTarget: await readlink(actualPath, { encoding: "buffer" }) } : {}),
  };
}

function mayBeSymbolicLink(entry: Dirent): boolean {
  return (
    entry.isSymbolicLink() ||
    !(
      entry.isFile() ||
      entry.isDirectory() ||
      entry.isFIFO() ||
      entry.isSocket() ||
      entry.isBlockDevice() ||
      entry.isCharacterDevice()
    )
  );
}

/** Find the name the directory stores without resolving the final symbolic link. */
async function storedSymlinkPath(candidate: string, expected: BigIntStats): Promise<string> {
  const parent = dirname(candidate);
  const name = basename(candidate);
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => undefined);
  if (!entries || entries.some((entry) => entry.name === name)) {
    return candidate;
  }
  const foldedName = foldName(name);
  let storedPath: string | undefined;
  for (const entry of entries) {
    // Unknown directory entry types also need lstat to distinguish links from other entries.
    if (foldName(entry.name) !== foldedName || !mayBeSymbolicLink(entry)) {
      continue;
    }
    const path = join(parent, entry.name);
    const stats = await lstat(path, { bigint: true }).catch(() => undefined);
    if (stats && sameIdentity(expected, stats)) {
      // An inode can have multiple names. Don't pick a different hard link by iteration order.
      if (storedPath !== undefined) {
        return candidate;
      }
      storedPath = path;
    }
  }
  return storedPath ?? candidate;
}

export async function assertEntryParentCurrent(entry: ReadonlyEntrySnapshot): Promise<void> {
  const message = `Entry parent changed before commit: ${entry.inputPath}`;
  const parent = await lstat(entry.parentPath, { bigint: true }).catch((error: unknown) => {
    throw new Error(message, { cause: error });
  });
  if (!parent.isDirectory() || !sameIdentity(entry.parentStats, parent)) {
    throw new Error(message);
  }
  const actualParent = await nativeRealpath(dirname(entry.inputPath)).catch((error: unknown) => {
    throw new Error(message, { cause: error });
  });
  if (actualParent !== entry.parentPath) {
    throw new Error(message);
  }
}

export async function assertEntryCurrent(entry: ReadonlyEntrySnapshot): Promise<void> {
  await assertEntryParentCurrent(entry);
  const message = `Entry changed before commit: ${entry.inputPath}. No changes were written.`;
  const current = await lstat(entry.actualPath, { bigint: true }).catch((error: unknown) => {
    throw new Error(message, { cause: error });
  });
  if (!sameSnapshotStats(entry.stats, current)) {
    throw new Error(message);
  }
  if (entry.linkTarget) {
    const target = await readlink(entry.actualPath, { encoding: "buffer" }).catch(
      (error: unknown) => {
        throw new Error(message, { cause: error });
      },
    );
    if (!target.equals(entry.linkTarget)) {
      throw new Error(message);
    }
  }
}

export async function captureSnapshot(
  inputPath: string,
  requireWritable = true,
): Promise<FileSnapshot | undefined> {
  assertFileAddress(inputPath);
  for (let attempt = 0; attempt < 2; attempt++) {
    const inputStats = await readInputStats(inputPath, requireWritable);
    if (!inputStats) {
      if (attempt === 0) {
        return;
      }
      break;
    }
    const snapshot = await tryCaptureSnapshot(inputPath, inputStats, requireWritable);
    if (snapshot) {
      return snapshot;
    }
  }
  throw new Error(`File changed while it was being read: ${inputPath}. Re-read and retry.`);
}

async function readInputStats(
  inputPath: string,
  requireWritable: boolean,
): Promise<BigIntStats | undefined> {
  try {
    return await lstat(inputPath, { bigint: true });
  } catch (error) {
    if (isCode(error, "ENOENT")) {
      return;
    }
    const accessError = filePathAccessError(inputPath, requireWritable, error);
    if (accessError !== undefined) {
      throw accessError;
    }
    throw error;
  }
}

async function tryCaptureSnapshot(
  inputPath: string,
  inputStats: BigIntStats,
  requireWritable: boolean,
): Promise<FileSnapshot | undefined> {
  const symbolicLink = inputStats.isSymbolicLink();
  try {
    const actualPath = await nativeRealpath(inputPath).catch((error: unknown) => {
      if (symbolicLink && isCode(error, "ENOENT")) {
        throw new Error(`Refusing to edit dangling symbolic link: ${inputPath}`, { cause: error });
      }
      throw error;
    });
    const actualStats = await lstat(actualPath, { bigint: true });
    if (actualStats.isSymbolicLink()) {
      return;
    }
    if (!actualStats.isFile()) {
      throw new Error(`Target is not a regular file: ${inputPath}`);
    }
    const state = await tryReadSnapshot(actualPath, inputPath, requireWritable, symbolicLink);
    if (!state) {
      return;
    }
    const currentInput = await lstat(inputPath, { bigint: true });
    if (symbolicLink) {
      if (
        !sameIdentity(inputStats, currentInput) ||
        (await nativeRealpath(inputPath)) !== actualPath
      ) {
        return;
      }
    } else if (
      !sameSnapshotStats(inputStats, state.stats) ||
      !sameSnapshotStats(currentInput, state.stats)
    ) {
      return;
    }
    if (actualPath !== inputPath) {
      const currentTarget = await lstat(actualPath, { bigint: true });
      if (!sameSnapshotStats(currentTarget, state.stats)) {
        return;
      }
    }
    return {
      inputPath,
      actualPath,
      inputStats,
      stats: state.stats,
      bytes: state.bytes,
      symbolicLink,
    };
  } catch (error) {
    const accessError = filePathAccessError(inputPath, requireWritable, error);
    if (accessError !== undefined) {
      throw accessError;
    }
    if (isCode(error, "ENOENT")) {
      const message = symbolicLink
        ? `Symbolic-link target changed while reading ${inputPath}`
        : `File changed while it was being read: ${inputPath}`;
      throw new Error(`${message}. Re-read and retry.`, { cause: error });
    }
    throw error;
  }
}

async function isSymbolicLinkLoop(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    return isCode(error, "ELOOP");
  }
}

async function tryReadSnapshot(
  actualPath: string,
  inputPath: string,
  requireWritable: boolean,
  symbolicLink: boolean,
): Promise<{ readonly stats: BigIntStats; readonly bytes: Buffer } | undefined> {
  const handle = await open(actualPath, SNAPSHOT_OPEN_FLAGS).catch(async (error: unknown) => {
    if (isCode(error, "ELOOP") && !(await isSymbolicLinkLoop(actualPath))) {
      const message = symbolicLink
        ? `Symbolic-link target changed while reading ${inputPath}`
        : `File changed while it was being read: ${inputPath}`;
      throw new Error(`${message}. Re-read and retry.`, { cause: error });
    }
    throw error;
  });
  return withOpenHandle(handle, async () => {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      throw new Error(`Target is not a regular file: ${inputPath}`);
    }
    if (requireWritable) {
      await access(actualPath, constants.R_OK | constants.W_OK);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    if (sameSnapshotStats(before, after) && BigInt(bytes.length) === after.size) {
      return { stats: after, bytes };
    }
    return;
  });
}

/** Run deterministic replacement refusals during planning, before any member of a batch writes. */
export async function assertSafeToReplace(
  snapshot: ReadonlyFileSnapshot,
  signal?: AbortSignal,
): Promise<void> {
  if ((snapshot.stats.mode & 0o6000n) !== 0n) {
    throw new Error(
      `Refusing to replace setuid or setgid file ${snapshot.inputPath}. No changes were written.`,
    );
  }
  if (snapshot.stats.nlink > 1n) {
    throw new Error(
      `Refusing to atomically replace hard-linked file ${snapshot.inputPath} (link count ${snapshot.stats.nlink.toString()}). No changes were written.`,
    );
  }
  throwIfAborted(signal);
  const support = await replacementSupportInfo();
  if (!support.supported) {
    throw new Error(`${support.reason}. No changes were written.`);
  }
  await assertDirectoryWritableForPublish(dirname(snapshot.actualPath), snapshot.inputPath);
  throwIfAborted(signal);
  await assertPublicationFilesystem(dirname(snapshot.actualPath), snapshot.inputPath, true);
  throwIfAborted(signal);
  if (process.platform === "linux") {
    await assertNoLinuxCapabilities(snapshot.actualPath, signal);
  } else if (support.strategy === "exchange") {
    androidMetadataBySnapshot.set(
      snapshot,
      await readPreservableAndroidMetadata(snapshot.actualPath, support, signal),
    );
  }
}

export async function assertSnapshotCurrent(snapshot: ReadonlyFileSnapshot): Promise<void> {
  let currentInput: BigIntStats;
  try {
    currentInput = await lstat(snapshot.inputPath, { bigint: true });
  } catch (error) {
    throw new Error(`File changed before commit: ${snapshot.inputPath}. No changes were written.`, {
      cause: error,
    });
  }
  if (!sameIdentity(snapshot.inputStats, currentInput)) {
    throw new Error(
      `File path changed before commit: ${snapshot.inputPath}. No changes were written.`,
    );
  }
  await assertSnapshotLinkTargetCurrent(snapshot);
  const message = `File changed before commit: ${snapshot.inputPath}. No changes were written.`;
  const handle = await open(snapshot.actualPath, SNAPSHOT_OPEN_FLAGS).catch((error: unknown) => {
    throw new Error(message, { cause: error });
  });
  await withOpenHandle(handle, async () => {
    try {
      const before = await handle.stat({ bigint: true });
      if (!sameSnapshotStats(snapshot.stats, before)) {
        throw new Error(message);
      }
      const currentBytes = await handle.readFile();
      const after = await handle.stat({ bigint: true });
      if (!sameSnapshotStats(before, after) || !currentBytes.equals(snapshot.bytes)) {
        throw new Error(
          `File content changed before commit: ${snapshot.inputPath}. No changes were written.`,
        );
      }
      const pathAfter = await lstat(snapshot.actualPath, { bigint: true });
      if (
        pathAfter.isSymbolicLink() ||
        !pathAfter.isFile() ||
        !sameSnapshotStats(after, pathAfter)
      ) {
        throw new Error(message);
      }
      await assertSnapshotLinkTargetCurrent(snapshot);
    } catch (error) {
      if (isSnapshotPathError(error)) {
        throw new Error(message, { cause: error });
      }
      throw error;
    }
  });
}

export async function assertLinkedTargetCurrent(
  snapshot: ReadonlyFileSnapshot,
  linkedBaseline?: BigIntStats,
): Promise<BigIntStats> {
  await assertLinkedInputCurrent(snapshot);
  const current = await assertLinkedActualCurrent(snapshot, linkedBaseline);
  await assertLinkedInputCurrent(snapshot);
  return current;
}

async function assertLinkedInputCurrent(snapshot: ReadonlyFileSnapshot): Promise<void> {
  const message = `File path changed before commit: ${snapshot.inputPath}. No changes were written.`;
  const currentInput = await lstat(snapshot.inputPath, { bigint: true }).catch((error: unknown) => {
    if (isSnapshotPathError(error)) {
      throw new Error(message, { cause: error });
    }
    throw error;
  });
  if (!sameIdentity(snapshot.inputStats, currentInput)) {
    throw new Error(message);
  }
  await assertSnapshotLinkTargetCurrent(snapshot);
}

async function assertSnapshotLinkTargetCurrent(snapshot: ReadonlyFileSnapshot): Promise<void> {
  if (!snapshot.symbolicLink && snapshot.inputPath === snapshot.actualPath) {
    return;
  }
  const message = snapshot.symbolicLink
    ? `Symbolic-link target changed before commit: ${snapshot.inputPath}. No changes were written.`
    : `File path changed before commit: ${snapshot.inputPath}. No changes were written.`;
  const actualPath = await nativeRealpath(snapshot.inputPath).catch((error: unknown) => {
    throw new Error(message, { cause: error });
  });
  if (actualPath !== snapshot.actualPath) {
    throw new Error(message);
  }
}

async function assertLinkedActualCurrent(
  snapshot: ReadonlyFileSnapshot,
  linkedBaseline?: BigIntStats,
): Promise<BigIntStats> {
  const pathChangedMessage = `File path changed before commit: ${snapshot.inputPath}. No changes were written.`;
  const pathStats = await lstat(snapshot.actualPath, { bigint: true }).catch((error: unknown) => {
    if (isSnapshotPathError(error)) {
      throw new Error(pathChangedMessage, { cause: error });
    }
    throw error;
  });
  const matchesExpected = linkedBaseline
    ? sameSnapshotStats(linkedBaseline, pathStats)
    : sameLinkedSnapshot(snapshot.stats, pathStats);
  if (!matchesExpected) {
    throw new Error(pathChangedMessage);
  }
  const message = `File changed before commit: ${snapshot.inputPath}. No changes were written.`;
  const handle = await open(snapshot.actualPath, SNAPSHOT_OPEN_FLAGS).catch((error: unknown) => {
    if (isSnapshotPathError(error)) {
      throw new Error(message, { cause: error });
    }
    throw error;
  });
  return withOpenHandle(handle, async () => {
    const before = await handle.stat({ bigint: true });
    const handleMatches = linkedBaseline
      ? sameSnapshotStats(linkedBaseline, before)
      : sameLinkedSnapshot(snapshot.stats, before);
    if (!handleMatches) {
      throw new Error(message);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    if (!sameSnapshotStats(before, after) || !bytes.equals(snapshot.bytes)) {
      throw new Error(
        `File content changed before commit: ${snapshot.inputPath}. No changes were written.`,
      );
    }
    const pathAfter = await lstat(snapshot.actualPath, { bigint: true }).catch((error: unknown) => {
      if (isSnapshotPathError(error)) {
        throw new Error(pathChangedMessage, { cause: error });
      }
      throw error;
    });
    if (pathAfter.isSymbolicLink() || !pathAfter.isFile() || !sameSnapshotStats(after, pathAfter)) {
      throw new Error(pathChangedMessage);
    }
    return after;
  });
}
