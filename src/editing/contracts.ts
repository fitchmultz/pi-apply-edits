import type { ReadonlyPatchUpdate } from "../patch/source.ts";

export class PublicationError extends Error {
  readonly modifiedFiles: string[];
  readonly uncertainFiles: string[];

  constructor(
    message: string,
    modifiedFiles: readonly string[] = [],
    uncertainFiles: readonly string[] = [],
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "PublicationError";
    this.modifiedFiles = [...modifiedFiles];
    this.uncertainFiles = [...uncertainFiles];
  }
}

function aggregateLabel(error: AggregateError): string {
  if (error.message.length > 0) {
    return error.message;
  }
  return error.name.length > 0 ? error.name : "AggregateError";
}

function formatAggregateError(error: AggregateError, seen: Set<unknown>): string {
  const label = aggregateLabel(error);
  if (seen.has(error)) {
    return label;
  }
  seen.add(error);
  const errors: unknown = error.errors;
  const nested = Array.isArray(errors)
    ? errors
        .map((item: unknown) => formatErrorMessage(item, seen))
        .filter((message) => message.length > 0)
    : [];
  return nested.length > 0 ? `${label}: ${nested.join("; ")}` : error.message;
}

function formatErrorMessage(error: unknown, seen: Set<unknown>): string {
  if (error instanceof AggregateError) {
    return formatAggregateError(error, seen);
  }
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  if (
    typeof error === "number" ||
    typeof error === "boolean" ||
    typeof error === "bigint" ||
    error === null ||
    error === undefined
  ) {
    return String(error);
  }
  if (typeof error === "symbol" || typeof error === "function") {
    return error.toString();
  }
  try {
    const serialized: unknown = JSON.stringify(error);
    if (typeof serialized === "string") {
      return serialized;
    }
  } catch {
    // Fall through for circular or BigInt-bearing objects.
  }
  return Object.prototype.toString.call(error);
}

export function errorMessage(error: unknown): string {
  return formatErrorMessage(error, new Set());
}

export const EDITING_TOOL_NAMES = ["apply_patch", "replace_text", "write_files"] as const;
export type InsertPosition = "before" | "after";
export type MatchStrategy =
  | "exact"
  | "normalized"
  | "indent-normalized"
  | "whitespace"
  | "typography";
export const MAX_EDITS_PER_FILE = 100;
export const MAX_BATCH_FILES = 64;
export const MAX_EDIT_EXPANSION_CHARS = 8 * 1024 * 1024;
export const MAX_REPLACEMENTS = 10_000;
/** Shared cap on distinct failures collected in one batch, multi-edit, or multi-chunk error. */
export const MAX_REPORTED_FAILURES = 4;
/** Shared corrected-matching ceilings; exact matching has no size ceiling. */
export const FUZZY_PATTERN_BYTES = 64 * 1024;
export const FUZZY_PATTERN_LINES = 200;
export const FUZZY_CONTENT_CHARS = 1_000_000;
export const FUZZY_CONTENT_LINES = 50_000;

export interface TargetedEdit {
  oldText: string;
  newText: string;
  /** Replace through the inclusive end anchor. */
  endText?: string | undefined;
  all?: boolean | undefined;
  /** Keep the matched anchor; insert with no implicit separator. */
  insert?: InsertPosition | undefined;
}
export interface AppliedEditDetail {
  index: number;
  strategy: MatchStrategy;
  replacements: number;
  lines: number[];
  linesTruncated?: boolean | undefined;
}
export interface ApplyEditsDetails {
  preview?: true | undefined;
  path: string;
  operation: "edit" | "rewrite" | "create" | "patch" | "delete" | "move" | "no_change";
  editsRequested: number;
  editsApplied: number;
  matches: AppliedEditDetail[];
  bytesBefore?: number;
  bytesAfter?: number;
  addedLines?: number | undefined;
  deletedLines?: number | undefined;
  diff: string;
  diffTruncated: boolean;
  warnings: string[];
}
export type FileStatus = "applied" | "unchanged" | "failed" | "unattempted" | "uncertain";
export interface FileReceipt extends ApplyEditsDetails {
  status: FileStatus;
  moveTo?: string | undefined;
}

export interface DiffTotals {
  readonly added: number;
  readonly deleted: number;
  readonly label: string;
}

/** An omitted diff has unknown counts, not zero changed lines. */
export function diffTotals(
  files: readonly Pick<Readonly<FileReceipt>, "addedLines" | "deletedLines">[],
): DiffTotals | undefined {
  let added = 0;
  let deleted = 0;
  for (const file of files) {
    if (file.addedLines === undefined || file.deletedLines === undefined) {
      return;
    }
    added += file.addedLines;
    deleted += file.deletedLines;
  }
  return added + deleted > 0 ? { added, deleted, label: `(+${added}/-${deleted})` } : undefined;
}

export interface ApplyEditsBatchDetails {
  preview?: true | undefined;
  modifiedFiles: string[];
  files: FileReceipt[];
  error?: string | undefined;
}
export interface EditingExecution {
  summary: string;
  details: ApplyEditsBatchDetails;
}

/** Read contracts used inside the editing pipeline and SDK rendering boundaries. */
export type ReadonlyAppliedEditDetail = Readonly<Omit<AppliedEditDetail, "lines">> & {
  readonly lines: readonly number[];
};
export type ReadonlyApplyEditsDetails = Readonly<
  Omit<ApplyEditsDetails, "matches" | "warnings">
> & {
  readonly matches: readonly ReadonlyAppliedEditDetail[];
  readonly warnings: readonly string[];
};
export type ReadonlyFileReceipt = ReadonlyApplyEditsDetails &
  Readonly<Pick<FileReceipt, "status" | "moveTo">>;
export type ReadonlyApplyEditsBatchDetails = Readonly<
  Omit<ApplyEditsBatchDetails, "modifiedFiles" | "files">
> & {
  readonly modifiedFiles: readonly string[];
  readonly files: readonly ReadonlyFileReceipt[];
};
export type ReadonlyEditingExecution = Readonly<Omit<EditingExecution, "details">> & {
  readonly details: ReadonlyApplyEditsBatchDetails;
};
export interface ReplaceTextRequest {
  files: Array<{ path: string; edits: TargetedEdit[] }>;
  preview?: boolean | undefined;
}
export interface WriteFilesRequest {
  files: Array<{
    path: string;
    content: string;
    mode: "create" | "replace";
    preserveFormatting?: boolean | undefined;
  }>;
  preview?: boolean | undefined;
}
/** Read views of caller-owned inputs; the editing pipeline only reads them. */
export type ReadonlyTargetedEdit = Readonly<TargetedEdit>;
type ReadonlyReplaceTextFile = Readonly<Omit<ReplaceTextRequest["files"][number], "edits">> & {
  readonly edits: readonly ReadonlyTargetedEdit[];
};
export type ReadonlyReplaceTextRequest = Readonly<Omit<ReplaceTextRequest, "files">> & {
  readonly files: readonly ReadonlyReplaceTextFile[];
};
export type ReadonlyWriteFilesRequest = Readonly<Omit<WriteFilesRequest, "files">> & {
  readonly files: readonly Readonly<WriteFilesRequest["files"][number]>[];
};
export type MutationInput =
  | {
      readonly kind: "edit";
      readonly path: string;
      readonly edits: readonly ReadonlyTargetedEdit[];
    }
  | {
      readonly kind: "write";
      readonly path: string;
      readonly content: string;
      readonly mode: "create" | "replace";
      readonly preserveFormatting?: boolean | undefined;
    }
  | {
      readonly kind: "patch";
      readonly path: string;
      readonly patch: ReadonlyPatchUpdate;
    }
  | {
      readonly kind: "delete";
      readonly path: string;
    };
export interface UnreachedFile {
  readonly path: string;
  readonly operation: ApplyEditsDetails["operation"];
  readonly moveTo?: string | undefined;
  readonly editsRequested: number;
}
export interface TextEditResult {
  text: string;
  matches: AppliedEditDetail[];
}
export interface Replacement {
  readonly start: number;
  readonly end: number;
  readonly matchStart: number;
  readonly matchEnd: number;
  readonly text: string;
  readonly line: number;
}
export interface MatchResult {
  readonly strategy: MatchStrategy;
  readonly replacements: readonly Replacement[];
}
export interface EditSearch {
  readonly oldText: string;
  readonly newText: string;
  readonly insert?: InsertPosition | undefined;
  readonly applyAll: boolean;
  readonly maxResultLength: number;
  readonly field?: "oldText" | "endText" | undefined;
  readonly partialFirstLine?: boolean;
}
export interface ExecutionOptions {
  readonly cwd: string;
  readonly preview: boolean;
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((summary: string) => void) | undefined;
  /** Recovery advice when two entries name one file; defaults to combining entries. */
  readonly duplicateTargetHint?: string | undefined;
}
/** Lock plans cover the same paths regardless of input order and aliases. */
export function sameKeySet(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && a.isSubsetOf(b);
}
export function required<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("Internal editing invariant");
  }
  return value;
}
export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
