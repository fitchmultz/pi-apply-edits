import { FILE_HEADERS_ONLY, formatPatch, structuredPatch, type StructuredPatch } from "diff";
import type { ReadonlyApplyEditsDetails as ApplyEditsDetails } from "./contracts.ts";
import { countTextLines } from "./text.ts";

const PATCH_OPTIONS = { context: 3, maxEditLength: 4_000 };
const MAX_DIFF_BYTES = 1024 * 1024;
export const MAX_DIFF_LINES = 20_000;
const OMITTED_DIFF: BoundedPatch = {
  diff: "",
  diffTruncated: true,
};

export type BoundedPatch = Pick<
  ApplyEditsDetails,
  "diff" | "diffTruncated" | "addedLines" | "deletedLines"
>;

export interface DiffInput {
  readonly path: string;
  readonly newPath?: string;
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
  if (
    lines > MAX_DIFF_LINES ||
    (lines > PATCH_OPTIONS.maxEditLength && exceedsMaxEditLength(oldText, newText))
  ) {
    return OMITTED_DIFF;
  }
  return lines;
}

function computeBoundedDiff(input: DiffInput, bytes: number): BoundedPatch {
  const precheck = precheckDiff(input, bytes);
  if (typeof precheck !== "number") {
    return precheck;
  }
  return computeDiff(input);
}

function countDiffTokens(text: string): {
  readonly counts: Map<string, number>;
  readonly total: number;
} {
  const counts = new Map<string, number>();
  let total = 0;
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    const end = nl === -1 ? text.length : nl + 1;
    const token = text.slice(start, end);
    counts.set(token, (counts.get(token) ?? 0) + 1);
    total++;
    start = end;
  }
  return { counts, total };
}

/** Exact O(N) multiset lower bound on Myers edit distance for `diffLines` tokenization. */
function exceedsMaxEditLength(oldText: string, newText: string): boolean {
  const { counts, total } = countDiffTokens(oldText);
  let remainingOld = total;
  let unmatchedNew = 0;
  let start = 0;
  while (start < newText.length) {
    const nl = newText.indexOf("\n", start);
    const end = nl === -1 ? newText.length : nl + 1;
    const token = newText.slice(start, end);
    const count = counts.get(token);
    if (count !== undefined && count > 0) {
      counts.set(token, count - 1);
      remainingOld--;
    } else {
      unmatchedNew++;
      if (unmatchedNew > PATCH_OPTIONS.maxEditLength) {
        return true;
      }
    }
    start = end;
  }
  return remainingOld + unmatchedNew > PATCH_OPTIONS.maxEditLength;
}

/** Compute a patch after precheckDiff has screened the input, including before worker dispatch. */
export function computeDiff({ path, newPath, oldText, newText }: DiffInput): BoundedPatch {
  const patch = structuredPatch(
    path,
    newPath ?? path,
    oldText,
    newText,
    undefined,
    undefined,
    PATCH_OPTIONS,
  );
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
