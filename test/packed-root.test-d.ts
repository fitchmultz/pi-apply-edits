import {
  applyPatchToFiles,
  formatEditingReceipt,
  replaceTextInFiles,
  writeFiles,
  type EditingExecution,
  type PatchParameters,
  type ReplaceTextRequest,
  type WriteFilesRequest,
} from "@fitchmultz/pi-apply-edits";

export const replaceRequest: ReplaceTextRequest = {
  files: [{ path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }],
};
export const writeRequest: WriteFilesRequest = {
  files: [{ path: "b.txt", content: "hello", mode: "create" }],
};
export const operations = {
  applyPatchToFiles,
  formatEditingReceipt,
  replaceTextInFiles,
  writeFiles,
};
export type Execution = EditingExecution;

// @ts-expect-error: An omitted preview flag is distinct from an explicit undefined.
export const invalidPreview: PatchParameters = { input: "", preview: undefined };
