import { validateText } from "../patch/source.ts";
import {
  MAX_EDITS_PER_FILE,
  MAX_BATCH_FILES,
  errorMessage,
  type MutationInput,
  type ReadonlyTargetedEdit,
} from "./contracts.ts";
import { validateEdit } from "./targeted.ts";

function optionalBoolean(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`${field} must be a boolean`);
  }
}
function validatePath(path: unknown): void {
  if (typeof path !== "string" || path.length === 0) {
    throw new Error("path must be a non-empty string");
  }
  validateText(path, "path");
}
function isArrayValue(value: unknown): boolean {
  return Array.isArray(value);
}
/** Copy the list before progress callbacks can append edits to a later file.
 * Leave malformed and oversized inputs to batch validation without expanding them. */
export function snapshotEdits(
  edits: readonly ReadonlyTargetedEdit[],
): readonly ReadonlyTargetedEdit[] {
  return isArrayValue(edits) && edits.length <= MAX_EDITS_PER_FILE ? [...edits] : edits;
}
function validateEdits(edits: readonly ReadonlyTargetedEdit[]): void {
  if (!isArrayValue(edits)) {
    throw new Error("edits must be an array");
  }
  if (edits.length === 0) {
    throw new Error("edits must contain at least one replacement");
  }
  if (edits.length > MAX_EDITS_PER_FILE) {
    throw new Error(`edits cannot contain more than ${MAX_EDITS_PER_FILE} entries`);
  }
  for (const [index, edit] of edits.entries()) {
    const raw: unknown = edit;
    if (typeof raw !== "object" || raw === null) {
      throw new Error(`edits[${index}] must be an object`);
    }
    validateEdit(edit, index);
  }
}
function validateWrite(input: Extract<MutationInput, { readonly kind: "write" }>): void {
  const mode: unknown = input.mode;
  if (mode !== "create" && mode !== "replace") {
    throw new Error('mode must be "create" or "replace"');
  }
  validateText(input.content, "content");
  optionalBoolean(input.preserveFormatting, "preserveFormatting");
}
function validateMutation(input: MutationInput): void {
  validatePath(input.path);
  switch (input.kind) {
    case "edit":
      validateEdits(input.edits);
      return;
    case "write":
      validateWrite(input);
      return;
    case "patch":
    case "delete":
      return;
  }
}
export function validateBatch(files: readonly MutationInput[]): void {
  if (files.length === 0 || files.length > MAX_BATCH_FILES) {
    throw new Error(`files must contain 1–${MAX_BATCH_FILES} entries`);
  }
  for (const [index, file] of files.entries()) {
    try {
      validateMutation(file);
    } catch (cause) {
      throw new Error(`files[${index}]: ${errorMessage(cause)}`, { cause });
    }
  }
}
