import {
  MAX_EDITS_PER_FILE,
  MAX_BATCH_FILES,
  errorMessage,
  isRecord,
  type MutationInput,
  type TextEditResult,
  type ReadonlyTargetedEdit,
  type UnreachedFile,
} from "./contracts.ts";
import { isReceiptPath, targetedEditCount } from "./receipts.ts";
import { preparePreview } from "./schemas.ts";
import { editTargetedText } from "./targeted.ts";
import {
  convertLineEndings,
  countLeadingBomCharacters,
  detectLineEnding,
  uniformLineEnding,
  type decodeText,
} from "./text.ts";
import type { ReadonlyPatchOperation, ReadonlyPatchUpdate } from "../patch/source.ts";
import { applyPatchUpdate } from "../patch/update.ts";
/**
 * Marks a per-file content or target-existence planning failure (missing/ambiguous match,
 * missing edit target, or existing create target) that can be isolated
 * from other valid files in a multi-file batch. Filesystem, permission, security, alias, and
 * path-budget failures stay batch-fatal and write nothing.
 */
export class FileContentPlanError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "FileContentPlanError";
  }
}

function asContentPlanError(error: unknown): FileContentPlanError {
  return error instanceof FileContentPlanError
    ? error
    : new FileContentPlanError(errorMessage(error), { cause: error });
}

export type EntryMutationInput =
  | Extract<MutationInput, { readonly kind: "delete" }>
  | (Extract<MutationInput, { readonly kind: "patch" }> & {
      readonly patch: ReadonlyPatchUpdate & { readonly moveTo: string };
    });
export type ContentMutationInput = Exclude<MutationInput, { readonly kind: "delete" }>;

export interface ContentUpdate extends TextEditResult {
  readonly operation: "edit" | "rewrite" | "patch";
}

export function isEntryMutation(input: MutationInput): input is EntryMutationInput {
  return input.kind === "delete" || (input.kind === "patch" && input.patch.moveTo !== undefined);
}

export function applyPatchContent(originalText: string, patch: ReadonlyPatchUpdate): ContentUpdate {
  try {
    const result = applyPatchUpdate(originalText, patch);
    return {
      text: result.text,
      matches: result.matches.map((match, index) => ({
        index,
        strategy: match.strategy,
        replacements: 1,
        lines: [match.line],
      })),
      operation: "patch",
    };
  } catch (error) {
    throw asContentPlanError(error);
  }
}

function applyTargetedContent(
  edits: readonly ReadonlyTargetedEdit[],
  original: ReturnType<typeof decodeText>,
  displayPath: string,
): ContentUpdate {
  let result: ReturnType<typeof editTargetedText>;
  try {
    result = editTargetedText(original.body, edits, displayPath);
  } catch (error) {
    throw asContentPlanError(error);
  }
  if (countLeadingBomCharacters(result.text) > countLeadingBomCharacters(original.body)) {
    throw new FileContentPlanError(
      `Targeted edits would move or add U+FEFF to the start of ${displayPath}. Use write_files with preserveFormatting: false for an exact encoding change. No changes were written.`,
    );
  }
  return {
    text: `${original.hadBom ? "\uFEFF" : ""}${result.text}`,
    matches: result.matches,
    operation: "edit",
  };
}

function formattedBody(content: string, original: string): string {
  const ending = detectLineEnding(original);
  const uniform = ending === "\n" ? !content.includes("\r") : uniformLineEnding(content) === ending;
  return uniform ? content : convertLineEndings(content, ending);
}

export function computeContentUpdate(
  input: ContentMutationInput,
  original: ReturnType<typeof decodeText>,
  exists: boolean,
  displayPath: string,
): ContentUpdate {
  switch (input.kind) {
    case "patch":
      return applyPatchContent(original.text, input.patch);
    case "edit":
      return applyTargetedContent(input.edits, original, displayPath);
    case "write": {
      const preserve = exists && input.preserveFormatting !== false;
      const body = preserve ? formattedBody(input.content, original.body) : input.content;
      const bom = preserve && original.hadBom && !body.startsWith("\uFEFF") ? "\uFEFF" : "";
      return { text: bom + body, matches: [], operation: "rewrite" };
    }
  }
}

export function assertExistingSourceMode(
  input: ContentMutationInput,
  exists: boolean,
  displayPath: string,
): void {
  if (exists) {
    if (input.kind === "write" && input.mode === "create") {
      throw new FileContentPlanError(
        `File now exists: ${displayPath}. Create mode refuses to overwrite an existing target. No changes were written.`,
      );
    }
    return;
  }
  if (input.kind !== "write") {
    throw new FileContentPlanError(
      `Cannot edit missing file ${displayPath}. Use write_files with mode: "create" to create it.`,
    );
  }
  if (input.mode === "replace") {
    throw new FileContentPlanError(
      `File does not exist: ${displayPath}. Use write_files with mode: "create" to create it. No changes were written.`,
    );
  }
}

function readUnreachedField<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return;
  }
}

function unreachedInputs(files: unknown, fallback: "edit" | "rewrite"): UnreachedFile[] {
  const items = readUnreachedField(() => (Array.isArray(files) ? files : undefined));
  if (items === undefined) {
    return [];
  }
  const evidence: UnreachedFile[] = [];
  const length = readUnreachedField(() => items.length) ?? 0;
  for (let index = 0; index < length; index++) {
    const file = readUnreachedField(() => {
      const value: unknown = items[index];
      return isRecord(value) ? value : undefined;
    });
    if (file === undefined) {
      continue;
    }
    const path = readUnreachedField(() => file["path"]);
    if (!isReceiptPath(path)) {
      continue;
    }
    evidence.push({
      path,
      operation:
        fallback === "rewrite" && readUnreachedField(() => file["mode"]) === "create"
          ? "create"
          : fallback,
      editsRequested:
        fallback === "edit"
          ? (readUnreachedField(() =>
              targetedEditCount(Object.getOwnPropertyDescriptor(file, "edits")?.value),
            ) ?? 0)
          : 1,
    });
  }
  return evidence;
}

function parseRawTargetedEdit(
  rawEdit: unknown,
  fileIndex: number,
  editIndex: number,
): ReadonlyTargetedEdit {
  const message = `files[${fileIndex}].edits[${editIndex}] must contain string oldText and newText fields`;
  if (!isRecord(rawEdit)) {
    throw new Error(message);
  }
  const { oldText, newText } = rawEdit;
  if (typeof oldText !== "string" || typeof newText !== "string") {
    throw new Error(message);
  }
  const endText = rawEdit["endText"];
  if (endText !== undefined && typeof endText !== "string") {
    throw new Error(`files[${fileIndex}].edits[${editIndex}].endText must be a string`);
  }
  const all = rawEdit["all"];
  if (all !== undefined && typeof all !== "boolean") {
    throw new Error(`files[${fileIndex}].edits[${editIndex}].all must be a boolean`);
  }
  const insert = rawEdit["insert"];
  if (insert !== undefined && insert !== "before" && insert !== "after") {
    throw new Error(`files[${fileIndex}].edits[${editIndex}].insert must be "before" or "after"`);
  }
  return {
    oldText,
    newText,
    ...(endText === undefined ? {} : { endText }),
    ...(all === undefined ? {} : { all }),
    ...(insert === undefined ? {} : { insert }),
  };
}

function replaceMutation(file: unknown, index: number): MutationInput {
  if (!isRecord(file)) {
    throw new Error(`files[${index}]: File mutation input must be an object`);
  }
  const path = file["path"];
  if (typeof path !== "string") {
    throw new Error(`files[${index}]: path must be a non-empty string`);
  }
  const rawEdits = file["edits"];
  if (!Array.isArray(rawEdits)) {
    throw new Error(`files[${index}]: edits must be an array`);
  }
  if (rawEdits.length > MAX_EDITS_PER_FILE) {
    throw new Error(
      `files[${index}]: edits cannot contain more than ${MAX_EDITS_PER_FILE} entries`,
    );
  }
  const edits: ReadonlyTargetedEdit[] = [];
  for (const [editIndex, rawEdit] of rawEdits.entries()) {
    edits.push(parseRawTargetedEdit(rawEdit, index, editIndex));
  }
  return { kind: "edit", path, edits };
}

function writeMutation(file: unknown, index: number): MutationInput {
  if (!isRecord(file)) {
    throw new Error(`files[${index}]: File mutation input must be an object`);
  }
  const path = file["path"];
  if (typeof path !== "string") {
    throw new Error(`files[${index}]: path must be a non-empty string`);
  }
  const mode = file["mode"];
  if (mode !== "create" && mode !== "replace") {
    throw new Error(`files[${index}]: mode must be "create" or "replace"`);
  }
  const content = file["content"];
  if (typeof content !== "string") {
    throw new Error(`files[${index}]: content must be a string`);
  }
  const preserveFormatting = file["preserveFormatting"];
  if (preserveFormatting !== undefined && typeof preserveFormatting !== "boolean") {
    throw new Error(`files[${index}]: preserveFormatting must be a boolean`);
  }
  return {
    kind: "write",
    path,
    content,
    mode,
    preserveFormatting,
  };
}

export function patchMutation(operation: ReadonlyPatchOperation): MutationInput {
  switch (operation.kind) {
    case "add":
      return {
        kind: "write",
        path: operation.path,
        content: operation.content,
        mode: "create",
      };
    case "delete":
      return { kind: "delete", path: operation.path };
    case "update":
      return { kind: "patch", path: operation.path, patch: operation };
  }
}

export function parseBatchFiles(
  raw: unknown,
  fallback: "edit" | "rewrite",
):
  | { readonly preview: boolean; readonly files: MutationInput[] }
  | { readonly preview: boolean; readonly error: unknown; readonly files: UnreachedFile[] } {
  let preview = false;
  let rawFiles: unknown;
  try {
    if (!isRecord(raw)) {
      throw new Error("files must be an array");
    }
    try {
      preview = preparePreview({ preview: raw["preview"] }).preview === true;
    } catch (error) {
      rawFiles = readUnreachedField(() => raw["files"]);
      throw error;
    }
    rawFiles = raw["files"];
    if (!Array.isArray(rawFiles)) {
      throw new Error("files must be an array");
    }
    if (rawFiles.length > MAX_BATCH_FILES) {
      throw new Error(`files must contain 1–${MAX_BATCH_FILES} entries`);
    }
    const parseFile = fallback === "edit" ? replaceMutation : writeMutation;
    const files: MutationInput[] = [];
    for (let index = 0; index < rawFiles.length; index++) {
      files.push(parseFile(rawFiles[index], index));
    }
    return { preview, files };
  } catch (error) {
    return { error, preview, files: unreachedInputs(rawFiles, fallback) };
  }
}
