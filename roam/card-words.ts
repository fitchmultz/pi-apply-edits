import { lastName } from "@earendil-works/pi-roam/v1";
import type {
  CallStatus,
  CardCall,
  Label,
  ToolCall,
  ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { type FileStatus, isRecord } from "../src/editing/contracts.ts";
import { normalizePatchArguments } from "../src/editing/schemas.ts";
import { readPatch } from "../src/patch/parser.ts";
import type { ApplyEditsTool } from "./contract.ts";
import { messages } from "./messages.ts";

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;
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
  readonly status: FileStatus;
  readonly preview: boolean;
  readonly moveTo: string | undefined;
  readonly addedLines: number | undefined;
  readonly deletedLines: number | undefined;
  readonly diff: string;
  readonly diffTruncated: boolean;
  readonly warnings: readonly string[];
}

export interface ParsedBatchDetails {
  readonly preview: boolean;
  readonly modifiedFiles: readonly string[];
  readonly files: readonly ParsedFileReceipt[];
  readonly error: string | undefined;
}

interface TargetInfo {
  readonly paths: readonly string[];
  readonly count: number;
  readonly preview: boolean;
  readonly pathTail: string | undefined;
}

export interface ParsedDiffLine {
  readonly kind: "add" | "remove" | "same" | "hunk";
  readonly sign: string;
  readonly code: string;
  readonly line: number | undefined;
  readonly oldIndex: number | undefined;
  readonly newIndex: number | undefined;
  readonly plain: boolean;
}

export interface ParsedUnifiedDiff {
  readonly lines: readonly ParsedDiffLine[];
  readonly contents: readonly string[];
  readonly oldText: string;
  readonly newText: string;
}

export type EditingCardWords = Pick<
  ToolCard,
  "describe" | "running" | "description" | "file" | "summary"
>;

type LabelMode = "done" | "running" | "failed";
type ModeKeys<K extends string> = Readonly<Record<LabelMode, K>>;
type ModePair<K extends string> = { readonly normal: ModeKeys<K>; readonly preview: ModeKeys<K> };

const CARD_MESSAGES = {
  apply_patch: {
    single: {
      normal: { done: "cardPatched", running: "cardPatching", failed: "cardPatchFailed" },
      preview: {
        done: "cardPreviewedPatch",
        running: "cardPreviewingPatch",
        failed: "cardPreviewPatchFailed",
      },
    },
    multi: {
      normal: {
        done: "cardPatchedFiles",
        running: "cardPatchingFiles",
        failed: "cardPatchFailedFiles",
      },
      preview: {
        done: "cardPreviewedPatchFiles",
        running: "cardPreviewingPatchFiles",
        failed: "cardPreviewPatchFailedFiles",
      },
    },
    empty: {
      normal: {
        done: "cardPatchedNothing",
        running: "cardPatchingNothing",
        failed: "cardPatchFailedNothing",
      },
      preview: {
        done: "cardPreviewedPatchNothing",
        running: "cardPreviewingPatchNothing",
        failed: "cardPreviewPatchFailedNothing",
      },
    },
    summaryKey: "appliedPatches",
  },
  replace_text: {
    single: {
      normal: { done: "cardEdited", running: "cardEditing", failed: "cardEditFailed" },
      preview: {
        done: "cardPreviewedEdit",
        running: "cardPreviewingEdit",
        failed: "cardPreviewEditFailed",
      },
    },
    multi: {
      normal: {
        done: "cardEditedFiles",
        running: "cardEditingFiles",
        failed: "cardEditFailedFiles",
      },
      preview: {
        done: "cardPreviewedEditFiles",
        running: "cardPreviewingEditFiles",
        failed: "cardPreviewEditFailedFiles",
      },
    },
    empty: {
      normal: {
        done: "cardEditedNothing",
        running: "cardEditingNothing",
        failed: "cardEditFailedNothing",
      },
      preview: {
        done: "cardPreviewedEditNothing",
        running: "cardPreviewingEditNothing",
        failed: "cardPreviewEditFailedNothing",
      },
    },
    summaryKey: "ranTextReplacements",
  },
  write_files: {
    single: {
      normal: { done: "cardWrote", running: "cardWriting", failed: "cardWriteFailed" },
      preview: {
        done: "cardPreviewedWrite",
        running: "cardPreviewingWrite",
        failed: "cardPreviewWriteFailed",
      },
    },
    multi: {
      normal: {
        done: "cardWroteFiles",
        running: "cardWritingFiles",
        failed: "cardWriteFailedFiles",
      },
      preview: {
        done: "cardPreviewedWriteFiles",
        running: "cardPreviewingWriteFiles",
        failed: "cardPreviewWriteFailedFiles",
      },
    },
    empty: {
      normal: {
        done: "cardWroteNothing",
        running: "cardWritingNothing",
        failed: "cardWriteFailedNothing",
      },
      preview: {
        done: "cardPreviewedWriteNothing",
        running: "cardPreviewingWriteNothing",
        failed: "cardPreviewWriteFailedNothing",
      },
    },
    summaryKey: "ranWriteBatches",
  },
} as const;

function callFailed(status: CallStatus): boolean {
  return status === "error" || status === "interrupted" || status === "cancelled";
}

function isFileStatus(value: unknown): value is FileStatus {
  return typeof value === "string" && FILE_STATUSES.has(value);
}

function stringList(value: unknown): string[] {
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseFileReceipt(raw: unknown): ParsedFileReceipt | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const path = nonEmptyString(raw.path);
  const status = raw.status;
  if (path === undefined || !isFileStatus(status)) {
    return undefined;
  }
  return {
    path,
    operation: nonEmptyString(raw.operation),
    status,
    preview: raw.preview === true,
    moveTo: nonEmptyString(raw.moveTo),
    addedLines: finiteNumber(raw.addedLines),
    deletedLines: finiteNumber(raw.deletedLines),
    diff: typeof raw.diff === "string" ? raw.diff : "",
    diffTruncated: raw.diffTruncated === true,
    warnings: stringList(raw.warnings),
  };
}

export function parseBatchDetails(details: unknown): ParsedBatchDetails | undefined {
  if (!isRecord(details) || !Array.isArray(details.files)) {
    return undefined;
  }
  const files: ParsedFileReceipt[] = [];
  for (const entry of details.files) {
    const parsed = parseFileReceipt(entry);
    if (parsed !== undefined) {
      files.push(parsed);
    }
  }
  return {
    preview: details.preview === true,
    modifiedFiles: stringList(details.modifiedFiles),
    files,
    error: nonEmptyString(details.error),
  };
}

function extractPathsFromPatchArg(args: Readonly<Record<string, unknown>>): string[] {
  try {
    const normalized = normalizePatchArguments(args);
    if (!isRecord(normalized) || typeof normalized.input !== "string") {
      return [];
    }
    return readPatch(normalized.input)
      .operations.map((operation) => operation.path)
      .filter((path) => path.length > 0);
  } catch {
    return [];
  }
}

function extractPathsFromFilesArg(args: Readonly<Record<string, unknown>>): string[] {
  if (!Array.isArray(args.files)) {
    return [];
  }
  const paths: string[] = [];
  for (const entry of args.files) {
    if (isRecord(entry) && typeof entry.path === "string" && entry.path.length > 0) {
      paths.push(entry.path);
    }
  }
  return paths;
}

function extractTargetFromSubject(subject: Readonly<Record<string, unknown>>): TargetInfo {
  const paths = stringList(subject.paths);
  const rawCount = finiteNumber(subject.count);
  const count = rawCount !== undefined && rawCount >= 0 ? Math.trunc(rawCount) : paths.length;
  return {
    paths,
    count,
    preview: subject.preview === true,
    pathTail: nonEmptyString(subject.pathTail),
  };
}

function extractTargetInfo(tool: ApplyEditsTool, call: CardCall): TargetInfo {
  if (call.subject !== undefined) {
    if (call.subject === null) {
      return { paths: [], count: 0, preview: false, pathTail: undefined };
    }
    return extractTargetFromSubject(call.subject);
  }
  if (call.args.kind !== "object") {
    return { paths: [], count: 0, preview: false, pathTail: undefined };
  }
  const paths =
    tool === "apply_patch"
      ? extractPathsFromPatchArg(call.args.value)
      : extractPathsFromFilesArg(call.args.value);
  return {
    paths,
    count: paths.length,
    preview: call.args.value.preview === true,
    pathTail: undefined,
  };
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r\n|\n|\r/u)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return undefined;
}

export function callErrorText(
  call: ToolCall,
  parsed: ParsedBatchDetails | undefined,
): string | undefined {
  if (parsed?.error !== undefined) {
    return parsed.error;
  }
  if (!callFailed(call.status)) {
    return undefined;
  }
  if (call.output.length > 0) {
    return call.output;
  }
  const errors = call.diagnostics
    .filter((item) => item.severity === "error")
    .map((item) => item.message);
  return errors.length > 0 ? errors.join("\n") : undefined;
}

function resolveLabelMode(running: boolean, status: CallStatus): LabelMode {
  if (running) {
    return "running";
  }
  return callFailed(status) ? "failed" : "done";
}

function pickVariant<K extends string>(preview: boolean, mode: LabelMode, pair: ModePair<K>): K {
  return preview ? pair.preview[mode] : pair.normal[mode];
}

function buildLabel(tool: ApplyEditsTool, call: CardCall, running: boolean): Label {
  const keys = CARD_MESSAGES[tool];
  const mode = resolveLabelMode(running, call.status);
  const target = extractTargetInfo(tool, call);
  const singlePath = target.count === 1 ? (target.paths[0] ?? target.pathTail) : undefined;
  const singleName = singlePath === undefined ? undefined : nonEmptyString(lastName(singlePath));

  if (singleName !== undefined) {
    const key = pickVariant(target.preview, mode, keys.single);
    return { kind: "edit", verb: messages.message(key, singleName), object: singleName };
  }
  if (target.count > 0) {
    const key = pickVariant(target.preview, mode, keys.multi);
    return { kind: "edit", verb: messages.message(key, target.count) };
  }
  const key = pickVariant(target.preview, mode, keys.empty);
  return { kind: "edit", verb: messages.message(key) };
}

function buildSingleTargetPath(tool: ApplyEditsTool, call: ToolCall): string | undefined {
  const parsed = parseBatchDetails(call.details);
  if (parsed !== undefined) {
    if (parsed.files.length !== 1) {
      return undefined;
    }
    const only = parsed.files[0];
    if (only === undefined) {
      return undefined;
    }
    if (only.status === "applied" && !only.preview) {
      if (only.moveTo !== undefined) {
        return only.moveTo;
      }
      if (only.operation === "delete") {
        return undefined;
      }
    }
    return only.path;
  }
  const target = extractTargetInfo(tool, call);
  return target.count === 1 && target.paths.length === 1 ? target.paths[0] : undefined;
}

function formatPartialFailurePrefix(parsed: ParsedBatchDetails): string | undefined {
  if (parsed.modifiedFiles.length === 0) {
    return undefined;
  }
  const appliedCount = parsed.files.filter((file) => file.status === "applied").length;
  if (appliedCount > 0) {
    const unit = appliedCount === 1 ? "file" : "files";
    return `Partial failure (${appliedCount} ${unit} verified)`;
  }
  const pathCount = parsed.modifiedFiles.length;
  const unit = pathCount === 1 ? "path" : "paths";
  return `Partial failure (${pathCount} ${unit} verified)`;
}

function buildDescription(tool: ApplyEditsTool, call: ToolCall): string | undefined {
  const parsed = parseBatchDetails(call.details);
  const error = callErrorText(call, parsed);
  if (error !== undefined) {
    const firstError = firstNonEmptyLine(error);
    const prefix = parsed === undefined ? undefined : formatPartialFailurePrefix(parsed);
    if (prefix !== undefined) {
      return firstError === undefined ? prefix : `${prefix}: ${firstError}`;
    }
    return firstError;
  }
  if (parsed !== undefined) {
    if (parsed.files.length === 1) {
      const only = parsed.files[0];
      if (only !== undefined) {
        return only.moveTo === undefined ? only.path : `${only.path} -> ${only.moveTo}`;
      }
    }
    const outputLine = firstNonEmptyLine(call.output);
    if (outputLine !== undefined) {
      return outputLine;
    }
    if (parsed.files.length > 1) {
      return parsed.files.map((file) => file.path).join(", ");
    }
  }
  const target = extractTargetInfo(tool, call);
  if (target.paths.length === 1) {
    return target.paths[0];
  }
  if (target.paths.length > 1) {
    return target.paths.join(", ");
  }
  return firstNonEmptyLine(call.output);
}

export function createEditingCardWords(tool: ApplyEditsTool): EditingCardWords {
  const { summaryKey } = CARD_MESSAGES[tool];
  return {
    describe: (call) => buildLabel(tool, call, false),
    running: (call) => buildLabel(tool, call, true),
    description: (call) => buildDescription(tool, call),
    file: (call) => buildSingleTargetPath(tool, call),
    summary: (count, place) => ({
      message: messages.message(summaryKey, count, place),
      count,
    }),
  };
}

export function linesOf(text: string): readonly string[] {
  if (text.length === 0) {
    return [];
  }
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  return trimmed.split("\n");
}

export function parseUnifiedDiff(rawLines: readonly string[]): ParsedUnifiedDiff {
  const lines: ParsedDiffLine[] = [];
  const contents: string[] = [];
  const oldLines: string[] = [];
  const newLines: string[] = [];
  let inHunk = false;
  let newLine = 1;

  const pushLine = (entry: ParsedDiffLine): void => {
    lines.push(entry);
    contents.push(entry.code);
  };

  for (const raw of rawLines) {
    if (!inHunk && (raw.startsWith("--- ") || raw.startsWith("+++ "))) {
      continue;
    }
    const hunkMatch = HUNK_HEADER.exec(raw);
    if (hunkMatch !== null) {
      inHunk = true;
      newLine = Number.parseInt(hunkMatch[2] ?? "1", 10);
      pushLine({
        kind: "hunk",
        sign: "",
        code: raw,
        line: undefined,
        oldIndex: undefined,
        newIndex: undefined,
        plain: true,
      });
      continue;
    }
    if (raw.startsWith("+")) {
      const code = raw.slice(1);
      const newIndex = newLines.length;
      newLines.push(code);
      pushLine({
        kind: "add",
        sign: "+",
        code,
        line: newLine,
        oldIndex: undefined,
        newIndex,
        plain: false,
      });
      newLine++;
      continue;
    }
    if (raw.startsWith("-")) {
      const code = raw.slice(1);
      const oldIndex = oldLines.length;
      oldLines.push(code);
      pushLine({
        kind: "remove",
        sign: "-",
        code,
        line: undefined,
        oldIndex,
        newIndex: undefined,
        plain: false,
      });
      continue;
    }
    if (raw.startsWith(" ")) {
      const code = raw.slice(1);
      const oldIndex = oldLines.length;
      const newIndex = newLines.length;
      oldLines.push(code);
      newLines.push(code);
      pushLine({ kind: "same", sign: " ", code, line: newLine, oldIndex, newIndex, plain: false });
      newLine++;
      continue;
    }
    pushLine({
      kind: "same",
      sign: "",
      code: raw,
      line: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
  }

  return { lines, contents, oldText: oldLines.join("\n"), newText: newLines.join("\n") };
}

export function sliceParsedDiff(diff: ParsedUnifiedDiff, maxLines: number): ParsedUnifiedDiff {
  const lines = diff.lines.slice(0, maxLines);
  const contents = diff.contents.slice(0, maxLines);
  const oldLines: string[] = [];
  const newLines: string[] = [];
  const remapped: ParsedDiffLine[] = [];
  for (const entry of lines) {
    let oldIndex: number | undefined;
    let newIndex: number | undefined;
    if (!entry.plain && entry.oldIndex !== undefined) {
      oldIndex = oldLines.length;
      oldLines.push(entry.code);
    }
    if (!entry.plain && entry.newIndex !== undefined) {
      newIndex = newLines.length;
      newLines.push(entry.code);
    }
    remapped.push({ ...entry, oldIndex, newIndex });
  }
  return {
    lines: remapped,
    contents,
    oldText: oldLines.join("\n"),
    newText: newLines.join("\n"),
  };
}
