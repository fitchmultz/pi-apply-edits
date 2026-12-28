import { required, type ReadonlyAppliedEditDetail } from "../editing/contracts.ts";
import { stripNoWritesSuffix, type ReceiptPlan } from "../editing/receipts.ts";
import type { FileContentPlanError } from "../editing/content-plan.ts";
import { AmbiguousPatchError } from "../patch/diagnostics.ts";
import type { EnvFileSnapshot } from "./fs-io.ts";
import type { EnvFileInfo } from "./types.ts";

interface EnvPlannedContent {
  readonly inputPath: string;
  readonly canonicalTarget: string;
  readonly displayPath: string;
  readonly windows: boolean;
  readonly nextBytes: Uint8Array;
  readonly matches: readonly ReadonlyAppliedEditDetail[];
  readonly originalText: string;
  readonly nextText: string;
}

export type EnvPlannedMutation = EnvPlannedContent &
  (
    | {
        readonly operation: "edit" | "rewrite" | "patch" | "no_change";
        readonly snapshot: EnvFileSnapshot;
      }
    | { readonly operation: "create" }
    | { readonly operation: "delete"; readonly entry: EnvFileInfo }
    | {
        readonly operation: "move";
        readonly entry: EnvFileInfo;
        readonly destinationPath: string;
        readonly canonicalDestination: string;
        readonly respelling: boolean;
        readonly destinationDisplayPath: string;
        readonly destinationWindows: boolean;
        readonly snapshot: EnvFileSnapshot | undefined;
      }
  );

export interface ContentFailure {
  readonly index: number;
  readonly error: FileContentPlanError;
}

export function toReceiptPlan(plan: EnvPlannedMutation): ReceiptPlan {
  const skipDiff =
    plan.operation === "delete" || (plan.operation === "move" && plan.snapshot === undefined);
  let bytesBefore: number;
  let bytesAfter: number;
  if (skipDiff) {
    bytesBefore = plan.entry.size;
    bytesAfter = plan.operation === "delete" ? 0 : plan.entry.size;
  } else {
    bytesBefore = plan.operation === "create" ? 0 : required(plan.snapshot).bytes.byteLength;
    bytesAfter = plan.nextBytes.byteLength;
  }
  return {
    inputPath: plan.inputPath,
    displayPath: plan.displayPath,
    operation: plan.operation,
    matches: plan.matches,
    bytesBefore,
    bytesAfter,
    committedPaths:
      plan.operation === "move"
        ? [plan.canonicalTarget, plan.canonicalDestination]
        : [plan.canonicalTarget],
    ...(plan.operation === "move" ? { moveTo: plan.destinationPath } : {}),
    ...(skipDiff ? { skipDiff: true } : {}),
  };
}

export function receiptPlanMap(
  plans: ReadonlyMap<number, EnvPlannedMutation>,
): ReadonlyMap<number, ReceiptPlan> {
  return new Map([...plans].map(([index, plan]) => [index, toReceiptPlan(plan)]));
}

export function formatFailures(
  failures: readonly ContentFailure[],
  omittedIndices: readonly number[],
  noWrites: boolean,
): string {
  const messages = failures.map(({ index, error }) => {
    if (error.cause instanceof AmbiguousPatchError) {
      return `files[${index}]: ${error.cause.evidence}`;
    }
    return `files[${index}]: ${noWrites ? error.message : stripNoWritesSuffix(error.message)}`;
  });
  const extra = omittedIndices.length;
  const suffix =
    extra > 0
      ? `\n\n(${extra} additional failing file${extra === 1 ? "" : "s"} omitted: ${omittedIndices.map((index) => `files[${index}]`).join(", ")}.)`
      : "";
  const hint = failures.some(({ error }) => error.cause instanceof AmbiguousPatchError)
    ? `\n${AmbiguousPatchError.advice}${noWrites ? " No changes were written." : ""}`
    : "";
  return `${messages.join("\n\n")}${suffix}${hint}`;
}

export function formatPartialPlanningError(
  plans: ReadonlyMap<number, EnvPlannedMutation>,
  totalFiles: number,
  failures: readonly ContentFailure[],
  omittedIndices: readonly number[],
  warnings: readonly string[],
): string {
  const mutating = [...plans.values()].filter((plan) => plan.operation !== "no_change");
  const unchanged = plans.size - mutating.length;
  const unchangedNote = unchanged > 0 ? `, ${unchanged} unchanged` : "";
  const totalFailures = failures.length + omittedIndices.length;
  const failedNoun = totalFailures === 1 ? "file" : "files";
  const names = mutating.map((plan) => plan.displayPath);
  const listed = names.slice(0, 8).join(", ");
  const summaryList = names.length > 8 ? `${listed}, … ${names.length - 8} more` : listed;
  const warningNote =
    warnings.length > 0 ? `\n\nWarnings from completed files: ${warnings.join(" ")}` : "";
  return (
    `Applied ${mutating.length}/${totalFiles} file${totalFiles === 1 ? "" : "s"} (${summaryList})${unchangedNote}; ` +
    `${totalFailures} ${failedNoun} failed and ${totalFailures === 1 ? "was" : "were"} not modified. ` +
    `Retry only the failed ${failedNoun}:\n\n${formatFailures(failures, omittedIndices, false)}${warningNote}`
  );
}
