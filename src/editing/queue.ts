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
const createMutationKey = Symbol("create");
const pendingMutations = new Map<string | symbol, Promise<void>>();
const caseInsensitiveMounts = new Map<string, boolean>();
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
export { resolveInputPath } from "../native-path.ts";
function hostMutationKey(path: string): string {
  // Pi folds Windows queue keys even when the file does not exist. Use the key only for comparison.
  return process.platform === "win32" ? win32.resolve(path).toLowerCase() : path;
}
function foldLockComponent(part: string): string {
  return Array.from(part.normalize("NFC"))
    .map((character) => {
      // APFS distinguishes dotless i; both sharp-S spellings fold to ss.
      if (character === "ı") {
        return character;
      }
      if (character === "ẞ") {
        return "ss";
      }
      return character.toUpperCase().toLowerCase();
    })
    .join("")
    .normalize("NFC");
}
function normalizeLockKeyComponents(fullPath: string): string {
  return fullPath
    .split(sep)
    .map((part) => part.normalize("NFC"))
    .join(sep);
}
function foldLockKey(fullPath: string): string {
  return fullPath.split(sep).map(foldLockComponent).join(sep);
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
async function probeMountRootEntries(
  directory: string,
  device: bigint,
): Promise<boolean | undefined> {
  const dir = await opendir(directory);
  try {
    for (let entry = await dir.read(); entry !== null; entry = await dir.read()) {
      const flipped = flipComponentCase(entry.name);
      if (flipped === entry.name) {
        continue;
      }
      const entryPath = join(directory, entry.name);
      const stats = await lstat(entryPath, { bigint: true }).catch((error: unknown) => {
        if (isMissingPathError(error)) {
          return;
        }
        throw error;
      });
      if (
        stats === undefined ||
        stats.isSymbolicLink() ||
        stats.dev !== device ||
        (!stats.isDirectory() && stats.nlink > 1n)
      ) {
        continue;
      }
      try {
        const alias = await lstat(join(directory, flipped), { bigint: true });
        return alias.dev === stats.dev && alias.ino === stats.ino;
      } catch (error) {
        if (isMissingPathError(error)) {
          return false;
        }
        throw error;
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
    if (currentStats.isSymbolicLink() || (!currentStats.isDirectory() && currentStats.nlink > 1n)) {
      current = parent;
      currentStats = parentStats;
      continue;
    }
    const name = basename(current);
    const flipped = flipComponentCase(name);
    if (flipped !== name) {
      try {
        const alias = await lstat(join(parent, flipped), { bigint: true });
        return alias.dev === currentStats.dev && alias.ino === currentStats.ino;
      } catch (error) {
        if (isMissingPathError(error)) {
          return false;
        }
        throw error;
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
    const probed = await probeCaseInsensitivity(existing);
    if (probed === undefined) {
      return true;
    }
    caseInsensitiveMounts.set(key, probed);
    return probed;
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
  try {
    await lstat(filePath);
  } catch (error) {
    if (isMissingPathError(error) && error.code === "ENOENT") {
      return mutationQueueKeys(filePath);
    }
    throw error;
  }
  const parent = await nativeRealpath(dirname(filePath));
  const entryPath = join(parent, basename(filePath));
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
  if (lexicalPath === canonical) {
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
  for (const [index, target] of targets.entries()) {
    for (const earlier of targets.slice(0, index)) {
      rejectAncestorPair(earlier, target);
      rejectAncestorPair(target, earlier);
    }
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
export function registerMutation<T>(
  discover: () => Promise<{ readonly operation: Promise<T> }>,
): Promise<T> {
  // Discovery/reservation is ordered, but publication does not block unrelated discovery.
  const registration = canonicalLockRegistration.then(discover);
  canonicalLockRegistration = registration.then(ignoreSettlement, ignoreSettlement);
  return registration.then(({ operation }) => operation);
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

export async function withMutationLocks<T>(
  targets: readonly QueueTarget[],
  operation: () => Promise<T>,
  refresh: () => Promise<readonly string[]>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  const queues = defaultQueues;
  const paths = targets.flatMap((target) => target.queueKeys);
  const keys: (string | symbol)[] = [
    ...new Set([...paths.map(hostMutationKey), ...targets.map((target) => target.targetKey)]),
  ];
  if (targets.some((target) => target.needsCreateLock)) {
    keys.push(createMutationKey);
  }
  const aborted: PromiseWithResolvers<void> = Promise.withResolvers();
  using listener = signal && addAbortListener(signal, () => aborted.resolve());
  const run = reserve(pendingMutations, keys, async (contended) => {
    throwIfAborted(signal);
    const current = contended ? await refresh() : paths;
    throwIfAborted(signal);
    return withOrderedFileLocks(queues, current, () => {
      // Publication owns cancellation once it starts, including cleanup and partial receipts.
      listener?.[Symbol.dispose]();
      throwIfAborted(signal);
      return operation();
    });
  });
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
  let remaining = paths.length;
  let failed = false;
  const hold = (): Promise<T> => {
    if (failed) {
      return result;
    }
    remaining -= 1;
    if (remaining === 0) {
      ready.resolve();
    }
    return result;
  };
  const fail = (error: unknown): void => {
    failed = true;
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
    throw error;
  }
  // A host may also fail while releasing a key, after the gate has already opened.
  await Promise.all(reservations);
  return result;
}
