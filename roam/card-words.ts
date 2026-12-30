import { lastName } from "@earendil-works/pi-roam/v1";
import type {
  CallStatus,
  CardCall,
  Label,
  ToolCall,
  ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { previewRequested } from "../src/editing/schemas.ts";
import {
  alignedRequestedFiles,
  type FileDisplayPaths,
  fileDisplayPaths,
  finiteNumber,
  matchedPath,
  nonEmptyString,
  parseBatchDetails,
  type ParsedBatchDetails,
  type ParsedFileReceipt,
  parseRequestedBatch,
  type RequestedBatch,
  shouldReconstructBatch,
  stringList,
} from "./card-receipts.ts";
import type { ApplyEditsTool } from "./contract.ts";
import { messages } from "./messages.ts";

interface TargetInfo {
  readonly paths: readonly string[];
  readonly count: number;
  readonly preview: boolean;
  readonly pathTail: string | undefined;
}

type EditingCardWords = Pick<ToolCard, "describe" | "running" | "description" | "file" | "summary">;

type LabelMode = "done" | "running" | "neutral";
type ModeKeys<K extends string> = Readonly<Record<LabelMode, K>>;
type ModePair<K extends string> = { readonly normal: ModeKeys<K>; readonly preview: ModeKeys<K> };

const CARD_MESSAGES = {
  apply_patch: {
    single: {
      normal: { done: "cardPatched", running: "cardPatching", neutral: "cardPatch" },
      preview: {
        done: "cardPreviewedPatch",
        running: "cardPreviewingPatch",
        neutral: "cardPreviewPatch",
      },
    },
    multi: {
      normal: {
        done: "cardPatchedFiles",
        running: "cardPatchingFiles",
        neutral: "cardPatchFiles",
      },
      preview: {
        done: "cardPreviewedPatchFiles",
        running: "cardPreviewingPatchFiles",
        neutral: "cardPreviewPatchFiles",
      },
    },
    empty: {
      normal: {
        done: "cardPatchedNothing",
        running: "cardPatchingNothing",
        neutral: "cardPatchNothing",
      },
      preview: {
        done: "cardPreviewedPatchNothing",
        running: "cardPreviewingPatchNothing",
        neutral: "cardPreviewPatchNothing",
      },
    },
    summaryKey: "appliedPatches",
  },
  replace_text: {
    single: {
      normal: { done: "cardEdited", running: "cardEditing", neutral: "cardEdit" },
      preview: {
        done: "cardPreviewedEdit",
        running: "cardPreviewingEdit",
        neutral: "cardPreviewEdit",
      },
    },
    multi: {
      normal: {
        done: "cardEditedFiles",
        running: "cardEditingFiles",
        neutral: "cardEditFiles",
      },
      preview: {
        done: "cardPreviewedEditFiles",
        running: "cardPreviewingEditFiles",
        neutral: "cardPreviewEditFiles",
      },
    },
    empty: {
      normal: {
        done: "cardEditedNothing",
        running: "cardEditingNothing",
        neutral: "cardEditNothing",
      },
      preview: {
        done: "cardPreviewedEditNothing",
        running: "cardPreviewingEditNothing",
        neutral: "cardPreviewEditNothing",
      },
    },
    summaryKey: "ranTextReplacements",
  },
  write_files: {
    single: {
      normal: { done: "cardWrote", running: "cardWriting", neutral: "cardWrite" },
      preview: {
        done: "cardPreviewedWrite",
        running: "cardPreviewingWrite",
        neutral: "cardPreviewWrite",
      },
    },
    multi: {
      normal: {
        done: "cardWroteFiles",
        running: "cardWritingFiles",
        neutral: "cardWriteFiles",
      },
      preview: {
        done: "cardPreviewedWriteFiles",
        running: "cardPreviewingWriteFiles",
        neutral: "cardPreviewWriteFiles",
      },
    },
    empty: {
      normal: {
        done: "cardWroteNothing",
        running: "cardWritingNothing",
        neutral: "cardWriteNothing",
      },
      preview: {
        done: "cardPreviewedWriteNothing",
        running: "cardPreviewingWriteNothing",
        neutral: "cardPreviewWriteNothing",
      },
    },
    summaryKey: "ranWriteBatches",
  },
} as const;

function callFailed(status: CallStatus): boolean {
  return status === "error" || status === "interrupted";
}

export type FileOutcomeKey =
  | "applied"
  | "unchanged"
  | "failed"
  | "unattempted"
  | "uncertain"
  | "preview"
  | "deleted"
  | "created"
  | "moved"
  | "rewritten"
  | "updated"
  | "wouldDelete"
  | "wouldCreate"
  | "wouldMove"
  | "wouldRewrite"
  | "wouldUpdate"
  | "requested"
  | "deleteRequested"
  | "createRequested"
  | "moveRequested"
  | "rewriteRequested"
  | "updateRequested";

interface OutcomeKeys {
  readonly preview: FileOutcomeKey;
  readonly requested: FileOutcomeKey;
  readonly applied: FileOutcomeKey;
}

const OUTCOMES: Readonly<Record<string, OutcomeKeys>> = {
  delete: { preview: "wouldDelete", requested: "deleteRequested", applied: "deleted" },
  create: { preview: "wouldCreate", requested: "createRequested", applied: "created" },
  move: { preview: "wouldMove", requested: "moveRequested", applied: "moved" },
  rewrite: { preview: "wouldRewrite", requested: "rewriteRequested", applied: "rewritten" },
  edit: { preview: "wouldUpdate", requested: "updateRequested", applied: "updated" },
  patch: { preview: "wouldUpdate", requested: "updateRequested", applied: "updated" },
};

function outcomeKey(
  operation: string | undefined,
  kind: keyof OutcomeKeys,
  fallback: FileOutcomeKey,
): FileOutcomeKey {
  return (operation === undefined ? undefined : OUTCOMES[operation]?.[kind]) ?? fallback;
}

export function fileStatusKey(
  file: Pick<ParsedFileReceipt, "operation" | "preview" | "status">,
): FileOutcomeKey {
  if (file.status === undefined) {
    const kind = file.preview ? "preview" : "requested";
    return outcomeKey(file.operation, kind, file.preview ? "preview" : "requested");
  }
  if (file.status === "failed") {
    return "failed";
  }
  if (file.status === "uncertain") {
    return "uncertain";
  }
  if (file.status === "unchanged" || (file.preview && file.operation === "no_change")) {
    return "unchanged";
  }
  if (file.preview) {
    return outcomeKey(file.operation, "preview", "preview");
  }
  if (file.status === "applied") {
    return outcomeKey(file.operation, "applied", "applied");
  }
  return "unattempted";
}

export function fileSectionLabelKey(
  file: Pick<ParsedFileReceipt, "preview" | "status">,
): "changes" | "plannedChanges" {
  return !file.preview && file.status !== "applied" && file.status !== "unchanged"
    ? "plannedChanges"
    : "changes";
}

function surfacedWarnings(diagnostics: ToolCall["diagnostics"]): Set<string> {
  return new Set(
    diagnostics.filter(({ severity }) => severity === "warn").map(({ message }) => message),
  );
}

export function visibleFileWarnings(
  file: ParsedFileReceipt,
  diagnostics: ToolCall["diagnostics"],
): readonly string[] {
  if (file.warnings.length === 0 || diagnostics.length === 0) {
    return file.warnings;
  }
  const shown = surfacedWarnings(diagnostics);
  return file.warnings.filter((warning) => !shown.has(warning));
}

interface FilePathRules {
  readonly primaryPath: string | undefined;
  readonly linkSource: boolean;
  readonly linkTarget: boolean;
}

export function filePathRules(
  file: Pick<
    ParsedFileReceipt,
    "path" | "operation" | "status" | "preview" | "moveTo" | "requested"
  >,
): FilePathRules {
  if (file.status === "applied" && !file.preview) {
    if (file.operation === "move" && file.moveTo !== undefined) {
      return { primaryPath: file.moveTo, linkSource: false, linkTarget: true };
    }
    if (file.operation === "delete") {
      return { primaryPath: undefined, linkSource: false, linkTarget: false };
    }
    return { primaryPath: file.path, linkSource: true, linkTarget: false };
  }
  if (file.preview) {
    if (file.operation === "create") {
      return { primaryPath: undefined, linkSource: false, linkTarget: false };
    }
    return { primaryPath: file.path, linkSource: true, linkTarget: false };
  }
  if (file.operation === "create") {
    if (file.status === "failed" || file.status === "unattempted") {
      return { primaryPath: undefined, linkSource: false, linkTarget: false };
    }
    return { primaryPath: file.path, linkSource: true, linkTarget: false };
  }
  if (file.operation === "move") {
    const linkTarget =
      file.moveTo !== undefined && (file.status === "uncertain" || file.status === undefined);
    return { primaryPath: file.path, linkSource: true, linkTarget };
  }
  return { primaryPath: file.path, linkSource: true, linkTarget: false };
}

export interface MoveHeader {
  readonly arrow: "→";
  readonly arrowAriaHidden: true;
  readonly hiddenLabel: string;
  readonly target: string;
}

export function moveHeader(
  file: Pick<ParsedFileReceipt, "moveTo">,
  movedToLabel: string,
): MoveHeader | undefined {
  return file.moveTo === undefined
    ? undefined
    : { arrow: "→", arrowAriaHidden: true, hiddenLabel: `${movedToLabel} `, target: file.moveTo };
}

function extractTargetFromSubject(subject: Readonly<Record<string, unknown>>): TargetInfo {
  const paths = stringList(subject["paths"]);
  const rawCount = finiteNumber(subject["count"]);
  const count = rawCount !== undefined && rawCount >= 0 ? Math.trunc(rawCount) : paths.length;
  return {
    paths,
    count,
    preview: subject["preview"] === true,
    pathTail: nonEmptyString(subject["pathTail"]),
  };
}

function extractTargetInfo(tool: ApplyEditsTool, call: CardCall): TargetInfo {
  if (call.subject !== undefined && call.subject !== null) {
    return extractTargetFromSubject(call.subject);
  }
  if (call.args.kind !== "object") {
    return { paths: [], count: 0, preview: false, pathTail: undefined };
  }
  const meta = parseRequestedBatch(tool, call.args.value, false);
  const paths = meta === undefined ? [] : meta.files.map((file) => file.path);
  return {
    paths,
    count: paths.length,
    preview: previewRequested(call.args.value["preview"]),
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

function formatWarningSentence(warning: string): string {
  const trimmed = warning.trim();
  return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

function stripSurfacedWarnings(
  line: string,
  warnings: readonly string[],
  diagnostics: ToolCall["diagnostics"],
): string {
  if (warnings.length === 0 || diagnostics.length === 0) {
    return line;
  }
  const surfaced = surfacedWarnings(diagnostics);
  if (!warnings.every((warning) => surfaced.has(warning))) {
    return line;
  }
  const displayed = warnings.slice(0, 4);
  const suffix = warnings.length > 4 ? ` … ${warnings.length - 4} more` : "";
  const exactBlock = ` Warning: ${displayed.map(formatWarningSentence).join(" ")}${suffix}`;
  if (line.endsWith(exactBlock)) {
    return line.slice(0, -exactBlock.length).trimEnd();
  }
  const rawBlock = ` Warning: ${displayed.map((warning) => warning.trim()).join(" ")}${suffix}`;
  if (line.endsWith(rawBlock)) {
    return line.slice(0, -rawBlock.length).trimEnd();
  }
  return line;
}

export function callErrorText(
  call: ToolCall,
  parsed: ParsedBatchDetails | undefined,
): string | undefined {
  if (
    call.status === "cancelled" &&
    (parsed === undefined ||
      (parsed.modifiedFiles.length === 0 &&
        !parsed.files.some(
          (file) =>
            file.status === "applied" || file.status === "uncertain" || file.status === "failed",
        )))
  ) {
    return undefined;
  }
  if (parsed?.error !== undefined) {
    return parsed.error;
  }
  if (!callFailed(call.status)) {
    return undefined;
  }
  if (call.output.trim().length > 0) {
    return call.output;
  }
  const errors = call.diagnostics
    .filter((item) => item.severity === "error")
    .map((item) => item.message);
  return errors.length > 0 ? errors.join("\n") : undefined;
}

function pickVariant<K extends string>(preview: boolean, mode: LabelMode, pair: ModePair<K>): K {
  return preview ? pair.preview[mode] : pair.normal[mode];
}

function resolveLabelMode(running: boolean, status: CallStatus): LabelMode {
  if (running) {
    return "running";
  }
  return status === "done" ? "done" : "neutral";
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

function parsedSingleTargetPath(
  parsed: ParsedBatchDetails,
  tool: ApplyEditsTool,
  args: ToolCall["args"],
): string | undefined {
  const only = parsed.fileCount === 1 ? parsed.files[0] : undefined;
  if (only === undefined) {
    return undefined;
  }
  const { primaryPath } = filePathRules(only);
  return primaryPath === undefined
    ? undefined
    : matchedPath(
        primaryPath,
        alignedRequestedFiles(tool, args, parsed)?.[0],
        primaryPath === only.moveTo ? "moveTo" : "path",
      );
}

function requestedSingleTargetPath(
  requested: RequestedBatch,
  preview: boolean,
): string | undefined {
  const only = requested.fileCount === 1 ? requested.files[0] : undefined;
  return only === undefined
    ? undefined
    : filePathRules({ ...only, status: undefined, preview, requested: true }).primaryPath;
}

function targetSinglePath(target: TargetInfo): string | undefined {
  if (target.count !== 1) {
    return undefined;
  }
  if (target.paths.length === 1) {
    const path = target.paths[0];
    if (path === undefined) {
      return undefined;
    }
    return filePathRules({
      path,
      operation: undefined,
      status: undefined,
      preview: target.preview,
      moveTo: undefined,
      requested: true,
    }).primaryPath;
  }
  if (target.paths.length === 2) {
    const [from, to] = target.paths;
    if (from === undefined || to === undefined) {
      return undefined;
    }
    return filePathRules({
      path: from,
      operation: "move",
      status: undefined,
      preview: target.preview,
      moveTo: to,
      requested: true,
    }).primaryPath;
  }
  return undefined;
}

function buildSingleTargetPath(tool: ApplyEditsTool, call: ToolCall): string | undefined {
  const parsed = parseBatchDetails(call.details);
  if (parsed !== undefined && !shouldReconstructBatch(parsed)) {
    return parsedSingleTargetPath(parsed, tool, call.args);
  }
  if (call.args.kind === "object") {
    const requested = parseRequestedBatch(tool, call.args.value, false);
    if (requested !== undefined) {
      return requestedSingleTargetPath(requested, parsed?.preview ?? requested.preview);
    }
  }
  return parsed === undefined ? targetSinglePath(extractTargetInfo(tool, call)) : undefined;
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

function errorDescription(
  error: string,
  parsed: ParsedBatchDetails | undefined,
): string | undefined {
  const firstError = firstNonEmptyLine(error);
  const prefix = parsed === undefined ? undefined : formatPartialFailurePrefix(parsed);
  if (prefix === undefined) {
    return firstError;
  }
  return firstError === undefined ? prefix : `${prefix}: ${firstError}`;
}

function replaceDisplayPaths(
  text: string,
  parsed: ParsedBatchDetails,
  displayPaths: readonly FileDisplayPaths[],
): string {
  const paths = new Map<string, string>();
  const add = (from: string | undefined, to: string | undefined): void => {
    if (from !== undefined && to !== undefined && from !== to && !paths.has(from)) {
      paths.set(from, to);
    }
  };
  for (const [index, file] of parsed.files.entries()) {
    const display = displayPaths[index];
    add(file.path, display?.path);
    add(file.moveTo, display?.moveTo);
  }
  if (paths.size === 0) {
    return text;
  }
  const alternatives = [...paths.keys()]
    .sort((a, b) => b.length - a.length)
    .map((path) => path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("|");
  const word = "\\p{L}\\p{M}\\p{N}_";
  const pattern = new RegExp(
    `(?<![${word}./\\\\-])(?:${alternatives})(?![${word}/\\\\-]|\\.[${word}-])`,
    "gu",
  );
  return text.replace(pattern, (path) => paths.get(path) ?? path);
}

function batchDescription(
  parsed: ParsedBatchDetails,
  displayPaths: readonly FileDisplayPaths[],
  output: string,
  diagnostics: ToolCall["diagnostics"],
): string | undefined {
  const outputLine = firstNonEmptyLine(output);
  if (outputLine !== undefined) {
    const warnings = [...new Set(parsed.files.flatMap((file) => file.warnings))];
    const described = stripSurfacedWarnings(outputLine, warnings, diagnostics);
    return replaceDisplayPaths(described, parsed, displayPaths);
  }
  return parsed.files.length === 0
    ? undefined
    : parsed.files.map((file, index) => fileTargetLabel(displayPaths[index] ?? file)).join(", ");
}

function requestedDescription(requested: RequestedBatch): string | undefined {
  return requested.files.length === 0 ? undefined : requested.files.map(fileTargetLabel).join(", ");
}

function targetDescription(target: TargetInfo, output: string): string | undefined {
  if (target.count === 1 && target.paths.length === 2) {
    const [from, to] = target.paths;
    if (from !== undefined && to !== undefined) {
      return `${from} -> ${to}`;
    }
  }
  return target.paths.length > 0 ? target.paths.join(", ") : firstNonEmptyLine(output);
}

function buildDescription(tool: ApplyEditsTool, call: ToolCall): string | undefined {
  const parsed = parseBatchDetails(call.details);
  const error = callErrorText(call, parsed);
  if (error !== undefined) {
    return errorDescription(error, parsed);
  }
  if (parsed !== undefined) {
    const described = batchDescription(
      parsed,
      fileDisplayPaths(tool, call, parsed),
      call.output,
      call.diagnostics,
    );
    if (described !== undefined) {
      return described;
    }
  } else if (call.args.kind === "object") {
    const requested = parseRequestedBatch(tool, call.args.value, false);
    if (requested !== undefined) {
      const described = requestedDescription(requested);
      if (described !== undefined) {
        return described;
      }
    }
  }
  return targetDescription(extractTargetInfo(tool, call), call.output);
}

function fileTargetLabel(file: {
  readonly path: string;
  readonly moveTo: string | undefined;
}): string {
  return file.moveTo === undefined ? file.path : `${file.path} -> ${file.moveTo}`;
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
