/**
 * Structural contracts matching `@earendil-works/pi-durable/env` with zero runtime dependencies.
 */

import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

/** Invocation context derived from Durable's public ExecutionEnv method types. */
export type EnvContext = Parameters<ExecutionEnv["fileInfo"]>[1];

export type HostFileMutationQueues<TEnv extends EnvExecutionEnv = EnvExecutionEnv> = <T>(
  env: TEnv,
  paths: readonly string[],
  fn: () => Promise<T>,
  context: EnvContext,
) => Promise<T>;

type EnvResult<TValue, TError> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly error: TError };

export type EnvFileErrorCode =
  | "aborted"
  | "not_found"
  | "permission_denied"
  | "not_directory"
  | "is_directory"
  | "invalid"
  | "not_supported"
  | "unknown";

interface EnvFileError extends Error {
  readonly code: EnvFileErrorCode;
  readonly path?: string;
}

export interface EnvFileInfo {
  readonly name: string;
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink";
  readonly size: number;
  readonly mtimeMs: number;
  readonly mode?: number;
}

export interface EnvBinaryReader {
  info: (context: EnvContext) => Promise<EnvResult<EnvFileInfo, EnvFileError>>;
  read: (
    offset: number,
    length: number,
    context: EnvContext,
  ) => Promise<EnvResult<Uint8Array, EnvFileError>>;
  close: (context: EnvContext) => Promise<void>;
}

/** Structural subset of `@earendil-works/pi-durable/env` `ExecutionEnv` / `FileSystem`. */
export interface EnvExecutionEnv {
  readonly id: string;
  readonly os?: string;
  cwd: string;
  absolutePath: (path: string, context: EnvContext) => Promise<EnvResult<string, EnvFileError>>;
  joinPath: (parts: string[], context: EnvContext) => Promise<EnvResult<string, EnvFileError>>;
  canonicalPath: (path: string, context: EnvContext) => Promise<EnvResult<string, EnvFileError>>;
  fileInfo: (path: string, context: EnvContext) => Promise<EnvResult<EnvFileInfo, EnvFileError>>;
  listDir?: (
    path: string,
    context: EnvContext,
  ) => Promise<EnvResult<readonly EnvFileInfo[], EnvFileError>>;
  openBinaryReader: (
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: EnvContext,
  ) => Promise<EnvResult<EnvBinaryReader, EnvFileError>>;
  writeFile: (
    path: string,
    content: string | Uint8Array,
    context: EnvContext,
  ) => Promise<EnvResult<void, EnvFileError>>;
  flushFile: (path: string, context: EnvContext) => Promise<EnvResult<void, EnvFileError>>;
  flushDir: (path: string, context: EnvContext) => Promise<EnvResult<void, EnvFileError>>;
  renameFile: (
    sourcePath: string,
    destinationPath: string,
    context: EnvContext,
  ) => Promise<EnvResult<void, EnvFileError>>;
  createDir: (
    path: string,
    options: { recursive?: boolean } | undefined,
    context: EnvContext,
  ) => Promise<EnvResult<void, EnvFileError>>;
  remove: (
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: EnvContext,
  ) => Promise<EnvResult<void, EnvFileError>>;
}

function noop(): void {
  // No-op telemetry span used when callers omit an EnvContext.
}

const NOOP_TELEMETRY_SPAN: EnvContext["telemetry"] = {
  startSpan(_options, callback) {
    return Promise.resolve(callback(NOOP_TELEMETRY_SPAN));
  },
  addLink: noop,
  addEvent: noop,
  setAttributes: noop,
  setStatus: noop,
};

export function createDefaultEnvContext(abortSignal?: AbortSignal): EnvContext {
  return {
    abortSignal,
    telemetry: NOOP_TELEMETRY_SPAN,
    value() {
      return;
    },
    toString() {
      return "[Context BACKGROUND_CONTEXT]";
    },
  };
}

export function createCleanupContext(context: EnvContext): EnvContext {
  return {
    abortSignal: undefined,
    telemetry: context.telemetry,
    value: context.value.bind(context),
    toString: () => context.toString(),
  };
}

export function createAbortError(signal: AbortSignal, fallbackMessage: string): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(fallbackMessage);
}

/** Stop waiting without cancelling work still owned by another caller. */
export function waitForPromiseOrAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  message: string,
): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal, message));
  }
  const aborted = Promise.withResolvers<never>();
  const onAbort = (): void => {
    aborted.reject(createAbortError(signal, message));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return Promise.race([promise, aborted.promise]).finally(() =>
    signal.removeEventListener("abort", onAbort),
  );
}

export function throwIfEnvAborted(
  signal: AbortSignal | undefined,
  fallbackMessage = "Operation aborted before file content was committed",
): void {
  if (signal?.aborted === true) {
    throw createAbortError(signal, fallbackMessage);
  }
}

export function isAbortFileError(error: unknown): error is Error {
  return error instanceof Error && "code" in error && error.code === "aborted";
}
