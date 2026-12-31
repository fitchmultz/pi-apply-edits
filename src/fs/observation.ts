import { constants, type BigIntStats } from "node:fs";
import { lstat, open, stat, type FileHandle } from "node:fs/promises";
import { FILE_IO_CONCURRENCY, type DeferParentSync, type FileState } from "./contracts.ts";
import { errorMessage, isCode, isMissingPathError } from "./errors.ts";

export function optionalOpenFlag(flag: number | undefined): number {
  return flag ?? 0;
}

const DIRECTORY_OPEN_FLAGS =
  constants.O_RDONLY |
  optionalOpenFlag(constants.O_DIRECTORY) |
  optionalOpenFlag(constants.O_NONBLOCK);
const FILE_TYPE_MASK = BigInt(constants.S_IFMT);

/** Ignore a secondary close rejection without catching throws from the invocation. */
export function ignoreCloseRejection(
  closing: Promise<void> | undefined,
): Promise<void> | undefined {
  return closing?.catch(() => {
    // Preserve the operation and cleanup outcome.
  });
}

export async function closeHandleQuietly(handle: FileHandle): Promise<void> {
  try {
    await handle.close();
  } catch {
    // Preserve the primary failure when closing a handle after an error.
  }
}

export async function withOpenHandle<T>(
  handle: FileHandle,
  run: (handle: FileHandle) => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await run(handle);
  } catch (error) {
    await closeHandleQuietly(handle);
    throw error;
  }
  await handle.close();
  return result;
}

/** Stable cache key for one mounted device. */
export async function volumeCacheKey(directory: string): Promise<string> {
  const { dev } = await stat(directory, { bigint: true });
  return dev.toString();
}

export function samePreservedMetadata(left: BigIntStats, right: BigIntStats): boolean {
  return left.mode === right.mode && left.uid === right.uid && left.gid === right.gid;
}

export function samePublishedState(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.nlink === right.nlink
  );
}

export function sameLinkedSnapshot(snapshot: BigIntStats, linked: BigIntStats): boolean {
  return (
    snapshot.dev === linked.dev &&
    snapshot.ino === linked.ino &&
    snapshot.size === linked.size &&
    snapshot.mtimeNs === linked.mtimeNs &&
    snapshot.mode === linked.mode &&
    snapshot.uid === linked.uid &&
    snapshot.gid === linked.gid &&
    snapshot.nlink + 1n === linked.nlink
  );
}

export function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    (left.mode & FILE_TYPE_MASK) === (right.mode & FILE_TYPE_MASK)
  );
}

export function sameSnapshotStats(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.nlink === right.nlink
  );
}

export async function lstatIfExists(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }
}

export async function readStableRegularEntry(path: string): Promise<FileState> {
  const entryBefore = await lstat(path, { bigint: true });
  if (!entryBefore.isFile() || entryBefore.isSymbolicLink()) {
    throw new Error(`Created file path changed during publication: ${path}`);
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  return withOpenHandle(handle, async () => {
    const before = await handle.stat({ bigint: true });
    if (!sameSnapshotStats(entryBefore, before)) {
      throw new Error(`Created file path changed during publication: ${path}`);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const entryAfter = await lstat(path, { bigint: true });
    if (
      BigInt(bytes.length) !== after.size ||
      !sameSnapshotStats(before, after) ||
      !sameSnapshotStats(after, entryAfter)
    ) {
      throw new Error(`Created file changed during publication: ${path}`);
    }
    return { stats: after, bytes };
  });
}

async function readStableFileChecked(
  path: string,
  expected?: BigIntStats,
  changedMessage?: string,
): Promise<FileState> {
  const message = `File changed while verifying ${path}`;
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  ).catch((error: unknown) => {
    if (isMissingPathError(error) || isCode(error, "ELOOP") || isCode(error, "EISDIR")) {
      throw new Error(message, { cause: error });
    }
    throw error;
  });
  return withOpenHandle(handle, async () => {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error(message);
    }
    if (expected !== undefined && !sameSnapshotStats(expected, before)) {
      throw new Error(changedMessage ?? message);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const pathStats = await lstat(path, { bigint: true }).catch((error: unknown) => {
      if (isMissingPathError(error)) {
        throw new Error(message, { cause: error });
      }
      throw error;
    });
    if (
      BigInt(bytes.length) !== after.size ||
      !sameSnapshotStats(before, after) ||
      !sameSnapshotStats(after, pathStats)
    ) {
      throw new Error(message);
    }
    return { stats: after, bytes };
  });
}

export async function readStableFile(path: string): Promise<FileState> {
  return readStableFileChecked(path);
}

export async function assertPreparedFileCurrent(
  path: string,
  expected: BigIntStats | undefined,
  bytes: Buffer,
  label: string,
): Promise<void> {
  if (!expected) {
    throw new Error(`${label} identity was not recorded. No changes were written.`);
  }
  const changedMessage = `${label} changed before commit: ${path}. No changes were written.`;
  const current = await readStableFileChecked(path, expected, changedMessage);
  if (!sameSnapshotStats(expected, current.stats) || !current.bytes.equals(bytes)) {
    throw new Error(changedMessage);
  }
}

function syncWarning(error: unknown): string {
  return `The edit was committed, but the parent directory could not be synced: ${errorMessage(error)}`;
}

async function syncAndClose(handle: FileHandle): Promise<void> {
  await withOpenHandle(handle, () => handle.sync());
}

export async function syncDirectory(
  directory: string,
  deferParentSync?: DeferParentSync,
): Promise<string | undefined> {
  if (process.platform === "win32") {
    return;
  }
  try {
    if (deferParentSync) {
      await deferParentSync(directory);
    } else {
      await syncAndClose(await open(directory, DIRECTORY_OPEN_FLAGS));
    }
    return;
  } catch (error) {
    return syncWarning(error);
  }
}

interface DirtyParent {
  readonly handle: FileHandle;
  readonly indices: number[];
}

/** Serial publishers register by identity. A path rename cannot redirect a pending sync. */
export class DirtyParentSyncTracker {
  private readonly parents = new Map<string, DirtyParent>();

  async register(directory: string, index: number): Promise<void> {
    if (process.platform === "win32") {
      return;
    }
    const current = await lstat(directory, { bigint: true });
    if (!current.isDirectory()) {
      throw Object.assign(new Error(`Parent path is not a directory: ${directory}`), {
        code: "ENOTDIR",
      });
    }
    const key = `${current.dev}:${current.ino}`;
    const parent = this.parents.get(key);
    if (parent) {
      if (!parent.indices.includes(index)) {
        parent.indices.push(index);
      }
      return;
    }
    const handle = await open(directory, DIRECTORY_OPEN_FLAGS);
    let duplicate = false;
    try {
      const pinned = await handle.stat({ bigint: true });
      if (!pinned.isDirectory() || !sameIdentity(current, pinned)) {
        throw new Error(`Parent directory changed before sync: ${directory}`);
      }
      const existing = this.parents.get(key);
      if (existing) {
        if (!existing.indices.includes(index)) {
          existing.indices.push(index);
        }
        duplicate = true;
      } else {
        this.parents.set(key, { handle, indices: [index] });
      }
    } catch (error) {
      await closeHandleQuietly(handle);
      throw error;
    }
    if (duplicate) {
      await handle.close();
    }
  }

  async flush(warn: (index: number, warning: string) => void): Promise<void> {
    const pending = [...this.parents.values()];
    this.parents.clear();
    let firstError: { readonly value: unknown } | undefined;
    for (let start = 0; start < pending.length; start += FILE_IO_CONCURRENCY) {
      const window = pending.slice(start, start + FILE_IO_CONCURRENCY);
      const outcomes = await Promise.allSettled(
        window.map((parent) => this.flushParent(parent, warn)),
      );
      for (const outcome of outcomes) {
        if (outcome.status === "rejected" && firstError === undefined) {
          firstError = { value: outcome.reason };
        }
      }
    }
    if (firstError !== undefined) {
      await Promise.reject(firstError.value);
    }
  }

  private async flushParent(
    parent: DirtyParent,
    warn: (index: number, warning: string) => void,
  ): Promise<void> {
    try {
      await syncAndClose(parent.handle);
    } catch (error) {
      const warning = syncWarning(error);
      for (const index of parent.indices) {
        warn(index, warning);
      }
    }
  }
}
