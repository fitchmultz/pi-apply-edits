import { lstat } from "node:fs/promises";
import {
  assertSafeToReplace,
  assertSnapshotCurrent,
  captureSnapshot,
  captureEntrySnapshot,
  planEntryMove,
  planNewFile,
  publishEntryDelete,
  publishEntryMove,
  publishReplacement,
  publishNewFile,
  throwIfAborted,
} from "../file-system.ts";
import type { ReadonlyFileSnapshot, ReadonlyNewFilePlan } from "../fs/contracts.ts";
import {
  assertPlannedPathBudget,
  assertReplacementPathBudget,
  assertCreatePathBudget,
} from "../path-budget.ts";
import { applyPatchUpdate } from "../patch.ts";
import type { ReadonlyPatchUpdate } from "../patch/source.ts";
import { displayPathFor, resolveInputPath } from "../native-path.ts";
import {
  decodeText,
  countLeadingBomCharacters,
  detectLineEnding,
  uniformLineEnding,
  convertLineEndings,
} from "./text.ts";
import { editTargetedText } from "./targeted.ts";
import {
  errorMessage,
  required,
  type MutationInput,
  type PlannedMutation,
  type ExecutionOptions,
  type TextEditResult,
  type ApplyEditsDetails,
  type ReadonlyTargetedEdit,
} from "./contracts.ts";

/**
 * Marks a per-file content or target-existence planning failure (missing/ambiguous match,
 * invalid edit options, missing edit target, or existing create target) that can be isolated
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

type Draft = PlannedMutation & {
  readonly originalText: string;
  readonly nextText: string;
};

type EntryMutationInput = Extract<MutationInput, { readonly kind: "delete" | "patch" }>;
type ContentMutationInput = Exclude<MutationInput, { readonly kind: "delete" }>;

export function isEntryMutation(input: MutationInput): input is EntryMutationInput {
  return input.kind === "delete" || (input.kind === "patch" && input.patch.moveTo !== undefined);
}

function patchResult(original: string, patch: ReadonlyPatchUpdate): TextEditResult {
  try {
    const result = applyPatchUpdate(original, patch);
    return {
      text: result.text,
      matches: result.matches.map((match, index) => ({
        index,
        strategy: match.strategy,
        replacements: 1,
        lines: [match.line],
      })),
    };
  } catch (error) {
    throw asContentPlanError(error);
  }
}
async function assertMissingMoveDestination(
  moveTo: string,
  options: ExecutionOptions,
): Promise<void> {
  const destinationPath = resolveInputPath(moveTo, options.cwd);
  const moveDisplay = displayPathFor(destinationPath, options.cwd);
  assertPlannedPathBudget(moveDisplay, [destinationPath]);
  const destinationPlan = await planNewFile(destinationPath, !options.preview);
  if (await targetExists(destinationPlan.targetPath)) {
    throw new Error(
      `Move destination already exists: ${destinationPlan.inputPath}. No changes were written.`,
    );
  }
  if (!options.preview) {
    assertCreatePathBudget(destinationPlan, moveDisplay);
  }
}
async function planEntry(
  input: EntryMutationInput,
  inputPath: string,
  options: ExecutionOptions,
  recordSize: (bytes: number) => void,
): Promise<Draft> {
  const displayPath = displayPathFor(inputPath, options.cwd);
  const entry = await captureEntrySnapshot(inputPath, !options.preview);
  if (entry === undefined) {
    if (input.kind === "patch" && input.patch.moveTo !== undefined) {
      await assertMissingMoveDestination(input.patch.moveTo, options);
    }
    throw new FileContentPlanError(`File does not exist: ${displayPath}. No changes were written.`);
  }
  recordSize(Number(entry.stats.size));
  const hasChunks = chunkCount(input) > 0;
  if (hasChunks && entry.symbolicLink) {
    throw new Error(
      `Cannot edit link-target content while moving the link entry ${displayPath}. Use separate calls.`,
    );
  }
  const movePlan =
    input.kind === "patch" && input.patch.moveTo !== undefined
      ? await planEntryMove(
          entry,
          resolveInputPath(input.patch.moveTo, options.cwd),
          options.signal,
          options.preview,
        )
      : undefined;
  const content = await entryContent(input, inputPath, options, recordSize);
  const planned = {
    inputPath,
    displayPath,
    nextBytes: content.nextBytes,
    originalText: content.originalText,
    nextText: content.nextText,
    matches: content.matches,
  };
  return movePlan === undefined
    ? { ...planned, operation: "delete", entry }
    : { ...planned, operation: "move", movePlan, snapshot: content.snapshot };
}
function chunkCount(input: EntryMutationInput): number {
  return input.kind === "patch" ? input.patch.chunks.length : 0;
}
async function entryContent(
  input: EntryMutationInput,
  path: string,
  options: ExecutionOptions,
  recordSize: (bytes: number) => void,
): Promise<{
  readonly snapshot: ReadonlyFileSnapshot | undefined;
  readonly originalText: string;
  readonly nextText: string;
  readonly nextBytes: Buffer;
  readonly matches: TextEditResult["matches"];
}> {
  const snapshot =
    chunkCount(input) > 0 ? await captureSnapshot(path, !options.preview) : undefined;
  if (snapshot === undefined || input.kind !== "patch") {
    return { snapshot, originalText: "", nextText: "", nextBytes: Buffer.alloc(0), matches: [] };
  }
  recordSize(snapshot.bytes.length);
  const originalText = decodeText(snapshot.bytes, displayPathFor(path, options.cwd)).text;
  let result: TextEditResult;
  try {
    result = patchResult(originalText, input.patch);
  } catch (error) {
    if (error instanceof FileContentPlanError && !options.preview) {
      await assertSafeToReplace(snapshot, options.signal);
    }
    throw error;
  }
  return {
    snapshot,
    originalText,
    nextText: result.text,
    nextBytes: Buffer.from(result.text, "utf8"),
    matches: result.matches,
  };
}
function assertSourceMode(
  input: ContentMutationInput,
  snapshot: ReadonlyFileSnapshot | undefined,
  displayPath: string,
): void {
  if (snapshot !== undefined) {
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
interface ContentUpdate extends TextEditResult {
  readonly operation: Extract<ApplyEditsDetails["operation"], "edit" | "rewrite" | "patch">;
}
function updatedText(
  input: ContentMutationInput,
  original: ReturnType<typeof decodeText>,
  exists: boolean,
  path: string,
): ContentUpdate {
  switch (input.kind) {
    case "patch":
      return { ...patchResult(original.text, input.patch), operation: "patch" };
    case "edit":
      return targetedContent(input.edits, original, path);
    case "write":
      return rewriteContent(input, original, exists);
  }
}
function targetedContent(
  edits: readonly ReadonlyTargetedEdit[],
  original: ReturnType<typeof decodeText>,
  path: string,
): ContentUpdate {
  let result: TextEditResult;
  try {
    result = editTargetedText(original.body, edits, path);
  } catch (error) {
    throw asContentPlanError(error);
  }
  if (countLeadingBomCharacters(result.text) > countLeadingBomCharacters(original.body)) {
    throw new FileContentPlanError(
      `Targeted edits would move or add U+FEFF to the start of ${path}. Use write_files with preserveFormatting: false for an exact encoding change. No changes were written.`,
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
function rewriteContent(
  input: Extract<MutationInput, { readonly kind: "write" }>,
  original: ReturnType<typeof decodeText>,
  exists: boolean,
): ContentUpdate {
  const preserve = exists && input.preserveFormatting !== false;
  const body = preserve ? formattedBody(input.content, original.body) : input.content;
  const bom = preserve && original.hadBom && !body.startsWith("\uFEFF") ? "\uFEFF" : "";
  return { text: bom + body, matches: [], operation: "rewrite" };
}
async function targetExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
async function computeContentUpdate(
  input: ContentMutationInput,
  original: ReturnType<typeof decodeText>,
  snapshot: ReadonlyFileSnapshot | undefined,
  displayPath: string,
  options: ExecutionOptions,
): Promise<ContentUpdate> {
  try {
    return updatedText(input, original, snapshot !== undefined, displayPath);
  } catch (error) {
    if (error instanceof FileContentPlanError && snapshot !== undefined && !options.preview) {
      assertReplacementPathBudget(snapshot.actualPath, displayPath);
      await assertSafeToReplace(snapshot, options.signal);
    }
    throw error;
  }
}
async function planContent(
  input: ContentMutationInput,
  inputPath: string,
  options: ExecutionOptions,
  recordSize: (bytes: number) => void,
): Promise<Draft> {
  const displayPath = displayPathFor(inputPath, options.cwd);
  const snapshot = await captureSnapshot(inputPath, !options.preview);
  if (snapshot !== undefined) {
    recordSize(snapshot.bytes.length);
  }
  assertSourceMode(input, snapshot, displayPath);
  const original =
    snapshot === undefined
      ? { text: "", body: "", hadBom: false }
      : decodeText(snapshot.bytes, displayPath);
  const update = await computeContentUpdate(input, original, snapshot, displayPath, options);
  const createPlan =
    snapshot === undefined ? await planNewFile(inputPath, !options.preview) : undefined;
  if (createPlan !== undefined && (await targetExists(createPlan.targetPath))) {
    throw new FileContentPlanError(
      `Create mode refuses to overwrite an existing target: ${displayPath}. No changes were written.`,
    );
  }
  const nextBytes = Buffer.from(update.text, "utf8");
  throwIfAborted(options.signal);
  const planned = {
    inputPath,
    displayPath,
    nextBytes,
    originalText: original.text,
    nextText: update.text,
    matches: update.matches,
  };
  return snapshot === undefined
    ? { ...planned, operation: "create", createPlan: required(createPlan) }
    : {
        ...planned,
        operation: nextBytes.equals(snapshot.bytes) ? "no_change" : update.operation,
        snapshot,
      };
}
async function assertPublicationSupported(
  plan: PlannedMutation,
  signal?: AbortSignal,
): Promise<void> {
  switch (plan.operation) {
    case "delete":
    case "no_change":
      return;
    case "move":
      if (plan.snapshot !== undefined) {
        await assertSafeToReplace(plan.snapshot, signal);
      }
      return;
    case "create":
      assertCreatePathBudget(plan.createPlan, plan.displayPath);
      return;
    case "edit":
    case "rewrite":
    case "patch":
      assertReplacementPathBudget(plan.snapshot.actualPath, plan.displayPath);
      await assertSafeToReplace(plan.snapshot, signal);
  }
}
export function plannedCreate(plan: PlannedMutation): ReadonlyNewFilePlan | undefined {
  if (plan.operation === "create") {
    return plan.createPlan;
  }
  return plan.operation === "move" ? plan.movePlan.destination : undefined;
}
export async function planFile(
  input: MutationInput,
  inputPath: string,
  options: ExecutionOptions,
  recordSize: (bytes: number) => void,
): Promise<Draft> {
  throwIfAborted(options.signal);
  assertPlannedPathBudget(displayPathFor(inputPath, options.cwd), [inputPath]);
  const plan = isEntryMutation(input)
    ? await planEntry(input, inputPath, options, recordSize)
    : await planContent(input, inputPath, options, recordSize);
  // Previews avoid platform-support probes, which may create private files.
  if (!options.preview) {
    await assertPublicationSupported(plan, options.signal);
  }
  return plan;
}
export async function commitPlannedMutation(
  plan: PlannedMutation,
  signal?: AbortSignal,
): Promise<string[]> {
  throwIfAborted(signal);
  switch (plan.operation) {
    case "no_change":
      await assertSnapshotCurrent(plan.snapshot);
      return [];
    case "move":
      return publishEntryMove(
        plan.movePlan,
        plan.snapshot === undefined
          ? undefined
          : { snapshot: plan.snapshot, bytes: plan.nextBytes },
        signal,
      );
    case "delete":
      return publishEntryDelete(plan.entry, signal);
    case "create":
      return publishNewFile(plan.inputPath, plan.nextBytes, signal, plan.createPlan);
    case "edit":
    case "rewrite":
    case "patch":
      return publishReplacement(plan.snapshot, plan.nextBytes, signal);
  }
}
