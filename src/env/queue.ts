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

type LockKey = string | symbol;

interface ScopeState {
  readonly pending: Map<LockKey, Promise<void>>;
}

const scopes = new Map<string, ScopeState>();
// Durable passes one invocation context through wrappers. Track held keys per context+env
// so reentrant calls skip only keys already held by this invocation without dropping locks on others.
const activeContexts = new WeakMap<EnvContext, Map<string, Set<LockKey>>>();

function getHeldKeys(context: EnvContext | undefined, envId: string): Set<LockKey> | undefined {
  return context === undefined ? undefined : activeContexts.get(context)?.get(envId);
}

function addHeldKeys(
  context: EnvContext | undefined,
  envId: string,
  keys: readonly LockKey[],
): () => void {
  if (context === undefined || keys.length === 0) {
    return () => {
      // No context tracking needed when no context or no newly acquired keys exist.
    };
  }
  let byEnv = activeContexts.get(context);
  if (byEnv === undefined) {
    byEnv = new Map();
    activeContexts.set(context, byEnv);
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
      activeContexts.delete(context);
    }
  };
}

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

function releaseKeys(
  envId: string,
  scope: ScopeState,
  keys: readonly LockKey[],
  tail: Promise<void>,
  release: () => void,
): void {
  release();
  for (const key of keys) {
    if (scope.pending.get(key) === tail) {
      scope.pending.delete(key);
    }
  }
  if (scope.pending.size === 0 && scopes.get(envId) === scope) {
    scopes.delete(envId);
  }
}

async function withEnvMutationLocks<T>(
  env: EnvExecutionEnv,
  pathKeys: readonly string[],
  needsCreateLock: boolean,
  fn: (contended: boolean) => Promise<T>,
  context?: EnvContext,
): Promise<T> {
  const signal = context?.abortSignal;
  throwIfEnvAborted(signal);
  const held = getHeldKeys(context, env.id);
  const keys = orderLockKeys(pathKeys, needsCreateLock).filter((key) => held?.has(key) !== true);
  if (keys.length === 0) {
    return fn(false);
  }
  const scope = getScope(env.id);
  const previous = keys.flatMap((key) => {
    const existing = scope.pending.get(key);
    return existing === undefined ? [] : [existing];
  });
  const contended = previous.length > 0;
  // A queued batch may already be waiting for one of this context's held keys.
  if (contended && held !== undefined && held.size > 0) {
    throw new Error(
      "Cannot acquire a contended file lock while holding another lock in the same context. Reserve all paths together upfront.",
    );
  }
  const gate = Promise.all(previous).then(() => undefined);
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
  for (const key of keys) {
    scope.pending.set(key, tail);
  }
  const cleanup = (): void => {
    releaseKeys(env.id, scope, keys, tail, release);
  };
  try {
    await waitForGateOrAbort(gate, signal);
  } catch (error) {
    // Keep this waiter's slot occupied until prior writers finish so later waiters cannot bypass them.
    void gate.then(cleanup, cleanup);
    throw error;
  }
  const untrackHeld = addHeldKeys(context, env.id, keys);
  try {
    throwIfEnvAborted(signal);
    return await fn(contended);
  } finally {
    untrackHeld();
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
): Promise<{ readonly pathKeys: string[]; readonly needsCreateLock: boolean }> {
  const cache = new Map<string, boolean>();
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
  resolve: () => Promise<EnvLockPlan<TState>>,
  fn: (state: TState) => Promise<TResult>,
  context?: EnvContext,
  hostFileMutationQueues?: HostFileMutationQueues<TEnv>,
): Promise<TResult> {
  const ctx = context ?? createDefaultEnvContext();
  throwIfEnvAborted(ctx.abortSignal);
  let plan = await resolve();
  for (let attempt = 0; attempt <= MAX_LOCK_REFRESHES; attempt++) {
    const execute = async (
      refresh: boolean,
      host?: HostFileMutationQueues<TEnv>,
    ): Promise<QueueAttemptResult<TState, TResult>> => {
      throwIfEnvAborted(ctx.abortSignal);
      const current = refresh ? await resolve() : plan;
      throwIfEnvAborted(ctx.abortSignal);
      if (refresh && !locksCover(plan, current)) {
        return { refreshed: true, nextPlan: current };
      }
      const { hostPaths } = current;
      if (host !== undefined && hostPaths !== undefined && hostPaths.length > 0) {
        // Host queues do not report contention, so always refresh after admission.
        return host(env, hostPaths, () => execute(true), ctx);
      }
      return { refreshed: false, value: await fn(current.state) };
    };
    const outcome = await withEnvMutationLocks<QueueAttemptResult<TState, TResult>>(
      env,
      plan.pathKeys,
      plan.needsCreateLock,
      (contended) => execute(contended, hostFileMutationQueues),
      ctx,
    );
    if (!outcome.refreshed) {
      return outcome.value;
    }
    plan = outcome.nextPlan;
  }
  throw new Error(
    "File aliases changed repeatedly during lock acquisition. No changes were written.",
  );
}

/**
 * Serialize mutations within one `env.id` namespace by canonicalized path key.
 * Distinct `env.id` values never block each other, multi-path acquisition is sorted,
 * contended acquisitions re-resolve canonical keys to handle alias retargeting, and
 * aborting while waiting rejects immediately without wedging subsequent waiters.
 */
export async function withEnvMutationQueue<T>(
  env: EnvExecutionEnv,
  paths: readonly string[],
  fn: () => Promise<T>,
  context?: EnvContext,
): Promise<T> {
  const ctx = context ?? createDefaultEnvContext();
  return withEnvRefreshedLocks(
    env,
    async () => ({
      state: undefined,
      ...(await resolvePathKeys(env, paths, ctx)),
    }),
    async () => fn(),
    ctx,
  );
}
