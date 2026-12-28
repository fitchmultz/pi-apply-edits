import { constants, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import type { ReadonlyEntrySnapshot, ReadonlyFileSnapshot } from "./contracts.ts";
import { PrivateEntryChangedError } from "./errors.ts";
import { sameIdentity, samePreservedMetadata, sameSnapshotStats } from "./observation.ts";
import { assertNoLinuxCapabilities, clonePrivateFile, type PrivateCopyTarget } from "./platform.ts";
import {
  androidMetadataForSnapshot,
  assertSafeToReplace,
  assertSnapshotCurrent,
} from "./snapshot.ts";

export function assertMoveSnapshot(
  entry: ReadonlyEntrySnapshot,
  snapshot?: ReadonlyFileSnapshot,
): void {
  if (!snapshot) {
    return;
  }
  if (entry.symbolicLink) {
    throw new Error(`Cannot edit symbolic-link content while moving its entry: ${entry.inputPath}`);
  }
  if (snapshot.actualPath !== entry.actualPath || !sameSnapshotStats(entry.stats, snapshot.stats)) {
    throw new Error(`Move content snapshot does not match the source entry: ${entry.inputPath}`);
  }
}

export async function prepareMoveReplacement(
  target: PrivateCopyTarget,
  snapshot: ReadonlyFileSnapshot,
  bytes: Buffer,
  signal?: AbortSignal,
): Promise<BigIntStats> {
  await assertSafeToReplace(snapshot, signal);
  await assertSnapshotCurrent(snapshot);
  return preparePrivateCopy(target, snapshot, bytes, signal, {
    identity: `Prepared move file changed identity: ${target.path}`,
    preserve: `Could not preserve source metadata for move: ${snapshot.inputPath}`,
    changed: `Move metadata changed: ${snapshot.inputPath}`,
  });
}

interface PrivateCopyMessages {
  readonly identity: string;
  readonly preserve: string;
  readonly changed: string;
}

/** Clone metadata into a private file, then replace its empty payload with verified bytes. */
export async function preparePrivateCopy(
  target: PrivateCopyTarget,
  snapshot: ReadonlyFileSnapshot,
  bytes: Buffer,
  signal: AbortSignal | undefined,
  messages: PrivateCopyMessages,
): Promise<BigIntStats> {
  const created = await clonePrivateFile(
    snapshot.actualPath,
    target,
    signal,
    androidMetadataForSnapshot(snapshot),
    true,
  );
  const handle = await open(target.path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const cloned = await handle.stat({ bigint: true });
    if (!sameIdentity(created, cloned)) {
      throw new PrivateEntryChangedError(messages.identity);
    }
    if (!cloned.isFile() || cloned.nlink !== 1n || !samePreservedMetadata(snapshot.stats, cloned)) {
      throw new Error(messages.preserve);
    }
    await handle.truncate(0);
    await handle.writeFile(bytes, { signal });
    await handle.sync();
    const prepared = await handle.stat({ bigint: true });
    if (!samePreservedMetadata(snapshot.stats, prepared)) {
      throw new Error(messages.changed);
    }
    if (process.platform === "linux") {
      await assertNoLinuxCapabilities(target.path, signal, handle.fd);
    }
    return prepared;
  } finally {
    await handle.close();
  }
}
