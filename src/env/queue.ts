import { resolveCanonicalEnvPath, resolveEnvAbsolutePath } from "./paths.ts";
import {
  createAbortError,
  createDefaultEnvContext,
  throwIfEnvAborted,
  type EnvContext,
  type EnvExecutionEnv,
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
  active: boolean;
}

function lockFrameFrom(context: EnvContext): LockFrame | undefined {
  return context.value<LockFrame>(LOCK_FRAME_KEY);
}

function withLockFrame(context: EnvContext, frame: LockFrame): EnvContext {
  return new Proxy(context, {
    get(target, property): unknown {
      if (property === "abortSignal") {
        return target.abortSignal;
      }
      if (property === "telemetry") {
        return target.telemetry;
      }
      if (property === "toString") {
        return () => target.toString();
      }
      if (property === "value") {
        return (key: { readonly token: symbol }) =>
          key.token === LOCK_FRAME_KEY.token ? frame : target.value(key);
      }
      return undefined;
    },
  });
}

function createRootFrame(): LockFrame {
  return {
    parent: undefined,
    inherited: new Map(),
    owned: new Map(),
    claims: new Map(),
    heldClaims: new Map(),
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

function hasActiveInherited(frame: LockFrame, envId: string): boolean {
  const owners = frame.inherited.get(envId);
  if (owners === undefined) {
    return false;
  }
  for (const owner of owners.values()) {
    if (owner.active) {
      return true;
    }
  }
  return false;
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
    if (owner === undefined || !owner.active) {
      freshKeys.push(key);
      continue;
    }
    const targetFrame = nearestAncestorClaimFrame(frame, envId, key) ?? owner;
    let target = targetsByFrame.get(targetFrame);
    if (target === undefined) {
      target = { map: claimScopeFor(targetFrame, envId), keys: [] };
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

function assertAcquireAllowed(contended: boolean, frame: LockFrame, envId: string): void {
  if (!contended) {
    return;
  }
  const held = hasActiveInherited(frame, envId) || (frame.owned.get(envId)?.size ?? 0) > 0;
  if (held) {
    throw new Error(
      "Cannot acquire a contended file lock while holding another lock in the same context. Reserve all paths together upfront.",
    );
  }
}

async function withEnvMutationLocks<T>(
  frame: LockFrame,
  env: EnvExecutionEnv,
  pathKeys: readonly string[],
  needsCreateLock: boolean,
  fn: (contended: boolean) => Promise<T>,
  context?: EnvContext,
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
  const claimPrevious = claimTargets.flatMap((target) => pendingTails(target.map, target.keys));
  const freshContended = freshPrevious.length > 0;
  // A queued batch may already be waiting for one of this context's held keys.
  assertAcquireAllowed(freshContended, frame, env.id);
  const waited = freshContended || claimPrevious.length > 0;
  const previous = [...freshPrevious, ...claimPrevious];
  const gate =
    previous.length === 0 ? Promise.resolve() : Promise.all(previous).then(() => undefined);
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
  try {
    throwIfEnvAborted(signal);
    return await fn(waited);
  } finally {
    untrackOwned();
    untrackClaims();
    cleanup();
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

function locksCover(held: EnvLockPlan<unknown>, needed: EnvLockPlan<unknown>): boolean {
  if (!held.needsCreateLock && needed.needsCreateLock) {
    return false;
  }
  return (
    samePathSet(held.pathKeys, needed.pathKeys) &&
    samePathSet(held.hostPaths ?? [], needed.hostPaths ?? [])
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
    const target = await resolveCanonicalEnvPath(env, absolutePath, context, cache);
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
        if (refresh && !locksCover(plan, current)) {
          return { refreshed: true, nextPlan: current };
        }
        const { hostPaths } = current;
        if (host !== undefined && hostPaths !== undefined && hostPaths.length > 0) {
          // Host queues do not report contention, so always refresh after admission.
          return host(env, hostPaths, () => execute(true), scopedContext);
        }
        return { refreshed: false, value: await fn(current.state, scopedContext) };
      };
      const outcome = await withEnvMutationLocks<QueueAttemptResult<TState, TResult>>(
        frame,
        env,
        plan.pathKeys,
        plan.needsCreateLock,
        (contended) => execute(contended, hostFileMutationQueues),
        scopedContext,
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
  const cache = new Map<string, boolean>();
  return withEnvRefreshedLocks(
    env,
    async (scopedContext) => ({
      state: undefined,
      ...(await resolvePathKeys(env, paths, scopedContext, cache)),
    }),
    async (_state, scopedContext) => fn(scopedContext),
    context ?? createDefaultEnvContext(),
  );
}
