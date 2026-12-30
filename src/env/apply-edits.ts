import {
  MAX_REPORTED_FAILURES,
  errorMessage,
  required,
  type EditingExecution,
  type MutationInput,
  type UnreachedFile,
  type ReadonlyReplaceTextRequest,
  type ReadonlyWriteFilesRequest,
} from "../editing/contracts.ts";
import { createSyncDiffExecutor } from "../editing/diff.ts";
import {
  BatchReceipts,
  describeBatch,
  failedExecution,
  unreachedMutations,
} from "../editing/receipts.ts";
import { IDENTICAL_PAIR } from "../editing/targeted.ts";
import { decodeText } from "../editing/text.ts";
import { validateBatch } from "../editing/validation.ts";
import { readPatch } from "../patch/parser.ts";
import {
  MAX_ENV_FILE_BYTES,
  assertRegularFileCurrent,
  assertRegularKind,
  assertSafeModeToReplace,
  flushDirectories,
  hasSetIdBits,
  writeAndFlushFile,
  inspectEntryInfo,
  publishFileChange,
  readRegularFileBytes,
  sameFileInfo,
} from "./fs-io.ts";
import {
  FileContentPlanError,
  applyPatchContent,
  assertExistingSourceMode,
  computeContentUpdate,
  isEntryMutation,
  parseBatchFiles,
  patchMutation,
  type ContentMutationInput,
  type ContentUpdate,
  type EntryMutationInput,
} from "../editing/content-plan.ts";
import {
  ENV_IO_CONCURRENCY,
  assertConsistentMissingDirSpellings,
  assertDistinctEnvTargets,
  assertNoRemovedAncestors,
  assertValidTraversalPrefixes,
  encodeBoundedOutput,
  formatFailures,
  formatIndexedNoWriteError,
  formatPartialPlanningError,
  isAbortFileError,
  rawMutationPaths,
  receiptPlanMap,
  resolveFallbackPaths,
  resolveMutationEntries,
  resolveParentChain,
  toReceiptPlan,
  type ContentFailure,
  type EnvPlannedMutation,
  type EnvPreparedPlan,
  type EnvQueueTarget,
  type ResolvedEnvBatch,
  type ResolvedEnvMutation,
} from "./planning.ts";
import {
  envBaseName,
  envDisplayPath,
  envParentDir,
  isWindowsEnv,
  joinEnvPath,
  resolveCanonicalEnvPath,
} from "./paths.ts";
import { commitMove, type MoveCommitOperations, type TouchDirectories } from "./move.ts";
import { withEnvRefreshedLocks } from "./queue.ts";
import {
  createDefaultEnvContext,
  throwIfEnvAborted,
  type EnvContext,
  type EnvExecutionEnv,
  type EnvFileInfo,
  type HostFileMutationQueues,
} from "./types.ts";

function assertMoveEntryKind(entry: EnvFileInfo, displayPath: string): void {
  if (entry.kind === "symlink") {
    throw new Error(
      `Cannot safely move symbolic link over ExecutionEnv without symlink primitives: ${displayPath}. No changes were written.`,
    );
  }
  if (entry.kind === "directory") {
    throw new Error(`Cannot move directory: ${displayPath}. No changes were written.`);
  }
}

export interface EnvExecutionOptions<TEnv extends EnvExecutionEnv = EnvExecutionEnv> {
  readonly context?: EnvContext | undefined;
  readonly hostFileMutationQueues?: HostFileMutationQueues<TEnv> | undefined;
  readonly onProgress?: ((summary: string) => void) | undefined;
}

interface EnvExecutionParams<TEnv extends EnvExecutionEnv> extends EnvExecutionOptions<TEnv> {
  readonly env: TEnv;
  readonly context: EnvContext;
  readonly preview: boolean;
  readonly duplicateTargetHint?: string | undefined;
}

class EnvEditingBatch<TEnv extends EnvExecutionEnv> {
  private readonly files: readonly MutationInput[];
  private readonly params: EnvExecutionParams<TEnv>;
  private readonly receipts: BatchReceipts;
  private readonly windows: boolean;
  private readonly cwd: string;
  private readonly traversalPrefixes: readonly (readonly string[])[];

  constructor(
    files: readonly MutationInput[],
    params: EnvExecutionParams<TEnv>,
    windows: boolean,
    cwd: string,
    traversalPrefixes: readonly (readonly string[])[],
  ) {
    this.files = files;
    this.params = params;
    this.windows = windows;
    this.cwd = cwd;
    this.traversalPrefixes = traversalPrefixes;
    this.receipts = new BatchReceipts(files, cwd, params.preview, (path) => path, windows);
  }

  private reportProgress(summary: string): void {
    try {
      this.params.onProgress?.(summary);
    } catch {
      // Progress sink failures must never abort edits or discard committed receipts.
      return;
    }
  }

  private async resolveSingleMutation(
    file: MutationInput,
    index: number,
    caseCache: Map<string, boolean>,
    context: EnvContext,
  ): Promise<
    | {
        readonly ok: true;
        readonly index: number;
        readonly file: MutationInput;
        readonly source: EnvQueueTarget;
        readonly destination: EnvQueueTarget | undefined;
      }
    | { readonly ok: false; readonly index: number; readonly error: unknown }
  > {
    const { env } = this.params;
    try {
      throwIfEnvAborted(context.abortSignal);
      const source = {
        index,
        ...(await resolveCanonicalEnvPath(env, file.path, context, caseCache, {
          entry: isEntryMutation(file),
          windows: this.windows,
        })),
      };
      const moveTo = file.kind === "patch" ? file.patch.moveTo : undefined;
      const destination =
        moveTo === undefined
          ? undefined
          : {
              index,
              ...(await resolveCanonicalEnvPath(env, moveTo, context, caseCache, {
                entry: true,
                windows: this.windows,
              })),
            };
      return { ok: true, index, file, source, destination };
    } catch (error) {
      throwIfEnvAborted(context.abortSignal);
      if (isAbortFileError(error)) {
        throw error;
      }
      return { ok: false, index, error };
    }
  }

  private async resolveBatch(context: EnvContext): Promise<ResolvedEnvBatch> {
    const { env } = this.params;
    const caseCache = new Map<string, boolean>();
    const resolved: ResolvedEnvMutation[] = [];
    const targets: EnvQueueTarget[] = [];
    for (let start = 0; start < this.files.length; start += ENV_IO_CONCURRENCY) {
      throwIfEnvAborted(context.abortSignal);
      const windowFiles = this.files.slice(start, start + ENV_IO_CONCURRENCY);
      const outcomes = await Promise.all(
        windowFiles.map((file, offset) =>
          this.resolveSingleMutation(file, start + offset, caseCache, context),
        ),
      );
      for (const outcome of outcomes) {
        if (!outcome.ok) {
          throwIfEnvAborted(context.abortSignal);
          if (isAbortFileError(outcome.error)) {
            throw outcome.error;
          }
          this.receipts.fail([outcome.index]);
          throw this.receipts.failure(formatIndexedNoWriteError(outcome.index, outcome.error));
        }
        resolved.push({
          file: outcome.file,
          ...outcome.source,
          destination: outcome.destination,
        });
        targets.push(outcome.source);
        if (outcome.destination !== undefined) {
          targets.push(outcome.destination);
        }
      }
    }
    const batch = { resolved, targets };
    await assertValidTraversalPrefixes({
      env,
      context,
      cwd: this.cwd,
      windows: this.windows,
      batch,
      traversalPrefixes: this.traversalPrefixes,
      caseCache,
      receipts: this.receipts,
    });
    assertDistinctEnvTargets(targets, this.params.duplicateTargetHint);
    assertConsistentMissingDirSpellings(batch, this.receipts);
    await assertNoRemovedAncestors(env, context, batch, caseCache);
    return batch;
  }

  async run(): Promise<EditingExecution> {
    return withEnvRefreshedLocks(
      this.params.env,
      async (scopedContext) => {
        const batch = await this.resolveBatch(scopedContext);
        return {
          state: batch,
          pathKeys: batch.targets.map((target) => target.targetKey),
          hostPaths: batch.targets.map((target) => target.inputPath),
          needsCreateLock: batch.targets.some((target) => target.needsCreateLock),
        };
      },
      (batch, scopedContext) => this.executeUnderLock(batch, scopedContext),
      this.params.context,
      this.params.hostFileMutationQueues,
    );
  }

  private planDeleteEntry(
    item: ResolvedEnvMutation & { readonly file: EntryMutationInput },
    entry: EnvFileInfo,
    displayPath: string,
    recordSize: (bytes: number) => void,
  ): EnvPreparedPlan {
    if (entry.kind === "directory") {
      throw new Error(`Cannot delete directory: ${displayPath}. No changes were written.`);
    }
    recordSize(entry.size);
    return {
      plan: {
        inputPath: item.inputPath,
        canonicalTarget: item.canonicalTarget,
        displayPath,
        windows: item.windows,
        operation: "delete",
        entry,
        nextBytes: new Uint8Array(0),
        matches: [],
      },
      originalText: "",
      nextText: "",
    };
  }

  private async planMoveEntry(
    item: ResolvedEnvMutation & { readonly file: EntryMutationInput },
    destination: EnvQueueTarget,
    entry: EnvFileInfo,
    displayPath: string,
    recordSize: (bytes: number) => void,
    context: EnvContext,
  ): Promise<EnvPreparedPlan> {
    const { env } = this.params;
    assertMoveEntryKind(entry, displayPath);
    recordSize(entry.size);
    const dstPath = destination.inputPath;
    const dstDisplay = envDisplayPath(dstPath, this.cwd, destination.windows);
    const dstInfo = await inspectEntryInfo(env, dstPath, dstDisplay, context);
    const name = envBaseName(dstPath, destination.windows);
    const respelling =
      dstInfo?.kind === "file" &&
      sameFileInfo(entry, dstInfo) &&
      destination.canonicalTarget === item.canonicalTarget &&
      name !== envBaseName(item.canonicalTarget, item.windows);
    if (dstInfo !== undefined && !respelling) {
      throw new Error(`Move destination already exists: ${dstDisplay}. No changes were written.`);
    }
    const canonicalDestination = respelling
      ? await joinEnvPath(env, [envParentDir(item.canonicalTarget, item.windows), name], context)
      : destination.canonicalTarget;
    const move = {
      inputPath: item.inputPath,
      canonicalTarget: item.canonicalTarget,
      displayPath,
      windows: item.windows,
      operation: "move",
      entry,
      destinationPath: dstPath,
      destinationDisplayPath: dstDisplay,
      destinationWindows: destination.windows,
      canonicalDestination,
      respelling,
      existingAncestor:
        destination.missingSegments.length > 0
          ? destination.existingAncestor
          : envParentDir(canonicalDestination, destination.windows),
      missingSegments: destination.missingSegments,
      caseInsensitive: destination.caseInsensitive,
    } as const;
    if (item.file.kind !== "patch" || item.file.patch.chunks.length === 0) {
      return {
        plan: {
          ...move,
          snapshot: undefined,
          nextBytes: new Uint8Array(0),
          matches: [],
        },
        originalText: "",
        nextText: "",
      };
    }
    if (entry.size > MAX_ENV_FILE_BYTES) {
      throw new Error(
        `File exceeds the ${MAX_ENV_FILE_BYTES}-byte limit (${entry.size} bytes): ${displayPath}. No changes were written.`,
      );
    }
    const snapshot = await readRegularFileBytes(env, item.inputPath, displayPath, context);
    if (snapshot === undefined || !sameFileInfo(entry, snapshot.info)) {
      throw new Error(
        `File changed while it was being read: ${displayPath}. No changes were written.`,
      );
    }
    recordSize(snapshot.bytes.byteLength);
    if (!this.params.preview) {
      assertSafeModeToReplace(snapshot.info, displayPath);
    }
    const original = decodeText(snapshot.bytes, displayPath);
    const update = applyPatchContent(original.text, item.file.patch);
    const { bytes: nextBytes } = encodeBoundedOutput(
      update.text,
      "Edited move output",
      displayPath,
      { text: original.text, bytes: snapshot.bytes },
    );
    return {
      plan: {
        ...move,
        snapshot,
        nextBytes,
        matches: update.matches,
      },
      originalText: original.text,
      nextText: update.text,
    };
  }

  private async planEntry(
    item: ResolvedEnvMutation & { readonly file: EntryMutationInput },
    displayPath: string,
    recordSize: (bytes: number) => void,
    context: EnvContext,
  ): Promise<EnvPreparedPlan> {
    const { env } = this.params;
    const entry = await inspectEntryInfo(env, item.inputPath, displayPath, context);
    if (entry === undefined) {
      if (item.destination !== undefined) {
        const dstDisplay = envDisplayPath(
          item.destination.inputPath,
          this.cwd,
          item.destination.windows,
        );
        const dstInfo = await inspectEntryInfo(
          env,
          item.destination.inputPath,
          dstDisplay,
          context,
        );
        if (dstInfo !== undefined) {
          throw new Error(
            `Move destination already exists: ${dstDisplay}. No changes were written.`,
          );
        }
      }
      throw new FileContentPlanError(
        `File does not exist: ${displayPath}. No changes were written.`,
      );
    }
    return item.destination === undefined
      ? this.planDeleteEntry(item, entry, displayPath, recordSize)
      : this.planMoveEntry(item, item.destination, entry, displayPath, recordSize, context);
  }

  private async planContent(
    item: ResolvedEnvMutation & { readonly file: ContentMutationInput },
    displayPath: string,
    recordSize: (bytes: number) => void,
    context: EnvContext,
  ): Promise<EnvPreparedPlan> {
    const { env } = this.params;
    const info = await inspectEntryInfo(env, item.inputPath, displayPath, context);
    if (info !== undefined) {
      assertRegularKind(info, displayPath, "edit");
      recordSize(info.size);
    }
    assertExistingSourceMode(item.file, info !== undefined, displayPath);
    if (info === undefined) {
      const update = computeContentUpdate(
        item.file,
        { text: "", body: "", hadBom: false },
        false,
        displayPath,
      );
      const { bytes: nextBytes } = encodeBoundedOutput(update.text, "Output", displayPath);
      return {
        plan: {
          inputPath: item.inputPath,
          canonicalTarget: item.canonicalTarget,
          displayPath,
          windows: item.windows,
          operation: "create",
          existingAncestor:
            item.missingSegments.length > 0
              ? item.existingAncestor
              : envParentDir(item.canonicalTarget, item.windows),
          missingSegments: item.missingSegments,
          caseInsensitive: item.caseInsensitive,
          nextBytes,
          matches: update.matches,
        },
        originalText: "",
        nextText: update.text,
      };
    }
    if (info.size > MAX_ENV_FILE_BYTES) {
      throw new Error(
        `File exceeds the ${MAX_ENV_FILE_BYTES}-byte limit (${info.size} bytes): ${displayPath}. No changes were written.`,
      );
    }
    const snapshot = await readRegularFileBytes(env, item.inputPath, displayPath, context);
    if (snapshot === undefined || !sameFileInfo(info, snapshot.info)) {
      throw new Error(
        `File changed while it was being read: ${displayPath}. No changes were written.`,
      );
    }
    recordSize(snapshot.bytes.byteLength);
    const original = decodeText(snapshot.bytes, displayPath);
    let update: ContentUpdate;
    try {
      update = computeContentUpdate(item.file, original, true, displayPath);
    } catch (error) {
      if (!this.params.preview && error instanceof FileContentPlanError) {
        assertSafeModeToReplace(snapshot.info, displayPath);
      }
      throw error;
    }
    const { bytes: nextBytes, unchanged } = encodeBoundedOutput(
      update.text,
      "Output",
      displayPath,
      { text: original.text, bytes: snapshot.bytes },
    );
    if (!this.params.preview && !unchanged) {
      assertSafeModeToReplace(snapshot.info, displayPath);
    }
    return {
      plan: {
        inputPath: item.inputPath,
        canonicalTarget: item.canonicalTarget,
        displayPath,
        windows: item.windows,
        operation: unchanged ? "no_change" : update.operation,
        snapshot,
        nextBytes,
        matches: update.matches,
      },
      originalText: original.text,
      nextText: update.text,
    };
  }

  private async planSingleItem(
    item: ResolvedEnvMutation,
    diffs: ReturnType<typeof createSyncDiffExecutor>,
    context: EnvContext,
  ): Promise<
    | {
        readonly ok: true;
        readonly item: ResolvedEnvMutation;
        readonly plan: EnvPlannedMutation;
        readonly evidence: Awaited<ReturnType<BatchReceipts["prepare"]>>;
        readonly sourceSize: number | undefined;
      }
    | {
        readonly ok: false;
        readonly item: ResolvedEnvMutation;
        readonly error: unknown;
        readonly sourceSize: number | undefined;
      }
  > {
    const displayPath = envDisplayPath(item.inputPath, this.cwd, item.windows);
    let sourceSize: number | undefined;
    const recordSize = (bytes: number): void => {
      sourceSize = bytes;
    };
    try {
      throwIfEnvAborted(context.abortSignal);
      const prepared = isEntryMutation(item.file)
        ? await this.planEntry({ ...item, file: item.file }, displayPath, recordSize, context)
        : await this.planContent({ ...item, file: item.file }, displayPath, recordSize, context);
      const evidence = await this.receipts.prepare(
        item.index,
        toReceiptPlan(prepared.plan),
        prepared.originalText,
        prepared.nextText,
        diffs,
      );
      throwIfEnvAborted(context.abortSignal);
      return { ok: true, item, plan: prepared.plan, evidence, sourceSize };
    } catch (error) {
      return { ok: false, item, error, sourceSize };
    }
  }

  private async planFiles(
    batch: ResolvedEnvBatch,
    context: EnvContext,
  ): Promise<{
    readonly plans: Map<number, EnvPlannedMutation>;
    readonly contentFailures: ContentFailure[];
    readonly omittedFailureIndices: number[];
  }> {
    const diffs = createSyncDiffExecutor();
    const plans = new Map<number, EnvPlannedMutation>();
    const contentFailures: ContentFailure[] = [];
    const omittedFailureIndices: number[] = [];
    const recordFailure = (index: number, error: unknown): void => {
      this.receipts.fail([index]);
      if (!(error instanceof FileContentPlanError) || context.abortSignal?.aborted === true) {
        const message = `files[${index}]: ${errorMessage(error)}`;
        const earlier =
          contentFailures.length + omittedFailureIndices.length > 0
            ? `\n\nEarlier planning failures (not attempted):\n\n${formatFailures(contentFailures, omittedFailureIndices, false)}`
            : "";
        throw this.receipts.failure(`${message}${earlier}`);
      }
      if (contentFailures.length < MAX_REPORTED_FAILURES) {
        contentFailures.push({ index, error });
      } else {
        omittedFailureIndices.push(index);
      }
    };
    for (let start = 0; start < batch.resolved.length; start += ENV_IO_CONCURRENCY) {
      const windowItems = batch.resolved.slice(start, start + ENV_IO_CONCURRENCY);
      const outcomes = await Promise.all(
        windowItems.map((item) => this.planSingleItem(item, diffs, context)),
      );
      for (const outcome of outcomes) {
        if (outcome.sourceSize !== undefined) {
          this.receipts.sourceSize(outcome.item.index, outcome.sourceSize);
        }
        if (!outcome.ok) {
          recordFailure(outcome.item.index, outcome.error);
          continue;
        }
        try {
          throwIfEnvAborted(context.abortSignal);
        } catch (error) {
          recordFailure(outcome.item.index, error);
          continue;
        }
        const { item, plan, evidence } = outcome;
        plans.set(item.index, plan);
        this.receipts.plan(item.index, evidence);
        this.reportProgress(
          `${this.params.preview ? "Previewed" : "Planned"} ${plans.size}/${this.files.length}: ${plan.displayPath}. ${this.params.preview ? "No files written." : "No targets published."}`,
        );
      }
    }
    return { plans, contentFailures, omittedFailureIndices };
  }

  private assertSomeEditChanges(plans: ReadonlyMap<number, EnvPlannedMutation>): void {
    if (plans.size === 0 || ![...plans.values()].every((plan) => plan.operation === "no_change")) {
      return;
    }
    for (const [fileIndex, plan] of plans) {
      const editIndex = plan.matches.findIndex((match) => match.replacements === 0);
      if (editIndex !== -1) {
        this.receipts.fail([fileIndex]);
        throw this.receipts.failure(
          `files[${fileIndex}]: edits[${editIndex}] ${IDENTICAL_PAIR}, and no other edit in this call changes a file. No changes were written.`,
        );
      }
    }
  }

  private async assertMoveDestinationAbsent(
    plan: Extract<EnvPlannedMutation, { readonly operation: "move" }>,
    context: EnvContext,
  ): Promise<void> {
    const dstInfo = await inspectEntryInfo(
      this.params.env,
      plan.destinationPath,
      plan.destinationDisplayPath,
      context,
    );
    if (plan.respelling && dstInfo?.kind === "file") {
      const current = await this.params.env.canonicalPath(plan.destinationPath, context);
      if (!current.ok) {
        if (current.error.code !== "not_found" && current.error.code !== "not_directory") {
          throw current.error;
        }
      } else if (current.value === plan.canonicalTarget) {
        return;
      }
    }
    if (dstInfo !== undefined) {
      throw new Error(
        `Move destination already exists: ${plan.destinationDisplayPath}. No changes were written.`,
      );
    }
  }

  private async assertMoveSourceCurrent(
    plan: Extract<EnvPlannedMutation, { readonly operation: "move" }>,
    context: EnvContext,
  ): Promise<void> {
    const { env } = this.params;
    if (plan.snapshot !== undefined) {
      await assertRegularFileCurrent(env, plan.inputPath, plan.displayPath, plan.snapshot, context);
      return;
    }
    const srcInfo = await inspectEntryInfo(env, plan.inputPath, plan.displayPath, context);
    if (srcInfo === undefined || !sameFileInfo(plan.entry, srcInfo)) {
      throw new Error(
        `File changed on disk during move: ${plan.displayPath}. No changes were written.`,
      );
    }
  }

  private async readMoveSourceAfterWrite(
    plan: Extract<EnvPlannedMutation, { readonly operation: "move" }>,
    context: EnvContext,
  ): Promise<Uint8Array> {
    const { env } = this.params;
    const current = await readRegularFileBytes(env, plan.inputPath, plan.displayPath, context);
    if (current === undefined) {
      throw new Error("Move source changed during publication");
    }
    if (hasSetIdBits(current.info)) {
      throw new Error("Move source gained setuid or setgid bits during publication");
    }
    if (current.info.mode !== plan.entry.mode) {
      throw new Error("Move source mode changed during publication");
    }
    return current.bytes;
  }

  private async commitPlan(
    plan: EnvPlannedMutation,
    touch: TouchDirectories,
    warn: (warnings: readonly string[]) => void,
    context: EnvContext,
  ): Promise<void> {
    const { env } = this.params;
    throwIfEnvAborted(context.abortSignal);
    switch (plan.operation) {
      case "no_change":
        await assertRegularFileCurrent(
          env,
          plan.inputPath,
          plan.displayPath,
          plan.snapshot,
          context,
        );
        return;
      case "create":
      case "edit":
      case "rewrite":
      case "patch": {
        const directories =
          plan.operation === "create"
            ? await resolveParentChain(
                env,
                plan.inputPath,
                plan.windows,
                {
                  expectedAncestor: plan.existingAncestor,
                  missingSegments: plan.missingSegments,
                  caseInsensitive: plan.caseInsensitive,
                },
                context,
              )
            : [envParentDir(plan.inputPath, plan.windows)];
        if (plan.operation === "create") {
          if (
            (await inspectEntryInfo(env, plan.inputPath, plan.displayPath, context)) !== undefined
          ) {
            throw new Error(
              `File already exists: ${plan.displayPath}. Create mode refuses to overwrite an existing target. No changes were written.`,
            );
          }
        } else {
          await assertRegularFileCurrent(
            env,
            plan.inputPath,
            plan.displayPath,
            plan.snapshot,
            context,
          );
        }
        throwIfEnvAborted(context.abortSignal);
        await writeAndFlushFile(
          env,
          plan.inputPath,
          plan.displayPath,
          plan.canonicalTarget,
          plan.nextBytes,
          context,
        );
        await touch(directories, [plan.canonicalTarget]);
        return;
      }
      case "delete": {
        const current = await inspectEntryInfo(env, plan.inputPath, plan.displayPath, context);
        if (current === undefined || !sameFileInfo(plan.entry, current)) {
          throw new Error(
            `File changed on disk during delete: ${plan.displayPath}. No changes were written.`,
          );
        }
        throwIfEnvAborted(context.abortSignal);
        await publishFileChange(`delete ${plan.displayPath}`, plan.canonicalTarget, () =>
          env.remove(plan.inputPath, { recursive: false, force: false }, context),
        );
        await touch([envParentDir(plan.inputPath, plan.windows)], [plan.canonicalTarget]);
        return;
      }
      case "move": {
        const operations: MoveCommitOperations = {
          env,
          context,
          assertMoveSourceCurrent: (target) => this.assertMoveSourceCurrent(target, context),
          assertMoveDestinationAbsent: (target) =>
            this.assertMoveDestinationAbsent(target, context),
          parentChain: (path, windows, expectation) =>
            resolveParentChain(env, path, windows, expectation, context),
          readMoveSourceAfterWrite: (target, cleanup) =>
            this.readMoveSourceAfterWrite(target, cleanup),
          warn,
        };
        await commitMove(operations, plan, touch);
        return;
      }
    }
  }

  private async publish(
    plans: ReadonlyMap<number, EnvPlannedMutation>,
    context: EnvContext,
  ): Promise<void> {
    const receiptPlans = receiptPlanMap(plans);
    for (const [index, plan] of plans) {
      this.reportProgress(
        `Publishing ${plan.displayPath} (${this.receipts.completedCount()}/${plans.size} files complete).`,
      );
      try {
        await this.commitPlan(
          plan,
          async (directories, paths) => {
            const warnings = await flushDirectories(
              this.params.env,
              directories,
              paths,
              plan.displayPath,
              context,
              this.windows,
            );
            this.receipts.warnings(index, warnings);
          },
          (warnings) => this.receipts.warnings(index, warnings),
          context,
        );
        this.receipts.complete(index, required(receiptPlans.get(index)));
        this.reportProgress(
          `Completed ${this.receipts.completedCount()}/${plans.size}: ${plan.displayPath}.`,
        );
      } catch (error) {
        throw this.receipts.publicationFailure(error, index, [index], receiptPlans);
      }
    }
  }

  private async executeUnderLock(
    batch: ResolvedEnvBatch,
    context: EnvContext,
  ): Promise<EditingExecution> {
    const { plans, contentFailures, omittedFailureIndices } = await this.planFiles(batch, context);
    const totalContentFailures = contentFailures.length + omittedFailureIndices.length;
    if (totalContentFailures === 0) {
      this.assertSomeEditChanges(plans);
    }
    const hasMutatingPlan = [...plans.values()].some((plan) => plan.operation !== "no_change");
    if (totalContentFailures > 0) {
      if (this.params.preview || !hasMutatingPlan) {
        throw this.receipts.failure(formatFailures(contentFailures, omittedFailureIndices, true));
      }
      try {
        await this.publish(plans, context);
      } catch (error) {
        throw this.receipts.failure(
          `${errorMessage(error)}\n\nEarlier planning failures (not attempted):\n\n${formatFailures(contentFailures, omittedFailureIndices, false)}`,
        );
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
    if (!this.params.preview) {
      await this.publish(plans, context);
    }
    return describeBatch(this.receipts.snapshot(), this.cwd, this.windows);
  }
}

async function failedEnvExecution<TEnv extends EnvExecutionEnv>(
  error: unknown,
  files: readonly UnreachedFile[],
  params: EnvExecutionParams<TEnv>,
  cwd = params.env.cwd,
  resolvedPaths?: ReadonlyMap<string, string>,
): Promise<EditingExecution> {
  const { env, context, preview } = params;
  const paths = await resolveFallbackPaths(
    files,
    env,
    context,
    resolvedPaths,
    isAbortFileError(error),
  );
  return failedExecution(
    error,
    preview,
    files,
    cwd,
    (path) => paths.get(path) ?? path,
    isWindowsEnv({ cwd, os: env.os }, [...paths.values()]),
  );
}

async function failedIndexedEnvExecution<TEnv extends EnvExecutionEnv>(
  error: unknown,
  index: number,
  files: readonly MutationInput[],
  params: EnvExecutionParams<TEnv>,
  cwd: string,
  resolvedPaths: ReadonlyMap<string, string>,
): Promise<EditingExecution> {
  const unreached = unreachedMutations(files);
  const paths = await resolveFallbackPaths(
    unreached,
    params.env,
    params.context,
    resolvedPaths,
    isAbortFileError(error),
  );
  const windows = isWindowsEnv({ cwd, os: params.env.os }, [...paths.values()]);
  const resolvePath = (path: string): string => paths.get(path) ?? path;
  const receipts = new BatchReceipts(files, cwd, params.preview, resolvePath, windows);
  receipts.fail([index]);
  return failedExecution(
    receipts.failure(formatIndexedNoWriteError(index, error)),
    params.preview,
    unreached,
    cwd,
    resolvePath,
    windows,
  );
}

async function executeEnvFileBatch<TEnv extends EnvExecutionEnv>(
  files: readonly MutationInput[],
  params: EnvExecutionParams<TEnv>,
): Promise<EditingExecution> {
  const cwd = params.env.cwd;
  const resolvedPaths = new Map<string, string>();
  try {
    throwIfEnvAborted(params.context.abortSignal);
    validateBatch(files);
    const rawWindows = isWindowsEnv({ cwd, os: params.env.os }, rawMutationPaths(files));
    const entryOutcome = await resolveMutationEntries(
      files,
      params.env,
      params.context,
      cwd,
      rawWindows,
      resolvedPaths,
    );
    if (!entryOutcome.ok) {
      return await failedIndexedEnvExecution(
        entryOutcome.error,
        entryOutcome.index,
        files,
        params,
        cwd,
        resolvedPaths,
      );
    }
    const { resolved, paths, traversalPrefixes } = entryOutcome;
    const windows = isWindowsEnv({ cwd, os: params.env.os }, paths);
    try {
      return await new EnvEditingBatch(resolved, params, windows, cwd, traversalPrefixes).run();
    } catch (error) {
      return failedExecution(
        error,
        params.preview,
        unreachedMutations(resolved),
        cwd,
        (path) => path,
        windows,
      );
    }
  } catch (error) {
    return failedEnvExecution(error, unreachedMutations(files), params, cwd, resolvedPaths);
  }
}

function envParams<TEnv extends EnvExecutionEnv>(
  env: TEnv,
  preview: boolean,
  options: EnvExecutionOptions<TEnv> | undefined,
  duplicateTargetHint?: string,
): EnvExecutionParams<TEnv> {
  return {
    env,
    context: options?.context ?? createDefaultEnvContext(),
    preview,
    hostFileMutationQueues: options?.hostFileMutationQueues,
    onProgress: options?.onProgress,
    duplicateTargetHint,
  };
}

export async function executeRawReplaceTextInEnv<TEnv extends EnvExecutionEnv>(
  env: TEnv,
  input: unknown,
  options?: EnvExecutionOptions<TEnv>,
): Promise<EditingExecution> {
  const parsed = parseBatchFiles(input, "edit");
  const params = envParams(env, parsed.preview, options);
  return "error" in parsed
    ? failedEnvExecution(parsed.error, parsed.files, params)
    : executeEnvFileBatch(parsed.files, params);
}

export async function replaceTextInEnv<TEnv extends EnvExecutionEnv>(
  env: TEnv,
  input: ReadonlyReplaceTextRequest,
  options?: EnvExecutionOptions<TEnv>,
): Promise<EditingExecution> {
  return executeRawReplaceTextInEnv(env, input, options);
}

export async function executeRawWriteFilesInEnv<TEnv extends EnvExecutionEnv>(
  env: TEnv,
  input: unknown,
  options?: EnvExecutionOptions<TEnv>,
): Promise<EditingExecution> {
  const parsed = parseBatchFiles(input, "rewrite");
  const params = envParams(env, parsed.preview, options);
  return "error" in parsed
    ? failedEnvExecution(parsed.error, parsed.files, params)
    : executeEnvFileBatch(parsed.files, params);
}

export async function writeFilesInEnv<TEnv extends EnvExecutionEnv>(
  env: TEnv,
  input: ReadonlyWriteFilesRequest,
  options?: EnvExecutionOptions<TEnv>,
): Promise<EditingExecution> {
  return executeRawWriteFilesInEnv(env, input, options);
}

export async function applyPatchInEnv<TEnv extends EnvExecutionEnv>(
  env: TEnv,
  input: string,
  preview = false,
  options?: EnvExecutionOptions<TEnv>,
): Promise<EditingExecution> {
  try {
    return await executeEnvFileBatch(
      readPatch(input).operations.map(patchMutation),
      envParams(
        env,
        preview,
        options,
        'A patch can name each file once. Use one Update File section, or write_files with mode: "replace" to rewrite a file.',
      ),
    );
  } catch (error) {
    return failedExecution(error, preview);
  }
}
