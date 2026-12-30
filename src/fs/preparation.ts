import { constants, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import type { ReadonlyEntrySnapshot, ReadonlyFileSnapshot } from "./contracts.ts";
import { isCode, PrivateEntryChangedError, throwIfAborted } from "./errors.ts";
import {
  lstatIfExists,
  sameIdentity,
  samePreservedMetadata,
  sameSnapshotStats,
  withOpenHandle,
} from "./observation.ts";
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

function assertPrivateEntryIdentity(
  created: BigIntStats,
  current: BigIntStats,
  identityMessage: string,
): void {
  if (!sameIdentity(created, current) || !current.isFile() || current.nlink !== 1n) {
    throw new PrivateEntryChangedError(identityMessage);
  }
}

/** Clone metadata into a private file, then replace its empty payload with verified bytes. */
export async function preparePrivateCopy(
  target: PrivateCopyTarget,
  snapshot: ReadonlyFileSnapshot,
  bytes: Buffer,
  signal: AbortSignal | undefined,
  messages: PrivateCopyMessages,
): Promise<BigIntStats> {
  throwIfAborted(signal);
  const created = await clonePrivateFile(
    snapshot.actualPath,
    target,
    signal,
    androidMetadataForSnapshot(snapshot),
    true,
  );
  throwIfAborted(signal);
  const handle = await open(target.path, constants.O_RDWR | constants.O_NOFOLLOW).catch(
    async (error: unknown) => {
      if (["ELOOP", "ENOENT", "EISDIR", "ENOTDIR"].some((code) => isCode(error, code))) {
        throw new PrivateEntryChangedError(messages.identity, { cause: error });
      }
      const current = await lstatIfExists(target.path).catch(() => undefined);
      if (!current || !sameIdentity(created, current)) {
        throw new PrivateEntryChangedError(messages.identity, { cause: error });
      }
      throw error;
    },
  );
  return withOpenHandle(handle, async () => {
    const cloned = await handle.stat({ bigint: true });
    assertPrivateEntryIdentity(created, cloned, messages.identity);
    if (!samePreservedMetadata(snapshot.stats, cloned)) {
      throw new Error(messages.preserve);
    }
    throwIfAborted(signal);
    await handle.truncate(0);
    await handle.writeFile(bytes, { signal });
    throwIfAborted(signal);
    await handle.sync();
    const prepared = await handle.stat({ bigint: true });
    assertPrivateEntryIdentity(created, prepared, messages.identity);
    if (
      BigInt(bytes.length) !== prepared.size ||
      !samePreservedMetadata(snapshot.stats, prepared)
    ) {
      throw new Error(messages.changed);
    }
    if (process.platform === "linux") {
      await assertNoLinuxCapabilities(target.path, signal, handle.fd);
    }
    return prepared;
  });
}
