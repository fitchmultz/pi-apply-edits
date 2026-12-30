import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test as nodeTest } from "node:test";
import { setImmediate } from "node:timers/promises";
import { setDefaultMutationQueueAdapter, withMutationLocks } from "../src/editing/queue.ts";

const failure = new Error("first reservation cancelled");
const registrationFailure = new Error("second registration failed");
let writer: PromiseWithResolvers<void>;
let drained: PromiseWithResolvers<void>;

// A distinct host Promise constructor makes await adopt the reservation via an extra job.
class HostPromise<T> extends Promise<T> {}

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

setDefaultMutationQueueAdapter({ withFileMutationQueue });

nodeTest("a batch without queue paths runs immediately on a single-key host", async () => {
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
    t.after(() => setDefaultMutationQueueAdapter({ withFileMutationQueue }));
    const targets = [
      { inputPath: "a", targetKey: "a", queueKeys: ["a"], needsCreateLock: false, index: 0 },
    ];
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

async function reservePair(first: string, operation: () => Promise<void>, second = "b") {
  writer = Promise.withResolvers();
  drained = Promise.withResolvers();
  const targets = [first, second].map((path, index) => ({
    inputPath: path,
    targetKey: path,
    queueKeys: [path],
    needsCreateLock: false,
    index,
  }));
  return withMutationLocks(targets, operation, () => Promise.resolve([first, second]));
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

nodeTest(
  "post-host-lock refresh releases stale locks on retargeting and refuses false -> true create transitions",
  async (t) => {
    const acquired: string[] = [];
    const active = new Set<string>();
    const adapter = {
      async withFileMutationQueue<T>(path: string, fn: () => Promise<T>): Promise<T> {
        acquired.push(path);
        active.add(path);
        try {
          return await fn();
        } finally {
          active.delete(path);
        }
      },
    };
    setDefaultMutationQueueAdapter(adapter);
    t.after(() => setDefaultMutationQueueAdapter({ withFileMutationQueue }));

    // 1. Retargeting after host lock admission releases old host key and re-acquires new one.
    let refreshCount = 0;
    const initialTargets = [
      { inputPath: "alias", targetKey: "a", queueKeys: ["a"], needsCreateLock: false, index: 0 },
    ];
    const movedTargets = [
      { inputPath: "alias", targetKey: "b", queueKeys: ["b"], needsCreateLock: false, index: 0 },
    ];
    let heldDuringOperation: string[] = [];
    const retargetResult = await withMutationLocks(
      initialTargets,
      async () => {
        heldDuringOperation = [...active];
        return "retargeted";
      },
      async () => {
        refreshCount++;
        return { targets: movedTargets, queueKeys: ["b"] };
      },
    );
    assert.equal(retargetResult, "retargeted");
    assert.equal(refreshCount, 2);
    assert.deepEqual(acquired, ["a", "b"]);
    assert.deepEqual(heldDuringOperation, ["b"]);
    assert.deepEqual([...active], []);

    // 2. needsCreateLock false -> true forces lock release and retry holding createMutationKey.
    acquired.length = 0;
    let createRefreshCount = 0;
    const enteredCreateOp: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseCreateOp: PromiseWithResolvers<void> = Promise.withResolvers();
    const targetNoCreate = [
      { inputPath: "x", targetKey: "x", queueKeys: ["x"], needsCreateLock: false, index: 0 },
    ];
    const targetWithCreate = [
      { inputPath: "x", targetKey: "x", queueKeys: ["x"], needsCreateLock: true, index: 0 },
    ];
    const controller = new AbortController();
    const createRun = withMutationLocks(
      targetNoCreate,
      async () => {
        enteredCreateOp.resolve();
        // Listener must be disposed before operation() starts.
        assert.equal(getEventListeners(controller.signal, "abort").length, 0);
        await releaseCreateOp.promise;
        return "created";
      },
      async () => {
        createRefreshCount++;
        return targetWithCreate;
      },
      controller.signal,
    );
    await enteredCreateOp.promise;
    assert.equal(createRefreshCount, 2);
    assert.deepEqual(acquired, ["x", "x"]);

    // Another create on a completely different key must wait on createMutationKey.
    let siblingStarted = false;
    const siblingTargets = [
      { inputPath: "y", targetKey: "y", queueKeys: ["y"], needsCreateLock: true, index: 0 },
    ];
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

    // 3. Repeated changes beyond MAX_LOCK_REFRESHES (2) abort without running operation().
    let churnStep = 0;
    const churnOp = t.mock.fn(() => Promise.resolve("never"));
    await assert.rejects(
      withMutationLocks(
        [{ inputPath: "c", targetKey: "c0", queueKeys: ["c0"], needsCreateLock: false, index: 0 }],
        churnOp,
        async () => {
          churnStep++;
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
  },
);

nodeTest(
  "a host failure after operation starts waits for operation to finish before releasing local locks",
  async (t) => {
    const dropFirst: PromiseWithResolvers<never> = Promise.withResolvers();
    const op1Started: PromiseWithResolvers<void> = Promise.withResolvers();
    const finishOp1: PromiseWithResolvers<void> = Promise.withResolvers();
    let op2Started = false;
    let firstSettled = false;
    let k1Calls = 0;
    setDefaultMutationQueueAdapter({
      withFileMutationQueue<T>(path: string, hold: () => Promise<T>): Promise<T> {
        if (path === "k1" && k1Calls++ === 0) {
          return Promise.race([hold(), dropFirst.promise]);
        }
        return hold();
      },
    });
    t.after(() => setDefaultMutationQueueAdapter({ withFileMutationQueue }));

    const targets = ["k1", "k2"].map((path, index) => ({
      inputPath: path,
      targetKey: path,
      queueKeys: [path],
      needsCreateLock: false,
      index,
    }));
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
