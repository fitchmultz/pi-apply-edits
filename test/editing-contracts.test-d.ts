import type {
  MutationInput,
  PlannedMutation,
  ReadonlyTargetedEdit,
} from "../src/editing/contracts.ts";
import type {
  ReadonlyEntryMovePlan,
  ReadonlyEntrySnapshot,
  ReadonlyFileSnapshot,
  ReadonlyNewFilePlan,
} from "../src/fs/contracts.ts";
import type { ReadonlyPatchUpdate } from "../src/patch/source.ts";

declare const content: Pick<
  PlannedMutation,
  | "inputPath"
  | "displayPath"
  | "nextBytes"
  | "originalText"
  | "nextText"
  | "matches"
  | "editsRequested"
>;
declare const snapshot: ReadonlyFileSnapshot;
declare const entry: ReadonlyEntrySnapshot;
declare const movePlan: ReadonlyEntryMovePlan;
declare const createPlan: ReadonlyNewFilePlan;
declare const edits: readonly ReadonlyTargetedEdit[];
declare const patch: ReadonlyPatchUpdate;

export const inputs: MutationInput[] = [
  { kind: "edit", path: "a.ts", edits },
  { kind: "write", path: "b.ts", content: "x", mode: "create" },
  { kind: "write", path: "c.ts", content: "y", mode: "replace", preserveFormatting: false },
  { kind: "patch", path: "d.ts", patch },
  { kind: "delete", path: "e.ts" },
];

// @ts-expect-error write mutations require an explicit create or replace mode
export const missingWriteMode: MutationInput = { kind: "write", path: "b.ts", content: "x" };
// @ts-expect-error edit mutations cannot carry whole-file write flags
export const mixedEditWrite: MutationInput = { kind: "edit", path: "a.ts", edits, mode: "replace" };
// @ts-expect-error delete mutations cannot carry patch payloads
export const mixedDeletePatch: MutationInput = { kind: "delete", path: "e.ts", patch };

export const plans: PlannedMutation[] = [
  { ...content, operation: "edit", snapshot },
  { ...content, operation: "rewrite", snapshot },
  { ...content, operation: "patch", snapshot },
  { ...content, operation: "no_change", snapshot },
  { ...content, operation: "create", createPlan },
  { ...content, operation: "delete", entry },
  { ...content, operation: "move", movePlan, snapshot: undefined },
  { ...content, operation: "move", movePlan, snapshot },
];

// @ts-expect-error create publication requires its checked destination plan
export const missingCreate: PlannedMutation = { ...content, operation: "create" };
// @ts-expect-error move publication requires its source and destination plan
export const missingMove: PlannedMutation = { ...content, operation: "move", snapshot };
// @ts-expect-error replacement publication requires the original file snapshot
export const missingSnapshot: PlannedMutation = { ...content, operation: "edit" };
// @ts-expect-error unchanged publication must still revalidate the original snapshot
export const uncheckedNoChange: PlannedMutation = { ...content, operation: "no_change" };
export const conflictingDelete: PlannedMutation = {
  ...content,
  operation: "delete",
  entry,
  // @ts-expect-error delete cannot carry a destination plan that changes its dispatch
  movePlan,
};
export const noWriteDelete: PlannedMutation = {
  ...content,
  operation: "delete",
  entry,
  // @ts-expect-error a write flag cannot contradict the operation discriminator
  needsWrite: false,
};
