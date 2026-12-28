import { FILE_HEADERS_ONLY, formatPatch, structuredPatch, type StructuredPatch } from "diff";
import type { ReadonlyApplyEditsDetails as ApplyEditsDetails } from "./contracts.ts";
import { countTextLines } from "./text.ts";

const PATCH_OPTIONS = { context: 3, timeout: 100, maxEditLength: 4_000 };
export const MAX_DIFF_BYTES = 1024 * 1024;
export const MAX_DIFF_LINES = 20_000;
export const OMITTED_DIFF: BoundedPatch = {
  diff: "",
  diffTruncated: true,
};

export type BoundedPatch = Pick<
  ApplyEditsDetails,
  "diff" | "diffTruncated" | "addedLines" | "deletedLines"
>;

export interface DiffInput {
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
}

export interface DiffExecutor {
  patch: (input: DiffInput, bytes: number) => Promise<BoundedPatch>;
}

export function createSyncDiffExecutor(): DiffExecutor {
  return {
    patch: async (input, bytes) => computeBoundedDiff(input, bytes),
  };
}

/** Returns a short-circuit patch when unchanged or over budget, otherwise the combined line count. */
export function precheckDiff(input: DiffInput, bytes: number): BoundedPatch | number {
  const { oldText, newText } = input;
  if (oldText === newText) {
    return { diff: "", diffTruncated: false, addedLines: 0, deletedLines: 0 };
  }
  if (bytes > MAX_DIFF_BYTES) {
    return OMITTED_DIFF;
  }
  const lines = countTextLines(oldText) + countTextLines(newText);
  if (lines > MAX_DIFF_LINES) {
    return OMITTED_DIFF;
  }
  return lines;
}

export function computeBoundedDiff(input: DiffInput, bytes: number): BoundedPatch {
  const precheck = precheckDiff(input, bytes);
  if (typeof precheck !== "number") {
    return precheck;
  }
  return computeDiff(input);
}

export function computeDiff({ path, oldText, newText }: DiffInput): BoundedPatch {
  const patch = structuredPatch(path, path, oldText, newText, undefined, undefined, PATCH_OPTIONS);
  if (patch === undefined) {
    return OMITTED_DIFF;
  }
  return formatBoundedPatch(patch);
}

function formatBoundedPatch(patch: StructuredPatch): BoundedPatch {
  let addedLines = 0;
  let deletedLines = 0;
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) {
        addedLines++;
      } else if (line.startsWith("-")) {
        deletedLines++;
      }
    }
  }
  return {
    diff: formatPatch(patch, FILE_HEADERS_ONLY),
    diffTruncated: false,
    addedLines,
    deletedLines,
  };
}
