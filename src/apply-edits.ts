import { readPatch } from "./patch/parser.ts";
import { executeFileBatch } from "./editing/batch.ts";
import { parseBatchFiles, patchMutation } from "./editing/content-plan.ts";
import { failedExecution } from "./editing/receipts.ts";
import type {
  ReadonlyWriteFilesRequest,
  ReadonlyReplaceTextRequest,
  EditingExecution,
} from "./editing/contracts.ts";

import { resolveInputPath } from "./native-path.ts";

export { applyTargetedEdits } from "./editing/targeted.ts";
export { resolveInputPath };
export { MAX_EDITS_PER_FILE, MAX_BATCH_FILES } from "./editing/contracts.ts";
export type {
  InsertPosition,
  TargetedEdit,
  MatchStrategy,
  AppliedEditDetail,
  ApplyEditsDetails,
  FileStatus,
  FileReceipt,
  ApplyEditsBatchDetails,
  EditingExecution,
  ReplaceTextRequest,
  WriteFilesRequest,
} from "./editing/contracts.ts";

export async function replaceTextInFiles(
  input: ReadonlyReplaceTextRequest,
  cwd: string,
  signal?: AbortSignal,
  onProgress?: (summary: string) => void,
): Promise<EditingExecution> {
  const parsed = parseBatchFiles(input, "edit");
  if ("error" in parsed) {
    return failedExecution(parsed.error, parsed.preview, parsed.files, cwd, resolveInputPath);
  }
  return executeFileBatch(parsed.files, {
    cwd,
    preview: parsed.preview,
    signal,
    onProgress,
  });
}

export async function writeFiles(
  input: ReadonlyWriteFilesRequest,
  cwd: string,
  signal?: AbortSignal,
  onProgress?: (summary: string) => void,
): Promise<EditingExecution> {
  const parsed = parseBatchFiles(input, "rewrite");
  if ("error" in parsed) {
    return failedExecution(parsed.error, parsed.preview, parsed.files, cwd, resolveInputPath);
  }
  return executeFileBatch(parsed.files, {
    cwd,
    preview: parsed.preview,
    signal,
    onProgress,
  });
}

export async function applyPatchToFiles(
  input: string,
  cwd: string,
  preview = false,
  signal?: AbortSignal,
  onProgress?: (summary: string) => void,
): Promise<EditingExecution> {
  try {
    return await executeFileBatch(readPatch(input).operations.map(patchMutation), {
      cwd,
      preview,
      signal,
      onProgress,
      duplicateTargetHint:
        'A patch can name each file once. Use one Update File section, or write_files with mode: "replace" to rewrite a file.',
    });
  } catch (error) {
    return failedExecution(error, preview);
  }
}
