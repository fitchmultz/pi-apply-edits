import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  setDefaultMutationQueueAdapter,
  withMutationLocks,
  type QueueTarget,
} from "../src/editing/queue.ts";
import { useQueueAdapter } from "./queue-support.ts";

const failure = new Error("first reservation cancelled");
const registrationFailure = new Error("second registration failed");

// A distinct host Promise constructor makes await adopt the reservation via an extra job.
class HostPromise<T> extends Promise<T> {}

function queueTarget(path: string, index = 0, needsCreateLock = false): QueueTarget {
  return { inputPath: path, targetKey: path, queueKeys: [path], needsCreateLock, index };
}

function createFallbackHost(t: TestContext) {
  const writer: PromiseWithResolvers<void> = Promise.withResolvers();
  const drained: PromiseWithResolvers<void> = Promise.withResolvers();

  function withFileMutationQueue<T>(path: string, hold: () => Promise<T>): Promise<T> {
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

  useQueueAdapter(t, { withFileMutationQueue });
  return {
    writer,
    drained,
    reservePair(first: string, operation: () => Promise<void>, second = "b") {
      return withMutationLocks([queueTarget(first, 0), queueTarget(second, 1)], operation, () =>
        Promise.resolve([first, second]),
      );
    },
  };
}

function createTrackingHost(t: TestContext) {
  const acquired: string[] = [];
  const active = new Set<string>();
  useQueueAdapter(t, {
    async withFileMutationQueue<T>(path: string, fn: () => Promise<T>): Promise<T> {
      acquired.push(path);
      active.add(path);
      try {
        return await fn();
      } finally {
        active.delete(path);
      }
    },
  });
  return { acquired, active };
}

nodeTest("a batch without queue paths runs immediately on a single-key host", async (t) => {
  createFallbackHost(t);
  const result = await withMutationLocks(
    [],
    () => Promise.resolve("ran"),
    () => assert.fail(),
  );
  assert.equal(result, "ran");
});

nodeTest(
  "an aborted waiter exits immediately without letting the next mutation pass its predecessor",
  async (t) => {
    setDefaultMutationQueueAdapter(undefined);
    t.after(() => setDefaultMutationQueueAdapter(undefined));
    const targets = [queueTarget("a")];
    const refresh = t.mock.fn(() => Promise.resolve(["a"]));
    const entered: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const cancelled = t.mock.fn(() => Promise.resolve());
    const preAborted = withMutationLocks(targets, cancelled, refresh, AbortSignal.abort());
    const first = withMutationLocks(
      targets,
      () => {
        entered.resolve();
        return release.promise;
      },
      refresh,
    );
    await assert.rejects(preAborted, /Operation aborted/);
    await entered.promise;
    const controller = new AbortController();
    const middle = withMutationLocks(targets, cancelled, refresh, controller.signal);
    const last = withMutationLocks(targets, () => Promise.resolve("last"), refresh);
    try {
      controller.abort();
      await assert.rejects(middle, /Operation aborted/);
      await setImmediate();
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      assert.equal(refresh.mock.callCount(), 0);
    } finally {
      release.resolve();
    }
    await first;
    assert.equal(await last, "last");
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(cancelled.mock.callCount(), 0);
  },
);

nodeTest("a synchronous registration failure releases an earlier fallback hold", async (t) => {
  const host = createFallbackHost(t);
  const operation = t.mock.fn(() => Promise.resolve());
  await assert.rejects(host.reservePair("a-held", operation, "b-throw"), registrationFailure);
  assert.equal(await Promise.race([host.drained.promise, setImmediate("still held")]), undefined);
  assert.equal(operation.mock.callCount(), 0);
});

for (const when of ["before", "after"] as const) {
  nodeTest(`late fallback key cannot start a write if the first fails ${when} hold`, async (t) => {
    const host = createFallbackHost(t);
    const operation = t.mock.fn(() => Promise.resolve());
    await assert.rejects(host.reservePair(`a-${when}`, operation), failure);
    // Give Node a turn to report any unhandled rejection before the delayed hold subscribes.
    await setImmediate();
    host.writer.resolve();
    await host.drained.promise;
    assert.equal(operation.mock.callCount(), 0);
  });
}

nodeTest(
  "a rejection observer releasing the last writer cannot start a fallback write",
  async (t) => {
    const host = createFallbackHost(t);
    const operation = t.mock.fn(() => Promise.resolve());
    await assert.rejects(host.reservePair("a-race", operation), failure);
    await host.drained.promise;
    assert.equal(operation.mock.callCount(), 0);
  },
);

nodeTest("a host cleanup failure reaches the caller even after the write completed", async (t) => {
  const host = createFallbackHost(t);
  const operation = t.mock.fn(() => Promise.resolve());
  const run = host.reservePair("a-cleanup", operation);
  host.writer.resolve();
  await assert.rejects(run, failure);
  await host.drained.promise;
  assert.equal(operation.mock.callCount(), 1);
});

nodeTest("post-host-lock refresh releases stale host keys when a target retargets", async (t) => {
  const { acquired, active } = createTrackingHost(t);
  let refreshCount = 0;
  let heldDuringOperation: string[] = [];
  const movedTargets = [
    { inputPath: "alias", targetKey: "b", queueKeys: ["b"], needsCreateLock: false, index: 0 },
  ];
  const result = await withMutationLocks(
    [{ inputPath: "alias", targetKey: "a", queueKeys: ["a"], needsCreateLock: false, index: 0 }],
    async () => {
      heldDuringOperation = [...active];
      return "retargeted";
    },
    async () => {
      refreshCount += 1;
      return { targets: movedTargets, queueKeys: ["b"] };
    },
  );
  assert.equal(result, "retargeted");
  assert.equal(refreshCount, 2);
  assert.deepEqual(acquired, ["a", "b"]);
  assert.deepEqual(heldDuringOperation, ["b"]);
  assert.deepEqual([...active], []);
});

nodeTest(
  "post-host-lock false -> true create transition reacquires with createMutationKey and disposes abort listener before running",
  async (t) => {
    const { acquired } = createTrackingHost(t);
    let refreshCount = 0;
    const enteredCreateOp: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseCreateOp: PromiseWithResolvers<void> = Promise.withResolvers();
    const controller = new AbortController();
    const createRun = withMutationLocks(
      [queueTarget("x", 0, false)],
      async () => {
        enteredCreateOp.resolve();
        // Listener must be disposed before operation() starts.
        assert.equal(getEventListeners(controller.signal, "abort").length, 0);
        await releaseCreateOp.promise;
        return "created";
      },
      async () => {
        refreshCount += 1;
        return [queueTarget("x", 0, true)];
      },
      controller.signal,
    );
    await enteredCreateOp.promise;
    assert.equal(refreshCount, 2);
    assert.deepEqual(acquired, ["x", "x"]);

    // Another create on a different key must wait on createMutationKey.
    let siblingStarted = false;
    const siblingTargets = [queueTarget("y", 0, true)];
    const siblingRun = withMutationLocks(
      siblingTargets,
      async () => {
        siblingStarted = true;
        return "sibling";
      },
      async () => siblingTargets,
    );
    await setImmediate();
    assert.equal(siblingStarted, false);
    releaseCreateOp.resolve();
    assert.equal(await createRun, "created");
    assert.equal(await siblingRun, "sibling");
    assert.equal(siblingStarted, true);
  },
);

nodeTest("repeated lock refreshes past MAX_LOCK_REFRESHES abort without writing", async (t) => {
  createTrackingHost(t);
  let churnStep = 0;
  const churnOp = t.mock.fn(() => Promise.resolve("never"));
  await assert.rejects(
    withMutationLocks(
      [{ inputPath: "c", targetKey: "c0", queueKeys: ["c0"], needsCreateLock: false, index: 0 }],
      churnOp,
      async () => {
        churnStep += 1;
        const key = `c${churnStep}`;
        return [
          { inputPath: "c", targetKey: key, queueKeys: [key], needsCreateLock: false, index: 0 },
        ];
      },
    ),
    /File aliases changed repeatedly during lock acquisition/,
  );
  assert.equal(churnStep, 3);
  assert.equal(churnOp.mock.callCount(), 0);
});

nodeTest(
  "a host failure after operation starts waits for operation to finish before releasing local locks",
  async (t) => {
    const dropFirst: PromiseWithResolvers<never> = Promise.withResolvers();
    const op1Started: PromiseWithResolvers<void> = Promise.withResolvers();
    const finishOp1: PromiseWithResolvers<void> = Promise.withResolvers();
    let op2Started = false;
    let firstSettled = false;
    let k1Calls = 0;
    useQueueAdapter(t, {
      withFileMutationQueue<T>(path: string, hold: () => Promise<T>): Promise<T> {
        if (path === "k1" && k1Calls++ === 0) {
          return Promise.race([hold(), dropFirst.promise]);
        }
        return hold();
      },
    });

    const targets = [queueTarget("k1", 0), queueTarget("k2", 1)];
    const first = withMutationLocks(
      targets,
      async () => {
        op1Started.resolve();
        await finishOp1.promise;
        return "first";
      },
      async () => ["k1", "k2"],
    ).finally(() => {
      firstSettled = true;
    });
    await op1Started.promise;

    const second = withMutationLocks(
      targets,
      async () => {
        op2Started = true;
        return "second";
      },
      async () => ["k1", "k2"],
    );

    const dropError = new Error("host dropped lock mid-operation");
    dropFirst.reject(dropError);
    await setImmediate();
    await setImmediate();
    assert.equal(firstSettled, false);
    assert.equal(op2Started, false);

    finishOp1.resolve();
    await assert.rejects(first, dropError);
    assert.equal(await second, "second");
    assert.equal(op2Started, true);
  },
);
