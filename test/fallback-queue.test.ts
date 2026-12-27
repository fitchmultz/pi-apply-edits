import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test as nodeTest } from "node:test";
import { setImmediate } from "node:timers/promises";

const failure = new Error("first reservation cancelled");
let writer: PromiseWithResolvers<void>;
let drained: PromiseWithResolvers<void>;

// The single-key host fails the first reservation while an earlier writer holds the second.
export async function withFileMutationQueue<T>(path: string, hold: () => Promise<T>): Promise<T> {
  if (path === "a-before") {
    throw failure;
  }
  if (path === "a-after") {
    return Promise.race([hold(), Promise.reject(failure)]);
  }
  await writer.promise;
  try {
    return await hold();
  } finally {
    drained.resolve();
  }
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

for (const when of ["before", "after"]) {
  nodeTest(`late fallback key cannot start a write if the first fails ${when} hold`, async (t) => {
    const { withMutationLocks } = await loadFallbackQueue();
    writer = Promise.withResolvers();
    drained = Promise.withResolvers();
    const operation = t.mock.fn(() => Promise.resolve());
    const targets = [`a-${when}`, "b"].map((path, index) => ({
      inputPath: path,
      targetKey: path,
      queueKeys: [path],
      needsCreateLock: false,
      index,
    }));
    await assert.rejects(
      withMutationLocks(targets, operation, () => Promise.resolve([])),
      failure,
    );
    // Give Node a turn to report any unhandled rejection before the delayed hold subscribes.
    await setImmediate();
    writer.resolve();
    await drained.promise;
    assert.equal(operation.mock.callCount(), 0);
  });
}
