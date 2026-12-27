import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test as nodeTest } from "node:test";
import { setImmediate } from "node:timers/promises";

const failure = new Error("first reservation cancelled");
const registrationFailure = new Error("second registration failed");
let writer: PromiseWithResolvers<void>;
let drained: PromiseWithResolvers<void>;

// A distinct host Promise constructor makes await adopt the reservation via an extra job.
class HostPromise<T> extends Promise<T> {}

export function withFileMutationQueue<T>(path: string, hold: () => Promise<T>): Promise<T> {
  if (path === "a-held") {
    return hold().finally(drained.resolve);
  }
  if (path === "b-throw") {
    throw registrationFailure;
  }
  if (path === "a-before") {
    return Promise.reject(failure);
  }
  if (path === "a-cleanup") {
    return hold().then(() => {
      throw failure;
    });
  }
  if (path === "b") {
    return writer.promise.then(hold).finally(drained.resolve);
  }
  const reservation = HostPromise.race([hold(), HostPromise.reject(failure)]);
  if (path === "a-race") {
    // Observe the actual host promise, before the caller can install its own handler.
    reservation.catch(() => writer.resolve());
  }
  return reservation;
}

async function loadFallbackQueue() {
  const queueModule = import.meta.resolve("../src/editing/queue.ts");
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@earendil-works/pi-coding-agent" && context.parentURL === queueModule) {
        return { shortCircuit: true, url: import.meta.url };
      }
      return next(specifier, context);
    },
  });
  try {
    return await import("../src/editing/queue.ts");
  } finally {
    hooks.deregister();
  }
}

async function reservePair(first: string, operation: () => Promise<void>, second = "b") {
  writer = Promise.withResolvers();
  drained = Promise.withResolvers();
  const { withMutationLocks } = await loadFallbackQueue();
  const targets = [first, second].map((path, index) => ({
    inputPath: path,
    targetKey: path,
    queueKeys: [path],
    needsCreateLock: false,
    index,
  }));
  return withMutationLocks(targets, operation, () => Promise.resolve([]));
}

nodeTest("a synchronous registration failure releases an earlier fallback hold", async (t) => {
  const operation = t.mock.fn(() => Promise.resolve());
  await assert.rejects(reservePair("a-held", operation, "b-throw"), registrationFailure);
  assert.equal(await Promise.race([drained.promise, setImmediate("still held")]), undefined);
  assert.equal(operation.mock.callCount(), 0);
});

for (const when of ["before", "after"]) {
  nodeTest(`late fallback key cannot start a write if the first fails ${when} hold`, async (t) => {
    const operation = t.mock.fn(() => Promise.resolve());
    await assert.rejects(reservePair(`a-${when}`, operation), failure);
    // Give Node a turn to report any unhandled rejection before the delayed hold subscribes.
    await setImmediate();
    writer.resolve();
    await drained.promise;
    assert.equal(operation.mock.callCount(), 0);
  });
}

nodeTest(
  "a rejection observer releasing the last writer cannot start a fallback write",
  async (t) => {
    const operation = t.mock.fn(() => Promise.resolve());
    await assert.rejects(reservePair("a-race", operation), failure);
    await drained.promise;
    assert.equal(operation.mock.callCount(), 0);
  },
);

nodeTest("a host cleanup failure reaches the caller even after the write completed", async (t) => {
  const operation = t.mock.fn(() => Promise.resolve());
  const run = reservePair("a-cleanup", operation);
  writer.resolve();
  await assert.rejects(run, failure);
  await drained.promise;
  assert.equal(operation.mock.callCount(), 1);
});
