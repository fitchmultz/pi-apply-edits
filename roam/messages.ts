import { formatNumber } from "@earendil-works/pi-roam/v1";
import { applyEditsPlugin } from "./plugin.ts";

function formatCallSummary(
  firstVerb: string,
  laterVerb: string,
  singular: string,
  plural: string,
  count: number,
  place: "first" | "later",
): string {
  const verb = place === "first" ? firstVerb : laterVerb;
  const noun = count === 1 ? singular : `${formatNumber(count)} ${plural}`;
  return `${verb} ${noun}`;
}

function formatFileCount(singular: string, pluralPrefix: string, count: number): string {
  return count === 1 ? singular : `${pluralPrefix} ${formatNumber(count)} files`;
}

/** The Apply Edits plugin's user-facing messages. */
export const messages = applyEditsPlugin.messages({
  en: {
    kindTitle: "Apply Edits",
    toolsNote:
      "Agents patch, edit, write, and preview files on the machine their session works on.",
    hiddenLine: "Disabled here: agents here and below get no Apply Edits tools.",
    toolApplyPatch: "Apply patches",
    toolApplyPatchLine: "Create, update, move, and delete files with unified patch blocks.",
    toolReplaceText: "Replace text",
    toolReplaceTextLine: "Apply targeted literal, anchor, and range edits across files.",
    toolWriteFiles: "Write files",
    toolWriteFilesLine: "Create new files or replace existing files with full content.",

    cardPatched: (file: string) => `Patched ${file}`,
    cardPatching: (file: string) => `Patching ${file}`,
    cardPatchedFiles: (count: number) => formatFileCount("Patched 1 file", "Patched", count),
    cardPatchingFiles: (count: number) => formatFileCount("Patching 1 file", "Patching", count),
    cardPatchedNothing: "Patched files",
    cardPatchingNothing: "Patching files",
    cardPreviewedPatch: (file: string) => `Previewed patch on ${file}`,
    cardPreviewingPatch: (file: string) => `Previewing patch on ${file}`,
    cardPreviewedPatchFiles: (count: number) =>
      formatFileCount("Previewed patch on 1 file", "Previewed patch on", count),
    cardPreviewingPatchFiles: (count: number) =>
      formatFileCount("Previewing patch on 1 file", "Previewing patch on", count),
    cardPreviewedPatchNothing: "Previewed patch",
    cardPreviewingPatchNothing: "Previewing patch",
    cardPatchFailed: (file: string) => `Patch failed on ${file}`,
    cardPatchFailedFiles: (count: number) =>
      formatFileCount("Patch failed on 1 file", "Patch failed on", count),
    cardPatchFailedNothing: "Patch failed",
    cardPreviewPatchFailed: (file: string) => `Patch preview failed on ${file}`,
    cardPreviewPatchFailedFiles: (count: number) =>
      formatFileCount("Patch preview failed on 1 file", "Patch preview failed on", count),
    cardPreviewPatchFailedNothing: "Patch preview failed",

    cardEdited: (file: string) => `Edited ${file}`,
    cardEditing: (file: string) => `Editing ${file}`,
    cardEditedFiles: (count: number) => formatFileCount("Edited 1 file", "Edited", count),
    cardEditingFiles: (count: number) => formatFileCount("Editing 1 file", "Editing", count),
    cardEditedNothing: "Edited files",
    cardEditingNothing: "Editing files",
    cardPreviewedEdit: (file: string) => `Previewed edit on ${file}`,
    cardPreviewingEdit: (file: string) => `Previewing edit on ${file}`,
    cardPreviewedEditFiles: (count: number) =>
      formatFileCount("Previewed edit on 1 file", "Previewed edit on", count),
    cardPreviewingEditFiles: (count: number) =>
      formatFileCount("Previewing edit on 1 file", "Previewing edit on", count),
    cardPreviewedEditNothing: "Previewed edit",
    cardPreviewingEditNothing: "Previewing edit",
    cardEditFailed: (file: string) => `Edit failed on ${file}`,
    cardEditFailedFiles: (count: number) =>
      formatFileCount("Edit failed on 1 file", "Edit failed on", count),
    cardEditFailedNothing: "Edit failed",
    cardPreviewEditFailed: (file: string) => `Edit preview failed on ${file}`,
    cardPreviewEditFailedFiles: (count: number) =>
      formatFileCount("Edit preview failed on 1 file", "Edit preview failed on", count),
    cardPreviewEditFailedNothing: "Edit preview failed",

    cardWrote: (file: string) => `Wrote ${file}`,
    cardWriting: (file: string) => `Writing ${file}`,
    cardWroteFiles: (count: number) => formatFileCount("Wrote 1 file", "Wrote", count),
    cardWritingFiles: (count: number) => formatFileCount("Writing 1 file", "Writing", count),
    cardWroteNothing: "Wrote files",
    cardWritingNothing: "Writing files",
    cardPreviewedWrite: (file: string) => `Previewed write on ${file}`,
    cardPreviewingWrite: (file: string) => `Previewing write on ${file}`,
    cardPreviewedWriteFiles: (count: number) =>
      formatFileCount("Previewed write on 1 file", "Previewed write on", count),
    cardPreviewingWriteFiles: (count: number) =>
      formatFileCount("Previewing write on 1 file", "Previewing write on", count),
    cardPreviewedWriteNothing: "Previewed write",
    cardPreviewingWriteNothing: "Previewing write",
    cardWriteFailed: (file: string) => `Write failed on ${file}`,
    cardWriteFailedFiles: (count: number) =>
      formatFileCount("Write failed on 1 file", "Write failed on", count),
    cardWriteFailedNothing: "Write failed",
    cardPreviewWriteFailed: (file: string) => `Write preview failed on ${file}`,
    cardPreviewWriteFailedFiles: (count: number) =>
      formatFileCount("Write preview failed on 1 file", "Write preview failed on", count),
    cardPreviewWriteFailedNothing: "Write preview failed",

    appliedPatches: (count: number, place: "first" | "later") =>
      formatCallSummary("Applied", "applied", "a patch", "patches", count, place),
    ranTextReplacements: (count: number, place: "first" | "later") =>
      formatCallSummary("Ran", "ran", "a text replacement", "text replacements", count, place),
    ranWriteBatches: (count: number, place: "first" | "later") =>
      formatCallSummary("Ran", "ran", "a write batch", "write batches", count, place),

    preview: "Preview",
    previewNote: "Read-only preview; no files were modified.",
    applied: "Applied",
    unchanged: "Unchanged",
    failed: "Failed",
    unattempted: "Unattempted",
    uncertain: "Uncertain",
    warnings: "Warnings",
    error: "Error",
    changes: "Changes",
    diffTruncated: "Diff omitted because the input or diff exceeded the bounded budget.",
    copy: "Copy",
    openFile: (path: string) => `Open ${path}`,
    openLine: (line: number) => `Open line ${formatNumber(line)}`,
    showAllLines: (count: number) =>
      count === 1 ? "Show all" : `Show all ${formatNumber(count)} lines`,
    showFirstLines: (count: number) => `Show the first ${formatNumber(count)} lines`,
  },
});
