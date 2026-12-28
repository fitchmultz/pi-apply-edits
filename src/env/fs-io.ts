import { PublicationError, errorMessage } from "../editing/contracts.ts";
import {
  throwIfEnvAborted,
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
const READ_CHUNK_BYTES = 1024 * 1024;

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
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) {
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
    return new Error(
      `Refusing to edit symbolic link or non-regular file: ${displayPath}. No changes were written.`,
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
    const bytes = new Uint8Array(initial.value.size);
    let totalBytes = 0;
    while (totalBytes < initial.value.size) {
      throwIfEnvAborted(context.abortSignal);
      const remaining = initial.value.size - totalBytes;
      const read = await reader.read(totalBytes, Math.min(READ_CHUNK_BYTES, remaining), context);
      if (!read.ok) {
        throw read.error;
      }
      if (read.value.byteLength === 0) {
        break;
      }
      const nextTotal = totalBytes + read.value.byteLength;
      if (nextTotal > MAX_ENV_FILE_BYTES) {
        throw new Error(
          `File exceeds the ${MAX_ENV_FILE_BYTES}-byte limit: ${displayPath}. No changes were written.`,
        );
      }
      if (nextTotal > bytes.byteLength) {
        throw new Error(
          `File changed while it was being read: ${displayPath}. Re-read and retry. No changes were written.`,
        );
      }
      bytes.set(read.value, totalBytes);
      totalBytes = nextTotal;
    }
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

export async function flushDirectories(
  env: EnvExecutionEnv,
  directories: readonly string[],
  uncertainPaths: readonly string[],
  displayPath: string,
  context: EnvContext,
): Promise<string[]> {
  let unsupported = false;
  for (const dirPath of new Set(directories)) {
    try {
      const flushed = await env.flushDir(dirPath, context);
      if (!flushed.ok) {
        if (flushed.error.code === "not_supported") {
          unsupported = true;
          continue;
        }
        throw flushed.error;
      }
    } catch (error) {
      throw new PublicationError(
        `Failed to sync parent directory ${dirPath} after modifying ${displayPath}: ${errorMessage(error)}`,
        [],
        uncertainPaths,
        error,
      );
    }
  }
  return unsupported
    ? [
        "The edit was committed, but directory sync (flushDir) is not supported by this environment.",
      ]
    : [];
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
  const current = await readRegularFileBytes(env, absPath, displayPath, context);
  if (
    current === undefined ||
    !sameFileInfo(snapshot.info, current.info) ||
    !bytesEqual(snapshot.bytes, current.bytes)
  ) {
    throw new Error(`File changed on disk during edit: ${displayPath}. No changes were written.`);
  }
}
