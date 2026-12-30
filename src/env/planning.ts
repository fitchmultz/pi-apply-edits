import {
  MAX_BATCH_FILES,
  errorMessage,
  required,
  type MutationInput,
  type ReadonlyAppliedEditDetail,
  type UnreachedFile,
} from "../editing/contracts.ts";
import { isEntryMutation, type FileContentPlanError } from "../editing/content-plan.ts";
import {
  BatchPublicationError,
  stripNoWritesSuffix,
  type BatchReceipts,
  type ReceiptPlan,
} from "../editing/receipts.ts";
import { foldName } from "../editing/text.ts";
import { AmbiguousPatchError } from "../patch/diagnostics.ts";
import { isWindowsPathStyle } from "../patch/parser.ts";
import { inspectEntryInfo, type EnvFileSnapshot } from "./fs-io.ts";
import {
  assertEnvFileAddress,
  envDisplayPath,
  envParentDir,
  extractEnvTraversalPrefixes,
  isEnvAncestorKey,
  normalizeEnvComparisonKey,
  resolveCanonicalEnvPath,
  resolveEnvAbsolutePath,
  type EnvTarget,
} from "./paths.ts";
import {
  throwIfEnvAborted,
  type EnvContext,
  type EnvExecutionEnv,
  type EnvFileInfo,
} from "./types.ts";

interface EnvPlannedContent {
  readonly inputPath: string;
  readonly canonicalTarget: string;
  readonly displayPath: string;
  readonly windows: boolean;
  readonly nextBytes: Uint8Array;
  readonly matches: readonly ReadonlyAppliedEditDetail[];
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

export interface EnvPreparedPlan {
  readonly plan: EnvPlannedMutation;
  readonly originalText: string;
  readonly nextText: string;
}

export function formatIndexedNoWriteError(index: number, error: unknown): string {
  const reason = errorMessage(error);
  if (reason.endsWith("No changes were written.")) {
    return `files[${index}]: ${reason}`;
  }
  const separator = reason.endsWith(".") ? " " : ". ";
  return `files[${index}]: ${reason}${separator}No changes were written.`;
}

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

export interface EnvQueueTarget extends EnvTarget {
  readonly index: number;
}

export interface ResolvedEnvMutation extends EnvQueueTarget {
  readonly file: MutationInput;
  readonly destination?: EnvQueueTarget | undefined;
}

export interface ResolvedEnvBatch {
  readonly resolved: readonly ResolvedEnvMutation[];
  readonly targets: readonly EnvQueueTarget[];
}

export function isAbortFileError(error: unknown): error is Error {
  return error instanceof Error && "code" in error && error.code === "aborted";
}

export function assertDistinctEnvTargets(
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

export async function assertNoRemovedAncestors(
  env: EnvExecutionEnv,
  context: EnvContext,
  batch: ResolvedEnvBatch,
  cache: Map<string, boolean>,
): Promise<void> {
  const removed = batch.resolved.filter(({ file }) => isEntryMutation(file));
  if (removed.length === 0 || batch.resolved.length === 1) {
    return;
  }
  const ancestorKeys = new Map<string, string>();
  for (const target of batch.targets) {
    let parent = envParentDir(target.inputPath, target.windows);
    for (;;) {
      let ancestorKey = ancestorKeys.get(parent);
      if (ancestorKey === undefined) {
        const ancestor = await resolveCanonicalEnvPath(env, parent, context, cache, {
          entry: true,
          windows: target.windows,
        });
        ancestorKey = ancestor.targetKey;
        ancestorKeys.set(parent, ancestorKey);
      }
      const conflict = removed.find(
        (item) =>
          item.index !== target.index &&
          (item.inputPath === parent || item.targetKey === ancestorKey),
      );
      if (conflict !== undefined) {
        throw new Error(
          `files[${target.index}] depends on an ancestor removed by files[${conflict.index}] (${parent}). No changes were written.`,
        );
      }
      const next = envParentDir(parent, target.windows);
      if (next === parent) {
        break;
      }
      parent = next;
    }
  }
}

function creatingTargetsFor(batch: ResolvedEnvBatch): EnvQueueTarget[] {
  const targets: EnvQueueTarget[] = [];
  for (const item of batch.resolved) {
    if (item.file.kind === "write" && item.file.mode === "create") {
      targets.push(item);
    }
    if (item.destination !== undefined) {
      targets.push(item.destination);
    }
  }
  return targets;
}

function appendSegment(base: string, segment: string, sep: string): string {
  return base.endsWith(sep) ? `${base}${segment}` : `${base}${sep}${segment}`;
}

export function assertConsistentMissingDirSpellings(
  batch: ResolvedEnvBatch,
  receipts: BatchReceipts,
): void {
  const spellings = new Map<string, { readonly literal: string; readonly index: number }>();
  for (const target of creatingTargetsFor(batch)) {
    if (!target.caseInsensitive || target.missingSegments.length <= 1) {
      continue;
    }
    const sep = target.windows ? "\\" : "/";
    let normalized = normalizeEnvComparisonKey(target.existingAncestor, target.windows);
    let literal = normalized;
    for (const part of target.missingSegments.slice(0, -1)) {
      const folded = target.windows ? part.toLowerCase().normalize("NFC") : foldName(part);
      normalized = appendSegment(normalized, folded, sep);
      literal = appendSegment(literal, part, sep);
      const prior = spellings.get(normalized);
      if (prior === undefined) {
        spellings.set(normalized, { literal, index: target.index });
        continue;
      }
      if (prior.literal === literal) {
        continue;
      }
      const conflicts = prior.index === target.index ? [target.index] : [prior.index, target.index];
      receipts.fail(conflicts);
      throw receipts.failure(
        `files[${conflicts.join(", ")}] use alias spellings for one missing directory. Use one consistent path spelling so the batch can publish it safely.`,
      );
    }
  }
}

async function assertTraversalPrefixIsDirectory(
  env: EnvExecutionEnv,
  prefix: string,
  info: EnvFileInfo,
  displayPrefix: string,
  context: EnvContext,
): Promise<void> {
  if (info.kind === "directory") {
    return;
  }
  if (info.kind === "symlink") {
    const real = await env.canonicalPath(prefix, context);
    if (!real.ok) {
      if (real.error.code === "not_supported") {
        throw new Error(
          `Cannot resolve symbolic link parent path because canonicalPath is not supported: ${displayPrefix}. No changes were written.`,
        );
      }
      if (real.error.code !== "not_found" && real.error.code !== "not_directory") {
        throw real.error;
      }
    } else if (
      (await inspectEntryInfo(env, real.value, displayPrefix, context))?.kind === "directory"
    ) {
      return;
    }
  }
  throw new Error(`Parent path is not a directory: ${displayPrefix}. No changes were written.`);
}

export interface TraversalCheckParams {
  readonly env: EnvExecutionEnv;
  readonly context: EnvContext;
  readonly cwd: string;
  readonly windows: boolean;
  readonly batch: ResolvedEnvBatch;
  readonly traversalPrefixes: readonly (readonly string[])[];
  readonly caseCache: Map<string, boolean>;
  readonly receipts: BatchReceipts;
}

export async function assertValidTraversalPrefixes(params: TraversalCheckParams): Promise<void> {
  const { env, context, cwd, windows, batch, traversalPrefixes, caseCache, receipts } = params;
  for (const [index, prefixes] of traversalPrefixes.entries()) {
    for (const prefix of prefixes) {
      throwIfEnvAborted(context.abortSignal);
      const displayPrefix = envDisplayPath(prefix, cwd, windows);
      try {
        const info = await inspectEntryInfo(env, prefix, displayPrefix, context);
        if (info !== undefined) {
          await assertTraversalPrefixIsDirectory(env, prefix, info, displayPrefix, context);
        }
        const prefixTarget = await resolveCanonicalEnvPath(env, prefix, context, caseCache, {
          entry: true,
          windows,
        });
        const conflict = batch.targets.find((target) => {
          const targetWindows = windows || target.windows;
          return (
            prefixTarget.targetKey === target.targetKey ||
            isEnvAncestorKey(target.targetKey, prefixTarget.targetKey, targetWindows) ||
            (prefixTarget.needsCreateLock &&
              isEnvAncestorKey(prefixTarget.targetKey, target.targetKey, targetWindows))
          );
        });
        if (conflict !== undefined) {
          const conflicts =
            conflict.index === index
              ? [index]
              : [Math.min(index, conflict.index), Math.max(index, conflict.index)];
          receipts.fail(conflicts);
          throw receipts.failure(
            `files[${conflicts.join(", ")}] conflict through path traversal prefix ${displayPrefix}. No changes were written.`,
          );
        }
      } catch (error) {
        if (error instanceof BatchPublicationError) {
          throw error;
        }
        throwIfEnvAborted(context.abortSignal);
        if (isAbortFileError(error)) {
          throw error;
        }
        receipts.fail([index]);
        throw receipts.failure(formatIndexedNoWriteError(index, error));
      }
    }
  }
}

export async function resolveFallbackPaths(
  files: readonly UnreachedFile[],
  env: EnvExecutionEnv,
  context: EnvContext,
  initial?: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  const paths = new Map<string, string>(initial);
  const aborted = context.abortSignal?.aborted === true;
  let lookups = 0;
  for (const file of files) {
    for (const path of [file.path, file.moveTo]) {
      if (path === undefined || paths.has(path)) {
        continue;
      }
      if (aborted || lookups >= MAX_BATCH_FILES) {
        paths.set(path, path);
        continue;
      }
      lookups++;
      try {
        paths.set(path, await resolveEnvAbsolutePath(env, path, context));
      } catch {
        // Keep the submitted spelling if the environment cannot resolve it.
        paths.set(path, path);
      }
    }
  }
  return paths;
}

export function rawMutationPaths(files: readonly MutationInput[]): string[] {
  const raw: string[] = [];
  for (const file of files) {
    raw.push(file.path);
    if (file.kind === "patch" && file.patch.moveTo !== undefined) {
      raw.push(file.patch.moveTo);
    }
  }
  return raw;
}

export interface ResolveEntryParams {
  readonly file: MutationInput;
  readonly env: EnvExecutionEnv;
  readonly context: EnvContext;
  readonly cwd: string;
  readonly rawWindows: boolean;
  readonly resolvedPaths: Map<string, string>;
  readonly paths: string[];
}

export async function resolveMutationEntry(
  params: ResolveEntryParams,
): Promise<{ readonly mutation: MutationInput; readonly prefixes: string[] }> {
  const { file, env, context, cwd, rawWindows, resolvedPaths, paths } = params;
  const resolveOne = async (
    rawPath: string,
  ): Promise<{ readonly absPath: string; readonly prefixes: string[] }> => {
    const targetWindows = rawWindows || isWindowsPathStyle(rawPath);
    try {
      assertEnvFileAddress(rawPath, targetWindows);
      const prefixes = await extractEnvTraversalPrefixes(env, rawPath, cwd, targetWindows, context);
      const absPath = await resolveEnvAbsolutePath(env, rawPath, context);
      resolvedPaths.set(rawPath, absPath);
      paths.push(absPath);
      return { absPath, prefixes };
    } catch (error) {
      if (!resolvedPaths.has(rawPath)) {
        resolvedPaths.set(rawPath, rawPath);
      }
      throw error;
    }
  };
  const primary = await resolveOne(file.path);
  if (file.kind === "patch" && file.patch.moveTo !== undefined) {
    const moved = await resolveOne(file.patch.moveTo);
    return {
      mutation: { ...file, path: primary.absPath, patch: { ...file.patch, moveTo: moved.absPath } },
      prefixes: [...new Set([...primary.prefixes, ...moved.prefixes])],
    };
  }
  return {
    mutation: { ...file, path: primary.absPath },
    prefixes: primary.prefixes,
  };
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
