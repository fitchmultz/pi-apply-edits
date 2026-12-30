import { dirname, join, sep } from "node:path";
import { AmbiguousPatchError } from "../patch/diagnostics.ts";
import { validateText } from "../patch/source.ts";
import {
  DirtyParentSyncTracker,
  discardPreparedNestedFiles,
  preparePlannedNestedFiles,
  prepareReplacement,
  publishNewFile,
  publishPreparedNestedFiles,
  throwIfAborted,
  type PreparedReplacement,
} from "../file-system.ts";
import {
  FILE_IO_CONCURRENCY,
  type ReadonlyPlannedNewFile,
  type ReadonlyPreparedNestedFiles,
} from "../fs/contracts.ts";
import { isMissingPathError } from "../fs/errors.ts";
import { stagedTraversalDirectories } from "../fs/planning.ts";
import { ReplacementPublicationError } from "../fs/replacement.ts";
import { displayPathFor } from "../native-path.ts";
import {
  registerMutation,
  withMutationLocks,
  resolveInputPath,
  mutationQueueKeys,
  entryMutationQueueKeys,
  assertDistinctTargets,
  changedLinkInPath,
  normalizeLockKey,
  type QueueTarget,
} from "./queue.ts";
import {
  BatchReceipts,
  BatchPublicationError,
  describeBatch,
  failedExecution,
  joinWarnings,
  stripNoWritesSuffix,
  unreachedMutations,
  type ReceiptEvidence,
  type ReceiptPlan,
} from "./receipts.ts";
import { BatchDiffs } from "./diff-runner.ts";
import {
  FileContentPlanError,
  isEntryMutation,
  planFile,
  commitPlannedMutation,
  plannedCreate,
  type PlannedMutation,
} from "./planning.ts";
import { IDENTICAL_PAIR } from "./targeted.ts";
import { validateBatch } from "./validation.ts";
import {
  MAX_REPORTED_FAILURES,
  required,
  errorMessage,
  type MutationInput,
  type ExecutionOptions,
  type EditingExecution,
} from "./contracts.ts";

interface ResolvedMutation extends QueueTarget {
  readonly file: MutationInput;
  readonly destination?: QueueTarget | undefined;
}
interface ResolvedBatch {
  readonly resolved: readonly ResolvedMutation[];
  readonly targets: readonly QueueTarget[];
}
interface PreparedGroup {
  readonly indices: readonly number[];
  readonly files: ReadonlyPreparedNestedFiles;
}
interface FailedPublication {
  readonly error: unknown;
  readonly index: number;
  readonly group: readonly number[];
}
/** One planned file plus the staged-create root it belongs to, if any. */
interface PlannedEntry {
  readonly plan: PlannedMutation;
  readonly stagedRoot: string | undefined;
}
interface ContentFailure {
  readonly index: number;
  readonly error: FileContentPlanError;
}
type PlanningOutcome = {
  readonly item: ResolvedMutation;
  readonly bytesBefore: number | undefined;
} & (
  | { readonly plan: PlannedMutation; readonly evidence: ReceiptEvidence }
  | { readonly error: Error }
);
type PreparationOutcome = { readonly prepared: PreparedReplacement } | { readonly error: Error };

function outcomeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorMessage(error), { cause: error });
}
interface PlannedBatch {
  readonly plans: ReadonlyMap<number, PlannedEntry>;
  readonly contentFailures: readonly ContentFailure[];
  readonly omittedFailureIndices: readonly number[];
}
interface CreateGroup {
  readonly root: string;
  readonly indices: readonly number[];
}
function rootKey(plan: PlannedMutation, lockKey: string): string | undefined {
  const create = plannedCreate(plan);
  if (create === undefined || create.missingDirectories.length === 0) {
    return;
  }
  let key = lockKey;
  for (let index = 0; index < create.missingDirectories.length; index++) {
    key = dirname(key);
  }
  return key;
}
function isRespellingDestination(
  input: ResolvedMutation,
  target: QueueTarget,
  plan: PlannedMutation | undefined,
): boolean {
  return (
    target === input.destination && plan?.operation === "move" && plan.movePlan.respelling === true
  );
}
function overlapsRoot(
  directory: string,
  root: string | undefined,
  ownRoot: string | undefined,
): boolean {
  return (
    root !== undefined &&
    root !== ownRoot &&
    (root === directory ||
      root.startsWith(`${directory}${sep}`) ||
      directory.startsWith(`${root}${sep}`))
  );
}
function preparedEntry(plan: PlannedMutation): ReadonlyPlannedNewFile {
  const create = { plan: required(plannedCreate(plan)), bytes: plan.nextBytes };
  if (plan.operation !== "move") {
    return create;
  }
  return { ...create, move: { entry: plan.movePlan.entry, snapshot: plan.snapshot } };
}
function formatFailures(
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
function appliedSummaryList(plans: readonly PlannedMutation[]): string {
  const names = plans.map((plan) => plan.displayPath);
  const listed = names.slice(0, 8).join(", ");
  return names.length > 8 ? `${listed}, … ${names.length - 8} more` : listed;
}
function formatPartialPlanningError(
  plans: ReadonlyMap<number, PlannedEntry>,
  totalFiles: number,
  failures: readonly ContentFailure[],
  omittedIndices: readonly number[],
  warnings: readonly string[],
): string {
  const mutating = [...plans.values()]
    .map(({ plan }) => plan)
    .filter((plan) => plan.operation !== "no_change");
  const unchanged = plans.size - mutating.length;
  const unchangedNote = unchanged > 0 ? `, ${unchanged} unchanged` : "";
  const totalFailures = failures.length + omittedIndices.length;
  const failedNoun = totalFailures === 1 ? "file" : "files";
  const warningNote =
    warnings.length > 0 ? `\n\nWarnings from completed files: ${joinWarnings(warnings)}` : "";
  return (
    `Applied ${mutating.length}/${totalFiles} file${totalFiles === 1 ? "" : "s"} (${appliedSummaryList(mutating)})${unchangedNote}; ` +
    `${totalFailures} ${failedNoun} failed and ${totalFailures === 1 ? "was" : "were"} not modified. ` +
    `Retry only the failed ${failedNoun}:\n\n${formatFailures(failures, omittedIndices, false)}${warningNote}`
  );
}
function committedPathsFor(plan: PlannedMutation): readonly string[] {
  switch (plan.operation) {
    case "move":
      return [plan.movePlan.entry.actualPath, plan.movePlan.destination.targetPath];
    case "delete":
      return [plan.entry.actualPath];
    case "create":
      return [plan.createPlan.targetPath];
    case "edit":
    case "rewrite":
    case "patch":
    case "no_change":
      return [plan.snapshot.actualPath];
  }
}
function toReceiptPlan(plan: PlannedMutation): ReceiptPlan {
  const skipDiff =
    plan.operation === "delete" || (plan.operation === "move" && plan.snapshot === undefined);
  let bytesBefore: number;
  let bytesAfter: number;
  if (skipDiff) {
    const entry = plan.operation === "delete" ? plan.entry : plan.movePlan.entry;
    bytesBefore = Number(entry.stats.size);
    bytesAfter = plan.operation === "delete" ? 0 : bytesBefore;
  } else {
    bytesBefore = plan.operation === "create" ? 0 : required(plan.snapshot).bytes.length;
    bytesAfter = plan.nextBytes.length;
  }
  return {
    inputPath: plan.inputPath,
    displayPath: plan.displayPath,
    operation: plan.operation,
    matches: plan.matches,
    bytesBefore,
    bytesAfter,
    committedPaths: committedPathsFor(plan),
    ...(plan.operation === "move" ? { moveTo: plan.movePlan.destination.inputPath } : {}),
    ...(skipDiff ? { skipDiff: true } : {}),
  };
}
function planReceipts(plans: ReadonlyMap<number, PlannedEntry>): ReadonlyMap<number, ReceiptPlan> {
  return new Map([...plans].map(([index, entry]) => [index, toReceiptPlan(entry.plan)]));
}
/** One invocation owns reservations, planning, preparation and receipts until cleanup finishes. */
class EditingBatch {
  private readonly files: readonly MutationInput[];
  private readonly options: ExecutionOptions;
  private readonly receipts: BatchReceipts;
  private readonly parents = new DirtyParentSyncTracker();
  private readonly replacements = new Map<number, Promise<PreparationOutcome>>();
  private resolved: ResolvedBatch = { resolved: [], targets: [] };
  private publicationStarted = false;
  constructor(files: readonly MutationInput[], options: ExecutionOptions) {
    this.files = files;
    this.options = options;
    this.receipts = new BatchReceipts(files, options.cwd, options.preview, resolveInputPath);
  }
  private resolutionFailure(
    error: unknown,
    inputPath: string,
    index: number,
  ): BatchPublicationError {
    this.receipts.fail([index]);
    let reason: string;
    if (isMissingPathError(error)) {
      const path = displayPathFor(inputPath, this.options.cwd);
      reason =
        error.code === "ENOENT"
          ? `File does not exist: ${path}.`
          : `A parent path is not a directory: ${path}.`;
    } else {
      reason = stripNoWritesSuffix(errorMessage(error));
    }
    const trimmed = reason.trim();
    const punctuated =
      trimmed.length === 0
        ? "No changes were written."
        : `${/[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`} No changes were written.`;
    return this.receipts.failure(`files[${index}]: ${punctuated}`);
  }
  private async resolveTarget(
    path: string,
    index: number,
    queueKeys: typeof mutationQueueKeys,
  ): Promise<QueueTarget> {
    throwIfAborted(this.options.signal);
    let inputPath = path;
    let keys: Awaited<ReturnType<typeof mutationQueueKeys>>;
    try {
      inputPath = resolveInputPath(path, this.options.cwd);
      validateText(inputPath, "path");
      keys = await queueKeys(inputPath);
    } catch (error) {
      throwIfAborted(this.options.signal);
      throw this.resolutionFailure(error, inputPath, index);
    }
    throwIfAborted(this.options.signal);
    return { inputPath, ...keys, index };
  }
  private async resolveFile(file: MutationInput, index: number): Promise<ResolvedMutation> {
    const source = this.resolveTarget(
      file.path,
      index,
      isEntryMutation(file) ? entryMutationQueueKeys : mutationQueueKeys,
    );
    const moveTo = file.kind === "patch" ? file.patch.moveTo : undefined;
    if (moveTo === undefined) {
      return { file, ...(await source) };
    }
    const [target, destination] = await Promise.all([
      source,
      this.resolveTarget(moveTo, index, entryMutationQueueKeys),
    ]);
    return { file, ...target, destination };
  }
  private async resolveFiles(): Promise<ResolvedBatch> {
    const resolved: ResolvedMutation[] = [];
    for (let start = 0; start < this.files.length; start += FILE_IO_CONCURRENCY) {
      throwIfAborted(this.options.signal);
      const window = this.files.slice(start, start + FILE_IO_CONCURRENCY);
      const outcomes = await Promise.all(
        window.map((file, offset) => this.resolveFile(file, start + offset)),
      );
      for (const outcome of outcomes) {
        resolved.push(outcome);
      }
    }
    throwIfAborted(this.options.signal);
    const targets = resolved.flatMap((item) =>
      item.destination === undefined ? [item] : [item, item.destination],
    );
    assertDistinctTargets(targets, this.options.duplicateTargetHint);
    return { resolved, targets };
  }
  async register(): Promise<{ readonly operation: Promise<EditingExecution> }> {
    this.resolved = await this.resolveFiles();
    throwIfAborted(this.options.signal);
    return {
      operation: withMutationLocks(
        this.resolved.targets,
        () => this.execute(),
        async () => {
          // An earlier move may have introduced aliases; refresh while reservations remain held.
          this.resolved = await this.resolveFiles();
          return this.resolved.targets;
        },
        this.options.signal,
      ),
    };
  }
  private reportProgress(summary: string): void {
    try {
      this.options.onProgress?.(summary);
    } catch {
      // Progress sink failures must never abort edits or discard committed receipts.
    }
  }
  private recordPlannedFile(
    plans: Map<number, PlannedEntry>,
    item: ResolvedMutation,
    plan: PlannedMutation,
    evidence: ReceiptEvidence,
  ): void {
    plans.set(item.index, {
      plan,
      stagedRoot: rootKey(plan, item.destination?.targetKey ?? item.targetKey),
    });
    this.receipts.plan(item.index, evidence);
    this.reportProgress(
      `${this.options.preview ? "Previewed" : "Planned"} ${plans.size}/${this.files.length}: ${plan.displayPath}. ${this.options.preview ? "No files written." : "No targets published."}`,
    );
  }
  private async planOne(item: ResolvedMutation, diffs: BatchDiffs): Promise<PlanningOutcome> {
    let bytesBefore: number | undefined;
    try {
      const { originalText, nextText, ...plan } = await planFile(
        item.file,
        item.inputPath,
        this.options,
        (bytes) => {
          bytesBefore = bytes;
        },
      );
      const evidence = await this.receipts.prepare(
        item.index,
        toReceiptPlan(plan),
        originalText,
        nextText,
        diffs,
      );
      return { item, bytesBefore, plan, evidence };
    } catch (error) {
      return { item, bytesBefore, error: outcomeError(error) };
    }
  }
  private recordOutcome(
    plans: Map<number, PlannedEntry>,
    outcome: PlanningOutcome,
  ): ContentFailure | undefined {
    const { item, bytesBefore } = outcome;
    try {
      if (bytesBefore !== undefined) {
        this.receipts.sourceSize(item.index, bytesBefore);
      }
      throwIfAborted(this.options.signal);
      if ("error" in outcome) {
        throw outcome.error;
      }
      this.recordPlannedFile(plans, item, outcome.plan, outcome.evidence);
      return;
    } catch (error) {
      this.receipts.fail([item.index]);
      if (!(error instanceof FileContentPlanError) || this.options.signal?.aborted === true) {
        throw this.receipts.failure(`files[${item.index}]: ${errorMessage(error)}`);
      }
      return { index: item.index, error };
    }
  }
  private async planFiles(): Promise<PlannedBatch> {
    await using diffs = new BatchDiffs();
    const plans = new Map<number, PlannedEntry>();
    const contentFailures: ContentFailure[] = [];
    const omittedFailureIndices: number[] = [];
    const { resolved } = this.resolved;
    try {
      for (let start = 0; start < resolved.length; start += FILE_IO_CONCURRENCY) {
        const window = resolved.slice(start, start + FILE_IO_CONCURRENCY);
        const outcomes = await Promise.all(window.map((item) => this.planOne(item, diffs)));
        for (const outcome of outcomes) {
          const failure = this.recordOutcome(plans, outcome);
          if (failure === undefined) {
            continue;
          }
          if (contentFailures.length < MAX_REPORTED_FAILURES) {
            contentFailures.push(failure);
          } else {
            omittedFailureIndices.push(failure.index);
          }
        }
      }
    } catch (error) {
      return this.rethrowWithPlanningFailures(error, contentFailures, omittedFailureIndices);
    }
    return { plans, contentFailures, omittedFailureIndices };
  }
  private rethrowWithPlanningFailures(
    error: unknown,
    failures: readonly ContentFailure[],
    omittedIndices: readonly number[],
  ): never {
    if (failures.length === 0 && omittedIndices.length === 0) {
      throw outcomeError(error);
    }
    throw this.receipts.failure(
      `${errorMessage(error)}\n\nEarlier planning failures (not attempted):\n\n${formatFailures(failures, omittedIndices, false)}`,
    );
  }
  /** Identical pairs are skipped beside an edit that changes a file, never on their own. */
  private assertSomeEditChanges(plans: ReadonlyMap<number, PlannedEntry>): void {
    if (
      plans.size === 0 ||
      ![...plans.values()].every(({ plan }) => plan.operation === "no_change")
    ) {
      return;
    }
    for (const [fileIndex, { plan }] of plans) {
      const editIndex = plan.matches.findIndex((match) => match.replacements === 0);
      if (editIndex !== -1) {
        this.receipts.fail([fileIndex]);
        throw this.receipts.failure(
          `files[${fileIndex}]: edits[${editIndex}] ${IDENTICAL_PAIR}, and no other edit in this call changes a file. No changes were written.`,
        );
      }
    }
  }
  private async removedLinkIndices(
    plans: ReadonlyMap<number, PlannedEntry>,
  ): Promise<Map<string, number>> {
    const removedLinks = new Map<string, number>();
    for (const [index, { plan }] of plans) {
      if (plan.operation !== "delete" && plan.operation !== "move") {
        continue;
      }
      const entry = plan.operation === "delete" ? plan.entry : plan.movePlan.entry;
      if (entry.symbolicLink) {
        removedLinks.set(await normalizeLockKey(entry.actualPath), index);
      }
    }
    return removedLinks;
  }
  private async assertLinksRetained(plans: ReadonlyMap<number, PlannedEntry>): Promise<void> {
    const removedLinks = await this.removedLinkIndices(plans);
    if (removedLinks.size === 0) {
      return;
    }
    for (const target of this.resolved.targets) {
      const input = required(this.resolved.resolved[target.index]);
      if (isRespellingDestination(input, target, plans.get(input.index)?.plan)) {
        continue;
      }
      const entrySource = target.inputPath === input.inputPath && isEntryMutation(input.file);
      const sourceIndex = await changedLinkInPath(
        entrySource ? dirname(target.inputPath) : target.inputPath,
        (key) => removedLinks.get(key),
      );
      if (sourceIndex === undefined) {
        continue;
      }
      this.receipts.fail([target.index]);
      throw this.receipts.failure(
        `files[${target.index}] (${target.inputPath}) traverses symbolic link ${required(plans.get(sourceIndex)).plan.inputPath} that files[${sourceIndex}] removes. Split these operations into separate calls. No changes were written.`,
      );
    }
  }
  private async assertTraversalDisjoint(plans: ReadonlyMap<number, PlannedEntry>): Promise<void> {
    for (const [index, { plan, stagedRoot }] of plans) {
      for (const path of plannedCreate(plan)?.traversalDirectories ?? []) {
        const directory = await normalizeLockKey(path);
        const ownRoot = stagedRoot;
        const targetConflict = this.resolved.targets.some(
          (target) =>
            directory === target.targetKey || directory.startsWith(`${target.targetKey}${sep}`),
        );
        const rootConflict = [...plans.values()].some((other) =>
          overlapsRoot(directory, other.stagedRoot, ownRoot),
        );
        if (targetConflict || rootConflict) {
          this.receipts.fail([index]);
          throw this.receipts.failure(
            `files[${index}] requires a traversal directory (${path}) that overlaps another file or staged create root. Split these operations into separate calls. No changes were written.`,
          );
        }
      }
    }
  }
  private async groupCreates(
    plans: ReadonlyMap<number, PlannedEntry>,
  ): Promise<readonly CreateGroup[]> {
    const groups = Map.groupBy(
      [...plans].flatMap(([index, entry]) =>
        entry.stagedRoot === undefined ? [] : [{ root: entry.stagedRoot, index }],
      ),
      (entry) => entry.root,
    );
    const result: CreateGroup[] = [];
    for (const [root, entries] of groups) {
      const indices = entries.map((entry) => entry.index);
      await this.assertGroupSpellings(plans, indices);
      result.push({ root, indices });
    }
    return result;
  }
  private async assertGroupSpellings(
    plans: ReadonlyMap<number, PlannedEntry>,
    indices: readonly number[],
  ): Promise<void> {
    const spellings = new Map<string, { readonly path: string; readonly index: number }>();
    const checkPrefixes = async (ancestor: string, parts: readonly string[], index: number) => {
      let cumulative = ancestor;
      for (const part of parts) {
        cumulative = join(cumulative, part);
        const normalized = await normalizeLockKey(cumulative);
        const prior = spellings.get(normalized);
        if (prior !== undefined) {
          if (prior.path === cumulative) {
            continue;
          }
          const conflicts = prior.index === index ? [index] : [prior.index, index];
          this.receipts.fail(conflicts);
          throw this.receipts.failure(
            `files[${conflicts.join(", ")}] use alias spellings for one missing directory. Use one consistent path spelling so the batch can publish it safely.`,
          );
        }
        spellings.set(normalized, { path: cumulative, index });
      }
    };
    for (const index of indices) {
      const create = required(plannedCreate(required(plans.get(index)).plan));
      await checkPrefixes(create.ancestorPath, create.missingDirectories, index);
      const root = join(create.ancestorPath, required(create.missingDirectories[0]));
      for (const directory of stagedTraversalDirectories(create)) {
        await checkPrefixes(root, directory.split(sep), index);
      }
    }
  }
  private async prepareGroup(
    plans: ReadonlyMap<number, PlannedEntry>,
    indices: readonly number[],
  ): Promise<PreparedGroup> {
    try {
      const entries = indices.map((index) => preparedEntry(required(plans.get(index)).plan));
      const files = await preparePlannedNestedFiles(entries, this.options.signal);
      return { indices, files };
    } catch (error) {
      this.receipts.fail(indices);
      throw this.receipts.failure(
        `files[${indices.join(", ")}] could not be prepared. ${errorMessage(error)}`,
      );
    }
  }
  /** The reserved targets are disjoint. Only private staging can get ahead of publication. */
  private fillReplacements(plans: ReadonlyMap<number, PlannedEntry>, index: number): void {
    let filled = 0;
    for (let next = index; next < this.files.length && filled < FILE_IO_CONCURRENCY; next++) {
      const plan = plans.get(next)?.plan;
      if (plan === undefined || plan.operation === "no_change") {
        continue;
      }
      if (plan.operation !== "edit" && plan.operation !== "rewrite" && plan.operation !== "patch") {
        break;
      }
      filled++;
      if (!this.replacements.has(next)) {
        const pending = prepareReplacement(plan.snapshot, plan.nextBytes, this.options.signal, {
          deferParentSync: (directory) => this.parents.register(directory, next),
        });
        // Observe rejections immediately, but report them only at the file's own turn.
        this.replacements.set(
          next,
          pending.then(
            (prepared) => ({ prepared }),
            (error: unknown) => ({ error: outcomeError(error) }),
          ),
        );
      }
    }
  }
  private async publishNext(
    plans: ReadonlyMap<number, PlannedEntry>,
    index: number,
    group: PreparedGroup | undefined,
  ): Promise<string[]> {
    const plan = required(plans.get(index)).plan;
    const { signal } = this.options;
    if (group !== undefined) {
      throwIfAborted(signal);
      this.publicationStarted = true;
      return publishPreparedNestedFiles(group.files, signal);
    }
    if (this.files.length === 1) {
      throwIfAborted(signal);
      if (plan.operation === "edit" || plan.operation === "rewrite" || plan.operation === "patch") {
        const prepared = await prepareReplacement(plan.snapshot, plan.nextBytes, signal);
        try {
          throwIfAborted(signal);
        } catch (error) {
          this.replacements.set(index, Promise.resolve({ prepared }));
          throw error;
        }
        this.publicationStarted = true;
        return prepared.publish();
      }
      this.publicationStarted = true;
      return commitPlannedMutation(plan, signal);
    }
    throwIfAborted(signal);
    if (plan.operation === "create") {
      this.publicationStarted = true;
      return publishNewFile(plan.inputPath, plan.nextBytes, signal, plan.createPlan, {
        deferParentSync: (directory) => this.parents.register(directory, index),
      });
    }
    this.fillReplacements(plans, index);
    const pending = this.replacements.get(index);
    if (pending === undefined) {
      throwIfAborted(signal);
      this.publicationStarted = true;
      return commitPlannedMutation(plan, signal, {
        deferParentSync: (directory) => this.parents.register(directory, index),
      });
    }
    const outcome = await pending;
    if ("error" in outcome) {
      this.replacements.delete(index);
      throw outcome.error;
    }
    throwIfAborted(signal);
    this.publicationStarted = true;
    this.replacements.delete(index);
    return outcome.prepared.publish();
  }
  private async flushParents(): Promise<void> {
    await this.parents.flush((index, warning) => {
      this.receipts.warnings(index, [warning]);
    });
  }
  private async discardUnusedReplacements(): Promise<string[]> {
    const failures: string[] = [];
    for (const [index, pending] of this.replacements) {
      const outcome = await pending;
      if ("error" in outcome) {
        const { error } = outcome;
        if (error instanceof ReplacementPublicationError && error.cleanupFailures.length > 0) {
          failures.push(`files[${index}]: ${error.cleanupFailures.join("; ")}`);
        }
        continue;
      }
      try {
        await outcome.prepared.discard();
      } catch (error) {
        failures.push(`files[${index}]: ${errorMessage(error)}`);
      }
    }
    this.replacements.clear();
    return failures;
  }
  private async publishGroup(
    plans: ReadonlyMap<number, PlannedEntry>,
    index: number,
    prepared: PreparedGroup | undefined,
  ): Promise<FailedPublication | undefined> {
    const group = prepared?.indices ?? [index];
    const names = group.map((item) => required(plans.get(item)).plan.displayPath).join(", ");
    try {
      const { operation } = required(plans.get(index)).plan;
      if (prepared !== undefined || operation === "move" || operation === "delete") {
        await this.flushParents();
      }
      this.reportProgress(
        `Publishing ${names} (${this.receipts.completedCount()}/${plans.size} files complete).`,
      );
      const warnings = await this.publishNext(plans, index, prepared);
      for (const item of group) {
        this.receipts.warnings(item, warnings);
        this.receipts.complete(item, toReceiptPlan(required(plans.get(item)).plan));
      }
      this.reportProgress(`Completed ${this.receipts.completedCount()}/${plans.size}: ${names}.`);
      return;
    } catch (error) {
      return { error, index, group };
    }
  }
  private async publishFiles(
    plans: ReadonlyMap<number, PlannedEntry>,
    prepared: ReadonlyMap<string, PreparedGroup>,
  ): Promise<FailedPublication | undefined> {
    for (const [index, entry] of plans) {
      if (this.receipts.hasCompleted(index)) {
        continue;
      }
      const staged =
        entry.stagedRoot === undefined ? undefined : required(prepared.get(entry.stagedRoot));
      const failure = await this.publishGroup(plans, index, staged);
      if (failure !== undefined) {
        if (failure.error instanceof ReplacementPublicationError) {
          this.receipts.warnings(index, failure.error.warnings);
        }
        return failure;
      }
    }
    return;
  }
  private async cleanup(prepared: ReadonlyMap<string, PreparedGroup>): Promise<readonly string[]> {
    const failures: string[] = [];
    for (const group of prepared.values()) {
      try {
        await discardPreparedNestedFiles(group.files);
      } catch (error) {
        failures.push(errorMessage(error));
      }
    }
    return failures;
  }
  private async publish(
    plans: ReadonlyMap<number, PlannedEntry>,
    groups: readonly CreateGroup[],
  ): Promise<void> {
    const prepared = new Map<string, PreparedGroup>();
    let failure: BatchPublicationError | undefined;
    let publication: FailedPublication | undefined;
    try {
      for (const group of groups) {
        prepared.set(group.root, await this.prepareGroup(plans, group.indices));
      }
      publication = await this.publishFiles(plans, prepared);
    } catch (error) {
      failure =
        error instanceof BatchPublicationError ? error : this.receipts.failure(errorMessage(error));
    }
    const discarded = await this.discardUnusedReplacements();
    const cleanupFailures = await this.cleanup(prepared);
    await this.flushParents();
    // publicationFailure snapshots completed files and their warnings immediately.
    if (publication !== undefined) {
      const { error, index, group } = publication;
      if (this.publicationStarted || this.receipts.hasPublicationEvidence()) {
        failure = this.receipts.publicationFailure(error, index, group, planReceipts(plans));
      } else {
        this.receipts.fail(group);
        failure = this.receipts.failure(
          `files[${index}]: ${stripNoWritesSuffix(errorMessage(error))} No changes were written.`,
        );
      }
    }
    const incomplete: string[] = [];
    if (discarded.length > 0) {
      incomplete.push(`Staged replacement cleanup was incomplete: ${discarded.join("; ")}`);
    }
    if (cleanupFailures.length > 0) {
      incomplete.push(`Staged create cleanup was incomplete: ${cleanupFailures.join("; ")}`);
    }
    if (incomplete.length > 0) {
      throw this.receipts.failure(
        `${failure === undefined ? "" : `${failure.message} `}${incomplete.join(" ")}`,
      );
    }
    if (failure !== undefined) {
      throw failure;
    }
  }
  private async execute(): Promise<EditingExecution> {
    const { plans, contentFailures, omittedFailureIndices } = await this.planFiles();
    const totalContentFailures = contentFailures.length + omittedFailureIndices.length;
    if (totalContentFailures === 0) {
      this.assertSomeEditChanges(plans);
    }
    const hasMutatingPlan = [...plans.values()].some(({ plan }) => plan.operation !== "no_change");
    let groups: readonly CreateGroup[];
    try {
      await this.assertLinksRetained(plans);
      await this.assertTraversalDisjoint(plans);
      groups = hasMutatingPlan ? await this.groupCreates(plans) : [];
    } catch (error) {
      return this.rethrowWithPlanningFailures(error, contentFailures, omittedFailureIndices);
    }
    if (totalContentFailures > 0) {
      if (this.options.preview || !hasMutatingPlan) {
        throw this.receipts.failure(formatFailures(contentFailures, omittedFailureIndices, true));
      }
      try {
        await this.publish(plans, groups);
      } catch (error) {
        return this.rethrowWithPlanningFailures(error, contentFailures, omittedFailureIndices);
      }
      throw this.receipts.failure(
        formatPartialPlanningError(
          plans,
          this.files.length,
          contentFailures,
          omittedFailureIndices,
          this.receipts.completedWarnings(),
        ),
      );
    }
    if (!this.options.preview) {
      await this.publish(plans, groups);
    }
    return describeBatch(this.receipts.snapshot(), this.options.cwd);
  }
}
export async function executeFileBatch(
  files: readonly MutationInput[],
  options: ExecutionOptions,
): Promise<EditingExecution> {
  try {
    throwIfAborted(options.signal);
    return await registerMutation(async () => {
      validateBatch(files);
      const batch = new EditingBatch(files, options);
      return batch.register();
    }, options.signal);
  } catch (error) {
    return failedExecution(
      error,
      options.preview,
      unreachedMutations(files),
      options.cwd,
      resolveInputPath,
    );
  }
}
