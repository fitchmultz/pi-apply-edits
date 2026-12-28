import { inspect } from "node:util";
import { PublicationError } from "../editing/contracts.ts";

export { PublicationError };

export class PartialCreatePublishError extends PublicationError {
  readonly publishedFiles: number;

  constructor(
    message: string,
    publishedFiles: number,
    modifiedFiles: readonly string[] = [],
    uncertainFiles: readonly string[] = [],
  ) {
    super(message, modifiedFiles, uncertainFiles);
    this.name = "PartialCreatePublishError";
    this.publishedFiles = publishedFiles;
  }
}

export class AtomicMoveUncertainError extends Error {}

/** A private path no longer names the file this operation created; cleanup must preserve it. */
export class PrivateEntryChangedError extends Error {}

export function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function isMissingPathError(
  error: unknown,
): error is { readonly code: "ENOENT" | "ENOTDIR" } {
  return isCode(error, "ENOENT") || isCode(error, "ENOTDIR");
}

/** Link and rename refusals that a filesystem or platform reports for an unsupported operation. */
export function fallbackAllowed(error: unknown): boolean {
  return (
    isCode(error, "EACCES") ||
    isCode(error, "EPERM") ||
    isCode(error, "EISDIR") ||
    isCode(error, "ENOTSUP") ||
    isCode(error, "EOPNOTSUPP") ||
    isCode(error, "ENOSYS")
  );
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return inspect(error);
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    throw new Error("Operation aborted before file content was committed");
  }
}
