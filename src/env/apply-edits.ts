import {
  MAX_REPORTED_FAILURES,
  PublicationError,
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
import { decodeText, encodeUtf8 } from "../editing/text.ts";
import { validateBatch } from "../editing/validation.ts";
import { readPatch } from "../patch/parser.ts";
import {
  MAX_ENV_FILE_BYTES,
  assertRegularFileCurrent,
  assertRegularKind,
  assertSafeModeToReplace,
  bytesEqual,
  flushDirectories,
  hasSetIdBits,
  writeAndFlushFile,
  inspectEntryInfo,
  isDefinitePreWriteError,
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
  formatFailures,
  formatPartialPlanningError,
  receiptPlanMap,
  toReceiptPlan,
  type ContentFailure,
  type EnvPlannedMutation,
} from "./planning.ts";
import {
  envBaseName,
  joinEnvPath,
  resolveCanonicalEnvPath,
  type EnvTarget,
  envDisplayPath,
  envParentDir,
  isEnvAncestorKey,
  isWindowsEnv,
  resolveEnvAbsolutePath,
} from "./paths.ts";
import { withEnvRefreshedLocks } from "./queue.ts";
import {
  createDefaultEnvContext,
  throwIfEnvAborted,
  type EnvContext,
  type EnvExecutionEnv,
  type EnvFileInfo,
  type HostFileMutationQueues,
} from "./types.ts";

export interface EnvExecutionOptions<TEnv extends EnvExecutionEnv = EnvExecutionEnv> {
  readonly context?: EnvContext | undefined;
  readonly hostFileMutationQueues?: HostFileMutationQueues<TEnv> | undefined;
  readonly onProgress?: ((summary: string) => void) | undefined;
}

interface EnvQueueTarget extends EnvTarget {
  readonly index: number;
}

interface ResolvedEnvMutation extends EnvQueueTarget {
  readonly file: MutationInput;
  readonly destination?: EnvQueueTarget | undefined;
}

interface ResolvedEnvBatch {
  readonly resolved: readonly ResolvedEnvMutation[];
  readonly targets: readonly EnvQueueTarget[];
}

interface EnvExecutionParams<TEnv extends EnvExecutionEnv> extends EnvExecutionOptions<TEnv> {
  readonly env: TEnv;
  readonly context: EnvContext;
  readonly preview: boolean;
  readonly duplicateTargetHint?: string | undefined;
}

function assertDistinctEnvTargets(
  targets: readonly EnvQueueTarget[],
  hint = "Combine edits for one path into a single entry.",
): void {
  const seen = new Map<string, number>();
  for (const target of targets) {
    const prior = seen.get(target.targetKey);
    if (prior !== undefined && prior !== target.index) {
      throw new Error(
        `files[${target.index}] refers to the same file as files[${prior}] (${target.inputPath}). ${hint}`,
      );
    }
    seen.set(target.targetKey, target.index);
  }
  for (const [index, target] of targets.entries()) {
    for (const earlier of targets.slice(0, index)) {
      const windows = earlier.windows || target.windows;
      if (isEnvAncestorKey(earlier.targetKey, target.targetKey, windows)) {
        throw new Error(
          `files[${target.index}] (${target.inputPath}) is nested under files[${earlier.index}] (${earlier.inputPath}). A batch cannot target a path and one of its ancestors.`,
        );
      }
      if (isEnvAncestorKey(target.targetKey, earlier.targetKey, windows)) {
        throw new Error(
          `files[${earlier.index}] (${earlier.inputPath}) is nested under files[${target.index}] (${target.inputPath}). A batch cannot target a path and one of its ancestors.`,
        );
      }
    }
  }
}

async function assertNoRemovedAncestors<TEnv extends EnvExecutionEnv>(
  params: EnvExecutionParams<TEnv>,
  batch: ResolvedEnvBatch,
  cache: Map<string, boolean>,
): Promise<void> {
  const removed = batch.resolved.filter(({ file }) => isEntryMutation(file));
  if (removed.length === 0 || batch.resolved.length === 1) {
    return;
  }
  const checked = new Set<string>();
  for (const target of batch.targets) {
    if (removed.some((item) => item.file.kind === "delete" && item.index === target.index)) {
      continue;
    }
    let parent = envParentDir(target.inputPath, target.windows);
    while (!checked.has(parent)) {
      checked.add(parent);
      const ancestor = await resolveCanonicalEnvPath(params.env, parent, params.context, cache, {
        entry: true,
        windows: target.windows,
      });
      const conflict = removed.find(
        (item) => item.inputPath === parent || item.targetKey === ancestor.targetKey,
      );
      if (conflict !== undefined) {
        throw new Error(
          `files[${target.index}] depends on an ancestor removed by files[${conflict.index}] (${parent}). No changes were written.`,
        );
      }
      parent = envParentDir(parent, target.windows);
    }
  }
}

class EnvEditingBatch<TEnv extends EnvExecutionEnv> {
  private readonly files: readonly MutationInput[];
  private readonly params: EnvExecutionParams<TEnv>;
  private readonly receipts: BatchReceipts;
  private readonly windows: boolean;

  constructor(files: readonly MutationInput[], params: EnvExecutionParams<TEnv>, windows: boolean) {
    this.files = files;
    this.params = params;
    this.windows = windows;
    this.receipts = new BatchReceipts(
      files,
      params.env.cwd,
      params.preview,
      (path) => path,
      windows,
    );
  }

  private reportProgress(summary: string): void {
    try {
      this.params.onProgress?.(summary);
    } catch {
      // Progress sink failures must never abort edits or discard committed receipts.
      return;
    }
  }

  private async resolveBatch(): Promise<ResolvedEnvBatch> {
    const resolved: ResolvedEnvMutation[] = [];
    const targets: EnvQueueTarget[] = [];
    const cache = new Map<string, boolean>();
    const { env, context } = this.params;
    for (const [index, file] of this.files.entries()) {
      throwIfEnvAborted(this.params.context.abortSignal);
      try {
        const source = {
          index,
          ...(await resolveCanonicalEnvPath(env, file.path, context, cache, {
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
                ...(await resolveCanonicalEnvPath(env, moveTo, context, cache, {
                  entry: true,
                  windows: this.windows,
                })),
              };
        resolved.push({ file, ...source, destination });
        targets.push(source);
        if (destination !== undefined) {
          targets.push(destination);
        }
      } catch (error) {
        this.receipts.fail([index]);
        throw this.receipts.failure(
          `files[${index}]: ${errorMessage(error)} No changes were written.`,
        );
      }
    }
    assertDistinctEnvTargets(targets, this.params.duplicateTargetHint);
    await assertNoRemovedAncestors(this.params, { resolved, targets }, cache);
    return { resolved, targets };
  }

  async run(): Promise<EditingExecution> {
    return withEnvRefreshedLocks(
      this.params.env,
      async () => {
        const batch = await this.resolveBatch();
        return {
          state: batch,
          pathKeys: batch.targets.map((target) => target.targetKey),
          hostPaths: batch.targets.map((target) => target.inputPath),
          needsCreateLock: batch.targets.some((target) => target.needsCreateLock),
        };
      },
      (batch) => this.executeUnderLock(batch),
      this.params.context,
      this.params.hostFileMutationQueues,
    );
  }

  private planDeleteEntry(
    item: ResolvedEnvMutation & { readonly file: EntryMutationInput },
    entry: EnvFileInfo,
    displayPath: string,
  ): EnvPlannedMutation {
    if (entry.kind === "directory") {
      throw new Error(`Cannot delete directory: ${displayPath}. No changes were written.`);
    }
    return {
      inputPath: item.inputPath,
      canonicalTarget: item.canonicalTarget,
      displayPath,
      windows: item.windows,
      operation: "delete",
      entry,
      nextBytes: new Uint8Array(0),
      matches: [],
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
  ): Promise<EnvPlannedMutation> {
    const { env, context } = this.params;
    if (entry.kind === "symlink") {
      throw new Error(
        `Cannot safely move symbolic link over ExecutionEnv without symlink primitives: ${displayPath}. No changes were written.`,
      );
    }
    if (entry.kind === "directory") {
      throw new Error(`Cannot move directory: ${displayPath}. No changes were written.`);
    }
    const dstPath = destination.inputPath;
    const dstDisplay = envDisplayPath(dstPath, env.cwd, destination.windows);
    const dstInfo = await inspectEntryInfo(env, dstPath, dstDisplay, context);
    const name = envBaseName(dstPath, destination.windows);
    const respelling =
      dstInfo?.kind === "file" &&
      destination.canonicalTarget === item.canonicalTarget &&
      name !== envBaseName(item.canonicalTarget, item.windows);
    if (dstInfo !== undefined && !respelling) {
      throw new Error(`Move destination already exists: ${dstDisplay}. No changes were written.`);
    }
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
      canonicalDestination: respelling
        ? await joinEnvPath(env, [envParentDir(item.canonicalTarget, item.windows), name], context)
        : destination.canonicalTarget,
      respelling,
    } as const;
    if (item.file.kind !== "patch" || item.file.patch.chunks.length === 0) {
      return {
        ...move,
        snapshot: undefined,
        nextBytes: new Uint8Array(0),
        matches: [],
        originalText: "",
        nextText: "",
      };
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
    const nextBytes = encodeUtf8(update.text);
    if (nextBytes.byteLength > MAX_ENV_FILE_BYTES) {
      throw new Error(
        `Edited move output exceeds the ${MAX_ENV_FILE_BYTES}-byte limit (${nextBytes.byteLength} bytes): ${displayPath}. No changes were written.`,
      );
    }
    return {
      ...move,
      snapshot,
      nextBytes,
      matches: update.matches,
      originalText: original.text,
      nextText: update.text,
    };
  }

  private async planEntry(
    item: ResolvedEnvMutation & { readonly file: EntryMutationInput },
    displayPath: string,
    recordSize: (bytes: number) => void,
  ): Promise<EnvPlannedMutation> {
    const { env, context } = this.params;
    const entry = await inspectEntryInfo(env, item.inputPath, displayPath, context);
    if (entry === undefined) {
      if (item.destination !== undefined) {
        const dstDisplay = envDisplayPath(
          item.destination.inputPath,
          env.cwd,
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
    recordSize(entry.size);
    return item.destination === undefined
      ? this.planDeleteEntry(item, entry, displayPath)
      : this.planMoveEntry(item, item.destination, entry, displayPath, recordSize);
  }

  private async planContent(
    item: ResolvedEnvMutation & { readonly file: ContentMutationInput },
    displayPath: string,
    recordSize: (bytes: number) => void,
  ): Promise<EnvPlannedMutation> {
    const { env, context } = this.params;
    const info = await inspectEntryInfo(env, item.inputPath, displayPath, context);
    if (info !== undefined) {
      assertRegularKind(info, displayPath, "edit");
    }
    assertExistingSourceMode(item.file, info !== undefined, displayPath);
    if (info === undefined) {
      const update = computeContentUpdate(
        item.file,
        { text: "", body: "", hadBom: false },
        false,
        displayPath,
      );
      return {
        inputPath: item.inputPath,
        canonicalTarget: item.canonicalTarget,
        displayPath,
        windows: item.windows,
        operation: "create",
        nextBytes: encodeUtf8(update.text),
        matches: update.matches,
        originalText: "",
        nextText: update.text,
      };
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
    const nextBytes = encodeUtf8(update.text);
    const unchanged = bytesEqual(nextBytes, snapshot.bytes);
    if (!this.params.preview && !unchanged) {
      assertSafeModeToReplace(snapshot.info, displayPath);
    }
    return {
      inputPath: item.inputPath,
      canonicalTarget: item.canonicalTarget,
      displayPath,
      windows: item.windows,
      operation: unchanged ? "no_change" : update.operation,
      snapshot,
      nextBytes,
      matches: update.matches,
      originalText: original.text,
      nextText: update.text,
    };
  }

  private async planFiles(batch: ResolvedEnvBatch): Promise<{
    readonly plans: Map<number, EnvPlannedMutation>;
    readonly contentFailures: ContentFailure[];
    readonly omittedFailureIndices: number[];
  }> {
    const diffs = createSyncDiffExecutor();
    const plans = new Map<number, EnvPlannedMutation>();
    const contentFailures: ContentFailure[] = [];
    const omittedFailureIndices: number[] = [];
    const { env } = this.params;
    for (const item of batch.resolved) {
      throwIfEnvAborted(this.params.context.abortSignal);
      const displayPath = envDisplayPath(item.inputPath, env.cwd, item.windows);
      const recordSize = (bytes: number): void => {
        this.receipts.sourceSize(item.index, bytes);
      };
      try {
        const plan = isEntryMutation(item.file)
          ? await this.planEntry({ ...item, file: item.file }, displayPath, recordSize)
          : await this.planContent({ ...item, file: item.file }, displayPath, recordSize);
        const evidence = await this.receipts.prepare(
          item.index,
          toReceiptPlan(plan),
          plan.originalText,
          plan.nextText,
          diffs,
        );
        plans.set(item.index, plan);
        this.receipts.plan(item.index, evidence);
        this.reportProgress(
          `${this.params.preview ? "Previewed" : "Planned"} ${plans.size}/${this.files.length}: ${plan.displayPath}. ${this.params.preview ? "No files written." : "No targets published."}`,
        );
      } catch (error) {
        this.receipts.fail([item.index]);
        if (
          !(error instanceof FileContentPlanError) ||
          this.params.context.abortSignal?.aborted === true
        ) {
          throw this.receipts.failure(`files[${item.index}]: ${errorMessage(error)}`);
        }
        if (contentFailures.length < MAX_REPORTED_FAILURES) {
          contentFailures.push({ index: item.index, error });
        } else {
          omittedFailureIndices.push(item.index);
        }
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

  private async parentChain(path: string, windows: boolean): Promise<string[]> {
    const { env, context } = this.params;
    const directories: string[] = [];
    let current = envParentDir(path, windows);
    for (;;) {
      directories.push(current);
      const info = await inspectEntryInfo(env, current, current, context);
      if (info?.kind === "directory") {
        return directories;
      }
      if (info?.kind === "symlink") {
        const real = await env.canonicalPath(current, context);
        if (
          real.ok &&
          (await inspectEntryInfo(env, real.value, current, context))?.kind === "directory"
        ) {
          return directories;
        }
      }
      const parent = envParentDir(current, windows);
      if (info !== undefined || parent === current) {
        throw new Error(`Parent path is not a directory: ${current}. No changes were written.`);
      }
      current = parent;
    }
  }

  private async assertMoveDestinationAbsent(
    plan: Extract<EnvPlannedMutation, { readonly operation: "move" }>,
  ): Promise<void> {
    const dstInfo = await inspectEntryInfo(
      this.params.env,
      plan.destinationPath,
      plan.destinationDisplayPath,
      this.params.context,
    );
    if (plan.respelling && dstInfo?.kind === "file") {
      const current = await this.params.env.canonicalPath(
        plan.destinationPath,
        this.params.context,
      );
      if (current.ok && current.value === plan.canonicalTarget) {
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
  ): Promise<void> {
    const { env, context } = this.params;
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
    const entry = await inspectEntryInfo(env, plan.inputPath, plan.displayPath, context);
    if (current === undefined || entry === undefined) {
      throw new Error("Move source changed during publication");
    }
    if (hasSetIdBits(entry)) {
      throw new Error("Move source gained setuid or setgid bits during publication");
    }
    if (entry.mode !== plan.entry.mode) {
      throw new Error("Move source mode changed during publication");
    }
    if (!sameFileInfo(current.info, entry)) {
      throw new Error("Move source changed during publication");
    }
    return current.bytes;
  }

  private async restoreMoveSource(
    plan: Extract<EnvPlannedMutation, { readonly operation: "move" }>,
    original: Uint8Array,
    attemptedRename: boolean,
    written: boolean,
    error: unknown,
  ): Promise<never> {
    const { env, context } = this.params;
    // Mandatory cleanup must not inherit cancellation from the failed operation.
    const cleanup: EnvContext = {
      abortSignal: undefined,
      telemetry: context.telemetry,
      value: context.value.bind(context),
      toString: () => context.toString(),
    };
    try {
      const current = await this.readMoveSourceAfterWrite(plan, cleanup);
      if (!bytesEqual(current, original)) {
        if (!written || !bytesEqual(current, plan.nextBytes)) {
          throw new Error("Move source changed during publication");
        }
        await writeAndFlushFile(
          env,
          plan.inputPath,
          plan.displayPath,
          plan.canonicalTarget,
          original,
          cleanup,
        );
      }
    } catch (rollback) {
      throw new PublicationError(
        `${errorMessage(error)} Failed to restore ${plan.displayPath}: ${errorMessage(rollback)}`,
        [],
        attemptedRename
          ? [plan.canonicalTarget, plan.canonicalDestination]
          : [plan.canonicalTarget],
        rollback,
      );
    }
    throw new Error(
      `${errorMessage(error)} The original content of ${plan.displayPath} is intact.`,
      { cause: error },
    );
  }

  private async commitMove(
    plan: Extract<EnvPlannedMutation, { readonly operation: "move" }>,
    warn: (messages: readonly string[]) => void,
  ): Promise<void> {
    const { env, context } = this.params;
    await this.assertMoveSourceCurrent(plan);
    await this.assertMoveDestinationAbsent(plan);
    const directories = await this.parentChain(plan.destinationPath, plan.destinationWindows);
    if (directories.length > 1) {
      const created = await env.createDir(required(directories[0]), { recursive: true }, context);
      if (!created.ok) {
        throw created.error;
      }
      await this.assertMoveSourceCurrent(plan);
    }
    const original = plan.snapshot?.bytes;
    const edited = original !== undefined && !bytesEqual(original, plan.nextBytes);
    const movedPaths = [plan.canonicalTarget, plan.canonicalDestination];
    if (edited) {
      let written = false;
      try {
        await writeAndFlushFile(
          env,
          plan.inputPath,
          plan.displayPath,
          plan.canonicalTarget,
          plan.nextBytes,
          context,
          () => {
            written = true;
          },
        );
      } catch (error) {
        return this.restoreMoveSource(plan, original, false, written, error);
      }
      try {
        const current = await this.readMoveSourceAfterWrite(plan, context);
        if (!bytesEqual(current, plan.nextBytes)) {
          throw new Error("Move source changed during publication");
        }
      } catch (error) {
        throw new PublicationError(
          `Cannot verify ${plan.displayPath} before moving: ${errorMessage(error)}`,
          [],
          [plan.canonicalTarget],
          error,
        );
      }
    }
    let attemptedRename = false;
    try {
      await this.assertMoveDestinationAbsent(plan);
      attemptedRename = true;
      const renamed = await env.renameFile(plan.inputPath, plan.destinationPath, context);
      if (!renamed.ok) {
        throw new PublicationError(
          `Failed to move ${plan.displayPath} to ${plan.destinationDisplayPath}: ${renamed.error.message}`,
          [],
          isDefinitePreWriteError(renamed.error.code) ? [] : movedPaths,
          renamed.error,
        );
      }
    } catch (error) {
      if (edited) {
        return this.restoreMoveSource(plan, original, attemptedRename, true, error);
      }
      throw error;
    }
    directories.push(envParentDir(plan.inputPath, plan.windows));
    warn(
      await flushDirectories(env, directories, movedPaths, plan.destinationDisplayPath, context),
    );
  }

  private async commitPlan(
    plan: EnvPlannedMutation,
    warn: (messages: readonly string[]) => void,
  ): Promise<void> {
    const { env, context } = this.params;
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
            ? await this.parentChain(plan.inputPath, plan.windows)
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
        await writeAndFlushFile(
          env,
          plan.inputPath,
          plan.displayPath,
          plan.canonicalTarget,
          plan.nextBytes,
          context,
        );
        warn(
          await flushDirectories(
            env,
            directories,
            [plan.canonicalTarget],
            plan.displayPath,
            context,
          ),
        );
        return;
      }
      case "delete": {
        const current = await inspectEntryInfo(env, plan.inputPath, plan.displayPath, context);
        if (current === undefined || !sameFileInfo(plan.entry, current)) {
          throw new Error(
            `File changed on disk during delete: ${plan.displayPath}. No changes were written.`,
          );
        }
        const removed = await env.remove(
          plan.inputPath,
          { recursive: false, force: false },
          context,
        );
        if (!removed.ok) {
          const uncertain = isDefinitePreWriteError(removed.error.code)
            ? []
            : [plan.canonicalTarget];
          throw new PublicationError(
            `Failed to delete ${plan.displayPath}: ${removed.error.message}`,
            [],
            uncertain,
            removed.error,
          );
        }
        warn(
          await flushDirectories(
            env,
            [envParentDir(plan.inputPath, plan.windows)],
            [plan.canonicalTarget],
            plan.displayPath,
            context,
          ),
        );
        return;
      }
      case "move":
        await this.commitMove(plan, warn);
        return;
    }
  }

  private async publish(plans: ReadonlyMap<number, EnvPlannedMutation>): Promise<void> {
    const receiptPlans = receiptPlanMap(plans);
    for (const [index, plan] of plans) {
      this.reportProgress(
        `Publishing ${plan.displayPath} (${this.receipts.completedCount()}/${plans.size} files complete).`,
      );
      try {
        await this.commitPlan(plan, (messages) => {
          this.receipts.warnings(index, messages);
        });
        this.receipts.complete(index, required(receiptPlans.get(index)));
        this.reportProgress(
          `Completed ${this.receipts.completedCount()}/${plans.size}: ${plan.displayPath}.`,
        );
      } catch (error) {
        throw this.receipts.publicationFailure(error, index, [index], receiptPlans);
      }
    }
  }

  private async executeUnderLock(batch: ResolvedEnvBatch): Promise<EditingExecution> {
    const { plans, contentFailures, omittedFailureIndices } = await this.planFiles(batch);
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
        await this.publish(plans);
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
      await this.publish(plans);
    }
    const { env } = this.params;
    return describeBatch(this.receipts.snapshot(), env.cwd, this.windows);
  }
}

async function failedEnvExecution<TEnv extends EnvExecutionEnv>(
  error: unknown,
  files: readonly UnreachedFile[],
  params: EnvExecutionParams<TEnv>,
): Promise<EditingExecution> {
  const { env, context, preview } = params;
  const paths = new Map<string, string>();
  for (const file of files) {
    for (const path of [file.path, file.moveTo]) {
      if (path === undefined || paths.has(path)) {
        continue;
      }
      try {
        paths.set(path, await resolveEnvAbsolutePath(env, path, context));
      } catch {
        // Keep the submitted spelling if the environment cannot resolve it.
        paths.set(path, path);
      }
    }
  }
  return failedExecution(
    error,
    preview,
    files,
    env.cwd,
    (path) => paths.get(path) ?? path,
    isWindowsEnv(env, [...paths.values()]),
  );
}

async function executeEnvFileBatch<TEnv extends EnvExecutionEnv>(
  files: readonly MutationInput[],
  params: EnvExecutionParams<TEnv>,
): Promise<EditingExecution> {
  try {
    throwIfEnvAborted(params.context.abortSignal);
    validateBatch(files);
    const resolved: MutationInput[] = [];
    const paths: string[] = [];
    for (const file of files) {
      const path = await resolveEnvAbsolutePath(params.env, file.path, params.context);
      paths.push(path);
      if (file.kind === "patch" && file.patch.moveTo !== undefined) {
        const moveTo = await resolveEnvAbsolutePath(params.env, file.patch.moveTo, params.context);
        paths.push(moveTo);
        resolved.push({ ...file, path, patch: { ...file.patch, moveTo } });
      } else {
        resolved.push({ ...file, path });
      }
    }
    const windows = isWindowsEnv(params.env, paths);
    try {
      return await new EnvEditingBatch(resolved, params, windows).run();
    } catch (error) {
      return failedExecution(
        error,
        params.preview,
        unreachedMutations(resolved),
        params.env.cwd,
        (path) => path,
        windows,
      );
    }
  } catch (error) {
    return failedEnvExecution(error, unreachedMutations(files), params);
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
