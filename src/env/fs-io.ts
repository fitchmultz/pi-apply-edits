import { PublicationError, errorMessage } from "../editing/contracts.ts";
import {
  createCleanupContext,
  throwIfEnvAborted,
  type EnvBinaryReader,
  type EnvContext,
  type EnvExecutionEnv,
  type EnvFileErrorCode,
  type EnvFileInfo,
} from "./types.ts";

/**
 * Maximum file size read into memory for an `ExecutionEnv` edit (16 MiB).
 * Grounded in bounded Durable/Roam worker memory (128 MiB isolate budget with
 * full-file decode/edit/diff expansion) and `pi-env`'s 16 MiB frame ceiling.
 */
export const MAX_ENV_FILE_BYTES = 16 * 1024 * 1024;

export interface EnvFileSnapshot {
  readonly info: EnvFileInfo;
  readonly bytes: Uint8Array;
}

export function isDefinitePreWriteError(code: EnvFileErrorCode): boolean {
  return (
    code === "permission_denied" ||
    code === "not_directory" ||
    code === "is_directory" ||
    code === "not_supported"
  );
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  if (left === right) {
    return true;
  }
  const length = left.byteLength;
  const leftView = new DataView(left.buffer, left.byteOffset, length);
  const rightView = new DataView(right.buffer, right.byteOffset, length);
  let offset = 0;
  for (; offset + 4 <= length; offset += 4) {
    if (leftView.getUint32(offset) !== rightView.getUint32(offset)) {
      return false;
    }
  }
  for (; offset < length; offset++) {
    if (left[offset] !== right[offset]) {
      return false;
    }
  }
  return true;
}

export function sameFileInfo(left: EnvFileInfo, right: EnvFileInfo): boolean {
  return (
    left.kind === right.kind &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.mode === right.mode
  );
}

export function hasSetIdBits(info: EnvFileInfo): boolean {
  return info.mode !== undefined && (info.mode & 0o6000) !== 0;
}

export function assertSafeModeToReplace(info: EnvFileInfo, displayPath: string): void {
  if (hasSetIdBits(info)) {
    throw new Error(
      `Refusing to replace setuid or setgid file ${displayPath}. No changes were written.`,
    );
  }
}

export function assertRegularKind(info: EnvFileInfo, displayPath: string, action: string): void {
  if (info.kind === "symlink") {
    throw new Error(
      `Refusing to ${action} symbolic link: ${displayPath}. No changes were written.`,
    );
  }
  if (info.kind === "directory") {
    throw new Error(
      `Target is a directory, not a regular file: ${displayPath}. No changes were written.`,
    );
  }
}

function readErrorForOpen(code: EnvFileErrorCode, displayPath: string, cause: unknown): Error {
  if (code === "is_directory") {
    return new Error(
      `Target is a directory, not a regular file: ${displayPath}. No changes were written.`,
      { cause },
    );
  }
  if (code === "invalid") {
    const detail = errorMessage(cause);
    return new Error(
      detail.length > 0
        ? `Refusing to edit ${displayPath}: ${detail}. No changes were written.`
        : `Refusing to edit symbolic link or non-regular file: ${displayPath}. No changes were written.`,
      { cause },
    );
  }
  if (code === "not_directory") {
    return new Error(
      `Cannot access ${displayPath}: a parent path is not a directory. No changes were written.`,
      { cause },
    );
  }
  return cause instanceof Error ? cause : new Error(errorMessage(cause));
}

async function readWholeFileBytes(
  reader: EnvBinaryReader,
  expectedSize: number,
  displayPath: string,
  context: EnvContext,
): Promise<{ readonly bytes: Uint8Array; readonly totalBytes: number }> {
  let bytes: Uint8Array | undefined;
  let totalBytes = 0;
  while (totalBytes < expectedSize) {
    throwIfEnvAborted(context.abortSignal);
    const read = await reader.read(totalBytes, expectedSize - totalBytes, context);
    if (!read.ok) {
      throw read.error;
    }
    const chunk = read.value;
    if (chunk.byteLength === 0) {
      break;
    }
    const nextTotal = totalBytes + chunk.byteLength;
    if (nextTotal > MAX_ENV_FILE_BYTES) {
      throw new Error(
        `File exceeds the ${MAX_ENV_FILE_BYTES}-byte limit: ${displayPath}. No changes were written.`,
      );
    }
    if (nextTotal > expectedSize) {
      throw new Error(
        `File changed while it was being read: ${displayPath}. Re-read and retry. No changes were written.`,
      );
    }
    if (totalBytes === 0 && chunk.byteLength === expectedSize) {
      return { bytes: chunk, totalBytes: nextTotal };
    }
    bytes ??= new Uint8Array(expectedSize);
    bytes.set(chunk, totalBytes);
    totalBytes = nextTotal;
  }
  return { bytes: bytes ?? new Uint8Array(0), totalBytes };
}

export async function readRegularFileBytes(
  env: EnvExecutionEnv,
  absPath: string,
  displayPath: string,
  context: EnvContext,
): Promise<EnvFileSnapshot | undefined> {
  const opened = await env.openBinaryReader(absPath, { noFollow: true }, context);
  if (!opened.ok) {
    if (opened.error.code === "not_found") {
      return;
    }
    throw readErrorForOpen(opened.error.code, displayPath, opened.error);
  }
  const reader = opened.value;
  try {
    const initial = await reader.info(context);
    if (!initial.ok) {
      throw initial.error;
    }
    if (initial.value.kind !== "file") {
      throw new Error(`Target is not a regular file: ${displayPath}. No changes were written.`);
    }
    if (initial.value.size > MAX_ENV_FILE_BYTES) {
      throw new Error(
        `File exceeds the ${MAX_ENV_FILE_BYTES}-byte limit (${initial.value.size} bytes): ${displayPath}. No changes were written.`,
      );
    }
    const { bytes, totalBytes } = await readWholeFileBytes(
      reader,
      initial.value.size,
      displayPath,
      context,
    );
    const after = await reader.info(context);
    if (!after.ok) {
      throw after.error;
    }
    if (!sameFileInfo(initial.value, after.value) || totalBytes !== after.value.size) {
      throw new Error(
        `File changed while it was being read: ${displayPath}. Re-read and retry. No changes were written.`,
      );
    }
    return { info: after.value, bytes };
  } finally {
    await reader.close(context);
  }
}

export async function inspectEntryInfo(
  env: EnvExecutionEnv,
  absPath: string,
  displayPath: string,
  context: EnvContext,
): Promise<EnvFileInfo | undefined> {
  const result = await env.fileInfo(absPath, context);
  if (result.ok) {
    return result.value;
  }
  if (result.error.code === "not_found") {
    return;
  }
  if (result.error.code === "not_directory") {
    throw new Error(
      `Cannot access ${displayPath}: a parent path is not a directory. No changes were written.`,
      { cause: result.error },
    );
  }
  throw result.error;
}

const UNSUPPORTED_DIRECTORY_SYNC =
  "The edit was committed, but directory sync (flushDir) is not supported by this environment.";

interface DirectoryTouch {
  readonly displayPath: string;
  readonly files: Map<number, readonly string[]>;
}

type DirectoryFlushOutcome =
  | { readonly kind: "ok" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "error"; readonly error: unknown };

async function flushDirectory(
  env: EnvExecutionEnv,
  directory: string,
  context: EnvContext,
): Promise<DirectoryFlushOutcome> {
  try {
    const flushed = await env.flushDir(directory, context);
    if (flushed.ok) {
      return { kind: "ok" };
    }
    return flushed.error.code === "not_supported"
      ? { kind: "unsupported" }
      : { kind: "error", error: flushed.error };
  } catch (error) {
    return { kind: "error", error };
  }
}

/** Coalesces directory flushes per batch and attributes outcomes to every affected file. */
export class DirectorySyncTracker {
  private readonly touched = new Map<string, DirectoryTouch>();

  add(
    index: number,
    displayPath: string,
    directories: readonly string[],
    paths: readonly string[],
  ): void {
    const uniquePaths = [...new Set(paths)];
    for (const directory of new Set(directories)) {
      let touch = this.touched.get(directory);
      if (touch === undefined) {
        touch = { displayPath, files: new Map() };
        this.touched.set(directory, touch);
      }
      touch.files.set(index, uniquePaths);
    }
  }

  async flush(
    env: EnvExecutionEnv,
    context: EnvContext,
    warn: (index: number, warnings: readonly string[]) => void,
  ): Promise<{
    readonly error: PublicationError | undefined;
    readonly affected: ReadonlySet<number>;
  }> {
    const cleanup = createCleanupContext(context);
    const uncertain = new Set<string>();
    const affected = new Set<number>();
    const messages: string[] = [];
    const warnings = new Map<number, Set<string>>();
    let cause: unknown;
    for (const [directory, touch] of this.touched) {
      const outcome = await flushDirectory(env, directory, cleanup);
      if (outcome.kind === "ok") {
        continue;
      }
      if (outcome.kind === "unsupported") {
        this.recordUnsupported(warnings, touch);
        continue;
      }
      messages.push(
        `Failed to sync parent directory ${directory} after modifying ${touch.displayPath}: ${errorMessage(outcome.error)}`,
      );
      if (cause === undefined) {
        cause = outcome.error;
      }
      for (const [index, paths] of touch.files) {
        affected.add(index);
        for (const path of paths) {
          uncertain.add(path);
        }
      }
    }
    for (const [index, entries] of warnings) {
      warn(index, [...entries]);
    }
    const error =
      messages.length === 0
        ? undefined
        : new PublicationError(messages.join(" "), [], [...uncertain], cause);
    return { error, affected };
  }

  private recordUnsupported(warnings: Map<number, Set<string>>, touch: DirectoryTouch): void {
    for (const index of touch.files.keys()) {
      let entries = warnings.get(index);
      if (entries === undefined) {
        entries = new Set();
        warnings.set(index, entries);
      }
      entries.add(UNSUPPORTED_DIRECTORY_SYNC);
    }
  }
}

export async function writeAndFlushFile(
  env: EnvExecutionEnv,
  path: string,
  displayPath: string,
  canonicalTarget: string,
  bytes: Uint8Array,
  context: EnvContext,
  onWritten?: () => void,
): Promise<void> {
  const written = await env.writeFile(path, bytes, context);
  if (!written.ok) {
    throw new PublicationError(
      `Failed to write ${displayPath}: ${written.error.message}`,
      [],
      isDefinitePreWriteError(written.error.code) ? [] : [canonicalTarget],
      written.error,
    );
  }
  onWritten?.();
  try {
    const flushed = await env.flushFile(path, context);
    if (!flushed.ok) {
      throw flushed.error;
    }
  } catch (error) {
    throw new PublicationError(
      `Failed to flush ${displayPath}: ${errorMessage(error)}`,
      [],
      [canonicalTarget],
      error,
    );
  }
}

export async function assertRegularFileCurrent(
  env: EnvExecutionEnv,
  absPath: string,
  displayPath: string,
  snapshot: EnvFileSnapshot,
  context: EnvContext,
): Promise<void> {
  const info = await inspectEntryInfo(env, absPath, displayPath, context);
  if (info === undefined || !sameFileInfo(snapshot.info, info)) {
    throw new Error(`File changed on disk during edit: ${displayPath}. No changes were written.`);
  }
  let current: EnvFileSnapshot | undefined;
  try {
    current = await readRegularFileBytes(env, absPath, displayPath, context);
  } catch (error) {
    if (context.abortSignal?.aborted === true) {
      throw error;
    }
    throw new Error(`File changed on disk during edit: ${displayPath}. No changes were written.`, {
      cause: error,
    });
  }
  if (
    current === undefined ||
    !sameFileInfo(snapshot.info, current.info) ||
    !bytesEqual(snapshot.bytes, current.bytes)
  ) {
    throw new Error(`File changed on disk during edit: ${displayPath}. No changes were written.`);
  }
}
