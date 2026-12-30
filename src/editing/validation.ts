import { MAX_CHUNKS, validateText } from "../patch/source.ts";
import {
  MAX_EDITS_PER_FILE,
  MAX_BATCH_FILES,
  errorMessage,
  isRecord,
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
function validateEdits(edits: readonly ReadonlyTargetedEdit[]): void {
  const candidate: unknown = edits;
  if (!Array.isArray(candidate)) {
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
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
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
function validatePatch(input: Extract<MutationInput, { readonly kind: "patch" }>): void {
  const patch: unknown = input.patch;
  if (!isRecord(patch)) {
    throw new Error("patch must be an object");
  }
  validatePath(patch["path"]);
  if (!Array.isArray(patch["chunks"])) {
    throw new Error("patch.chunks must be an array");
  }
  if (patch["chunks"].length > MAX_CHUNKS) {
    throw new Error(`patch.chunks cannot contain more than ${MAX_CHUNKS} entries`);
  }
  if (patch["moveTo"] !== undefined) {
    validatePath(patch["moveTo"]);
  }
}
function validateMutation(input: MutationInput): void {
  const raw: unknown = input;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("File mutation input must be an object");
  }
  validatePath(input.path);
  switch (input.kind) {
    case "edit":
      validateEdits(input.edits);
      return;
    case "write":
      validateWrite(input);
      return;
    case "patch":
      validatePatch(input);
      return;
    case "delete":
      return;
    default:
      throw new Error('kind must be "edit", "write", "patch", or "delete"');
  }
}
export function validateBatch(files: readonly MutationInput[]): void {
  const candidate: unknown = files;
  if (!Array.isArray(candidate)) {
    throw new Error("files must be an array");
  }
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
