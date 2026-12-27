import { StringEnum, type JsonValue } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { ApplyEditsBatchDetails, EditingExecution } from "./apply-edits.ts";
import type {
  ReadonlyApplyEditsBatchDetails,
  ReadonlyEditingExecution,
  ReadonlyFileReceipt,
  ReadonlyAppliedEditDetail,
} from "./editing/contracts.ts";

const matchSchema = Type.Object({
  index: Type.Number(),
  strategy: StringEnum([
    "exact",
    "normalized",
    "indent-normalized",
    "whitespace",
    "typography",
  ] as const),
  replacements: Type.Number(),
  lines: Type.Array(Type.Number()),
  linesTruncated: Type.Optional(Type.Boolean()),
});

const fileReceiptSchema = Type.Object({
  path: Type.String(),
  operation: StringEnum([
    "edit",
    "rewrite",
    "create",
    "patch",
    "delete",
    "move",
    "no_change",
  ] as const),
  status: StringEnum(["applied", "unchanged", "failed", "unattempted", "uncertain"] as const, {
    description: "Per-file outcome. Preview changes remain unattempted, never applied.",
  }),
  preview: Type.Optional(Type.Literal(true)),
  moveTo: Type.Optional(Type.String()),
  editsRequested: Type.Number(),
  editsApplied: Type.Number(),
  matches: Type.Array(matchSchema),
  bytesBefore: Type.Optional(Type.Number()),
  bytesAfter: Type.Optional(Type.Number()),
  addedLines: Type.Optional(Type.Number()),
  deletedLines: Type.Optional(Type.Number()),
  diff: Type.String(),
  diffTruncated: Type.Boolean(),
  warnings: Type.Array(Type.String()),
});

export const receiptSchema = Type.Object({
  summary: Type.String({
    description:
      "Compact outcome. For compact output, emit this and the publication facts you need; files hold complete generated diffs. Detailed failure guidance is in error.",
  }),
  modifiedFiles: Type.Array(Type.String(), {
    description:
      "Verified committed absolute paths, including partial-error commits and both paths of completed moves. Excludes preview, unchanged, and uncertain paths.",
  }),
  files: Type.Array(fileReceiptSchema),
  preview: Type.Optional(Type.Literal(true)),
  error: Type.Optional(Type.String()),
  previewDiff: Type.Optional(Type.String()),
  previewDiffTruncated: Type.Optional(Type.Literal(true)),
});

/** Keep one character past the limit so Pi still decides exactly which complete lines fit. */
function previewPrefix(files: readonly ReadonlyFileReceipt[]): string {
  let remaining = DEFAULT_MAX_BYTES;
  let lines = DEFAULT_MAX_LINES;
  const parts: string[] = [];
  for (const file of files) {
    if (file.diff.length === 0) {
      continue;
    }
    for (const part of [parts.length === 0 ? "" : "\n", file.path, "\n", file.diff]) {
      const prefix = part.slice(0, remaining + 1);
      let start = 0;
      for (
        let newline = prefix.indexOf("\n");
        lines > 0 && newline !== -1;
        newline = prefix.indexOf("\n", start)
      ) {
        lines--;
        start = newline + 1;
      }
      if (lines === 0 && start < prefix.length) {
        parts.push(prefix.slice(0, start + 1));
        return parts.join("");
      }
      parts.push(prefix);
      remaining -= Buffer.byteLength(prefix);
      if (remaining < 0) {
        return parts.join("");
      }
    }
  }
  return parts.join("");
}

function previewDiff(
  result: ReadonlyEditingExecution,
): { readonly text: string; readonly truncated: boolean } | undefined {
  if (result.details.preview !== true) {
    return;
  }
  const diffs = previewPrefix(result.details.files);
  if (diffs.length === 0) {
    return;
  }
  const preview = truncateHead(diffs);
  return {
    text:
      preview.content +
      (preview.truncated
        ? "\n[Preview truncated. Inspect per-file generated diffs in direct details or nested receipts; diffTruncated marks omitted diffs.]"
        : ""),
    truncated: preview.truncated || result.details.files.some((file) => file.diffTruncated),
  };
}

function structuredMatch(match: ReadonlyAppliedEditDetail): Static<typeof matchSchema> {
  const { linesTruncated, ...fields } = match;
  return {
    ...fields,
    lines: [...fields.lines],
    ...(linesTruncated === undefined ? {} : { linesTruncated }),
  };
}

function structuredFile(file: ReadonlyFileReceipt): Static<typeof fileReceiptSchema> {
  const { preview, moveTo, addedLines, deletedLines, matches, warnings, ...fields } = file;
  return {
    ...fields,
    matches: matches.map(structuredMatch),
    warnings: [...warnings],
    ...(preview === undefined ? {} : { preview }),
    ...(moveTo === undefined ? {} : { moveTo }),
    ...(addedLines === undefined ? {} : { addedLines }),
    ...(deletedLines === undefined ? {} : { deletedLines }),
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
  const outcome = verified > 0 || applied > 0 ? "Editing partially failed" : "Editing failed";
  const status = attention.length > 0 ? ` ${attention.join("; ")}.` : "";
  return `${outcome} (${verified} verified committed path${verified === 1 ? "" : "s"}).${status} Inspect error before retrying.`;
}

export function toolResult(result: EditingExecution): {
  content: { type: "text"; text: string }[];
  details: ApplyEditsBatchDetails;
  structuredContent: JsonValue;
  isError: boolean;
} {
  const preview = previewDiff(result);
  const content: { type: "text"; text: string }[] = [{ type: "text", text: result.summary }];
  if (preview !== undefined) {
    content.push({ type: "text", text: preview.text });
  }
  // The execution owns its details; give structuredContent an independent copy for hooks.
  const receipt = {
    modifiedFiles: [...result.details.modifiedFiles],
    files: result.details.files.map(structuredFile),
  };
  const structuredContent: Static<typeof receiptSchema> = {
    summary:
      result.details.error === undefined ? result.summary : nestedErrorSummary(result.details),
    modifiedFiles: receipt.modifiedFiles,
    ...(result.details.preview === true ? { preview: true } : {}),
    ...(result.details.error === undefined ? {} : { error: result.details.error }),
    ...(preview === undefined ? {} : { previewDiff: preview.text }),
    ...(preview?.truncated === true ? { previewDiffTruncated: true } : {}),
    files: receipt.files,
  };
  return {
    content,
    details: result.details,
    structuredContent,
    isError: result.details.error !== undefined,
  };
}
