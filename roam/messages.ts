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
    toolApplyPatchLine: "Create, update, move, and delete files with patches.",
    toolReplaceText: "Replace text",
    toolReplaceTextLine: "Edit matching text across one or more files.",
    toolWriteFiles: "Write files",
    toolWriteFilesLine: "Create new files or replace existing ones.",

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
    cardPatch: (file: string) => `Patch ${file}`,
    cardPatchFiles: (count: number) => formatFileCount("Patch 1 file", "Patch", count),
    cardPatchNothing: "Patch files",
    cardPreviewPatch: (file: string) => `Preview patch on ${file}`,
    cardPreviewPatchFiles: (count: number) =>
      formatFileCount("Preview patch on 1 file", "Preview patch on", count),
    cardPreviewPatchNothing: "Preview patch",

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
    cardEdit: (file: string) => `Edit ${file}`,
    cardEditFiles: (count: number) => formatFileCount("Edit 1 file", "Edit", count),
    cardEditNothing: "Edit files",
    cardPreviewEdit: (file: string) => `Preview edit on ${file}`,
    cardPreviewEditFiles: (count: number) =>
      formatFileCount("Preview edit on 1 file", "Preview edit on", count),
    cardPreviewEditNothing: "Preview edit",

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
    cardWrite: (file: string) => `Write ${file}`,
    cardWriteFiles: (count: number) => formatFileCount("Write 1 file", "Write", count),
    cardWriteNothing: "Write files",
    cardPreviewWrite: (file: string) => `Preview write on ${file}`,
    cardPreviewWriteFiles: (count: number) =>
      formatFileCount("Preview write on 1 file", "Preview write on", count),
    cardPreviewWriteNothing: "Preview write",

    appliedPatches: (count: number, place: "first" | "later") =>
      formatCallSummary("Ran", "ran", "a patch", "patches", count, place),
    ranTextReplacements: (count: number, place: "first" | "later") =>
      formatCallSummary("Ran", "ran", "a text replacement", "text replacements", count, place),
    ranWriteBatches: (count: number, place: "first" | "later") =>
      formatCallSummary("Ran", "ran", "a write batch", "write batches", count, place),

    preview: "Preview",
    previewNote: "Read-only preview. No files were changed.",
    applied: "Applied",
    unchanged: "Unchanged",
    failed: "Failed",
    unattempted: "Unattempted",
    uncertain: "Uncertain",
    deleted: "Deleted",
    created: "Created",
    moved: "Moved",
    rewritten: "Rewritten",
    updated: "Updated",
    wouldDelete: "Would delete",
    wouldCreate: "Would create",
    wouldMove: "Would move",
    wouldRewrite: "Would rewrite",
    wouldUpdate: "Would update",
    requested: "Change requested",
    deleteRequested: "Delete requested",
    createRequested: "Create requested",
    moveRequested: "Move requested",
    rewriteRequested: "Rewrite requested",
    updateRequested: "Update requested",
    canceled: "Canceled",
    movedTo: "moved to",
    warnings: "Warnings",
    error: "Error",
    changes: "Changes",
    plannedChanges: "Planned changes",
    content: "Content",
    diffTruncated: "Diff omitted because this change is too large to show.",
    copy: "Copy",
    openFile: (path: string) => `Open ${path}`,
    openLine: (line: number) => `Open line ${formatNumber(line)}`,
    showAllLines: (count: number) =>
      count === 1 ? "Show all" : `Show all ${formatNumber(count)} lines`,
    showFirstLines: (count: number) => `Show the first ${formatNumber(count)} lines`,
  },
});
