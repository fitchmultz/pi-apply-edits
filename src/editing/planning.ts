import { lstat, stat } from "node:fs/promises";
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
import type {
  ReadonlyEntryMovePlan,
  ReadonlyEntryPublishHooks,
  ReadonlyEntrySnapshot,
  ReadonlyFileSnapshot,
  ReadonlyNewFilePlan,
} from "../fs/contracts.ts";
import { assertNewFilePublishable } from "../fs/planning.ts";
import { isCode } from "../fs/errors.ts";
import { sameIdentity, sameSnapshotStats } from "../fs/observation.ts";
import { filePathAccessError } from "../fs/snapshot.ts";
import {
  assertPlannedPathBudget,
  assertReplacementPathBudget,
  assertCreatePathBudget,
  assertEntryDeletePathBudget,
  assertEntryMovePathBudget,
} from "../path-budget.ts";
import {
  assertFileAddress,
  displayPathFor,
  nativeRealpath,
  resolveInputPath,
} from "../native-path.ts";
import { decodeText } from "./text.ts";
import {
  FileContentPlanError,
  isEntryMutation,
  assertExistingSourceMode,
  applyPatchContent,
  computeContentUpdate as updatedText,
  type ContentUpdate,
  type ContentMutationInput,
  type EntryMutationInput,
} from "./content-plan.ts";
import {
  required,
  type MutationInput,
  type ExecutionOptions,
  type TextEditResult,
  type ReadonlyAppliedEditDetail,
} from "./contracts.ts";

export { FileContentPlanError, isEntryMutation };

interface PlannedContent {
  readonly inputPath: string;
  readonly displayPath: string;
  readonly nextBytes: Buffer;
  readonly matches: readonly ReadonlyAppliedEditDetail[];
}
export type PlannedMutation = PlannedContent &
  (
    | {
        readonly operation: "edit" | "rewrite" | "patch" | "no_change";
        readonly snapshot: ReadonlyFileSnapshot;
      }
    | { readonly operation: "create"; readonly createPlan: ReadonlyNewFilePlan }
    | { readonly operation: "delete"; readonly entry: ReadonlyEntrySnapshot }
    | {
        readonly operation: "move";
        readonly movePlan: ReadonlyEntryMovePlan;
        readonly snapshot: ReadonlyFileSnapshot | undefined;
      }
  );

type Draft = PlannedMutation & {
  readonly originalText: string;
  readonly nextText: string;
};

async function assertMissingMoveDestination(
  moveTo: string,
  options: ExecutionOptions,
): Promise<void> {
  const destinationPath = resolveInputPath(moveTo, options.cwd);
  const moveDisplay = displayPathFor(destinationPath, options.cwd);
  assertPlannedPathBudget(moveDisplay, [destinationPath]);
  const destinationPlan = await planNewFile(destinationPath, !options.preview);
  assertCreatePathBudget(destinationPlan, moveDisplay);
  if (await targetExists(destinationPlan.targetPath)) {
    throw new Error(
      `Move destination already exists: ${destinationPlan.inputPath}. No changes were written.`,
    );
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
  throwIfAborted(options.signal);
  if (entry === undefined) {
    if (input.kind === "patch") {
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
    input.kind === "patch"
      ? await planEntryMove(
          entry,
          resolveInputPath(input.patch.moveTo, options.cwd),
          options.signal,
          options.preview,
        )
      : undefined;
  throwIfAborted(options.signal);
  const content = await entryContent(input, entry, displayPath, options, recordSize);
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
  entry: ReadonlyEntrySnapshot,
  displayPath: string,
  options: ExecutionOptions,
  recordSize: (bytes: number) => void,
): Promise<{
  readonly snapshot: ReadonlyFileSnapshot | undefined;
  readonly originalText: string;
  readonly nextText: string;
  readonly nextBytes: Buffer;
  readonly matches: TextEditResult["matches"];
}> {
  if (input.kind !== "patch" || chunkCount(input) === 0) {
    return {
      snapshot: undefined,
      originalText: "",
      nextText: "",
      nextBytes: Buffer.alloc(0),
      matches: [],
    };
  }
  const snapshot = await captureSnapshot(entry.inputPath, !options.preview);
  const changedMessage = `Entry changed while reading ${displayPath}. No changes were written.`;
  if (
    snapshot === undefined ||
    snapshot.symbolicLink ||
    snapshot.actualPath !== entry.actualPath ||
    !sameIdentity(entry.stats, snapshot.stats)
  ) {
    throw new Error(changedMessage);
  }
  recordSize(snapshot.bytes.length);
  throwIfAborted(options.signal);
  const originalText = decodeText(snapshot.bytes, displayPath).text;
  const matchesEntry = sameSnapshotStats(entry.stats, snapshot.stats);
  let result: TextEditResult;
  try {
    result = applyPatchContent(originalText, input.patch);
  } catch (error) {
    if (error instanceof FileContentPlanError) {
      if (!matchesEntry) {
        // A source race must stop the batch even when matching also failed.
        throw new Error(`${error.message}\n${changedMessage}`, { cause: error });
      }
      if (!options.preview) {
        await assertSafeToReplace(snapshot, options.signal);
      }
    }
    throw error;
  }
  // Match against the bytes we read for diagnostics, but never plan a move from stale metadata.
  if (!matchesEntry) {
    throw new Error(changedMessage);
  }
  return {
    snapshot,
    originalText,
    nextText: result.text,
    nextBytes: Buffer.from(result.text, "utf8"),
    matches: result.matches,
  };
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
async function existingCreateSize(inputPath: string): Promise<number | undefined> {
  assertFileAddress(inputPath);
  try {
    const inputStats = await lstat(inputPath, { bigint: true }).catch((error: unknown) => {
      if (isCode(error, "ENOENT")) {
        return;
      }
      throw error;
    });
    if (inputStats === undefined) {
      return;
    }
    const actualPath = await nativeRealpath(inputPath).catch((error: unknown) => {
      if (inputStats.isSymbolicLink() && isCode(error, "ENOENT")) {
        throw new Error(`Refusing to edit dangling symbolic link: ${inputPath}`, { cause: error });
      }
      throw error;
    });
    const stats = await stat(actualPath, { bigint: true });
    if (!stats.isFile()) {
      throw new Error(`Target is not a regular file: ${inputPath}`);
    }
    return Number(stats.size);
  } catch (error) {
    const accessError = filePathAccessError(inputPath, false, error);
    if (accessError !== undefined) {
      throw accessError;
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
  const create = input.kind === "write" && input.mode === "create";
  const snapshot = create ? undefined : await captureSnapshot(inputPath, !options.preview);
  const bytesBefore = create ? await existingCreateSize(inputPath) : snapshot?.bytes.length;
  if (bytesBefore !== undefined) {
    recordSize(bytesBefore);
  }
  throwIfAborted(options.signal);
  assertExistingSourceMode(input, bytesBefore !== undefined, displayPath);
  const original =
    snapshot === undefined
      ? { text: "", body: "", hadBom: false }
      : decodeText(snapshot.bytes, displayPath);
  const update = await computeContentUpdate(input, original, snapshot, displayPath, options);
  const createPlan =
    snapshot === undefined ? await planNewFile(inputPath, !options.preview) : undefined;
  if (createPlan !== undefined) {
    assertCreatePathBudget(createPlan, displayPath);
    if (await targetExists(createPlan.targetPath)) {
      throw new FileContentPlanError(
        `Create mode refuses to overwrite an existing target: ${displayPath}. No changes were written.`,
      );
    }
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
function assertPlanPathBudget(plan: PlannedMutation): void {
  switch (plan.operation) {
    case "delete":
      assertEntryDeletePathBudget(plan.entry.actualPath, plan.displayPath);
      return;
    case "create":
    case "no_change":
      return;
    case "move":
      assertEntryMovePathBudget(
        plan.movePlan.entry.actualPath,
        plan.movePlan.destination,
        plan.displayPath,
      );
      return;
    case "edit":
    case "rewrite":
    case "patch":
      assertReplacementPathBudget(plan.snapshot.actualPath, plan.displayPath);
  }
}
async function assertPublicationSupported(
  plan: PlannedMutation,
  signal?: AbortSignal,
): Promise<void> {
  switch (plan.operation) {
    case "delete":
    case "no_change":
      return;
    case "create":
      await assertNewFilePublishable(plan.createPlan, false);
      return;
    case "move":
      if (plan.snapshot !== undefined) {
        await assertSafeToReplace(plan.snapshot, signal);
      }
      return;
    case "edit":
    case "rewrite":
    case "patch":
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
  // Pure path arithmetic runs for previews too; platform probes may create private files.
  assertPlanPathBudget(plan);
  if (!options.preview) {
    await assertPublicationSupported(plan, options.signal);
  }
  return plan;
}
export async function commitPlannedMutation(
  plan: PlannedMutation,
  signal?: AbortSignal,
  hooks?: ReadonlyEntryPublishHooks,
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
        hooks,
      );
    case "delete":
      return publishEntryDelete(plan.entry, signal, hooks);
    case "create":
      return publishNewFile(plan.inputPath, plan.nextBytes, signal, plan.createPlan);
    case "edit":
    case "rewrite":
    case "patch":
      return publishReplacement(plan.snapshot, plan.nextBytes, signal);
  }
}
