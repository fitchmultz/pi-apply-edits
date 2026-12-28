import { assertEntryMovePathBudget } from "./path-budget.ts";
import type {
  MoveReplacement,
  ReadonlyEntryMovePlan,
  ReadonlyEntryPublishHooks,
  ReadonlyNewFilePlan,
  ReadonlyNewFilePublishHooks,
  ReadonlyPlannedNewFile,
} from "./fs/contracts.ts";
import { throwIfAborted } from "./fs/errors.ts";
import { publishDirectEntryMove } from "./fs/entry-move.ts";
import { preparePlannedNestedFiles } from "./fs/nested-staging.ts";
import { publishPreparedNestedFiles } from "./fs/nested-publication.ts";
import { assertNewFilePlanCurrent, planNewFile } from "./fs/planning.ts";
import { assertMoveSnapshot } from "./fs/preparation.ts";
import { publishSingleNewFile } from "./fs/single-create.ts";

export type {
  FileSnapshot,
  PreparedReplacement,
  ReplacementPublishHooks,
  NewFilePlan,
  NewFilePublishHooks,
  PlannedNewFile,
  PreparedNestedFiles,
  EntrySnapshot,
  EntryMovePlan,
  EntryPublishHooks,
} from "./fs/contracts.ts";
export { PublicationError, PartialCreatePublishError, throwIfAborted } from "./fs/errors.ts";
export {
  captureSnapshot,
  captureEntrySnapshot,
  assertSnapshotCurrent,
  assertSafeToReplace,
} from "./fs/snapshot.ts";
export { planNewFile } from "./fs/planning.ts";
export { planEntryMove } from "./fs/entry-move.ts";
export { publishEntryDelete } from "./fs/entry-delete.ts";
export { prepareReplacement, publishReplacement } from "./fs/replacement.ts";
export { DirtyParentSyncTracker } from "./fs/observation.ts";
export { preparePlannedNestedFiles, discardPreparedNestedFiles } from "./fs/nested-staging.ts";
export { publishPreparedNestedFiles } from "./fs/nested-publication.ts";
export { supportsExistingFileReplacement } from "./fs/platform.ts";
export {
  maySupportExistingFileReplacement,
  runWithUnsupportedFilesystemHandler,
} from "./fs/support.ts";

/** Keep the existing filesystem API; owners in fs/ implement each publication lifecycle. */
export async function publishEntryMove(
  plan: ReadonlyEntryMovePlan,
  replacement?: MoveReplacement,
  signal?: AbortSignal,
  hooks?: ReadonlyEntryPublishHooks,
): Promise<string[]> {
  assertMoveSnapshot(plan.entry, replacement?.snapshot);
  assertEntryMovePathBudget(plan.entry.actualPath, plan.destination, plan.entry.inputPath);
  if (plan.destination.missingDirectories.length > 0) {
    const deferParentSync = hooks?.deferParentSync;
    return publishPlannedNestedFiles(
      [
        {
          plan: plan.destination,
          bytes: replacement?.bytes ?? Buffer.alloc(0),
          move: { entry: plan.entry, snapshot: replacement?.snapshot, hooks },
        },
      ],
      signal,
      deferParentSync === undefined ? undefined : { deferParentSync },
    );
  }
  return publishDirectEntryMove(plan, replacement, signal, hooks);
}

export async function publishPlannedNestedFiles(
  entries: readonly ReadonlyPlannedNewFile[],
  signal?: AbortSignal,
  hooks?: ReadonlyNewFilePublishHooks,
): Promise<string[]> {
  const prepared = await preparePlannedNestedFiles(entries, signal, hooks);
  return publishPreparedNestedFiles(prepared, signal);
}

// Retain the established positional boundary, including optional plan and observer hooks.
export async function publishNewFile(
  inputTargetPath: string,
  bytes: Buffer,
  signal?: AbortSignal,
  plan?: ReadonlyNewFilePlan,
  hooks?: ReadonlyNewFilePublishHooks,
): Promise<string[]> {
  throwIfAborted(signal);
  const resolvedPlan = plan ?? (await planNewFile(inputTargetPath));
  await assertNewFilePlanCurrent(resolvedPlan);
  if (resolvedPlan.missingDirectories.length > 0) {
    return publishPlannedNestedFiles([{ plan: resolvedPlan, bytes }], signal, hooks);
  }
  return publishSingleNewFile(resolvedPlan, bytes, signal, hooks);
}
