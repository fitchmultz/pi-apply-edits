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
import { encodeUtf8, foldName, utf8ByteLength } from "../editing/text.ts";
import { AmbiguousPatchError } from "../patch/diagnostics.ts";
import { isWindowsPathStyle } from "../patch/parser.ts";
import { validateText } from "../patch/source.ts";
import { MAX_ENV_FILE_BYTES, bytesEqual, inspectEntryInfo, type EnvFileSnapshot } from "./fs-io.ts";
import {
  assertEnvFileAddress,
  decodeRawFileUrlPath,
  envDisplayPath,
  envParentDir,
  extractEnvTraversalPrefixes,
  isEnvAncestorKey,
  isEnvRoot,
  normalizeEnvComparisonKey,
  resolveCanonicalEnvPath,
  resolveEnvAbsolutePath,
  type EnvTarget,
} from "./paths.ts";
import {
  isAbortFileError,
  throwIfEnvAborted,
  type EnvContext,
  type EnvExecutionEnv,
  type EnvFileInfo,
} from "./types.ts";

export { isAbortFileError };

export const ENV_IO_CONCURRENCY = 4;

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
    | {
        readonly operation: "create";
        readonly existingAncestor?: string | undefined;
        readonly missingSegments?: readonly string[] | undefined;
        readonly caseInsensitive?: boolean | undefined;
      }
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
        readonly existingAncestor?: string | undefined;
        readonly missingSegments?: readonly string[] | undefined;
        readonly caseInsensitive?: boolean | undefined;
      }
  );

export interface EnvPreparedPlan {
  readonly plan: EnvPlannedMutation;
  readonly originalText: string;
  readonly nextText: string;
}

export function formatIndexedNoWriteError(index: number, error: unknown): string {
  const reason = stripNoWritesSuffix(errorMessage(error)).trim();
  if (reason.length === 0 || reason === "No changes were written.") {
    return `files[${index}]: No changes were written.`;
  }
  const separator = /[.!?]$/u.test(reason) ? " " : ". ";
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
      const next = envParentDir(parent, target.windows);
      if (isEnvRoot(parent, target.windows) || next === parent) {
        break;
      }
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

async function findLexicalRemovedAncestorConflict(
  env: EnvExecutionEnv,
  context: EnvContext,
  prefix: string,
  windows: boolean,
  removed: readonly ResolvedEnvMutation[],
  caseCache: Map<string, boolean>,
  ancestorKeys: Map<string, string>,
): Promise<ResolvedEnvMutation | undefined> {
  if (removed.length === 0) {
    return undefined;
  }
  let ancestor = envParentDir(prefix, windows);
  for (;;) {
    const next = envParentDir(ancestor, windows);
    if (isEnvRoot(ancestor, windows) || next === ancestor) {
      return undefined;
    }
    let ancestorKey = ancestorKeys.get(ancestor);
    if (ancestorKey === undefined) {
      const resolved = await resolveCanonicalEnvPath(env, ancestor, context, caseCache, {
        entry: true,
        windows,
      });
      ancestorKey = resolved.targetKey;
      ancestorKeys.set(ancestor, ancestorKey);
    }
    const conflict = removed.find(
      (item) => item.inputPath === ancestor || item.targetKey === ancestorKey,
    );
    if (conflict !== undefined) {
      return conflict;
    }
    ancestor = next;
  }
}

async function validateSingleTraversalPrefix(
  params: TraversalCheckParams,
  prefix: string,
  displayPrefix: string,
  removed: readonly ResolvedEnvMutation[],
  ancestorKeys: Map<string, string>,
): Promise<number | undefined> {
  const { env, context, windows, batch, caseCache } = params;
  const info = await inspectEntryInfo(env, prefix, displayPrefix, context);
  if (info !== undefined) {
    await assertTraversalPrefixIsDirectory(env, prefix, info, displayPrefix, context);
  }
  const prefixTarget = await resolveCanonicalEnvPath(env, prefix, context, caseCache, {
    entry: true,
    windows,
  });
  const targetConflict = batch.targets.find((target) => {
    const targetWindows = windows || target.windows;
    return (
      prefixTarget.targetKey === target.targetKey ||
      isEnvAncestorKey(target.targetKey, prefixTarget.targetKey, targetWindows) ||
      (prefixTarget.needsCreateLock &&
        isEnvAncestorKey(prefixTarget.targetKey, target.targetKey, targetWindows))
    );
  });
  if (targetConflict !== undefined) {
    return targetConflict.index;
  }
  const ancestorConflict = await findLexicalRemovedAncestorConflict(
    env,
    context,
    prefix,
    windows,
    removed,
    caseCache,
    ancestorKeys,
  );
  return ancestorConflict?.index;
}

export async function assertValidTraversalPrefixes(params: TraversalCheckParams): Promise<void> {
  const { context, cwd, windows, batch, traversalPrefixes, receipts } = params;
  const removed = batch.resolved.filter(({ file }) => isEntryMutation(file));
  const validatedPrefixes = new Set<string>();
  const ancestorKeys = new Map<string, string>();
  for (const [index, prefixes] of traversalPrefixes.entries()) {
    for (const prefix of prefixes) {
      if (validatedPrefixes.has(prefix)) {
        continue;
      }
      throwIfEnvAborted(context.abortSignal);
      const displayPrefix = envDisplayPath(prefix, cwd, windows);
      try {
        const conflictIndex = await validateSingleTraversalPrefix(
          params,
          prefix,
          displayPrefix,
          removed,
          ancestorKeys,
        );
        if (conflictIndex !== undefined) {
          const conflicts =
            conflictIndex === index
              ? [index]
              : [Math.min(index, conflictIndex), Math.max(index, conflictIndex)];
          receipts.fail(conflicts);
          throw receipts.failure(
            `files[${conflicts.join(", ")}] conflict through path traversal prefix ${displayPrefix}. No changes were written.`,
          );
        }
        validatedPrefixes.add(prefix);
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

function collectPendingFallbackPaths(
  files: readonly UnreachedFile[],
  paths: Map<string, string>,
  aborted: boolean,
): string[] {
  const pending: string[] = [];
  const queued = new Set<string>();
  for (const file of files) {
    for (const path of [file.path, file.moveTo]) {
      if (path === undefined || paths.has(path) || queued.has(path)) {
        continue;
      }
      if (aborted || pending.length >= MAX_BATCH_FILES) {
        paths.set(path, path);
        continue;
      }
      queued.add(path);
      pending.push(path);
    }
  }
  return pending;
}

export async function resolveFallbackPaths(
  files: readonly UnreachedFile[],
  env: EnvExecutionEnv,
  context: EnvContext,
  initial?: ReadonlyMap<string, string>,
  skipLookup = false,
): Promise<Map<string, string>> {
  const paths = new Map<string, string>(initial);
  const aborted = skipLookup || context.abortSignal?.aborted === true;
  const pending = collectPendingFallbackPaths(files, paths, aborted);
  for (let start = 0; start < pending.length; start += ENV_IO_CONCURRENCY) {
    const windowPaths = pending.slice(start, start + ENV_IO_CONCURRENCY);
    if (context.abortSignal?.aborted === true) {
      for (const path of windowPaths) {
        paths.set(path, path);
      }
      continue;
    }
    const resolved = await Promise.all(
      windowPaths.map(async (path): Promise<readonly [string, string]> => {
        try {
          return [path, await resolveEnvAbsolutePath(env, path, context)];
        } catch {
          // Keep the submitted spelling if the environment cannot resolve it.
          return [path, path];
        }
      }),
    );
    for (const [raw, abs] of resolved) {
      paths.set(raw, abs);
    }
  }
  return paths;
}

export function encodeBoundedOutput(
  text: string,
  label: string,
  displayPath: string,
  original?: { readonly text: string; readonly bytes: Uint8Array },
): { readonly bytes: Uint8Array; readonly unchanged: boolean } {
  if (original !== undefined && text === original.text) {
    return { bytes: original.bytes, unchanged: true };
  }
  const byteLength = utf8ByteLength(text);
  if (byteLength > MAX_ENV_FILE_BYTES) {
    throw new Error(
      `${label} exceeds the ${MAX_ENV_FILE_BYTES}-byte limit (${byteLength} bytes): ${displayPath}. No changes were written.`,
    );
  }
  const encoded = encodeUtf8(text);
  if (original !== undefined && bytesEqual(encoded, original.bytes)) {
    return { bytes: original.bytes, unchanged: true };
  }
  return { bytes: encoded, unchanged: false };
}

export interface ParentChainExpectation {
  readonly expectedAncestor: string | undefined;
  readonly missingSegments: readonly string[] | undefined;
  readonly caseInsensitive: boolean | undefined;
}

interface VerifyParentEntryParams {
  readonly env: EnvExecutionEnv;
  readonly current: string;
  readonly info: EnvFileInfo;
  readonly windows: boolean;
  readonly step: number;
  readonly missingDirCount: number;
  readonly expectation: ParentChainExpectation;
  readonly context: EnvContext;
}

function matchesExpectedParentKey(
  realKey: string,
  expectedKey: string,
  windows: boolean,
  step: number,
  missingDirCount: number,
  expectation: ParentChainExpectation,
): boolean {
  if (step === missingDirCount) {
    return realKey === expectedKey;
  }
  if (step > missingDirCount) {
    return realKey === expectedKey || isEnvAncestorKey(realKey, expectedKey, windows);
  }
  const suffix = (expectation.missingSegments ?? []).slice(0, missingDirCount - step);
  const sep = windows ? "\\" : "/";
  const expectedAtStep = normalizeEnvComparisonKey(
    suffix.reduce((acc, part) => appendSegment(acc, part, sep), expectedKey),
    windows,
  );
  if (realKey === expectedAtStep) {
    return true;
  }
  if (windows || expectation.caseInsensitive !== true) {
    return false;
  }
  const prefix = expectedKey.endsWith("/") ? expectedKey : `${expectedKey}/`;
  if (!realKey.startsWith(prefix)) {
    return false;
  }
  const actualParts = realKey.slice(prefix.length).split("/");
  return (
    actualParts.length === suffix.length &&
    actualParts.every((part, idx) => foldName(part) === foldName(required(suffix[idx])))
  );
}

async function verifyParentEntryCanonical(params: VerifyParentEntryParams): Promise<boolean> {
  const { env, current, info, windows, step, missingDirCount, expectation, context } = params;
  if (info.kind === "symlink" && step < missingDirCount) {
    throw new Error(`Parent path changed to a symbolic link: ${current}. No changes were written.`);
  }
  const real = await env.canonicalPath(current, context);
  if (!real.ok) {
    if (info.kind === "directory" && real.error.code === "not_supported") {
      return true;
    }
    if (real.error.code !== "not_found" && real.error.code !== "not_directory") {
      throw real.error;
    }
    if (info.kind === "directory") {
      throw new Error(`Parent path changed on disk: ${current}. No changes were written.`);
    }
    return false;
  }
  if (
    info.kind === "symlink" &&
    (await inspectEntryInfo(env, real.value, current, context))?.kind !== "directory"
  ) {
    return false;
  }
  if (expectation.expectedAncestor === undefined) {
    return true;
  }
  const realKey = normalizeEnvComparisonKey(real.value, windows);
  const expectedKey = normalizeEnvComparisonKey(expectation.expectedAncestor, windows);
  if (
    !matchesExpectedParentKey(realKey, expectedKey, windows, step, missingDirCount, expectation)
  ) {
    const label = info.kind === "symlink" ? "Parent symbolic link" : "Parent path";
    throw new Error(`${label} changed on disk: ${current}. No changes were written.`);
  }
  return true;
}

export async function resolveParentChain(
  env: EnvExecutionEnv,
  path: string,
  windows: boolean,
  expectation: ParentChainExpectation,
  context: EnvContext,
): Promise<string[]> {
  const directories: string[] = [];
  const missingDirCount = Math.max(0, (expectation.missingSegments?.length ?? 0) - 1);
  let current = envParentDir(path, windows);
  let step = 0;
  for (;;) {
    directories.push(current);
    const info = await inspectEntryInfo(env, current, current, context);
    if (
      (info?.kind === "directory" || info?.kind === "symlink") &&
      (await verifyParentEntryCanonical({
        env,
        current,
        info,
        windows,
        step,
        missingDirCount,
        expectation,
        context,
      }))
    ) {
      return directories;
    }
    const parent = envParentDir(current, windows);
    if (info !== undefined || parent === current) {
      throw new Error(`Parent path is not a directory: ${current}. No changes were written.`);
    }
    current = parent;
    step++;
  }
}

export type ResolveBatchEntriesOutcome =
  | {
      readonly ok: true;
      readonly resolved: readonly MutationInput[];
      readonly paths: readonly string[];
      readonly traversalPrefixes: readonly (readonly string[])[];
    }
  | { readonly ok: false; readonly index: number; readonly error: unknown };

export async function resolveMutationEntries(
  files: readonly MutationInput[],
  env: EnvExecutionEnv,
  context: EnvContext,
  cwd: string,
  rawWindows: boolean,
  resolvedPaths: Map<string, string>,
): Promise<ResolveBatchEntriesOutcome> {
  const resolved: MutationInput[] = [];
  const paths: string[] = [];
  const traversalPrefixes: string[][] = [];
  for (let start = 0; start < files.length; start += ENV_IO_CONCURRENCY) {
    throwIfEnvAborted(context.abortSignal);
    const windowFiles = files.slice(start, start + ENV_IO_CONCURRENCY);
    const outcomes = await Promise.all(
      windowFiles.map(async (file, offset) => {
        const index = start + offset;
        try {
          const entry = await resolveMutationEntry({
            file,
            env,
            context,
            cwd,
            rawWindows,
            resolvedPaths,
          });
          return { ok: true as const, index, entry };
        } catch (error) {
          throwIfEnvAborted(context.abortSignal);
          if (isAbortFileError(error)) {
            throw error;
          }
          return { ok: false as const, index, error };
        }
      }),
    );
    for (const outcome of outcomes) {
      if (!outcome.ok) {
        throwIfEnvAborted(context.abortSignal);
        if (isAbortFileError(outcome.error)) {
          throw outcome.error;
        }
        return { ok: false, index: outcome.index, error: outcome.error };
      }
      resolved.push(outcome.entry.mutation);
      traversalPrefixes.push(outcome.entry.prefixes);
      for (const path of outcome.entry.paths) {
        paths.push(path);
      }
    }
  }
  return { ok: true, resolved, paths, traversalPrefixes };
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
}

export async function resolveMutationEntry(params: ResolveEntryParams): Promise<{
  readonly mutation: MutationInput;
  readonly prefixes: string[];
  readonly paths: string[];
}> {
  const { file, env, context, cwd, rawWindows, resolvedPaths } = params;
  const resolveOne = async (
    rawPath: string,
  ): Promise<{ readonly absPath: string; readonly prefixes: string[] }> => {
    const targetWindows = rawWindows || isWindowsPathStyle(rawPath);
    try {
      assertEnvFileAddress(rawPath, targetWindows);
      const decodedUrl = decodeRawFileUrlPath(rawPath, targetWindows);
      if (decodedUrl !== undefined) {
        validateText(decodedUrl, "path");
        assertEnvFileAddress(decodedUrl, targetWindows || isWindowsPathStyle(decodedUrl));
      }
      const prefixes = await extractEnvTraversalPrefixes(env, rawPath, cwd, targetWindows, context);
      const absPath = await resolveEnvAbsolutePath(env, rawPath, context);
      validateText(absPath, "path");
      assertEnvFileAddress(absPath, targetWindows || isWindowsPathStyle(absPath));
      resolvedPaths.set(rawPath, absPath);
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
      paths: [primary.absPath, moved.absPath],
    };
  }
  return {
    mutation: { ...file, path: primary.absPath },
    prefixes: primary.prefixes,
    paths: [primary.absPath],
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
