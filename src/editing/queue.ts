import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, sep, win32 } from "node:path";
import * as pi from "@earendil-works/pi-coding-agent";
import { isMissingPathError } from "../fs/errors.ts";
import {
  assertNotDanglingSymbolicLink,
  nativeRealpath,
  operationPath,
  prospectiveDirectory,
  prospectiveTarget,
  relativePath,
} from "../native-path.ts";
import { required } from "./contracts.ts";

interface MutationQueues {
  readonly withFileMutationQueue: typeof pi.withFileMutationQueue;
  readonly withFileMutationQueues?: <T>(
    filePaths: readonly string[],
    fn: () => Promise<T>,
  ) => Promise<T>;
}
const queues: MutationQueues = pi;

export interface QueueTarget extends QueueKeys {
  readonly inputPath: string;
  readonly index: number;
}
export interface QueueKeys {
  readonly targetKey: string;
  readonly queueKeys: readonly string[];
  readonly createRoots: readonly string[];
}
function hostMutationKey(path: string): string {
  // Pi folds Windows queue keys even when the file does not exist. Use the key only for comparison.
  return process.platform === "win32" ? win32.resolve(path).toLowerCase() : path;
}
export function normalizeLockKey(path: string): string {
  const fullPath = join(path);
  if (process.platform !== "darwin") {
    return hostMutationKey(fullPath);
  }
  // Fold the whole prospective target so spelling remains stable as ancestors appear.
  return fullPath.split(sep).map(normalizeLockComponent).join(sep);
}
function normalizeLockComponent(part: string): string {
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
  return { targetKey: normalizeLockKey(entryPath), queueKeys: [key], createRoots: [] };
}
export async function mutationQueueKeys(filePath: string): Promise<QueueKeys> {
  const resolvedPath = operationPath(filePath);
  try {
    return contentQueueKeys(await realpath(resolvedPath), []);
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
  const roots = new Set<string>();
  const key = await prospectiveTarget(resolvedPath, roots);
  return contentQueueKeys(key, [...roots].map(normalizeLockKey));
}
function contentQueueKeys(key: string, createRoots: readonly string[]): QueueKeys {
  return { targetKey: normalizeLockKey(key), queueKeys: [key], createRoots };
}
function isAncestor(left: string, right: string): boolean {
  const prefix = left.endsWith(sep) ? left : `${left}${sep}`;
  return right.startsWith(prefix);
}
function rejectAncestorPair(left: QueueTarget, right: QueueTarget): void {
  if (isAncestor(left.targetKey, right.targetKey)) {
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
      const key = normalizeLockKey(entry);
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
function registrationSettled(): void {
  // Settlement advances ordering; the returned operation owns the actual failure.
}
let canonicalLockRegistration = Promise.resolve();
export function registerMutation<T>(
  discover: () => Promise<{ readonly operation: Promise<T> }>,
): Promise<T> {
  // Discovery/reservation is ordered, but publication does not block unrelated discovery.
  // Refresh blocked waiters before admitting a new writer so settled link moves take effect first.
  const registration = canonicalLockRegistration.then(async () => {
    for (const waiter of pendingMutations) {
      if (!publishing.has(waiter)) {
        reserve(waiter, await waiter.refresh().catch(() => []));
      }
    }
    return discover();
  });
  canonicalLockRegistration = registration.then(registrationSettled, registrationSettled);
  return registration.then(({ operation }) => operation);
}
interface Reservation {
  readonly keys: Set<string>;
  readonly roots: Set<string>;
  readonly settled: Promise<void>;
  readonly order: number;
  readonly refresh: () => Promise<readonly QueueTarget[]>;
}
let nextReservationOrder = 0;
const pendingMutations = new Set<Reservation>();
const publishing = new Set<Reservation>();

function reserve(reservation: Reservation, targets: readonly QueueTarget[]): void {
  for (const target of targets) {
    reservation.keys.add(target.targetKey);
    for (const path of target.queueKeys) {
      reservation.keys.add(hostMutationKey(path));
    }
    for (const root of target.createRoots) {
      reservation.roots.add(root);
    }
  }
}

function conflicts(left: Reservation, right: Reservation): boolean {
  for (const key of left.keys) {
    if (right.keys.has(key)) {
      return true;
    }
  }
  // As ancestors appear, a later request may discover a deeper missing root.
  // Reserve the entire claimed subtree locally, never as extra Pi queue keys.
  for (const a of left.roots) {
    for (const b of right.roots) {
      if (a === b || isAncestor(a, b) || isAncestor(b, a)) {
        return true;
      }
    }
  }
  return false;
}

export async function withMutationLocks<T>(
  targets: readonly QueueTarget[],
  operation: () => Promise<T>,
  refresh: () => Promise<readonly QueueTarget[]>,
): Promise<T> {
  const { promise: settled, resolve }: PromiseWithResolvers<void> = Promise.withResolvers();
  const request: Reservation = {
    keys: new Set(),
    roots: new Set(),
    settled,
    order: ++nextReservationOrder,
    refresh,
  };
  reserve(request, targets);
  let blockers = [...pendingMutations].filter((other) => conflicts(request, other));
  pendingMutations.add(request);
  try {
    let current = targets;
    while (blockers.length > 0) {
      await Promise.all(blockers.map((other) => other.settled));
      // A link move can make previously disjoint waiters aliases. Re-register
      // them in order, even if the first waiter's realpath lookup is slower.
      current = await registerMutation(async () => {
        for (const other of pendingMutations) {
          if (other.order < request.order && !publishing.has(other)) {
            // A waiter can still be blocked on another file. Only its own turn reports a failed lookup.
            reserve(other, await other.refresh().catch(() => []));
          }
        }
        const refreshed = await refresh();
        reserve(request, refreshed);
        return { operation: Promise.resolve(refreshed) };
      });
      blockers = [...pendingMutations].filter(
        (other) => other.order < request.order && conflicts(request, other),
      );
      // An independent writer may already own the newly discovered subtree.
      // Publishers have left the reservation wait graph and cannot wait on us.
      if (blockers.length === 0) {
        blockers = [...publishing].filter((other) => conflicts(request, other));
      }
    }
    publishing.add(request);
    return await withOrderedFileLocks(
      current.flatMap((target) => target.queueKeys),
      operation,
    );
  } finally {
    publishing.delete(request);
    pendingMutations.delete(request);
    resolve();
  }
}
async function withOrderedFileLocks<T>(
  unordered: readonly string[],
  operation: () => Promise<T>,
): Promise<T> {
  const byKey = new Map(unordered.map((path) => [hostMutationKey(path), path]));
  const paths = [...byKey.keys()].sort().map((key) => required(byKey.get(key)));
  // Pi's edit can reserve several spellings at once. Nesting single-key requests
  // could leave that edit waiting on our first key while we wait on its second.
  if (typeof queues.withFileMutationQueues === "function") {
    return queues.withFileMutationQueues(paths, operation);
  }
  const run = async (index: number): Promise<T> => {
    if (index >= paths.length) {
      return operation();
    }
    return queues.withFileMutationQueue(required(paths[index]), () => run(index + 1));
  };
  return run(0);
}
