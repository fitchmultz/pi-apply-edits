import { FILE_HEADERS_ONLY, formatPatch, structuredPatch, type StructuredPatch } from "diff";
import type { ReadonlyApplyEditsDetails as ApplyEditsDetails } from "./contracts.ts";

const PATCH_OPTIONS = { context: 3, timeout: 100, maxEditLength: 4_000 };
export const OMITTED_DIFF = {
  diff: "",
  diffTruncated: true,
  addedLines: undefined,
  deletedLines: undefined,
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
