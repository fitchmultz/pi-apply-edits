import type { ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import { type FileStatus, isRecord } from "../src/editing/contracts.ts";
import {
  normalizePatchArguments,
  normalizeStructuredArray,
  previewRequested,
} from "../src/editing/schemas.ts";
import { isWindowsPathStyle, readPatch } from "../src/patch/parser.ts";
import type { ReadonlyPatchChunk } from "../src/patch/source.ts";
import type { ApplyEditsTool } from "./contract.ts";
import { hasTrailingNewline, textLines } from "./diff-parser.ts";

const FILE_STATUSES = new Set<string>([
  "applied",
  "unchanged",
  "failed",
  "unattempted",
  "uncertain",
]);

export interface ParsedFileReceipt {
  readonly path: string;
  readonly operation: string | undefined;
  readonly status: FileStatus | undefined;
  readonly preview: boolean;
  readonly moveTo: string | undefined;
  readonly addedLines: number | undefined;
  readonly deletedLines: number | undefined;
  readonly diff: string;
  readonly diffTruncated: boolean;
  readonly warnings: readonly string[];
  readonly content: string | undefined;
  readonly requested: boolean;
}

export interface ParsedBatchDetails {
  readonly preview: boolean;
  readonly modifiedFiles: readonly string[];
  readonly files: readonly ParsedFileReceipt[];
  readonly fileCount: number;
  readonly error: string | undefined;
}

type RequestedOperation = "edit" | "rewrite" | "create" | "patch" | "delete" | "move";

export interface RequestedFile {
  readonly path: string;
  readonly operation: RequestedOperation;
  readonly moveTo: string | undefined;
  readonly diff: string;
  readonly content: string | undefined;
}

export interface RequestedBatch {
  readonly preview: boolean;
  readonly files: readonly RequestedFile[];
  readonly fileCount: number;
}

export type FileDisplayPaths = { readonly path: string; readonly moveTo: string | undefined };

function isFileStatus(value: unknown): value is FileStatus {
  return typeof value === "string" && FILE_STATUSES.has(value);
}

export function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) {
      result.push(item);
    }
  }
  return result;
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseFileReceipt(raw: unknown): ParsedFileReceipt | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const path = nonEmptyString(raw["path"]);
  const status = raw["status"];
  if (path === undefined || !isFileStatus(status)) {
    return undefined;
  }
  const diffTruncated = raw["diffTruncated"] === true;
  const rawDiff = raw["diff"];
  const diff = diffTruncated || typeof rawDiff !== "string" ? "" : rawDiff;
  return {
    path,
    operation: nonEmptyString(raw["operation"]),
    status,
    preview: raw["preview"] === true,
    moveTo: nonEmptyString(raw["moveTo"]),
    addedLines: finiteNumber(raw["addedLines"]),
    deletedLines: finiteNumber(raw["deletedLines"]),
    diff,
    diffTruncated,
    warnings: stringList(raw["warnings"]),
    content: undefined,
    requested: false,
  };
}

export function parseBatchDetails(details: unknown): ParsedBatchDetails | undefined {
  if (!isRecord(details) || !Array.isArray(details["files"])) {
    return undefined;
  }
  const rawFiles = details["files"];
  const files: ParsedFileReceipt[] = [];
  for (const entry of rawFiles) {
    const parsed = parseFileReceipt(entry);
    if (parsed !== undefined) {
      files.push(parsed);
    }
  }
  return {
    preview: details["preview"] === true,
    modifiedFiles: stringList(details["modifiedFiles"]),
    files,
    fileCount: rawFiles.length,
    error: nonBlankString(details["error"]),
  };
}

function signedReplacementDiff(oldText: string, newText: string): string {
  const oldLines = textLines(oldText);
  const newLines = textLines(newText);
  const removed = oldLines.map((line) => `-${line}`);
  const added = newLines.map((line) => `+${line}`);
  const oldTrailing = hasTrailingNewline(oldText);
  const newTrailing = hasTrailingNewline(newText);
  if (oldTrailing !== newTrailing) {
    if (!oldTrailing && removed.length > 0) {
      removed.push("\\ No newline at end of file");
    } else if (oldTrailing && added.length > 0) {
      added.push("\\ No newline at end of file");
    }
  }
  return ["@@", ...removed, ...added].join("\n");
}

function insertionDiff(oldText: string, newText: string, insert: "before" | "after"): string {
  const context = textLines(oldText).map((line) => ` ${line}`);
  const added = textLines(newText).map((line) => `+${line}`);
  return ["@@", ...(insert === "before" ? [...added, ...context] : [...context, ...added])].join(
    "\n",
  );
}

function rangeReplacementDiff(oldText: string, endText: string, newText: string): string {
  const removedStart = textLines(oldText).map((line) => `-${line}`);
  const removedEnd = textLines(endText).map((line) => `-${line}`);
  const added = textLines(newText).map((line) => `+${line}`);
  return ["@@", ...removedStart, "...", ...removedEnd, ...added].join("\n");
}

function requestedEditDiff(edit: Readonly<Record<string, unknown>>): string | undefined {
  const oldText = edit["oldText"];
  const newText = edit["newText"];
  if (typeof oldText !== "string" || typeof newText !== "string") {
    return undefined;
  }
  const endText = edit["endText"];
  if (typeof endText === "string" && endText.length > 0) {
    return rangeReplacementDiff(oldText, endText, newText);
  }
  const insert = edit["insert"];
  if (insert === "before" || insert === "after") {
    return insertionDiff(oldText, newText, insert);
  }
  return signedReplacementDiff(oldText, newText);
}

function patchAddDiff(content: string): string {
  const lines = textLines(content);
  if (lines.length === 0) {
    return "";
  }
  return [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join("\n");
}

const PATCH_LINE_SIGNS: Readonly<Record<ReadonlyPatchChunk["lines"][number]["kind"], string>> = {
  context: " ",
  add: "+",
  delete: "-",
};

function patchUpdateDiff(chunks: readonly ReadonlyPatchChunk[]): string {
  const parts: string[] = [];
  for (const chunk of chunks) {
    const lines = chunk.anchors.length > 0 ? chunk.anchors.map((anchor) => `@@ ${anchor}`) : ["@@"];
    for (const line of chunk.lines) {
      lines.push(`${PATCH_LINE_SIGNS[line.kind]}${line.text}`);
    }
    parts.push(lines.join("\n"));
  }
  return parts.join("\n");
}

function parsePatchRequest(
  args: Readonly<Record<string, unknown>>,
  includeDisplay: boolean,
): RequestedBatch | undefined {
  try {
    const normalized = normalizePatchArguments(args);
    if (!isRecord(normalized) || typeof normalized["input"] !== "string") {
      return undefined;
    }
    const files: RequestedFile[] = [];
    for (const operation of readPatch(normalized["input"]).operations) {
      switch (operation.kind) {
        case "add": {
          files.push({
            path: operation.path,
            operation: "create",
            moveTo: undefined,
            diff: includeDisplay ? patchAddDiff(operation.content) : "",
            content: undefined,
          });
          break;
        }
        case "delete": {
          files.push({
            path: operation.path,
            operation: "delete",
            moveTo: undefined,
            diff: "",
            content: undefined,
          });
          break;
        }
        case "update": {
          files.push({
            path: operation.path,
            operation: operation.moveTo === undefined ? "patch" : "move",
            moveTo: operation.moveTo,
            diff: includeDisplay ? patchUpdateDiff(operation.chunks) : "",
            content: undefined,
          });
          break;
        }
      }
    }
    return { preview: previewRequested(normalized["preview"]), files, fileCount: files.length };
  } catch {
    return undefined;
  }
}

function requestedReplacements(
  entries: readonly unknown[],
  includeDisplay: boolean,
): RequestedFile[] {
  const files: RequestedFile[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) {
      continue;
    }
    const path = nonEmptyString(entry["path"]);
    const edits = normalizeStructuredArray(entry["edits"], isRecord);
    if (path === undefined || edits === undefined) {
      continue;
    }
    let diff = "";
    if (includeDisplay) {
      const diffs: string[] = [];
      for (const edit of edits) {
        const editDiff = isRecord(edit) ? requestedEditDiff(edit) : undefined;
        if (editDiff !== undefined) {
          diffs.push(editDiff);
        }
      }
      diff = diffs.join("\n");
    }
    files.push({
      path,
      operation: "edit",
      moveTo: undefined,
      diff,
      content: undefined,
    });
  }
  return files;
}

function requestedWrites(entries: readonly unknown[], includeDisplay: boolean): RequestedFile[] {
  const files: RequestedFile[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) {
      continue;
    }
    const path = nonEmptyString(entry["path"]);
    const content = entry["content"];
    if (path === undefined || typeof content !== "string") {
      continue;
    }
    files.push({
      path,
      operation: entry["mode"] === "replace" ? "rewrite" : "create",
      moveTo: undefined,
      diff: "",
      content: includeDisplay ? content : undefined,
    });
  }
  return files;
}

export function parseRequestedBatch(
  tool: ApplyEditsTool,
  args: Readonly<Record<string, unknown>>,
  includeDisplay: boolean,
): RequestedBatch | undefined {
  if (tool === "apply_patch") {
    return parsePatchRequest(args, includeDisplay);
  }
  const entries = normalizeStructuredArray(args["files"], isRecord);
  if (entries === undefined) {
    return undefined;
  }
  const files =
    tool === "replace_text"
      ? requestedReplacements(entries, includeDisplay)
      : requestedWrites(entries, includeDisplay);
  return { preview: previewRequested(args["preview"]), files, fileCount: entries.length };
}

function trailingPathMatch(fullPath: string, relativePath: string): string | undefined {
  const windows = isWindowsPathStyle(fullPath);
  const rooted = windows ? /^(?:[/\\]|~(?:[/\\]|$)|[A-Za-z]:)/u : /^(?:\/|~(?:\/|$))/u;
  if (relativePath.length === 0 || rooted.test(relativePath)) {
    return undefined;
  }
  const separator = windows ? /[\\/]/u : "/";
  const relative = relativePath.split(separator).filter((part) => part.length > 0 && part !== ".");
  if (relative.length === 0 || relative.includes("..")) {
    return undefined;
  }
  const full = fullPath.split(separator).filter((part) => part.length > 0 && part !== ".");
  const offset = full.length - relative.length;
  return relative.every((segment, index) => full[offset + index] === segment)
    ? relativePath
    : undefined;
}

export function matchedPath(
  fullPath: string,
  requestedFile: RequestedFile | undefined,
  field: "path" | "moveTo",
): string {
  const candidate = requestedFile?.[field];
  return candidate === undefined ? fullPath : (trailingPathMatch(fullPath, candidate) ?? fullPath);
}

export function alignedRequestedFiles(
  tool: ApplyEditsTool,
  args: ToolCall["args"],
  parsed: ParsedBatchDetails,
): readonly RequestedFile[] | undefined {
  if (args.kind !== "object" || parsed.files.length !== parsed.fileCount) {
    return undefined;
  }
  const requested = parseRequestedBatch(tool, args.value, false);
  return requested?.fileCount === parsed.fileCount && requested.files.length === requested.fileCount
    ? requested.files
    : undefined;
}

export function fileDisplayPaths(
  tool: ApplyEditsTool,
  { args }: Pick<ToolCall, "args">,
  parsed: ParsedBatchDetails,
): readonly FileDisplayPaths[] {
  const requested = alignedRequestedFiles(tool, args, parsed);
  return parsed.files.map((file, index) => {
    const requestedFile = requested?.[index];
    return {
      path: matchedPath(file.path, requestedFile, "path"),
      moveTo:
        file.moveTo === undefined ? undefined : matchedPath(file.moveTo, requestedFile, "moveTo"),
    };
  });
}

export function shouldReconstructBatch(parsed: ParsedBatchDetails | undefined): boolean {
  return parsed === undefined || (parsed.files.length === 0 && parsed.error !== undefined);
}

export function reconstructBatchDetails(
  tool: ApplyEditsTool,
  { args }: Pick<ToolCall, "args">,
  parsed?: ParsedBatchDetails,
): ParsedBatchDetails | undefined {
  if (!shouldReconstructBatch(parsed) || args.kind !== "object") {
    return parsed;
  }
  const requested = parseRequestedBatch(tool, args.value, true);
  if (requested === undefined || requested.files.length === 0) {
    return parsed;
  }
  const preview = parsed?.preview ?? requested.preview;
  const files: ParsedFileReceipt[] = requested.files.map((file) => ({
    path: file.path,
    operation: file.operation,
    status: undefined,
    preview,
    moveTo: file.moveTo,
    addedLines: undefined,
    deletedLines: undefined,
    diff: file.diff,
    diffTruncated: false,
    warnings: [],
    content: file.content,
    requested: true,
  }));
  return {
    ...requested,
    modifiedFiles: parsed?.modifiedFiles ?? [],
    files,
    preview,
    error: parsed?.error,
  };
}
