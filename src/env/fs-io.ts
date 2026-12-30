import { PublicationError, errorMessage } from "../editing/contracts.ts";
import { isWindowsPathStyle, windowsRootLength } from "../patch/parser.ts";
import {
  createCleanupContext,
  isAbortFileError,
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
    code === "not_found" ||
    code === "permission_denied" ||
    code === "not_directory" ||
    code === "is_directory" ||
    code === "not_supported"
  );
}

function tryBufferEquals(left: Uint8Array, right: Uint8Array): boolean | undefined {
  const ctor: unknown = Reflect.get(globalThis, "Buffer");
  if (typeof ctor !== "function") {
    return undefined;
  }
  const from: unknown = Reflect.get(ctor, "from");
  if (typeof from !== "function") {
    return undefined;
  }
  const view: unknown = Reflect.apply(from, ctor, [left.buffer, left.byteOffset, left.byteLength]);
  if (typeof view !== "object" || view === null) {
    return undefined;
  }
  const equals: unknown = Reflect.get(view, "equals");
  if (typeof equals !== "function") {
    return undefined;
  }
  const matched: unknown = Reflect.apply(equals, view, [right]);
  return typeof matched === "boolean" ? matched : undefined;
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  if (left === right || left.byteLength === 0) {
    return true;
  }
  const fast = tryBufferEquals(left, right);
  if (fast !== undefined) {
    return fast;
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

/** A previously readable file no longer matches the snapshot's entry, kind, or size. */
class FileReadConflict extends Error {}

async function readErrorForOpen(
  env: EnvExecutionEnv,
  absPath: string,
  code: EnvFileErrorCode,
  displayPath: string,
  cause: unknown,
  context: EnvContext,
): Promise<Error> {
  if (code === "is_directory") {
    return new FileReadConflict(
      `Target is a directory, not a regular file: ${displayPath}. No changes were written.`,
      { cause },
    );
  }
  if (code === "invalid") {
    let info: EnvFileInfo | undefined;
    try {
      const classified = await env.fileInfo(absPath, context);
      if (classified.ok) {
        info = classified.value;
      } else if (classified.error.code === "aborted") {
        throw classified.error;
      }
    } catch (error) {
      if (isAbortFileError(error)) {
        throw error;
      }
      // Fall back to the open error detail when metadata is unavailable.
    }
    if (info?.kind === "symlink") {
      return new FileReadConflict(
        `Refusing to edit symbolic link: ${displayPath}. No changes were written.`,
        { cause },
      );
    }
    if (info?.kind === "directory") {
      return new FileReadConflict(
        `Target is a directory, not a regular file: ${displayPath}. No changes were written.`,
        { cause },
      );
    }
    const detail = errorMessage(cause);
    return new Error(
      detail.length > 0
        ? `Refusing to edit ${displayPath}: ${detail}. No changes were written.`
        : `Refusing to edit symbolic link or non-regular file: ${displayPath}. No changes were written.`,
      { cause },
    );
  }
  if (code === "not_directory") {
    return new FileReadConflict(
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
    if (nextTotal > expectedSize) {
      throw new FileReadConflict(
        `File changed while it was being read: ${displayPath}. Re-read and retry. No changes were written.`,
      );
    }
    if (totalBytes === 0 && chunk.byteLength === expectedSize) {
      throwIfEnvAborted(context.abortSignal);
      return { bytes: chunk, totalBytes: nextTotal };
    }
    bytes ??= new Uint8Array(expectedSize);
    bytes.set(chunk, totalBytes);
    totalBytes = nextTotal;
  }
  return { bytes: bytes ?? new Uint8Array(0), totalBytes };
}

async function verifyPathInfoUnchanged(
  env: EnvExecutionEnv,
  absPath: string,
  displayPath: string,
  expected: EnvFileInfo,
  context: EnvContext,
): Promise<void> {
  throwIfEnvAborted(context.abortSignal);
  const pathInfo = await env.fileInfo(absPath, context);
  if (!pathInfo.ok) {
    if (pathInfo.error.code === "not_found") {
      throw new FileReadConflict(
        `File changed while it was being read: ${displayPath}. Re-read and retry. No changes were written.`,
        { cause: pathInfo.error },
      );
    }
    if (pathInfo.error.code === "not_directory") {
      throw new FileReadConflict(
        `Cannot access ${displayPath}: a parent path is not a directory. No changes were written.`,
        { cause: pathInfo.error },
      );
    }
    throw pathInfo.error;
  }
  if (!sameFileInfo(expected, pathInfo.value)) {
    throw new FileReadConflict(
      `File changed while it was being read: ${displayPath}. Re-read and retry. No changes were written.`,
    );
  }
}

function assertReadableInitialInfo(info: EnvFileInfo, displayPath: string): void {
  if (info.kind !== "file") {
    throw new FileReadConflict(
      `Target is not a regular file: ${displayPath}. No changes were written.`,
    );
  }
  if (!Number.isSafeInteger(info.size) || info.size < 0) {
    throw new FileReadConflict(
      `Invalid file size (${info.size}) for ${displayPath}. No changes were written.`,
    );
  }
  if (info.size > MAX_ENV_FILE_BYTES) {
    throw new FileReadConflict(
      `File exceeds the ${MAX_ENV_FILE_BYTES}-byte limit (${info.size} bytes): ${displayPath}. No changes were written.`,
    );
  }
}

export async function readRegularFileBytes(
  env: EnvExecutionEnv,
  absPath: string,
  displayPath: string,
  context: EnvContext,
): Promise<EnvFileSnapshot | undefined> {
  throwIfEnvAborted(context.abortSignal);
  const opened = await env.openBinaryReader(absPath, { noFollow: true }, context);
  if (!opened.ok) {
    if (opened.error.code === "not_found") {
      return;
    }
    throw await readErrorForOpen(
      env,
      absPath,
      opened.error.code,
      displayPath,
      opened.error,
      context,
    );
  }
  const reader = opened.value;
  let failed = false;
  try {
    throwIfEnvAborted(context.abortSignal);
    const initial = await reader.info(context);
    if (!initial.ok) {
      throw initial.error;
    }
    assertReadableInitialInfo(initial.value, displayPath);
    const { bytes, totalBytes } = await readWholeFileBytes(
      reader,
      initial.value.size,
      displayPath,
      context,
    );
    throwIfEnvAborted(context.abortSignal);
    const after = await reader.info(context);
    if (!after.ok) {
      throw after.error;
    }
    if (!sameFileInfo(initial.value, after.value) || totalBytes !== after.value.size) {
      throw new FileReadConflict(
        `File changed while it was being read: ${displayPath}. Re-read and retry. No changes were written.`,
      );
    }
    await verifyPathInfoUnchanged(env, absPath, displayPath, after.value, context);
    return { info: after.value, bytes };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const cleanup = createCleanupContext(context);
    if (failed) {
      try {
        await reader.close(cleanup);
      } catch {
        // Ignore close errors when a primary read error is already propagating.
      }
    } else {
      await reader.close(cleanup);
    }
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

function directoryFlushKey(path: string, windows: boolean): string {
  if (!windows) {
    const doubleSlash = path.startsWith("//") && !path.startsWith("///");
    const collapsed = doubleSlash
      ? `//${path.slice(2).replace(/\/+/gu, "/")}`
      : path.replace(/\/+/gu, "/");
    let min = 0;
    if (doubleSlash) {
      min = 2;
    } else if (collapsed.startsWith("/")) {
      min = 1;
    }
    let end = collapsed.length;
    while (end > min && collapsed[end - 1] === "/") {
      end--;
    }
    return collapsed.slice(0, end);
  }
  const unified = path.replace(/\//gu, "\\");
  const isUnc = unified.startsWith("\\\\");
  const body = isUnc
    ? `\\\\${unified.slice(2).replace(/\\+/gu, "\\")}`
    : unified.replace(/\\+/gu, "\\");
  const rootLength = windowsRootLength(body);
  let end = body.length;
  while (end > rootLength && body[end - 1] === "\\") {
    end--;
  }
  const stripped = body.slice(0, end);
  const normalized =
    rootLength > 0 && stripped.length === rootLength && !stripped.endsWith("\\")
      ? `${stripped}\\`
      : stripped;
  return normalized.toLowerCase().normalize("NFC");
}

function uniqueDirectoryPaths(
  env: EnvExecutionEnv,
  directories: readonly string[],
  windows?: boolean,
): readonly string[] {
  const isWindows =
    windows ?? (env.os !== undefined ? env.os === "win32" : directories.some(isWindowsPathStyle));
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const dirPath of directories) {
    const key = directoryFlushKey(dirPath, isWindows);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(dirPath);
    }
  }
  return unique;
}

export async function flushDirectories(
  env: EnvExecutionEnv,
  directories: readonly string[],
  uncertainPaths: readonly string[],
  displayPath: string,
  context: EnvContext,
  windows?: boolean,
): Promise<string[]> {
  const cleanup = createCleanupContext(context);
  let unsupported = false;
  for (const dirPath of uniqueDirectoryPaths(env, directories, windows)) {
    try {
      const flushed = await env.flushDir(dirPath, cleanup);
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
        [...new Set(uncertainPaths)],
        error,
      );
    }
  }
  return unsupported ? [UNSUPPORTED_DIRECTORY_SYNC] : [];
}

export async function publishFileChange(
  action: string,
  canonicalTarget: string,
  publish: () => ReturnType<EnvExecutionEnv["writeFile"]>,
): Promise<void> {
  let result;
  try {
    result = await publish();
  } catch (error) {
    if (error instanceof PublicationError) {
      throw error;
    }
    throw new PublicationError(
      `Failed to ${action}: ${errorMessage(error)}`,
      [],
      [canonicalTarget],
      error,
    );
  }
  if (!result.ok) {
    throw new PublicationError(
      `Failed to ${action}: ${result.error.message}`,
      [],
      isDefinitePreWriteError(result.error.code) ? [] : [canonicalTarget],
      result.error,
    );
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
  await publishFileChange(`write ${displayPath}`, canonicalTarget, () =>
    env.writeFile(path, bytes, context),
  );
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

function isFileReadConflict(error: unknown): boolean {
  if (error instanceof FileReadConflict) {
    return true;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  const code = "code" in error ? error.code : undefined;
  if (
    code === "not_found" ||
    code === "not_directory" ||
    code === "is_directory" ||
    code === "invalid"
  ) {
    return true;
  }
  return error.cause instanceof Error && "code" in error.cause && error.cause.code === "invalid";
}

export async function assertRegularFileCurrent(
  env: EnvExecutionEnv,
  absPath: string,
  displayPath: string,
  snapshot: EnvFileSnapshot,
  context: EnvContext,
): Promise<void> {
  let current: EnvFileSnapshot | undefined;
  try {
    current = await readRegularFileBytes(env, absPath, displayPath, context);
  } catch (error) {
    if (!isFileReadConflict(error) || context.abortSignal?.aborted === true) {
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
