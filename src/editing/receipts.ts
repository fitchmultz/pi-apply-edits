import type { BoundedPatch, DiffExecutor } from "./diff.ts";
import { displayRelativePath, resolvePatchPath } from "../patch/parser.ts";
import {
  PublicationError,
  diffTotals,
  errorMessage,
  isRecord,
  required,
  type ReadonlyAppliedEditDetail,
  type ReadonlyApplyEditsDetails as ApplyEditsDetails,
  type ReadonlyApplyEditsBatchDetails as ApplyEditsBatchDetails,
  type ApplyEditsBatchDetails as MutableBatchDetails,
  type ReadonlyFileReceipt as FileReceipt,
  type FileStatus,
  type EditingExecution,
  type MutationInput,
  type UnreachedFile,
} from "./contracts.ts";

/** Portable receipt projection of a planned file mutation, shared by native and env engines. */
export interface ReceiptPlan {
  readonly inputPath: string;
  readonly displayPath: string;
  readonly operation: ApplyEditsDetails["operation"];
  readonly matches: readonly ReadonlyAppliedEditDetail[];
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly committedPaths: readonly string[];
  readonly moveTo?: string | undefined;
  readonly skipDiff?: boolean | undefined;
}

export class BatchPublicationError extends Error {
  readonly details: ApplyEditsBatchDetails;
  readonly partiallyCommittedMoves: ReadonlySet<number>;
  constructor(
    message: string,
    details: ApplyEditsBatchDetails,
    partiallyCommittedMoves: ReadonlySet<number> = new Set(),
  ) {
    super(message);
    this.details = details;
    this.partiallyCommittedMoves = partiallyCommittedMoves;
  }
}
export type ReceiptEvidence = Omit<FileReceipt, "status" | "editsApplied">;
type FileProgress = { readonly evidence: ReceiptEvidence } & (
  | { readonly stage: "unreached" | "planned" }
  | {
      readonly stage: "completed";
      readonly outcome: "applied" | "unchanged";
      /** Completion order preserves warning order when groups finish later input indices first. */
      readonly completionOrder: number;
    }
  | { readonly stage: "failed"; readonly outcome: "failed" | "uncertain" }
);
/**
 * A planned no-change is only "unchanged" in a preview, which never commits. In an apply run the
 * commit-time freshness check decides, so serializing a planned record as unchanged would claim a
 * check that never ran.
 */
function serializeReceipt(file: FileProgress, preview: boolean): FileReceipt {
  let status: FileStatus;
  switch (file.stage) {
    case "unreached":
      status = "unattempted";
      break;
    case "planned":
      status = preview && file.evidence.operation === "no_change" ? "unchanged" : "unattempted";
      break;
    case "completed":
    case "failed":
      status = file.outcome;
      break;
    default: {
      const exhaustive: never = file;
      return exhaustive;
    }
  }
  return {
    ...file.evidence,
    status,
    editsApplied:
      status === "applied"
        ? file.evidence.editsRequested - unchangedEdits(file.evidence.matches).length
        : 0,
  };
}
/** An edit whose oldText and newText are identical is matched and replaces nothing. */
function unchangedEdits(matches: ApplyEditsDetails["matches"]): ApplyEditsDetails["matches"] {
  return matches.filter((match) => match.replacements === 0);
}
/** Names edits that changed nothing, so one written by mistake is not missed. */
function unchangedEditWarnings(plan: ReceiptPlan): string[] {
  const unchanged = unchangedEdits(plan.matches);
  if (unchanged.length === 0) {
    return [];
  }
  const names = unchanged.map((match) => `edits[${match.index}]`).join(", ");
  return [`${names} in ${plan.displayPath} made no change: oldText and newText are identical.`];
}
export function stripNoWritesSuffix(message: string): string {
  return message.replace(/(?:^|\r\n|\n| )No changes were written\./g, "");
}
export function joinWarnings(warnings: readonly string[]): string {
  return warnings
    .map((warning) => warning.trim())
    .filter((trimmed) => trimmed.length > 0)
    .map((trimmed) => (/[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`))
    .join(" ");
}
function resolveReceiptPath(
  input: string,
  cwd: string,
  resolvePath?: (path: string, cwd: string) => string,
): string {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("path must be a non-empty string");
  }
  const resolved =
    resolvePath === undefined ? resolvePatchPath(input, cwd) : resolvePath(input, cwd);
  // An invalid decoded file URL is reported using its original, encoded spelling.
  return isValidPathText(resolved) ? resolved : input;
}
async function receiptContent(
  plan: ReceiptPlan,
  oldText: string,
  newText: string,
  newPath: string | undefined,
  diffs: DiffExecutor,
): Promise<BoundedPatch & Required<Pick<ApplyEditsDetails, "bytesBefore" | "bytesAfter">>> {
  if (plan.skipDiff === true) {
    return {
      bytesBefore: plan.bytesBefore,
      bytesAfter: plan.bytesAfter,
      diff: "",
      diffTruncated: false,
    };
  }
  return {
    bytesBefore: plan.bytesBefore,
    bytesAfter: plan.bytesAfter,
    ...(await diffs.patch(
      { path: plan.displayPath, oldText, newText, ...(newPath === undefined ? {} : { newPath }) },
      plan.bytesBefore + plan.bytesAfter,
    )),
  };
}
function receiptForPlan(
  plan: ReceiptPlan,
  preview: boolean,
  editsRequested: number,
  content: Awaited<ReturnType<typeof receiptContent>>,
): ReceiptEvidence {
  return {
    path: plan.inputPath,
    operation: plan.operation,
    // Each targeted edit produces one match record, including zero-replacement pairs.
    editsRequested: plan.operation === "edit" ? plan.matches.length : editsRequested,
    matches: plan.matches,
    ...content,
    diff: content.diffTruncated
      ? "[Diff omitted: input size or diff work exceeded the bounded budget.]"
      : content.diff,
    warnings: unchangedEditWarnings(plan),
    ...(preview ? { preview: true } : {}),
    ...(plan.moveTo === undefined ? {} : { moveTo: plan.moveTo }),
  };
}
/** Validation failures can include a malformed edits field. */
export function targetedEditCount(edits: unknown): number {
  return Array.isArray(edits) ? edits.length : 0;
}
function isValidPathText(path: unknown): boolean {
  return typeof path === "string" && path.length > 0 && !path.includes("\0") && path.isWellFormed();
}
export function isReceiptPath(path: unknown): path is string {
  return isValidPathText(path);
}
function unreachedMutation(input: MutationInput): UnreachedFile | undefined {
  switch (input.kind) {
    case "delete":
      return { path: input.path, operation: "delete", editsRequested: 1 };
    case "edit":
      return {
        path: input.path,
        operation: "edit",
        editsRequested: targetedEditCount(input.edits),
      };
    case "patch": {
      const patch: unknown = input.patch;
      const patchRecord = isRecord(patch) ? patch : undefined;
      const moveTo = patchRecord?.["moveTo"];
      const chunks = patchRecord?.["chunks"];
      return {
        path: input.path,
        operation: moveTo === undefined ? "patch" : "move",
        ...(isReceiptPath(moveTo) ? { moveTo } : {}),
        editsRequested: Array.isArray(chunks) ? Math.max(1, chunks.length) : 1,
      };
    }
    case "write":
      return {
        path: input.path,
        operation: input.mode === "create" ? "create" : "rewrite",
        editsRequested: 1,
      };
    default:
      return undefined;
  }
}
export function unreachedMutations(inputs: readonly MutationInput[]): UnreachedFile[] {
  const candidate: unknown = inputs;
  if (!Array.isArray(candidate)) {
    return [];
  }
  const files: UnreachedFile[] = [];
  for (const mutation of inputs) {
    if (!isRecord(mutation)) {
      continue;
    }
    if (isValidPathText(mutation.path)) {
      const unreached = unreachedMutation(mutation);
      if (unreached !== undefined) {
        files.push(unreached);
      }
    }
  }
  return files;
}
function emptyReceipt(
  input: UnreachedFile,
  cwd: string,
  resolvePath?: (path: string, cwd: string) => string,
): ReceiptEvidence {
  return {
    path: resolveReceiptPath(input.path, cwd, resolvePath),
    operation: input.operation,
    editsRequested: input.editsRequested,
    matches: [],
    addedLines: 0,
    deletedLines: 0,
    diff: "",
    diffTruncated: false,
    warnings: [],
    ...(input.moveTo === undefined
      ? {}
      : { moveTo: resolveReceiptPath(input.moveTo, cwd, resolvePath) }),
  };
}
function displayFiles(details: ApplyEditsBatchDetails, cwd: string, windows?: boolean) {
  return details.files.map((file) => ({
    ...file,
    path: displayRelativePath(file.path, cwd, windows),
    ...(file.moveTo === undefined
      ? {}
      : { moveTo: displayRelativePath(file.moveTo, cwd, windows) }),
  }));
}
function mutableDetails(details: ApplyEditsBatchDetails): MutableBatchDetails {
  return {
    ...details,
    modifiedFiles: [...details.modifiedFiles],
    files: details.files.map((file) => ({
      ...file,
      warnings: [...file.warnings],
      matches: file.matches.map((match) => ({ ...match, lines: [...match.lines] })),
    })),
  };
}
export function failedExecution(
  error: unknown,
  preview: boolean,
  files: readonly UnreachedFile[] = [],
  cwd?: string,
  resolvePath?: (path: string, cwd: string) => string,
  windows?: boolean,
): EditingExecution {
  const message = errorMessage(error);
  const details: ApplyEditsBatchDetails =
    error instanceof BatchPublicationError
      ? error.details
      : {
          files:
            cwd !== undefined
              ? files.map((file) =>
                  serializeReceipt(
                    { stage: "unreached", evidence: emptyReceipt(file, cwd, resolvePath) },
                    preview,
                  ),
                )
              : [],
          modifiedFiles: [],
          ...(preview ? { preview: true } : {}),
          error: message,
        };
  // Report corrections only once, when the final receipt knows which content was committed.
  const partiallyCommittedMoves =
    error instanceof BatchPublicationError ? error.partiallyCommittedMoves : undefined;
  const corrections = correctionSummary(
    details.files.filter(
      (file, index) => file.status === "applied" || partiallyCommittedMoves?.has(index) === true,
    ),
    cwd,
    windows,
  );
  const warnings = [
    ...new Set(
      details.files
        .filter(
          (file, index) =>
            file.status === "applied" || partiallyCommittedMoves?.has(index) === true,
        )
        .flatMap((file) => file.warnings)
        .flatMap((warning) => {
          const trimmed = warning.trim();
          if (trimmed.length === 0) {
            return [];
          }
          const normalized = joinWarnings([trimmed]);
          return message.includes(normalized) || message.includes(trimmed) ? [] : [normalized];
        }),
    ),
  ];
  const warningNote = warnings.length > 0 ? `\n\nWarnings: ${joinWarnings(warnings)}` : "";
  const summary = `${message}${corrections === "" ? "" : `\n\nApplied corrections: ${corrections}.`}${warningNote}`;
  return { summary, details: mutableDetails({ ...details, error: summary }) };
}
function correctionSummary(
  files: readonly ApplyEditsDetails[],
  pathBase?: string,
  windows?: boolean,
): string {
  const notes = files.flatMap((file) =>
    file.matches
      .filter((match) => match.strategy !== "exact" && match.replacements > 0)
      .map((match) => {
        const prefix =
          pathBase === undefined ? "" : `${displayRelativePath(file.path, pathBase, windows)}: `;
        const noun = file.operation === "patch" || file.operation === "move" ? "matches" : "edits";
        const more = match.lines.length > 8 || match.linesTruncated === true ? ", …" : "";
        return `${prefix}${noun}[${match.index}] used ${match.strategy} matching (start line${match.lines.length === 1 ? "" : "s"} ${match.lines.slice(0, 8).join(", ")}${more})`;
      }),
  );
  return `${notes.slice(0, 4).join("; ")}${notes.length > 4 ? `; ${notes.length - 4} more corrected edits in details` : ""}`;
}
const verbs = {
  create: "create",
  delete: "delete",
  move: "move",
  rewrite: "rewrite",
  edit: "update",
  patch: "update",
  no_change: "update",
} as const;
const appliedVerbs = {
  create: "Created",
  delete: "Deleted",
  move: "Moved",
  rewrite: "Rewrote",
  update: "Updated",
};
function changedDescription(files: readonly FileReceipt[], preview: boolean): string {
  const first = required(files[0]);
  const operation = files.every((file) => file.operation === first.operation)
    ? first.operation
    : undefined;
  const verb = operation === undefined ? "update" : verbs[operation];
  const totals = diffTotals(files);
  const counts = totals === undefined ? "" : ` ${totals.label}`;
  const names = files
    .slice(0, 8)
    .map((item) => {
      const prefix = operation === undefined ? `${verbs[item.operation]} ` : "";
      return `${prefix}${item.moveTo === undefined ? item.path : `${item.path} → ${item.moveTo}`}`;
    })
    .join(", ");
  const more = files.length > 8 ? `, … ${files.length - 8} more` : "";
  return `${preview ? `Would ${verb}` : appliedVerbs[verb]} ${files.length} file${files.length === 1 ? "" : "s"}${counts}: ${names}${more}`;
}
function warningSummary(files: readonly FileReceipt[]): string {
  const warnings = [...new Set(files.flatMap((item) => item.warnings))];
  const warningText =
    warnings.length > 0
      ? ` Warning: ${joinWarnings(warnings.slice(0, 4))}${warnings.length > 4 ? ` … ${warnings.length - 4} more` : ""}`
      : "";
  const omitted = files.filter((item) => item.diffTruncated).length;
  const diffNote =
    omitted > 0 ? ` ${omitted} diff${omitted === 1 ? "" : "s"} omitted (diff budget).` : "";
  return diffNote + warningText;
}
export function describeBatch(
  details: ApplyEditsBatchDetails,
  cwd: string,
  windows?: boolean,
): EditingExecution {
  const displayed = displayFiles(details, cwd, windows);
  const reported = mutableDetails(details);
  const changed = displayed.filter((item) => item.operation !== "no_change");
  const preview = details.preview === true;
  if (changed.length === 0) {
    return {
      summary: `No change: ${details.files.length} file${details.files.length === 1 ? "" : "s"} already ${details.files.length === 1 ? "matches" : "match"}.${preview ? " No files written (preview)." : ""}`,
      details: reported,
    };
  }
  const corrections = correctionSummary(
    details.files,
    details.files.length > 1 ? cwd : undefined,
    windows,
  );
  return {
    summary: `${changedDescription(changed, preview)}${corrections === "" ? "" : `; ${corrections}`}.${preview ? " No files written." : ""}${warningSummary(details.files)}`,
    details: reported,
  };
}

/** Owns mutable progress; published receipts are replaced, never mutated through input aliases. */
export class BatchReceipts {
  private readonly files: FileProgress[];
  /** One evidence owner per committed path; an uncertain report overrides an earlier verified one. */
  private readonly paths = new Map<string, "verified" | "uncertain">();
  private readonly partiallyCommittedMoves = new Set<number>();
  private readonly cwd: string;
  private readonly preview: boolean;
  private readonly windows: boolean | undefined;
  constructor(
    inputs: readonly MutationInput[],
    cwd: string,
    preview: boolean,
    resolvePath?: (path: string, cwd: string) => string,
    windows?: boolean,
  ) {
    this.files = inputs.map((input) => ({
      stage: "unreached",
      evidence: emptyReceipt(required(unreachedMutation(input)), cwd, resolvePath),
    }));
    this.cwd = cwd;
    this.preview = preview;
    this.windows = windows;
  }
  snapshot(): ApplyEditsBatchDetails {
    return {
      files: this.files.map((file) => serializeReceipt(file, this.preview)),
      modifiedFiles: this.verifiedPaths(),
      ...(this.preview ? { preview: true } : {}),
    };
  }
  failure(message: string): BatchPublicationError {
    return new BatchPublicationError(
      message,
      { ...this.snapshot(), error: message },
      new Set(this.partiallyCommittedMoves),
    );
  }
  fail(indices: readonly number[]): void {
    for (const index of indices) {
      const file = this.files[index];
      // Failure triage may name a group that already completed a verified commit; never relabel it.
      if (file === undefined || file.stage === "completed") {
        continue;
      }
      this.files[index] = {
        stage: "failed",
        outcome: "failed",
        evidence: file.evidence,
      };
    }
  }
  sourceSize(index: number, bytesBefore: number): void {
    const file = required(this.files[index]);
    this.files[index] = { ...file, evidence: { ...file.evidence, bytesBefore } };
  }
  async prepare(
    index: number,
    plan: ReceiptPlan,
    oldText: string,
    newText: string,
    diffs: DiffExecutor,
  ): Promise<ReceiptEvidence> {
    const { editsRequested } = required(this.files[index]).evidence;
    const newPath =
      plan.moveTo === undefined
        ? undefined
        : displayRelativePath(plan.moveTo, this.cwd, this.windows);
    const content = await receiptContent(plan, oldText, newText, newPath, diffs);
    return receiptForPlan(plan, this.preview, editsRequested, content);
  }
  plan(index: number, evidence: ReceiptEvidence): void {
    this.files[index] = {
      stage: "planned",
      evidence,
    };
  }
  hasCompleted(index: number): boolean {
    return this.files[index]?.stage === "completed";
  }
  hasPublicationEvidence(): boolean {
    return this.paths.size > 0 || this.files.some((file) => file.stage === "completed");
  }
  completedCount(): number {
    return this.files.filter((file) => file.stage === "completed").length;
  }
  completedWarnings(): readonly string[] {
    const indices = [...this.completedIndices(), ...this.partialMoveIndices()];
    return this.warningsFor(indices);
  }
  private partialMoveIndices(): number[] {
    return [...this.partiallyCommittedMoves]
      .filter((index) => !this.hasCompleted(index))
      .sort((a, b) => a - b);
  }
  private warningsFor(indices: readonly number[]): string[] {
    return [...new Set(indices.flatMap((item) => required(this.files[item]).evidence.warnings))];
  }
  private completedIndices(): number[] {
    return this.files
      .flatMap((file, index) =>
        file.stage === "completed" ? [{ index, order: file.completionOrder }] : [],
      )
      .sort((a, b) => a.order - b.order)
      .map((file) => file.index);
  }
  warnings(index: number, warnings: readonly string[]): void {
    if (warnings.length === 0) {
      return;
    }
    const file = required(this.files[index]);
    this.files[index] = {
      ...file,
      evidence: {
        ...file.evidence,
        warnings: [...new Set([...file.evidence.warnings, ...warnings])],
      },
    };
  }
  complete(index: number, plan: ReceiptPlan): void {
    this.recordCompleted(index, plan.operation === "no_change" ? "unchanged" : "applied");
    if (plan.operation !== "no_change") {
      this.recordEvidence(plan.committedPaths, []);
    }
  }
  private recordCompleted(index: number, outcome: "applied" | "unchanged"): void {
    const file = required(this.files[index]);
    this.files[index] = {
      stage: "completed",
      outcome,
      evidence: file.evidence,
      completionOrder: file.stage === "completed" ? file.completionOrder : this.completedCount(),
    };
  }
  private recordPublicationFailure(
    error: unknown,
    group: readonly number[],
    plans: ReadonlyMap<number, ReceiptPlan>,
  ): readonly string[] {
    const verified = error instanceof PublicationError ? error.modifiedFiles : [];
    const uncertain = error instanceof PublicationError ? error.uncertainFiles : [];
    this.recordEvidence(verified, uncertain);
    for (const index of group) {
      if (this.hasCompleted(index)) {
        continue;
      }
      const { committedPaths: paths, operation } = required(plans.get(index));
      if (paths.some((path) => this.paths.get(path) === "uncertain")) {
        this.files[index] = {
          stage: "failed",
          outcome: "uncertain",
          evidence: required(this.files[index]).evidence,
        };
      } else if (paths.every((path) => this.paths.get(path) === "verified")) {
        this.recordCompleted(index, "applied");
      } else {
        this.fail([index]);
      }
      if (
        operation === "move" &&
        !this.hasCompleted(index) &&
        paths.some((path) => this.paths.get(path) === "verified")
      ) {
        this.partiallyCommittedMoves.add(index);
      }
    }
    return this.uncertainPaths();
  }
  private recordEvidence(verified: readonly string[], uncertain: readonly string[]): void {
    for (const path of verified) {
      if (this.paths.get(path) !== "uncertain") {
        this.paths.set(path, "verified");
      }
    }
    for (const path of uncertain) {
      this.paths.set(path, "uncertain");
    }
  }
  private verifiedPaths(): string[] {
    return [...this.paths].flatMap(([path, state]) => (state === "verified" ? [path] : []));
  }
  private uncertainPaths(): string[] {
    return [...this.paths].flatMap(([path, state]) => (state === "uncertain" ? [path] : []));
  }
  publicationFailure(
    error: unknown,
    index: number,
    group: readonly number[],
    plans: ReadonlyMap<number, ReceiptPlan>,
  ): BatchPublicationError {
    const uncertain = this.recordPublicationFailure(error, group, plans);
    const completed = this.completedIndices();
    const failed = this.files.flatMap((file, item) => (file.stage === "failed" ? [item] : []));
    const fileName = (item: number): string =>
      plans.get(item)?.displayPath ??
      displayRelativePath(required(this.files[item]).evidence.path, this.cwd, this.windows);
    const names = (indices: readonly number[]): string =>
      indices.length > 0 ? indices.map(fileName).join(", ") : "none";
    const completedNames = (indices: readonly number[]): string =>
      indices.length > 0
        ? indices
            .map((item) => {
              const file = required(this.files[item]);
              const label = fileName(item);
              return file.stage === "completed" && file.outcome === "unchanged"
                ? `${label} (unchanged)`
                : label;
            })
            .join(", ")
        : "none";
    const verified = this.verifiedPaths();
    const completedWarnings = joinWarnings(this.warningsFor(completed));
    const partialWarnings = joinWarnings(
      this.warningsFor(this.partialMoveIndices()).filter((warning) => {
        const normalized = joinWarnings([warning]);
        return normalized.length > 0 && !completedWarnings.includes(normalized);
      }),
    );
    const earlierSuffix =
      completedWarnings.length > 0
        ? ` Earlier warnings from completed files: ${completedWarnings}`
        : "";
    const partialSuffix =
      partialWarnings.length > 0
        ? `\nWarnings from partially committed files: ${partialWarnings}`
        : "";
    const warningSuffix = `${earlierSuffix}${partialSuffix}`;
    const rawError = errorMessage(error);
    const hasEvidence = verified.length > 0 || uncertain.length > 0;
    const reason = hasEvidence ? stripNoWritesSuffix(rawError) : rawError;
    const verifiedLine = `Verified committed paths: ${verified.length > 0 ? verified.join(", ") : "none"}`;
    const uncertainLine = `Uncertain paths: ${uncertain.length > 0 ? uncertain.join(", ") : "none"}`;
    if (this.files.length === 1) {
      const display = fileName(index);
      return this.failure(
        `files[${index}] (${display}) failed while publishing after ${verified.length} verified path change${verified.length === 1 ? "" : "s"}. ${reason}\n` +
          `${verifiedLine}\n${uncertainLine}${warningSuffix}`,
      );
    }
    const unattempted = [...plans.keys()].filter(
      (item) => !this.hasCompleted(item) && !failed.includes(item),
    );
    return this.failure(
      `Multi-file batch failed while publishing files[${index}] (${required(plans.get(index)).displayPath}) after ${verified.length} verified path change${verified.length === 1 ? "" : "s"}. ${reason}\n` +
        `${verifiedLine}\n${uncertainLine}\n` +
        `Completed: ${completedNames(completed.toSorted((a, b) => a - b))}\nFailed or uncertain: ${names(failed)}\nUnattempted: ${names(unattempted)}` +
        (hasEvidence
          ? "\nInspect failed/uncertain paths and any retained recovery files before retrying; do not replay the whole batch."
          : "") +
        warningSuffix,
    );
  }
}
