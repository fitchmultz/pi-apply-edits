import { readPatch } from "../patch/parser.ts";
import {
  MAX_BATCH_FILES,
  MAX_EDITS_PER_FILE,
  errorMessage,
  isRecord,
  type ApplyEditsDetails,
  type FileStatus,
  type MatchStrategy,
  type ReadonlyAppliedEditDetail,
  type ReadonlyApplyEditsBatchDetails,
  type ReadonlyEditingExecution,
  type ReadonlyFileReceipt,
  type ReplaceTextRequest,
  type WriteFilesRequest,
} from "./contracts.ts";
import { utf8ByteLength } from "./text.ts";

const DEFAULT_MAX_PREVIEW_LINES = 2000;
const DEFAULT_MAX_PREVIEW_BYTES = 50 * 1024;
const SUBJECT_JSON_LIMIT = 1024;
const SUBJECT_PATH_TAIL_CHARS = 128;
const PREVIEW_TRUNCATION_FOOTER =
  "\n[Preview truncated. Inspect per-file generated diffs in direct details or nested receipts; diffTruncated marks omitted diffs.]";

const pathJsonSchema = {
  type: "string",
  minLength: 1,
  description: "Relative to cwd, absolute, or ~/.",
} as const;

const previewJsonSchema = {
  type: "boolean",
  description: "Read-only; no staging or probes.",
} as const;

export const patchSchema = {
  type: "object",
  required: ["input"],
  properties: {
    input: {
      type: "string",
      description:
        "Wrap even moves/deletes in one *** Begin Patch … *** End Patch. *** Add File: (+ every line incl blanks, no @@), *** Delete File:, *** Update File: [then *** Move to:]. Source order; @@ or @@ <literal line>, no numbers; space/-/+ context/remove/add; *** End of File pins EOF.",
    },
    preview: previewJsonSchema,
  },
  additionalProperties: false,
} as const;

export const replaceTextSchema = {
  type: "object",
  required: ["files"],
  properties: {
    files: {
      type: "array",
      items: {
        type: "object",
        required: ["path", "edits"],
        properties: {
          path: pathJsonSchema,
          edits: {
            type: "array",
            items: {
              type: "object",
              required: ["oldText", "newText"],
              properties: {
                oldText: {
                  type: "string",
                  minLength: 1,
                  description: "Literal, anchor or range start.",
                },
                newText: {
                  type: "string",
                  description: "Include separators; empty deletes.",
                },
                endText: {
                  type: "string",
                  minLength: 1,
                  description: "Unique inclusive end after oldText, not just `}` (no all/insert).",
                },
                all: {
                  type: "boolean",
                  description: "All non-overlapping matches.",
                },
                insert: {
                  type: "string",
                  enum: ["before", "after"],
                  description: "Keep oldText; no added separator.",
                },
              },
              additionalProperties: false,
            },
            minItems: 1,
            maxItems: MAX_EDITS_PER_FILE,
            description: "Group all edits per path; each sees prior edits.",
          },
        },
        additionalProperties: false,
      },
      minItems: 1,
      maxItems: MAX_BATCH_FILES,
    },
    preview: previewJsonSchema,
  },
  additionalProperties: false,
} as const;

export const writeFilesSchema = {
  type: "object",
  required: ["files"],
  properties: {
    files: {
      type: "array",
      items: {
        type: "object",
        required: ["path", "content", "mode"],
        properties: {
          path: pathJsonSchema,
          content: {
            type: "string",
          },
          mode: {
            type: "string",
            enum: ["create", "replace"],
            description: "create: absent path; replace: existing file.",
          },
          preserveFormatting: {
            type: "boolean",
            description:
              "Keep BOM and dominant line ending on replace (default true); create is exact.",
          },
        },
        additionalProperties: false,
      },
      minItems: 1,
      maxItems: MAX_BATCH_FILES,
    },
    preview: previewJsonSchema,
  },
  additionalProperties: false,
} as const;

const matchJsonSchema = {
  type: "object",
  required: ["index", "strategy", "replacements", "lines"],
  properties: {
    index: { type: "number" },
    strategy: {
      type: "string",
      enum: ["exact", "normalized", "indent-normalized", "whitespace", "typography"],
    },
    replacements: { type: "number" },
    lines: {
      type: "array",
      items: { type: "number" },
    },
    linesTruncated: { type: "boolean" },
  },
} as const;

const fileReceiptJsonSchema = {
  type: "object",
  required: [
    "path",
    "operation",
    "status",
    "editsRequested",
    "editsApplied",
    "matches",
    "diff",
    "diffTruncated",
    "warnings",
  ],
  properties: {
    path: { type: "string" },
    operation: {
      type: "string",
      enum: ["edit", "rewrite", "create", "patch", "delete", "move", "no_change"],
    },
    status: {
      type: "string",
      enum: ["applied", "unchanged", "failed", "unattempted", "uncertain"],
      description: "Per-file outcome. Preview changes remain unattempted, never applied.",
    },
    preview: {
      type: "boolean",
      const: true,
    },
    moveTo: { type: "string" },
    editsRequested: { type: "number" },
    editsApplied: { type: "number" },
    matches: {
      type: "array",
      items: matchJsonSchema,
    },
    bytesBefore: { type: "number" },
    bytesAfter: { type: "number" },
    addedLines: { type: "number" },
    deletedLines: { type: "number" },
    diff: { type: "string" },
    diffTruncated: { type: "boolean" },
    warnings: {
      type: "array",
      items: { type: "string" },
    },
  },
} as const;

export const receiptSchema = {
  type: "object",
  required: ["summary", "modifiedFiles", "files"],
  properties: {
    summary: {
      type: "string",
      description:
        "Compact outcome. For compact output, emit this and the publication facts you need; files hold complete generated diffs. Detailed failure guidance is in error.",
    },
    modifiedFiles: {
      type: "array",
      items: { type: "string" },
      description:
        "Verified committed absolute paths, including partial-error commits and both paths of completed moves. Excludes preview, unchanged, and uncertain paths.",
    },
    files: {
      type: "array",
      items: fileReceiptJsonSchema,
    },
    preview: {
      type: "boolean",
      const: true,
    },
    error: { type: "string" },
    previewDiff: { type: "string" },
    previewDiffTruncated: {
      type: "boolean",
      const: true,
    },
  },
} as const;

export interface PatchParameters {
  input: string;
  preview?: boolean;
}

export type {
  ReplaceTextRequest as ReplaceTextParameters,
  WriteFilesRequest as WriteFilesParameters,
  TargetedEdit as ReplaceTextEditParameter,
} from "./contracts.ts";
export type ReplaceTextFileParameter = ReplaceTextRequest["files"][number];
export type WriteFileParameter = WriteFilesRequest["files"][number];

export type StructuredMatch = {
  index: number;
  strategy: MatchStrategy;
  replacements: number;
  lines: number[];
  linesTruncated?: boolean;
};

export type StructuredFileReceipt = {
  path: string;
  operation: ApplyEditsDetails["operation"];
  status: FileStatus;
  preview?: true;
  moveTo?: string;
  editsRequested: number;
  editsApplied: number;
  matches: StructuredMatch[];
  bytesBefore?: number;
  bytesAfter?: number;
  addedLines?: number;
  deletedLines?: number;
  diff: string;
  diffTruncated: boolean;
  warnings: string[];
};

export type StructuredBatchDetails = {
  preview?: true;
  modifiedFiles: string[];
  files: StructuredFileReceipt[];
  error?: string;
};

export type StructuredReceipt = StructuredBatchDetails & {
  summary: string;
  previewDiff?: string;
  previewDiffTruncated?: true;
};

export type EditingSubject = {
  count?: number;
  preview?: true;
  paths?: string[];
  pathTail?: string;
};

export interface EditingDiagnostic {
  severity: "warn" | "error";
  message: string;
  code?: string;
}

export interface PreviewTruncationResult {
  readonly content: string;
  readonly truncated: boolean;
}

export interface FormatEditingReceiptOptions {
  readonly truncatePreview?: ((text: string) => PreviewTruncationResult) | undefined;
  readonly maxPreviewBytes?: number | undefined;
}

export interface FormattedEditingReceipt {
  readonly text: string;
  readonly previewDiff?: string;
  readonly previewDiffTruncated?: true;
  readonly details: StructuredBatchDetails;
  readonly structuredReceipt: StructuredReceipt;
  readonly diagnostics: EditingDiagnostic[];
  readonly isError: boolean;
}

export type PreparedPatchArguments = Record<string, unknown> & {
  input: string;
  preview?: boolean | null | undefined;
};

export type PreparedStructuredArguments<Files extends readonly unknown[] = readonly unknown[]> =
  Record<string, unknown> & {
    files: Files;
    preview?: boolean | null | undefined;
  };

function normalizePreview(value: unknown): unknown {
  const key = typeof value === "string" ? value.toLowerCase() : value;
  if (key === "true" || key === "1" || key === 1) {
    return true;
  }
  if (key === "false" || key === "0" || key === 0) {
    return false;
  }
  return value;
}

export function previewRequested(value: unknown): boolean {
  return normalizePreview(value) === true;
}

export function preparePreview(
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> & { preview?: boolean | null } {
  const { preview, ...fields } = args;
  if (preview === undefined) {
    return fields;
  }
  const normalized = normalizePreview(preview);
  if (normalized !== null && typeof normalized !== "boolean") {
    throw new Error("preview must be a boolean");
  }
  return { ...fields, preview: normalized };
}

export function normalizeStructuredArray(
  value: unknown,
  isItem: (value: unknown) => boolean,
): unknown[] | undefined {
  let resolved = value;
  if (typeof resolved === "string") {
    try {
      resolved = JSON.parse(resolved);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      return;
    }
  }
  if (Array.isArray(resolved)) {
    return Array.from<unknown>(resolved);
  }
  return isItem(resolved) ? [resolved] : undefined;
}

/** Nested calls can mirror the freeform patch tool. Keep all other fields for host validation. */
export function normalizePatchArguments(raw: unknown): unknown {
  if (typeof raw === "string") {
    return { input: raw };
  }
  if (!isRecord(raw) || !Object.hasOwn(raw, "patch")) {
    return raw;
  }
  if (Object.hasOwn(raw, "input")) {
    throw new Error("Send only input, not both input and patch");
  }
  const { patch, ...args } = raw;
  return { ...args, input: patch };
}

export function preparePatchArguments(raw: unknown): PreparedPatchArguments {
  const args = normalizePatchArguments(raw);
  if (!isRecord(args) || typeof args["input"] !== "string") {
    throw new Error("input must be a patch string");
  }
  return { ...preparePreview(args), input: args["input"] };
}

function prepareStructuredInput(raw: unknown): PreparedStructuredArguments {
  if (!isRecord(raw)) {
    throw new Error("files must be an array");
  }
  const files = normalizeStructuredArray(raw["files"], isRecord);
  if (files === undefined) {
    throw new Error("files must be an array");
  }
  return { ...preparePreview(raw), files };
}

function prepareFilePath(
  file: unknown,
): Readonly<Record<string, unknown>> & { readonly path: string } {
  if (!isRecord(file) || typeof file["path"] !== "string") {
    throw new Error("Each file needs a string path");
  }
  return { ...file, path: file["path"] };
}

function optionalString(value: Readonly<Record<string, unknown>>, key: string): void {
  if (value[key] !== null && value[key] !== undefined && typeof value[key] !== "string") {
    throw new Error(`${key} must be a string`);
  }
}

function prepareEdit(edit: unknown): Record<string, unknown> & {
  oldText: string;
  newText: string;
} {
  if (
    !isRecord(edit) ||
    typeof edit["oldText"] !== "string" ||
    typeof edit["newText"] !== "string"
  ) {
    throw new Error("Each edit needs string oldText and newText fields");
  }
  optionalString(edit, "endText");
  optionalString(edit, "insert");
  return { ...edit, oldText: edit["oldText"], newText: edit["newText"] };
}

function prepareReplaceFile(raw: unknown) {
  const file = prepareFilePath(raw);
  const edits = normalizeStructuredArray(file["edits"], isRecord);
  if (edits === undefined) {
    throw new Error("edits must be an array");
  }
  return {
    ...file,
    edits: edits.map((edit: unknown, index: number) => {
      try {
        return prepareEdit(edit);
      } catch (error) {
        throw new Error(`edits[${index}]: ${errorMessage(error)}`, { cause: error });
      }
    }),
  };
}

function prepareWriteFile(raw: unknown): Record<string, unknown> & {
  path: string;
  content: string;
  mode: "create" | "replace";
} {
  const file = prepareFilePath(raw);
  if (typeof file["content"] !== "string") {
    throw new Error("content must be a string");
  }
  if (file["mode"] !== "create" && file["mode"] !== "replace") {
    throw new Error('mode must be "create" or "replace"');
  }
  return { ...file, content: file["content"], mode: file["mode"] };
}

function prepareStructuredFiles<File>(
  raw: unknown,
  prepareFile: (file: unknown) => File,
): PreparedStructuredArguments<File[]> {
  const input = prepareStructuredInput(raw);
  return {
    ...input,
    files: input.files.map((file: unknown, index: number) => {
      try {
        return prepareFile(file);
      } catch (error) {
        throw new Error(`files[${index}]: ${errorMessage(error)}`, { cause: error });
      }
    }),
  };
}

export function prepareReplaceTextArguments(
  raw: unknown,
): PreparedStructuredArguments<ReturnType<typeof prepareReplaceFile>[]> {
  return prepareStructuredFiles(raw, prepareReplaceFile);
}

export function prepareWriteFilesArguments(
  raw: unknown,
): PreparedStructuredArguments<ReturnType<typeof prepareWriteFile>[]> {
  return prepareStructuredFiles(raw, prepareWriteFile);
}

export function editingGuideline(writers: readonly string[], model: string, grep: boolean): string {
  const replace = writers.includes("replace_text");
  const patch = writers.includes("apply_patch");
  const gemini = replace && /(?:^|\/)gemini(?:(?:-live)?-4(?:$|[.-])|-helium$)/i.test(model);
  const choices: string[] = [];
  if (patch) {
    choices.push(
      gemini
        ? "apply_patch for moves/deletes"
        : "apply_patch for focused edits and moves (keep a move and its edits in one section)",
    );
  }
  if (gemini) {
    choices.unshift("replace_text for targeted edits");
  } else if (replace) {
    choices.push("replace_text for repeats or ranges");
  }
  if (writers.includes("write_files")) {
    choices.push("write_files for whole files");
  }
  if (choices.length === 0) {
    return "";
  }
  const locate = grep ? "Locate edits with grep context before full reads. " : "";
  const lead = gemini
    ? `${locate}When sites are specified, leave related code alone even for consistency. Include distinctive text for repeats. Prefer`
    : "Use";
  const guideline = `${lead} ${choices.join(", ")}. Preview only when needed.`;
  return patch
    ? `${guideline} Raw patch text always applies immediately without preview.`
    : guideline;
}

function extractSubjectTarget(
  toolName: "apply_patch" | "replace_text" | "write_files",
  args: unknown,
):
  | { readonly paths: readonly string[]; readonly preview: boolean; readonly count: number }
  | undefined {
  if (toolName === "apply_patch") {
    const normalized = normalizePatchArguments(args);
    if (!isRecord(normalized) || typeof normalized["input"] !== "string") {
      return undefined;
    }
    const { operations, paths } = readPatch(normalized["input"]);
    return {
      count: operations.length,
      paths: paths.map((span) => span.path),
      preview: previewRequested(normalized["preview"]),
    };
  }
  if (!isRecord(args)) {
    return undefined;
  }
  const files = normalizeStructuredArray(args["files"], isRecord);
  if (files === undefined) {
    return undefined;
  }
  const paths: string[] = [];
  for (const file of files) {
    if (!isRecord(file) || typeof file["path"] !== "string") {
      return undefined;
    }
    paths.push(file["path"]);
  }
  return { paths, count: paths.length, preview: previewRequested(args["preview"]) };
}

function boundedPathTail(base: EditingSubject, firstPath: string): EditingSubject {
  let start = Math.max(0, firstPath.length - SUBJECT_PATH_TAIL_CHARS);
  if (start > 0) {
    const code = firstPath.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start++;
    }
  }
  let tail = firstPath.slice(start);
  while (
    tail.length > 0 &&
    JSON.stringify({ ...base, pathTail: tail }).length > SUBJECT_JSON_LIMIT
  ) {
    const nextCode = tail.charCodeAt(1);
    const step = tail.length > 1 && nextCode >= 0xdc00 && nextCode <= 0xdfff ? 2 : 1;
    tail = tail.slice(step);
  }
  return { ...base, pathTail: tail };
}

export function buildEditingSubject(
  toolName: "apply_patch" | "replace_text" | "write_files",
  args: unknown,
): EditingSubject {
  try {
    const target = extractSubjectTarget(toolName, args);
    if (target === undefined) {
      return {};
    }
    const { count } = target;
    const base: EditingSubject = target.preview ? { count, preview: true } : { count };
    const paths: string[] = [];
    for (const path of target.paths) {
      const candidate: EditingSubject = { ...base, paths: [...paths, path] };
      if (JSON.stringify(candidate).length > SUBJECT_JSON_LIMIT) {
        break;
      }
      paths.push(path);
    }
    if (paths.length === 0 && count > 0) {
      const firstPath = target.paths[0];
      if (firstPath !== undefined) {
        return boundedPathTail(base, firstPath);
      }
    }
    return { ...base, paths };
  } catch {
    return {};
  }
}

function splitLinesForCounting(content: string): string[] {
  if (content.length === 0) {
    return [];
  }
  const lines = content.split("\n");
  if (content.endsWith("\n")) {
    lines.pop();
  }
  return lines;
}

function truncatePreviewHead(
  content: string,
  maxLines = DEFAULT_MAX_PREVIEW_LINES,
  maxBytes = DEFAULT_MAX_PREVIEW_BYTES,
): PreviewTruncationResult {
  const totalBytes = utf8ByteLength(content);
  const lines = splitLinesForCounting(content);
  if (lines.length <= maxLines && totalBytes <= maxBytes) {
    return { content, truncated: false };
  }
  const firstLineBytes = utf8ByteLength(lines[0] ?? "");
  if (firstLineBytes > maxBytes) {
    return { content: "", truncated: true };
  }
  const outputLines: string[] = [];
  let outputBytes = 0;
  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const line = lines[i] ?? "";
    const lineBytes = utf8ByteLength(line) + (i > 0 ? 1 : 0);
    if (outputBytes + lineBytes > maxBytes) {
      break;
    }
    outputLines.push(line);
    outputBytes += lineBytes;
  }
  return { content: outputLines.join("\n"), truncated: true };
}

/** UTF-8 needs at least one byte per UTF-16 unit. Keep one extra so truncation detects overflow. */
function previewPrefix(
  files: readonly ReadonlyFileReceipt[],
  maxBytes: number,
): { readonly text: string; readonly clipped: boolean } {
  let remaining = maxBytes + 1;
  const parts: string[] = [];
  for (const file of files) {
    if (file.diff.length === 0) {
      continue;
    }
    for (const part of [parts.length === 0 ? "" : "\n", file.path, "\n", file.diff]) {
      if (part.length < remaining) {
        parts.push(part);
        remaining -= part.length;
        continue;
      }
      let end = remaining;
      if (end > 0 && end < part.length) {
        const high = part.charCodeAt(end - 1);
        const low = part.charCodeAt(end);
        if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
          end--;
        }
      }
      parts.push(part.slice(0, end));
      return { text: parts.join(""), clipped: true };
    }
  }
  return { text: parts.join(""), clipped: false };
}

function formatPreviewDiff(
  result: ReadonlyEditingExecution,
  options: FormatEditingReceiptOptions | undefined,
): { readonly text: string; readonly truncated: boolean } | undefined {
  if (result.details.preview !== true) {
    return undefined;
  }
  const maxBytes = Math.max(0, options?.maxPreviewBytes ?? DEFAULT_MAX_PREVIEW_BYTES);
  const hasTruncatedFile = result.details.files.some((file) => file.diffTruncated);
  const prefix = previewPrefix(result.details.files, maxBytes);
  if (prefix.text.length === 0) {
    if (prefix.clipped || hasTruncatedFile) {
      return { text: PREVIEW_TRUNCATION_FOOTER.trimStart(), truncated: true };
    }
    return undefined;
  }
  let preview: PreviewTruncationResult;
  if (options?.truncatePreview === undefined) {
    preview = truncatePreviewHead(prefix.text, DEFAULT_MAX_PREVIEW_LINES, maxBytes);
  } else {
    const custom = options.truncatePreview(prefix.text);
    const bounded = truncatePreviewHead(custom.content, DEFAULT_MAX_PREVIEW_LINES, maxBytes);
    preview = { content: bounded.content, truncated: custom.truncated || bounded.truncated };
  }
  const contentTruncated = preview.truncated || prefix.clipped;
  return {
    text: preview.content + (contentTruncated ? PREVIEW_TRUNCATION_FOOTER : ""),
    truncated: contentTruncated || hasTruncatedFile,
  };
}

function strictMatch(match: ReadonlyAppliedEditDetail): StructuredMatch {
  return {
    index: match.index,
    strategy: match.strategy,
    replacements: match.replacements,
    lines: [...match.lines],
    ...(match.linesTruncated === undefined ? {} : { linesTruncated: match.linesTruncated }),
  };
}

function strictFileReceipt(file: ReadonlyFileReceipt): StructuredFileReceipt {
  return {
    path: file.path,
    operation: file.operation,
    status: file.status,
    editsRequested: file.editsRequested,
    editsApplied: file.editsApplied,
    matches: file.matches.map(strictMatch),
    diff: file.diff,
    diffTruncated: file.diffTruncated,
    warnings: [...file.warnings],
    ...(file.preview === true ? { preview: true } : {}),
    ...(file.moveTo === undefined ? {} : { moveTo: file.moveTo }),
    ...(file.bytesBefore === undefined ? {} : { bytesBefore: file.bytesBefore }),
    ...(file.bytesAfter === undefined ? {} : { bytesAfter: file.bytesAfter }),
    ...(file.addedLines === undefined ? {} : { addedLines: file.addedLines }),
    ...(file.deletedLines === undefined ? {} : { deletedLines: file.deletedLines }),
  };
}

function strictBatchDetails(details: ReadonlyApplyEditsBatchDetails): StructuredBatchDetails {
  return {
    modifiedFiles: [...details.modifiedFiles],
    files: details.files.map(strictFileReceipt),
    ...(details.preview === true ? { preview: true } : {}),
    ...(details.error === undefined ? {} : { error: details.error }),
  };
}

function nestedErrorSummary(details: ReadonlyApplyEditsBatchDetails): string {
  const verified = details.modifiedFiles.length;
  const applied = details.files.filter((file) => file.status === "applied").length;
  const attention = details.files.flatMap((file, index) =>
    file.status === "applied" || file.status === "unchanged"
      ? []
      : [`files[${index}] ${file.status}`],
  );
  const status = attention.length > 0 ? ` ${attention.join("; ")}.` : "";
  if (details.preview === true && verified === 0 && applied === 0) {
    return `Preview failed.${status} No files written. Inspect error before retrying.`;
  }
  const outcome = verified > 0 || applied > 0 ? "Editing partially failed" : "Editing failed";
  return `${outcome} (${verified} verified committed path${verified === 1 ? "" : "s"}).${status} Inspect error before retrying.`;
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r\n|\n|\r/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return undefined;
}

function collectDiagnostics(
  details: ReadonlyApplyEditsBatchDetails,
  isError: boolean,
): EditingDiagnostic[] {
  const diagnostics: EditingDiagnostic[] = [];
  for (const file of details.files) {
    for (const warning of file.warnings) {
      diagnostics.push({ severity: "warn", message: warning, code: "edit_warning" });
    }
    if (file.diffTruncated) {
      diagnostics.push({
        severity: "warn",
        message: `Diff omitted for ${file.path}: input size or diff work exceeded the bounded budget.`,
        code: "diff_truncated",
      });
    }
  }
  if (isError) {
    const summary =
      details.error === undefined
        ? nestedErrorSummary(details)
        : (firstNonEmptyLine(details.error) ?? nestedErrorSummary(details));
    diagnostics.push({ severity: "error", message: summary, code: "edit_error" });
  }
  return diagnostics;
}

export function formatEditingReceipt(
  result: ReadonlyEditingExecution,
  options?: FormatEditingReceiptOptions,
): FormattedEditingReceipt {
  const preview = formatPreviewDiff(result, options);
  const details = strictBatchDetails(result.details);
  const isError = result.details.error !== undefined;
  const structuredReceipt: StructuredReceipt = {
    summary: isError ? nestedErrorSummary(result.details) : result.summary,
    modifiedFiles: [...result.details.modifiedFiles],
    files: result.details.files.map(strictFileReceipt),
    ...(result.details.preview === true ? { preview: true } : {}),
    ...(result.details.error === undefined ? {} : { error: result.details.error }),
    ...(preview === undefined ? {} : { previewDiff: preview.text }),
    ...(preview?.truncated === true ? { previewDiffTruncated: true } : {}),
  };
  return {
    text: result.summary,
    ...(preview === undefined ? {} : { previewDiff: preview.text }),
    ...(preview?.truncated === true ? { previewDiffTruncated: true } : {}),
    details,
    structuredReceipt,
    diagnostics: collectDiagnostics(result.details, isError),
    isError,
  };
}
