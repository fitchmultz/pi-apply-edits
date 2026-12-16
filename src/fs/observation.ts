import { constants as bufferConstants } from "node:buffer";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, stat, type FileHandle } from "node:fs/promises";
import { FILE_IO_CONCURRENCY, type DeferParentSync, type FileState } from "./contracts.ts";
import { errorMessage, isCode } from "./errors.ts";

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
    left.isSymbolicLink() === right.isSymbolicLink()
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

// Match Node's fs.readFile I/O ceiling and chunk size (internal/fs/utils). Leave unknown
// sizes and oversized inputs to readFile, including its native file-too-large diagnostic.
const MAX_READ_SIZE = BigInt(Math.min(bufferConstants.MAX_LENGTH, 2 ** 31 - 1));
async function readObservedBytes(
  handle: FileHandle,
  before: BigIntStats,
): Promise<Buffer | undefined> {
  if (!before.isFile() || before.size <= 0n || before.size > MAX_READ_SIZE) {
    return handle.readFile();
  }
  const bytes = Buffer.alloc(Number(before.size));
  let offset = 0;
  while (offset < bytes.length) {
    const length = Math.min(bytes.length - offset, 512 * 1024);
    const { bytesRead } = await handle.read(bytes, offset, length, offset);
    if (bytesRead === 0) {
      return;
    }
    offset += bytesRead;
  }
  // The caller's second stat also rejects growth beyond this exact-length read.
  return bytes;
}

export async function readStableRegularEntry(path: string): Promise<FileState> {
  const entryBefore = await lstat(path, { bigint: true });
  if (!entryBefore.isFile() || entryBefore.isSymbolicLink()) {
    throw new Error(`Created file path changed during publication: ${path}`);
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    if (!sameSnapshotStats(entryBefore, before)) {
      throw new Error(`Created file path changed during publication: ${path}`);
    }
    const bytes = await readObservedBytes(handle, before);
    const after = await handle.stat({ bigint: true });
    const entryAfter = await lstat(path, { bigint: true });
    if (
      bytes === undefined ||
      !sameSnapshotStats(before, after) ||
      !sameSnapshotStats(after, entryAfter)
    ) {
      throw new Error(`Created file changed during publication: ${path}`);
    }
    return { stats: after, bytes };
  } finally {
    await handle.close();
  }
}

export async function readStableFile(path: string): Promise<FileState> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    const bytes = await readObservedBytes(handle, before);
    const after = await handle.stat({ bigint: true });
    const pathStats = await lstat(path, { bigint: true });
    if (
      bytes === undefined ||
      !sameSnapshotStats(before, after) ||
      !sameIdentity(after, pathStats)
    ) {
      throw new Error(`File changed while verifying ${path}`);
    }
    return { stats: after, bytes };
  } finally {
    await handle.close();
  }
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
  const current = await readStableFile(path);
  if (!sameSnapshotStats(expected, current.stats) || !current.bytes.equals(bytes)) {
    throw new Error(`${label} changed before commit: ${path}. No changes were written.`);
  }
}

function syncWarning(error: unknown): string {
  return `The edit was committed, but the parent directory could not be synced: ${errorMessage(error)}`;
}

async function syncAndClose(handle: FileHandle): Promise<void> {
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function syncDirectory(
  directory: string,
  deferParentSync?: DeferParentSync,
): Promise<string | undefined> {
  try {
    if (deferParentSync) {
      await deferParentSync(directory);
    } else {
      await syncAndClose(await open(directory, "r"));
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
    const current = await stat(directory, { bigint: true });
    const key = `${current.dev}:${current.ino}`;
    const parent = this.parents.get(key);
    if (parent) {
      parent.indices.push(index);
      return;
    }
    const handle = await open(directory, "r");
    try {
      const pinned = await handle.stat({ bigint: true });
      if (!pinned.isDirectory() || !sameIdentity(current, pinned)) {
        throw new Error(`Parent directory changed before sync: ${directory}`);
      }
      this.parents.set(key, { handle, indices: [index] });
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async flush(warn: (index: number, warning: string) => void): Promise<void> {
    const pending = [...this.parents.values()];
    this.parents.clear();
    for (let start = 0; start < pending.length; start += FILE_IO_CONCURRENCY) {
      const window = pending.slice(start, start + FILE_IO_CONCURRENCY);
      await Promise.all(window.map((parent) => this.flushParent(parent, warn)));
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
