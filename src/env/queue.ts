import { inspectEntryInfo } from "./fs-io.ts";
import {
  isWindowsEnv,
  normalizeEnvComparisonKey,
  resolveCanonicalEnvPath,
  resolveEnvAbsolutePath,
  type EnvTarget,
} from "./paths.ts";
import {
  createAbortError,
  createDefaultEnvContext,
  isAbortFileError,
  throwIfEnvAborted,
  type EnvContext,
  type EnvExecutionEnv,
  type EnvFileInfo,
  type HostFileMutationQueues,
} from "./types.ts";

const CREATE_LOCK_KEY = Symbol("env-create");
const MAX_LOCK_REFRESHES = 2;
const LOCK_FRAME_KEY = Object.freeze({ token: Symbol("env-lock-frame") });

type LockKey = string | symbol;

interface LockFrame {
  readonly parent: LockFrame | undefined;
  /** Keys held by active ancestors at creation, mapped to the frame that acquired them. */
  readonly inherited: ReadonlyMap<string, ReadonlyMap<LockKey, LockFrame>>;
  /** Keys this frame acquired from the global queue; cleared as each acquisition releases. */
  readonly owned: Map<string, Set<LockKey>>;
  /** Per-key tails of child claims on keys inherited from this frame. */
  readonly claims: Map<string, Map<LockKey, Promise<void>>>;
  /** Inherited-key claims this frame currently holds on ancestors, covering its descendants. */
  readonly heldClaims: Map<string, Set<LockKey>>;
  /** Ancestor frames on which this frame currently holds an active claim (ref-counted). */
  readonly claimedFrames: Map<LockFrame, number>;
  /** Normalized host-queue keys currently held by this frame, keyed by (host, envId). */
  readonly heldHostKeys: Map<unknown, Map<string, Set<string>>>;
  active: boolean;
}

function lockFrameFrom(context: EnvContext): LockFrame | undefined {
  return context.value<LockFrame>(LOCK_FRAME_KEY);
}

function withLockFrame(context: EnvContext, frame: LockFrame): EnvContext {
  function value<T>(key: Parameters<typeof context.value<T>>[0]): T | undefined;
  function value(key: { readonly token: symbol }): unknown {
    return key.token === LOCK_FRAME_KEY.token ? frame : context.value(key);
  }
  return {
    get abortSignal() {
      return context.abortSignal;
    },
    get telemetry() {
      return context.telemetry;
    },
    value,
    toString: () => context.toString(),
  };
}

function createRootFrame(): LockFrame {
  return {
    parent: undefined,
    inherited: new Map(),
    owned: new Map(),
    claims: new Map(),
    heldClaims: new Map(),
    claimedFrames: new Map(),
    heldHostKeys: new Map(),
    active: true,
  };
}

function createChildFrame(parent: LockFrame): LockFrame {
  const inherited = new Map<string, Map<LockKey, LockFrame>>();
  for (const [envId, keys] of parent.inherited) {
    inherited.set(envId, new Map(keys));
  }
  for (const [envId, keys] of parent.owned) {
    let owners = inherited.get(envId);
    if (owners === undefined) {
      owners = new Map();
      inherited.set(envId, owners);
    }
    for (const key of keys) {
      owners.set(key, parent);
    }
  }
  return {
    parent,
    inherited,
    owned: new Map(),
    claims: new Map(),
    heldClaims: new Map(),
    claimedFrames: new Map(),
    heldHostKeys: new Map(),
    active: true,
  };
}

function ensureLockFrame(context: EnvContext): {
  readonly context: EnvContext;
  readonly frame: LockFrame;
} {
  const parent = lockFrameFrom(context);
  const frame =
    parent !== undefined && parent.active ? createChildFrame(parent) : createRootFrame();
  return { context: withLockFrame(context, frame), frame };
}

function revokeFrame(frame: LockFrame): void {
  frame.active = false;
}

async function drainFrameClaims(frame: LockFrame, envId: string): Promise<void> {
  for (;;) {
    const claims = frame.claims.get(envId);
    if (claims === undefined || claims.size === 0) {
      frame.claims.delete(envId);
      return;
    }
    await Promise.allSettled(claims.values());
  }
}

function claimScopeFor(frame: LockFrame, envId: string): Map<LockKey, Promise<void>> {
  let claims = frame.claims.get(envId);
  if (claims === undefined) {
    claims = new Map();
    frame.claims.set(envId, claims);
  }
  return claims;
}

function addOwnedKeys(frame: LockFrame, envId: string, keys: readonly LockKey[]): () => void {
  let owned = frame.owned.get(envId);
  if (owned === undefined) {
    owned = new Set();
    frame.owned.set(envId, owned);
  }
  for (const key of keys) {
    owned.add(key);
  }
  return () => {
    for (const key of keys) {
      owned.delete(key);
    }
    if (owned.size === 0) {
      frame.owned.delete(envId);
    }
  };
}

function nearestAncestorClaimFrame(
  frame: LockFrame,
  envId: string,
  key: LockKey,
): LockFrame | undefined {
  let ancestor = frame.parent;
  while (ancestor !== undefined) {
    if (ancestor.active && ancestor.heldClaims.get(envId)?.has(key) === true) {
      return ancestor;
    }
    ancestor = ancestor.parent;
  }
  return undefined;
}

function addHeldClaims(frame: LockFrame, envId: string, keys: readonly LockKey[]): () => void {
  let held = frame.heldClaims.get(envId);
  if (held === undefined) {
    held = new Set();
    frame.heldClaims.set(envId, held);
  }
  for (const key of keys) {
    held.add(key);
  }
  return () => {
    for (const key of keys) {
      held.delete(key);
    }
    if (held.size === 0) {
      frame.heldClaims.delete(envId);
    }
  };
}

function addClaimedFrames(frame: LockFrame, targets: readonly LockFrame[]): () => void {
  for (const target of targets) {
    frame.claimedFrames.set(target, (frame.claimedFrames.get(target) ?? 0) + 1);
  }
  return () => {
    for (const target of targets) {
      const next = (frame.claimedFrames.get(target) ?? 0) - 1;
      if (next <= 0) {
        frame.claimedFrames.delete(target);
      } else {
        frame.claimedFrames.set(target, next);
      }
    }
  };
}

function isHostKeyHeld(frame: LockFrame, host: unknown, envId: string, key: string): boolean {
  const covered = new Set<LockFrame>();
  let current: LockFrame | undefined = frame;
  while (current !== undefined) {
    if (current.active || covered.has(current)) {
      if (current.heldHostKeys.get(host)?.get(envId)?.has(key) === true) {
        return true;
      }
      for (const target of current.claimedFrames.keys()) {
        covered.add(target);
      }
    }
    current = current.parent;
  }
  return false;
}

function addHeldHostKeys(
  frame: LockFrame,
  host: unknown,
  envId: string,
  keys: readonly string[],
): () => void {
  let byEnv = frame.heldHostKeys.get(host);
  if (byEnv === undefined) {
    byEnv = new Map();
    frame.heldHostKeys.set(host, byEnv);
  }
  let held = byEnv.get(envId);
  if (held === undefined) {
    held = new Set();
    byEnv.set(envId, held);
  }
  for (const key of keys) {
    held.add(key);
  }
  return () => {
    for (const key of keys) {
      held.delete(key);
    }
    if (held.size === 0) {
      byEnv.delete(envId);
    }
    if (byEnv.size === 0) {
      frame.heldHostKeys.delete(host);
    }
  };
}

function unheldHostEntries(
  frame: LockFrame,
  host: unknown,
  env: EnvExecutionEnv,
  hostPaths: readonly string[] | undefined,
): { readonly paths: string[]; readonly keys: string[] } {
  if (hostPaths === undefined || hostPaths.length === 0) {
    return { paths: [], keys: [] };
  }
  const windows = isWindowsEnv(env, hostPaths);
  const seen = new Set<string>();
  const paths: string[] = [];
  const keys: string[] = [];
  for (const path of hostPaths) {
    const key = normalizeEnvComparisonKey(path, windows);
    if (seen.has(key) || isHostKeyHeld(frame, host, env.id, key)) {
      continue;
    }
    seen.add(key);
    paths.push(path);
    keys.push(key);
  }
  return { paths, keys };
}

function deleteTail(map: Map<LockKey, Promise<void>>, key: LockKey, tail: Promise<void>): void {
  if (map.get(key) === tail) {
    map.delete(key);
  }
}

interface ScopeState {
  readonly pending: Map<LockKey, Promise<void>>;
}

const scopes = new Map<string, ScopeState>();

function getScope(envId: string): ScopeState {
  let scope = scopes.get(envId);
  if (scope === undefined) {
    scope = { pending: new Map() };
    scopes.set(envId, scope);
  }
  return scope;
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function orderLockKeys(pathKeys: readonly string[], needsCreateLock: boolean): LockKey[] {
  const ordered: LockKey[] = [...new Set(pathKeys)].sort(compareStrings);
  if (needsCreateLock) {
    ordered.push(CREATE_LOCK_KEY);
  }
  return ordered;
}

function waitForGateOrAbort(gate: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    return gate;
  }
  if (signal.aborted) {
    return Promise.reject(
      createAbortError(signal, "Operation aborted while waiting for file lock"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError(signal, "Operation aborted while waiting for file lock"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void gate.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

interface ClaimTarget {
  readonly frame: LockFrame;
  readonly map: Map<LockKey, Promise<void>>;
  readonly keys: LockKey[];
}

interface LockKeyPlan {
  readonly freshKeys: LockKey[];
  readonly claimTargets: ClaimTarget[];
}

function planLockKeys(frame: LockFrame, envId: string, ordered: readonly LockKey[]): LockKeyPlan {
  const owners = frame.inherited.get(envId);
  const freshKeys: LockKey[] = [];
  const claimTargets: ClaimTarget[] = [];
  const targetsByFrame = new Map<LockFrame, ClaimTarget>();
  for (const key of ordered) {
    const owner = owners?.get(key);
    const holder = nearestAncestorClaimFrame(frame, envId, key);
    const targetFrame = holder ?? (owner?.active === true ? owner : undefined);
    if (targetFrame === undefined) {
      freshKeys.push(key);
      continue;
    }
    let target = targetsByFrame.get(targetFrame);
    if (target === undefined) {
      target = { frame: targetFrame, map: claimScopeFor(targetFrame, envId), keys: [] };
      targetsByFrame.set(targetFrame, target);
      claimTargets.push(target);
    }
    target.keys.push(key);
  }
  return { freshKeys, claimTargets };
}

function pendingTails(
  map: ReadonlyMap<LockKey, Promise<void>> | undefined,
  keys: readonly LockKey[],
): Promise<void>[] {
  return keys.flatMap((key) => {
    const existing = map?.get(key);
    return existing === undefined ? [] : [existing];
  });
}

function releaseSlots(
  envId: string,
  scope: ScopeState,
  freshKeys: readonly LockKey[],
  claimTargets: readonly ClaimTarget[],
  tail: Promise<void>,
  release: () => void,
): void {
  release();
  for (const key of freshKeys) {
    deleteTail(scope.pending, key, tail);
  }
  for (const target of claimTargets) {
    for (const key of target.keys) {
      deleteTail(target.map, key, tail);
    }
    if (target.map.size === 0 && target.frame.claims.get(envId) === target.map) {
      target.frame.claims.delete(envId);
    }
  }
  if (scope.pending.size === 0 && scopes.get(envId) === scope) {
    scopes.delete(envId);
  }
}

function claimSlots(
  scope: ScopeState,
  freshKeys: readonly LockKey[],
  claimTargets: readonly ClaimTarget[],
  tail: Promise<void>,
): void {
  for (const key of freshKeys) {
    scope.pending.set(key, tail);
  }
  for (const target of claimTargets) {
    for (const key of target.keys) {
      target.map.set(key, tail);
    }
  }
}

function claimedKeyList(claimTargets: readonly ClaimTarget[]): LockKey[] {
  return claimTargets.flatMap((target) => target.keys);
}

function assertAcquireAllowed(frame: LockFrame, envId: string, scope?: LockFrame): void {
  // Siblings can queue on a shared reservation, but a branch holding a lock
  // below that reservation cannot wait on another branch without risking a cycle.
  let current: LockFrame | undefined = frame;
  while (current !== undefined && current !== scope) {
    if (current.active && (current.owned.has(envId) || current.heldClaims.has(envId))) {
      throw new Error(
        "Cannot acquire a contended file lock while holding another lock in the same context. Reserve all paths together upfront.",
      );
    }
    current = current.parent;
  }
}

async function withEnvMutationLocks<T>(
  frame: LockFrame,
  env: EnvExecutionEnv,
  pathKeys: readonly string[],
  needsCreateLock: boolean,
  fn: (contended: boolean) => Promise<T>,
  context?: EnvContext,
  shouldRetainFrame?: (value: T) => boolean,
): Promise<T> {
  const signal = context?.abortSignal;
  throwIfEnvAborted(signal);
  const ordered = orderLockKeys(pathKeys, needsCreateLock);
  const { freshKeys, claimTargets } = planLockKeys(frame, env.id, ordered);
  if (freshKeys.length === 0 && claimTargets.length === 0) {
    return fn(false);
  }
  const scope = getScope(env.id);
  const freshPrevious = pendingTails(scope.pending, freshKeys);
  if (freshPrevious.length > 0) {
    assertAcquireAllowed(frame, env.id);
  }
  const claimPrevious = claimTargets.flatMap((target) => {
    const pending = pendingTails(target.map, target.keys);
    if (pending.length > 0) {
      assertAcquireAllowed(frame, env.id, target.frame);
    }
    return pending;
  });
  const previous = [...freshPrevious, ...claimPrevious];
  const waited = previous.length > 0;
  const gate = waited ? Promise.all(previous).then(() => undefined) : Promise.resolve();
  let release = (): void => {
    // Replaced synchronously by the Promise executor below.
  };
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = gate.then(
    () => done,
    () => done,
  );
  claimSlots(scope, freshKeys, claimTargets, tail);
  const cleanup = (): void => {
    releaseSlots(env.id, scope, freshKeys, claimTargets, tail, release);
  };
  try {
    await waitForGateOrAbort(gate, signal);
  } catch (error) {
    // Keep this waiter's slot occupied until prior writers finish so later waiters cannot bypass them.
    void gate.then(cleanup, cleanup);
    throw error;
  }
  const claimedKeys = claimedKeyList(claimTargets);
  const untrackOwned =
    freshKeys.length === 0 ? () => undefined : addOwnedKeys(frame, env.id, freshKeys);
  const untrackClaims =
    claimedKeys.length === 0 ? () => undefined : addHeldClaims(frame, env.id, claimedKeys);
  const untrackClaimedFrames =
    claimTargets.length === 0
      ? () => undefined
      : addClaimedFrames(
          frame,
          claimTargets.map((target) => target.frame),
        );
  let retainFrame = false;
  try {
    throwIfEnvAborted(signal);
    const result = await fn(waited);
    retainFrame = shouldRetainFrame?.(result) === true;
    return result;
  } finally {
    const wasActive = frame.active;
    // Close the frame synchronously before draining so no new child claims can attach while yielding.
    frame.active = false;
    untrackOwned();
    untrackClaims();
    try {
      await drainFrameClaims(frame, env.id);
    } finally {
      untrackClaimedFrames();
      cleanup();
      if (retainFrame && wasActive) {
        frame.active = true;
      }
    }
  }
}

interface EnvLockPlan<TState> {
  readonly state: TState;
  readonly pathKeys: readonly string[];
  readonly hostPaths?: readonly string[];
  readonly needsCreateLock: boolean;
}

type QueueAttemptResult<TState, TResult> =
  | { readonly refreshed: true; readonly nextPlan: EnvLockPlan<TState> }
  | { readonly refreshed: false; readonly value: TResult };

function samePathSet(left: readonly string[], right: readonly string[]): boolean {
  const orderedLeft = [...new Set(left)].sort(compareStrings);
  const orderedRight = [...new Set(right)].sort(compareStrings);
  return (
    orderedLeft.length === orderedRight.length &&
    orderedLeft.every((item, index) => item === orderedRight[index])
  );
}

function normalizedHostKeys(
  env: EnvExecutionEnv,
  hostPaths: readonly string[] | undefined,
): string[] {
  if (hostPaths === undefined || hostPaths.length === 0) {
    return [];
  }
  const windows = isWindowsEnv(env, hostPaths);
  return hostPaths.map((path) => normalizeEnvComparisonKey(path, windows));
}

function locksCover(
  env: EnvExecutionEnv,
  held: EnvLockPlan<unknown>,
  needed: EnvLockPlan<unknown>,
): boolean {
  if (!held.needsCreateLock && needed.needsCreateLock) {
    return false;
  }
  return (
    samePathSet(held.pathKeys, needed.pathKeys) &&
    samePathSet(normalizedHostKeys(env, held.hostPaths), normalizedHostKeys(env, needed.hostPaths))
  );
}

async function resolvePathKeys(
  env: EnvExecutionEnv,
  paths: readonly string[],
  context: EnvContext,
  cache: Map<string, boolean>,
): Promise<{ readonly pathKeys: string[]; readonly needsCreateLock: boolean }> {
  const pathKeys: string[] = [];
  let needsCreateLock = false;
  for (const rawPath of paths) {
    throwIfEnvAborted(context.abortSignal);
    const absolutePath = await resolveEnvAbsolutePath(env, rawPath, context);
    let target: EnvTarget;
    try {
      target = await resolveCanonicalEnvPath(env, absolutePath, context, cache);
    } catch (error) {
      throwIfEnvAborted(context.abortSignal);
      if (isAbortFileError(error)) {
        throw error;
      }
      let info: EnvFileInfo | undefined;
      try {
        info = await inspectEntryInfo(env, absolutePath, absolutePath, context);
      } catch (inspectError) {
        throwIfEnvAborted(context.abortSignal);
        if (isAbortFileError(inspectError)) {
          throw inspectError;
        }
        info = undefined;
      }
      if (info?.kind !== "symlink") {
        throw error;
      }
      target = await resolveCanonicalEnvPath(env, absolutePath, context, cache, { entry: true });
    }
    needsCreateLock ||= target.needsCreateLock;
    pathKeys.push(target.targetKey);
  }
  return { pathKeys, needsCreateLock };
}

/**
 * Acquire local locks before the host queue. Recheck after each wait and release
 * both reservations before retrying if the required locks changed.
 */
export async function withEnvRefreshedLocks<TEnv extends EnvExecutionEnv, TState, TResult>(
  env: TEnv,
  resolve: (context: EnvContext) => Promise<EnvLockPlan<TState>>,
  fn: (state: TState, context: EnvContext) => Promise<TResult>,
  context?: EnvContext,
  hostFileMutationQueues?: HostFileMutationQueues<TEnv>,
): Promise<TResult> {
  const base = context ?? createDefaultEnvContext();
  throwIfEnvAborted(base.abortSignal);
  const { context: scopedContext, frame } = ensureLockFrame(base);
  try {
    let plan = await resolve(scopedContext);
    for (let attempt = 0; attempt <= MAX_LOCK_REFRESHES; attempt++) {
      const execute = async (
        refresh: boolean,
        host?: HostFileMutationQueues<TEnv>,
      ): Promise<QueueAttemptResult<TState, TResult>> => {
        throwIfEnvAborted(scopedContext.abortSignal);
        const current = refresh ? await resolve(scopedContext) : plan;
        throwIfEnvAborted(scopedContext.abortSignal);
        if (refresh && !locksCover(env, plan, current)) {
          return { refreshed: true, nextPlan: current };
        }
        if (host !== undefined) {
          const pendingHost = unheldHostEntries(frame, host, env, current.hostPaths);
          if (pendingHost.paths.length > 0) {
            // Host queues do not report contention, so always refresh after admission.
            return host(
              env,
              pendingHost.paths,
              async () => {
                const untrackHost = addHeldHostKeys(frame, host, env.id, pendingHost.keys);
                let retainFrame = false;
                try {
                  const result = await execute(true);
                  retainFrame = result.refreshed;
                  return result;
                } finally {
                  const wasActive = frame.active;
                  frame.active = false;
                  try {
                    await drainFrameClaims(frame, env.id);
                  } finally {
                    untrackHost();
                    if (retainFrame && wasActive) {
                      frame.active = true;
                    }
                  }
                }
              },
              scopedContext,
            );
          }
        }
        return { refreshed: false, value: await fn(current.state, scopedContext) };
      };
      const willReserveHost =
        hostFileMutationQueues !== undefined &&
        unheldHostEntries(frame, hostFileMutationQueues, env, plan.hostPaths).paths.length > 0;
      const outcome = await withEnvMutationLocks<QueueAttemptResult<TState, TResult>>(
        frame,
        env,
        plan.pathKeys,
        plan.needsCreateLock,
        (contended) =>
          execute(contended || (attempt > 0 && !willReserveHost), hostFileMutationQueues),
        scopedContext,
        (result) => result.refreshed,
      );
      if (!outcome.refreshed) {
        return outcome.value;
      }
      plan = outcome.nextPlan;
    }
    throw new Error(
      "File aliases changed repeatedly during lock acquisition. No changes were written.",
    );
  } finally {
    revokeFrame(frame);
    await drainFrameClaims(frame, env.id);
  }
}

/**
 * Serialize mutations within one `env.id` namespace by canonicalized path key.
 * Distinct `env.id` values never block each other, multi-path acquisition is sorted,
 * contended acquisitions re-resolve canonical keys to handle alias retargeting, and
 * aborting while waiting rejects immediately without wedging subsequent waiters.
 * The callback receives a scoped context to pass to nested operations in the same invocation.
 */
export async function withEnvMutationQueue<T>(
  env: EnvExecutionEnv,
  paths: readonly string[],
  fn: (context: EnvContext) => Promise<T>,
  context?: EnvContext,
): Promise<T> {
  return withEnvRefreshedLocks(
    env,
    async (scopedContext) => ({
      state: undefined,
      ...(await resolvePathKeys(env, paths, scopedContext, new Map<string, boolean>())),
    }),
    async (_state, scopedContext) => fn(scopedContext),
    context ?? createDefaultEnvContext(),
  );
}
