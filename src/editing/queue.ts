import { addAbortListener } from "node:events";
import type { BigIntStats } from "node:fs";
import { lstat, opendir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, sep, win32 } from "node:path";
import { isMissingPathError, throwIfAborted } from "../fs/errors.ts";
import {
  assertNotDanglingSymbolicLink,
  nativeRealpath,
  operationPath,
  prospectiveDirectory,
  prospectiveTarget,
  relativePath,
} from "../native-path.ts";
import { required } from "./contracts.ts";
import { foldName } from "./text.ts";

export interface MutationQueueAdapter {
  readonly withFileMutationQueue: <T>(filePath: string, fn: () => Promise<T>) => Promise<T>;
  readonly withFileMutationQueues?: <T>(
    filePaths: readonly string[],
    fn: () => Promise<T>,
  ) => Promise<T>;
}
const standaloneQueues = new Map<string, Promise<void>>();
const standalone: MutationQueueAdapter = {
  withFileMutationQueue: (path, fn) => reserve(standaloneQueues, [hostMutationKey(path)], fn),
  withFileMutationQueues: (paths, fn) => reserve(standaloneQueues, paths.map(hostMutationKey), fn),
};
let defaultQueues = standalone;
let canonicalLockRegistration = Promise.resolve();
const MAX_LOCK_REFRESHES = 2;
const createMutationKey = Symbol("create");
const pendingMutations = new Map<string | symbol, Promise<void>>();
const caseInsensitiveMounts = new Map<string, boolean>();
const inFlightMountProbes = new Map<string, Promise<boolean | undefined>>();
export function setDefaultMutationQueueAdapter(adapter: MutationQueueAdapter | undefined): void {
  defaultQueues = adapter ?? standalone;
}
/** Install the host adapter unless a caller has already chosen an explicit custom adapter. */
export function installDefaultMutationQueueAdapter(adapter: MutationQueueAdapter): void {
  if (defaultQueues === standalone) {
    defaultQueues = adapter;
  }
}
export interface QueueTarget {
  readonly inputPath: string;
  readonly targetKey: string;
  readonly queueKeys: readonly string[];
  readonly needsCreateLock: boolean;
  readonly index: number;
}
export interface QueueKeys {
  readonly targetKey: string;
  readonly queueKeys: readonly string[];
  readonly needsCreateLock: boolean;
}
export interface RefreshedLockTargets {
  readonly targets: readonly QueueTarget[];
  readonly queueKeys?: readonly string[];
}
export type MutationLockRefreshResult =
  | readonly string[]
  | readonly QueueTarget[]
  | RefreshedLockTargets;
interface LockPlan {
  readonly targetKeys: readonly string[];
  readonly queueKeys: readonly string[];
  readonly needsCreateLock: boolean;
}
type LockAttemptResult<T> =
  | { readonly refreshed: true; readonly nextPlan: LockPlan }
  | { readonly refreshed: false; readonly value: T };
export { resolveInputPath } from "../native-path.ts";
function hostMutationKey(path: string): string {
  // Pi folds Windows queue keys even when the file does not exist. Use the key only for comparison.
  return process.platform === "win32" ? win32.resolve(path).toLowerCase() : path;
}
function normalizeLockKeyComponents(fullPath: string): string {
  return fullPath
    .split(sep)
    .map((part) => part.normalize("NFC"))
    .join(sep);
}
function foldLockKey(fullPath: string): string {
  return fullPath.split(sep).map(foldName).join(sep);
}
function flipComponentCase(name: string): string {
  return name.replace(/[A-Za-z]/u, (character) =>
    character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase(),
  );
}
async function existingPath(
  path: string,
): Promise<{ readonly path: string; readonly stats: BigIntStats } | undefined> {
  let current = join(path);
  while (true) {
    try {
      return { path: current, stats: await lstat(current, { bigint: true }) };
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
      const parent = dirname(current);
      if (parent === current) {
        return;
      }
      current = parent;
    }
  }
}
async function entryStillExists(path: string, expected: BigIntStats): Promise<boolean> {
  try {
    const current = await lstat(path, { bigint: true });
    return current.dev === expected.dev && current.ino === expected.ino;
  } catch (error) {
    if (isMissingPathError(error)) {
      return false;
    }
    throw error;
  }
}
async function probeFlippedCase(
  directory: string,
  name: string,
  expected: BigIntStats,
): Promise<boolean | undefined> {
  const flipped = flipComponentCase(name);
  if (flipped === name) {
    return;
  }
  try {
    const alias = await lstat(join(directory, flipped), { bigint: true });
    if (alias.dev === expected.dev && alias.ino === expected.ino) {
      return true;
    }
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
  return (await entryStillExists(join(directory, name), expected)) ? false : undefined;
}
async function probeMountRootEntries(
  directory: string,
  device: bigint,
): Promise<boolean | undefined> {
  const dir = await opendir(directory);
  try {
    for (let entry = await dir.read(); entry !== null; entry = await dir.read()) {
      if (flipComponentCase(entry.name) === entry.name) {
        continue;
      }
      const stats = await lstat(join(directory, entry.name), { bigint: true }).catch(
        (error: unknown) => {
          if (isMissingPathError(error)) {
            return;
          }
          throw error;
        },
      );
      if (
        stats === undefined ||
        stats.isSymbolicLink() ||
        stats.dev !== device ||
        (!stats.isDirectory() && stats.nlink > 1n)
      ) {
        continue;
      }
      const probed = await probeFlippedCase(directory, entry.name, stats);
      if (probed !== undefined) {
        return probed;
      }
    }
    return;
  } finally {
    await dir.close();
  }
}
async function probeCaseInsensitivity(existing: {
  readonly path: string;
  readonly stats: BigIntStats;
}): Promise<boolean | undefined> {
  let current = existing.path;
  let currentStats = existing.stats;
  while (true) {
    const parent = dirname(current);
    if (parent === current) {
      return;
    }
    const parentStats = await lstat(parent, { bigint: true }).catch((error: unknown) => {
      if (isMissingPathError(error)) {
        return;
      }
      throw error;
    });
    if (parentStats === undefined || parentStats.dev !== currentStats.dev) {
      // A mount root is probed through its own streamed entries, never its parent filesystem.
      return currentStats.isDirectory()
        ? probeMountRootEntries(current, currentStats.dev)
        : undefined;
    }
    if (
      !currentStats.isSymbolicLink() &&
      (currentStats.isDirectory() || currentStats.nlink <= 1n)
    ) {
      const probed = await probeFlippedCase(parent, basename(current), currentStats);
      if (probed !== undefined) {
        return probed;
      }
    }
    current = parent;
    currentStats = parentStats;
  }
}
async function mountIsCaseInsensitive(path: string): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  try {
    const existing = await existingPath(path);
    if (existing === undefined) {
      return true;
    }
    const key = String(existing.stats.dev);
    const cached = caseInsensitiveMounts.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const active = inFlightMountProbes.get(key);
    if (active !== undefined) {
      const shared = await active;
      if (shared !== undefined) {
        return shared;
      }
      const refreshed = caseInsensitiveMounts.get(key);
      if (refreshed !== undefined) {
        return refreshed;
      }
    }
    const probe = probeCaseInsensitivity(existing)
      .then(
        (result) => {
          if (result !== undefined) {
            caseInsensitiveMounts.set(key, result);
          }
          return result;
        },
        () => undefined,
      )
      .finally(() => {
        if (inFlightMountProbes.get(key) === probe) {
          inFlightMountProbes.delete(key);
        }
      });
    if (!inFlightMountProbes.has(key)) {
      inFlightMountProbes.set(key, probe);
    }
    return (await probe) ?? true;
  } catch {
    return true;
  }
}
export async function normalizeLockKey(path: string): Promise<string> {
  const fullPath = join(path);
  if (process.platform === "win32") {
    return hostMutationKey(fullPath);
  }
  // Normalize canonical Unicode on macOS even when case folding is unnecessary.
  const normalized =
    process.platform === "darwin" ? normalizeLockKeyComponents(fullPath) : fullPath;
  // Fold the whole prospective target so spelling remains stable as ancestors appear.
  return (await mountIsCaseInsensitive(fullPath)) ? foldLockKey(normalized) : normalized;
}
export async function entryMutationQueueKeys(filePath: string): Promise<QueueKeys> {
  const resolvedPath = operationPath(filePath);
  try {
    await lstat(resolvedPath);
  } catch (error) {
    if (isMissingPathError(error) && error.code === "ENOENT") {
      return mutationQueueKeys(resolvedPath);
    }
    throw error;
  }
  const parent = await nativeRealpath(dirname(resolvedPath));
  const entryPath = join(parent, basename(resolvedPath));
  const entry = await lstat(entryPath);
  const key = await realpath(entryPath).catch((error: unknown) => {
    // ponytail: Pi resolves queue paths, so unresolvable links share their parent queue.
    // Use entry-key native queues if Pi adds them; retain a separate local entry reservation.
    if (entry.isSymbolicLink()) {
      return parent;
    }
    if (isMissingPathError(error)) {
      return entryPath;
    }
    throw error;
  });
  return {
    targetKey: await normalizeLockKey(entryPath),
    queueKeys: [key],
    needsCreateLock: false,
  };
}
export async function mutationQueueKeys(filePath: string): Promise<QueueKeys> {
  const resolvedPath = operationPath(filePath);
  try {
    return await contentQueueKeys(await realpath(resolvedPath), false);
  } catch (error) {
    if (!isMissingPathError(error)) {
      if ((await lstat(resolvedPath)).isSymbolicLink()) {
        return entryMutationQueueKeys(resolvedPath);
      }
      throw error;
    }
  }
  // Reject dangling aliases before single-key Pi hosts can collapse two locks onto one.
  await assertNotDanglingSymbolicLink(resolvedPath);
  const canonical = await prospectiveTarget(resolvedPath);
  return await prospectiveQueueKeys(canonical, resolvedPath);
}
async function contentQueueKeys(key: string, needsCreateLock: boolean): Promise<QueueKeys> {
  return { targetKey: await normalizeLockKey(key), queueKeys: [key], needsCreateLock };
}
async function prospectiveQueueKeys(canonical: string, resolvedPath: string): Promise<QueueKeys> {
  const targetKey = await normalizeLockKey(canonical);
  const lexicalPath = join(resolvedPath);
  // If the file appears before Pi resolves the paths, both spellings can become
  // one key. Only an atomic host reservation can deduplicate them without waiting on itself.
  if (lexicalPath === canonical || typeof defaultQueues.withFileMutationQueues !== "function") {
    return { targetKey, queueKeys: [canonical], needsCreateLock: true };
  }
  return { targetKey, queueKeys: [canonical, lexicalPath], needsCreateLock: true };
}
function isAncestor(left: QueueTarget, right: QueueTarget): boolean {
  const prefix = left.targetKey.endsWith(sep) ? left.targetKey : `${left.targetKey}${sep}`;
  return right.targetKey.startsWith(prefix);
}
function rejectAncestorPair(left: QueueTarget, right: QueueTarget): void {
  if (isAncestor(left, right)) {
    throw new Error(
      `files[${right.index}] (${right.inputPath}) is nested under files[${left.index}] (${left.inputPath}). A batch cannot target a path and one of its ancestors.`,
    );
  }
}
export function assertDistinctTargets(
  targets: readonly QueueTarget[],
  hint = "Combine edits for one path into a single entry.",
): void {
  const seen = new Map<string, number>();
  for (const target of targets) {
    const prior = seen.get(target.targetKey);
    // A move whose destination folds to its own source is planned as a respelling or rejected.
    if (prior !== undefined && prior !== target.index) {
      throw new Error(
        `files[${target.index}] refers to the same file as files[${prior}] (${target.inputPath}). ${hint}`,
      );
    }
    seen.set(target.targetKey, target.index);
  }
  const sorted = [...targets].sort((left, right) => {
    const keyOrder = compareStrings(left.targetKey, right.targetKey);
    return keyOrder !== 0 ? keyOrder : left.index - right.index;
  });
  const stack: Array<{ readonly target: QueueTarget; readonly prefix: string }> = [];
  for (const target of sorted) {
    while (stack.length > 0) {
      const top = required(stack[stack.length - 1]);
      if (target.targetKey === top.target.targetKey) {
        break;
      }
      if (target.targetKey.startsWith(top.prefix)) {
        rejectAncestorPair(top.target, target);
      }
      if (target.targetKey < top.prefix) {
        break;
      }
      stack.pop();
    }
    const top = stack[stack.length - 1];
    if (top?.target.targetKey === target.targetKey) {
      continue;
    }
    const prefix = target.targetKey.endsWith(sep) ? target.targetKey : `${target.targetKey}${sep}`;
    stack.push({ target, prefix });
  }
}
export async function changedLinkInPath(
  path: string,
  removedIndex: (key: string) => number | undefined,
): Promise<number | undefined> {
  const seen = new Set<string>();
  const walk = async (input: string): Promise<number | undefined> => {
    for (let current = input; current !== dirname(current); current = dirname(current)) {
      const directory = await prospectiveDirectory(dirname(current));
      const entry = join(directory, basename(current));
      const stats = await lstat(entry).catch((error: unknown) => {
        if (isMissingPathError(error)) {
          return;
        }
        throw error;
      });
      if (stats?.isSymbolicLink() !== true) {
        continue;
      }
      const key = await normalizeLockKey(entry);
      const sourceIndex = removedIndex(key);
      if (sourceIndex !== undefined) {
        return sourceIndex;
      }
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const linked = await walk(relativePath(await readlink(entry), directory));
      if (linked !== undefined) {
        return linked;
      }
    }
    return;
  };
  return walk(path);
}
function ignoreSettlement(): void {
  // Settlement advances ordering; the returned operation owns the actual failure.
}
export async function registerMutation<T>(
  discover: () => Promise<{ readonly operation: Promise<T> }>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  // Discovery/reservation is ordered, but publication does not block unrelated discovery.
  const previous = canonicalLockRegistration;
  if (signal === undefined) {
    const registration = previous.then(() => discover());
    canonicalLockRegistration = registration.then(ignoreSettlement, ignoreSettlement);
    return await (
      await registration
    ).operation;
  }
  const aborted: PromiseWithResolvers<void> = Promise.withResolvers();
  using _listener = addAbortListener(signal, () => aborted.resolve());
  const abortSignal = aborted.promise.then((): never => {
    throwIfAborted(signal);
    throw new Error("Operation aborted");
  });
  abortSignal.catch(ignoreSettlement);
  const registration = previous.then(async () => {
    throwIfAborted(signal);
    return await discover();
  });
  // Keep ordering behind predecessor, but release the global registration turn immediately on abort.
  canonicalLockRegistration = previous.then(() =>
    Promise.race([registration, abortSignal]).then(ignoreSettlement, ignoreSettlement),
  );
  let registered: { readonly operation: Promise<T> };
  try {
    registered = await Promise.race([registration, abortSignal]);
  } catch (error) {
    void registration.then(({ operation }) => operation.catch(ignoreSettlement), ignoreSettlement);
    throw error;
  }
  return await registered.operation;
}
function reserve<K, T>(
  pending: Map<K, Promise<void>>,
  keys: readonly K[],
  operation: (contended: boolean) => Promise<T>,
): Promise<T> {
  const previous = keys.flatMap((key) => pending.get(key) ?? []);
  const run = Promise.all(previous).then(() => operation(previous.length > 0));
  const release = (): void => {
    for (const key of keys) {
      if (pending.get(key) === settled) {
        pending.delete(key);
      }
    }
  };
  const settled = run.then(release, release);
  for (const key of keys) {
    pending.set(key, settled);
  }
  return run;
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function sameKeySet(left: readonly string[], right: readonly string[]): boolean {
  const orderedLeft = [...new Set(left)].sort(compareStrings);
  const orderedRight = [...new Set(right)].sort(compareStrings);
  return (
    orderedLeft.length === orderedRight.length &&
    orderedLeft.every((item, index) => item === orderedRight[index])
  );
}

function planFromTargets(targets: readonly QueueTarget[], queueKeys?: readonly string[]): LockPlan {
  return {
    targetKeys: targets.map((target) => target.targetKey),
    queueKeys: queueKeys ?? targets.flatMap((target) => target.queueKeys),
    needsCreateLock: targets.some((target) => target.needsCreateLock),
  };
}

function isRefreshedLockTargets(value: MutationLockRefreshResult): value is RefreshedLockTargets {
  return !Array.isArray(value);
}

function isQueueTargetList(
  value: readonly string[] | readonly QueueTarget[],
): value is readonly QueueTarget[] {
  return value.length > 0 && typeof value[0] !== "string";
}

function planFromRefresh(current: LockPlan, refreshed: MutationLockRefreshResult): LockPlan {
  if (isRefreshedLockTargets(refreshed)) {
    return planFromTargets(refreshed.targets, refreshed.queueKeys);
  }
  if (isQueueTargetList(refreshed)) {
    return planFromTargets(refreshed);
  }
  return {
    targetKeys: current.targetKeys,
    queueKeys: refreshed,
    needsCreateLock: current.needsCreateLock,
  };
}

function locksCover(held: LockPlan, needed: LockPlan): boolean {
  if (!held.needsCreateLock && needed.needsCreateLock) {
    return false;
  }
  return (
    sameKeySet(held.targetKeys, needed.targetKeys) &&
    sameKeySet(held.queueKeys.map(hostMutationKey), needed.queueKeys.map(hostMutationKey))
  );
}

function localLockKeys(plan: LockPlan): (string | symbol)[] {
  const keys: (string | symbol)[] = [
    ...new Set([...plan.queueKeys.map(hostMutationKey), ...plan.targetKeys]),
  ];
  if (plan.needsCreateLock) {
    keys.push(createMutationKey);
  }
  return keys;
}

export async function withMutationLocks<T>(
  targets: readonly QueueTarget[],
  operation: () => Promise<T>,
  refresh: () => Promise<MutationLockRefreshResult>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  const queues = defaultQueues;
  const aborted: PromiseWithResolvers<void> = Promise.withResolvers();
  using listener = signal && addAbortListener(signal, () => aborted.resolve());
  const execute = async (): Promise<T> => {
    let plan = planFromTargets(targets);
    for (let attempt = 0; attempt <= MAX_LOCK_REFRESHES; attempt++) {
      throwIfAborted(signal);
      const outcome = await reserve(
        pendingMutations,
        localLockKeys(plan),
        async (contended): Promise<LockAttemptResult<T>> => {
          throwIfAborted(signal);
          const shouldRefresh = contended || (attempt > 0 && queues === standalone);
          const current = shouldRefresh ? planFromRefresh(plan, await refresh()) : plan;
          throwIfAborted(signal);
          if (shouldRefresh && !locksCover(plan, current)) {
            return { refreshed: true, nextPlan: current };
          }
          if (current.queueKeys.length === 0) {
            // Publication owns cancellation once it starts, including cleanup and partial receipts.
            listener?.[Symbol.dispose]();
            throwIfAborted(signal);
            return { refreshed: false, value: await operation() };
          }
          return withOrderedFileLocks(queues, current.queueKeys, async () => {
            throwIfAborted(signal);
            if (queues !== standalone) {
              const afterHost = planFromRefresh(current, await refresh());
              throwIfAborted(signal);
              if (!locksCover(plan, afterHost)) {
                return { refreshed: true, nextPlan: afterHost };
              }
            }
            // Publication owns cancellation once it starts, including cleanup and partial receipts.
            listener?.[Symbol.dispose]();
            throwIfAborted(signal);
            return { refreshed: false, value: await operation() };
          });
        },
      );
      if (!outcome.refreshed) {
        return outcome.value;
      }
      plan = outcome.nextPlan;
    }
    throw new Error(
      "File aliases changed repeatedly during lock acquisition. No changes were written.",
    );
  };
  const run = execute();
  if (signal === undefined) {
    return await run;
  }
  // Race only the caller. The reservation still drains its predecessors before releasing keys.
  return await Promise.race([
    run,
    aborted.promise.then(() => {
      throwIfAborted(signal);
      return run;
    }),
  ]);
}
async function withOrderedFileLocks<T>(
  queues: MutationQueueAdapter,
  unordered: readonly string[],
  operation: () => Promise<T>,
): Promise<T> {
  const byKey = new Map(unordered.map((path) => [hostMutationKey(path), path]));
  const paths = [...byKey.keys()].sort().map((key) => required(byKey.get(key)));
  if (paths.length === 0) {
    return operation();
  }
  if (typeof queues.withFileMutationQueues === "function") {
    return queues.withFileMutationQueues(paths, operation);
  }
  if (paths.length === 1) {
    return queues.withFileMutationQueue(required(paths[0]), operation);
  }
  // Pi registers requests synchronously. Reserve every key before yielding so a
  // native edit that queues multiple spellings cannot get between our requests.
  const ready: PromiseWithResolvers<void> = Promise.withResolvers();
  const result = ready.promise.then(operation);
  // A reservation can fail before any hold subscribes. The caller still gets the original result.
  result.catch(ignoreSettlement);
  const state = { remaining: paths.length, failed: false, started: false };
  const hold = (): Promise<T> => {
    if (state.failed) {
      return result;
    }
    state.remaining -= 1;
    if (state.remaining === 0) {
      state.started = true;
      ready.resolve();
    }
    return result;
  };
  const fail = (error: unknown): void => {
    state.failed = true;
    ready.reject(error);
  };
  const reservations: Promise<T>[] = [];
  try {
    for (const path of paths) {
      const reservation = queues.withFileMutationQueue(path, hold);
      // Subscribe directly: adopting a host promise via await can let a queued hold run first.
      reservation.catch(fail);
      reservations.push(reservation);
    }
  } catch (error) {
    // Registration threw before returning a promise. Release any earlier holds.
    fail(error);
    if (state.started) {
      await result.catch(ignoreSettlement);
    }
    throw error;
  }
  try {
    // A host may also fail while releasing a key, after the gate has already opened.
    await Promise.all(reservations);
  } catch (error) {
    if (state.started) {
      await result.catch(ignoreSettlement);
    }
    throw error;
  }
  return result;
}
