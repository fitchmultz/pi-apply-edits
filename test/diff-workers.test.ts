import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { computeDiff } from "../src/editing/diff.ts";
import { BatchDiffs } from "../src/editing/diff-runner.ts";
import { withTimeout } from "./editing-support.ts";
import { observeWorkers } from "./batch-test-support.ts";

const oldText = "same\n".repeat(1000);
const newText = oldText + "new\n";
const input = { path: "a", oldText, newText };
const bytes = oldText.length + newText.length;

nodeTest("BatchDiffs dispatches to the idle worker when the other worker is busy", async (t) => {
  const spawned = observeWorkers(t);
  const batch = new BatchDiffs();
  let firstSettled = false;
  try {
    // Warm up both worker slots so next === 2 (even -> slot 0 under round-robin).
    await batch.patch({ path: "warmup-0", oldText, newText }, bytes);
    await batch.patch({ path: "warmup-1", oldText, newText }, bytes);
    const [worker0, worker1] = spawned;
    assert(worker0 !== undefined && worker1 !== undefined);

    let worker0Posts = 0;
    let worker1Posts = 0;
    const firstPosted: PromiseWithResolvers<void> = Promise.withResolvers();
    let heldArgs: Parameters<Worker["postMessage"]> | undefined;
    const originalPost0 = worker0.postMessage.bind(worker0);
    const originalPost1 = worker1.postMessage.bind(worker1);
    t.mock.method(worker0, "postMessage", (...args: Parameters<Worker["postMessage"]>) => {
      worker0Posts++;
      if (worker0Posts === 1) {
        heldArgs = args;
        firstPosted.resolve();
        return;
      }
      originalPost0(...args);
    });
    t.mock.method(worker1, "postMessage", (...args: Parameters<Worker["postMessage"]>) => {
      worker1Posts++;
      originalPost1(...args);
    });

    // Request 1 goes to worker 0 (next 2 -> 3) and stays pending while held.
    const first = batch.patch({ path: "first", oldText, newText }, bytes).then((value) => {
      firstSettled = true;
      return value;
    });
    await withTimeout(firstPosted.promise, "first request must dispatch to worker 0");
    // Request 2 goes to worker 1 (next 3 -> 4) and finishes so worker 1 is idle again.
    const second = await withTimeout(
      batch.patch({ path: "second", oldText, newText }, bytes),
      "second request must complete on worker 1",
    );
    assert.deepEqual(second, computeDiff({ path: "second", oldText, newText }));
    // next is now 4 (4 % 2 === 0): blind round-robin would stall behind busy worker 0.
    const third = await withTimeout(
      batch.patch({ path: "third", oldText, newText }, bytes),
      "third request must dispatch to idle worker 1",
    );
    assert.deepEqual(third, computeDiff({ path: "third", oldText, newText }));
    assert.equal(firstSettled, false);
    assert.equal(worker0Posts, 1);
    assert.equal(worker1Posts, 2);

    assert(heldArgs !== undefined);
    originalPost0(...heldArgs);
    assert.deepEqual(await first, computeDiff({ path: "first", oldText, newText }));
  } finally {
    await batch[Symbol.asyncDispose]();
  }
  assert.deepEqual(
    spawned.map((worker) => worker.threadId),
    [-1, -1],
  );
});

nodeTest(
  "worker slots remain occupied until the previous batch finishes terminating",
  async (t) => {
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    let peak = 0;
    const workers = observeWorkers(t, (worker, spawned) => {
      peak = Math.max(peak, spawned.filter((item) => item.threadId !== -1).length);
      const terminate = worker.terminate.bind(worker);
      t.mock.method(worker, "terminate", async () => {
        await release.promise;
        return terminate();
      });
    });
    const run = (batch: BatchDiffs) =>
      Promise.all(
        ["a", "b"].map((path) =>
          batch.patch({ path, oldText, newText }, oldText.length + newText.length),
        ),
      );
    const first = new BatchDiffs();
    const second = new BatchDiffs();
    try {
      const expected = await run(first);
      const closing = first[Symbol.asyncDispose]();
      const pending = run(second);
      release.resolve();
      await closing;
      const actual = await pending;
      await second[Symbol.asyncDispose]();
      assert.deepEqual(actual, expected);
      assert.equal(workers.length, 4);
      assert.equal(peak, 2);
      assert.deepEqual(
        workers.map((worker) => worker.threadId),
        [-1, -1, -1, -1],
      );
    } finally {
      release.resolve();
      await Promise.allSettled([first[Symbol.asyncDispose](), second[Symbol.asyncDispose]()]);
    }
  },
);

nodeTest(
  "disposing a diff batch twice is idempotent across active windows and later workers",
  async (t) => {
    const spawned = observeWorkers(t);
    const first = new BatchDiffs();
    const second = new BatchDiffs();
    const third = new BatchDiffs();
    const fourth = new BatchDiffs();
    try {
      await first.patch(input, bytes);
      await second.patch(input, bytes);
      assert.equal(spawned.length, 2);
      await Promise.all([first[Symbol.asyncDispose](), first[Symbol.asyncDispose]()]);
      await second.patch(input, bytes);
      assert.equal(spawned.length, 2);
      await second[Symbol.asyncDispose]();
      assert.deepEqual(
        spawned.map((worker) => worker.threadId),
        [-1, -1],
      );
      await third.patch(input, bytes);
      const thirdWorker = spawned[2];
      assert(thirdWorker !== undefined);
      await Promise.all([third[Symbol.asyncDispose](), third[Symbol.asyncDispose]()]);
      assert.equal(thirdWorker.threadId, -1);
      await fourth.patch(input, bytes);
      assert.equal(spawned.length, 4);
      await fourth[Symbol.asyncDispose]();
      assert.deepEqual(
        spawned.map((worker) => worker.threadId),
        [-1, -1, -1, -1],
      );
    } finally {
      await Promise.allSettled([
        first[Symbol.asyncDispose](),
        second[Symbol.asyncDispose](),
        third[Symbol.asyncDispose](),
        fourth[Symbol.asyncDispose](),
      ]);
    }
  },
);

nodeTest(
  "stopped and crashed diff workers are evicted and replaced on their next slot",
  async (t) => {
    const spawned = observeWorkers(t);
    const batch = new BatchDiffs();
    try {
      const expected = await batch.patch(input, bytes);
      await batch.patch(input, bytes);
      assert.equal(spawned.length, 2);
      const [terminated, crashed] = spawned;
      assert(terminated && crashed);
      const exited: PromiseWithResolvers<void> = Promise.withResolvers();
      terminated.once("exit", () => exited.resolve());
      await terminated.terminate();
      await exited.promise;
      const crashedExit: PromiseWithResolvers<void> = Promise.withResolvers();
      crashed.once("exit", () => crashedExit.resolve());
      crashed.postMessage(null, []);
      await crashedExit.promise;
      const afterExit = await batch.patch(input, bytes);
      assert.deepEqual(afterExit, expected);
      assert.equal(spawned.length, 3);
      const afterCrash = await batch.patch(input, bytes);
      assert.deepEqual(afterCrash, expected);
      assert.equal(spawned.length, 4);
      const [replacement, crashReplacement] = spawned.slice(2);
      assert(replacement && crashReplacement);
      assert.notEqual(replacement.threadId, -1);
      assert.notEqual(crashReplacement.threadId, -1);
      await batch[Symbol.asyncDispose]();
      assert.deepEqual(
        spawned.map((worker) => worker.threadId),
        [-1, -1, -1, -1],
      );
    } finally {
      await Promise.allSettled([batch[Symbol.asyncDispose]()]);
    }
  },
);

nodeTest(
  "a worker messageerror settles pending diffs, serializes replacement, and delays disposal until exit",
  async (t) => {
    let peak = 0;
    const spawned = observeWorkers(t, (_worker, workers) => {
      peak = Math.max(peak, workers.filter((item) => item.threadId !== -1).length);
    });
    const batch = new BatchDiffs();
    const allowTargetExit: PromiseWithResolvers<void> = Promise.withResolvers();
    const allowReplacementExit: PromiseWithResolvers<void> = Promise.withResolvers();
    const allowRetiringExit: PromiseWithResolvers<void> = Promise.withResolvers();
    let targetExited = false;
    let retiringExited = false;
    let replacementTerminateCalls = 0;
    let retiringTerminateCalls = 0;
    try {
      const expected = await batch.patch(input, bytes);
      await batch.patch(input, bytes);

      const target = spawned[0];
      assert(target !== undefined);
      const sent: PromiseWithResolvers<void> = Promise.withResolvers();
      t.mock.method(target, "postMessage", () => {
        sent.resolve();
      });
      let targetTerminateCalls = 0;
      const originalTargetTerminate = target.terminate.bind(target);
      t.mock.method(target, "terminate", async () => {
        targetTerminateCalls++;
        await allowTargetExit.promise;
        return originalTargetTerminate();
      });
      target.once("exit", () => {
        targetExited = true;
      });
      const pending = batch.patch(input, bytes);
      await withTimeout(sent.promise, "diff must dispatch before the IPC error");
      target.emit("messageerror", new Error("injected deserialization failure"));
      assert.equal(targetTerminateCalls, 1);
      const settled = await withTimeout(pending, "messageerror must settle the pending diff");
      assert.deepEqual(settled, expected);
      const healthy = await withTimeout(batch.patch(input, bytes), "healthy slot must progress");
      assert.deepEqual(healthy, expected);
      const replacement = batch.patch(input, bytes);
      await yieldImmediate();
      const concurrent = Array.from({ length: 4 }, () => batch.patch(input, bytes));
      const completed = await withTimeout(
        Promise.all(concurrent),
        "additional requests must use the healthy slot while replacement waits",
      );
      assert.deepEqual(
        completed,
        Array.from({ length: concurrent.length }, () => expected),
      );
      assert.equal(spawned.length, 2);
      assert.equal(peak, 2);
      assert.equal(targetExited, false);
      allowTargetExit.resolve();
      const replacementResult = await withTimeout(
        replacement,
        "failed slot must spawn a replacement after termination",
      );
      assert.deepEqual(replacementResult, expected);

      assert.equal(spawned.length, 3);
      const replacementWorker = spawned[2];
      assert(replacementWorker !== undefined);
      assert.notEqual(replacementWorker.threadId, -1);
      assert.equal(peak, 2);
      const healthyWorker = spawned[1];
      assert(healthyWorker !== undefined);
      const originalHealthyTerminate = healthyWorker.terminate.bind(healthyWorker);
      t.mock.method(healthyWorker, "terminate", async () => {
        retiringTerminateCalls++;
        await allowRetiringExit.promise;
        return originalHealthyTerminate();
      });
      healthyWorker.once("exit", () => {
        retiringExited = true;
      });
      healthyWorker.emit("messageerror", new Error("injected deserialization failure"));
      assert.equal(retiringTerminateCalls, 1);
      assert.notEqual(healthyWorker.threadId, -1);
      const replacementExit: PromiseWithResolvers<void> = Promise.withResolvers();
      replacementWorker.once("exit", () => replacementExit.resolve());
      const originalReplacementTerminate = replacementWorker.terminate.bind(replacementWorker);
      t.mock.method(replacementWorker, "terminate", async () => {
        replacementTerminateCalls++;
        await allowReplacementExit.promise;
        return originalReplacementTerminate();
      });
      const disposing = batch[Symbol.asyncDispose]();
      allowReplacementExit.resolve();
      await withTimeout(replacementExit.promise, "active worker must exit during disposal");
      assert.equal(replacementWorker.threadId, -1);
      assert.equal(retiringExited, false);
      const outcome = await Promise.race([
        disposing.then(() => "disposed"),
        yieldImmediate("pending"),
      ]);
      assert.equal(outcome, "pending");
      assert.equal(peak, 2);
      allowRetiringExit.resolve();
      await withTimeout(disposing, "asyncDispose must wait for every worker to exit");
      assert.equal(retiringTerminateCalls, 1);
      assert.equal(replacementTerminateCalls, 1);
      assert.equal(retiringExited, true);
      assert.deepEqual(
        spawned.map((worker) => worker.threadId),
        [-1, -1, -1],
      );
      assert.equal(peak, 2);
    } finally {
      allowTargetExit.resolve();
      allowReplacementExit.resolve();
      allowRetiringExit.resolve();
      await Promise.allSettled([batch[Symbol.asyncDispose]()]);
    }
  },
);

nodeTest("concurrent patch and disposal across shutdown never spawn or leak workers", async (t) => {
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let peak = 0;
  const spawned = observeWorkers(t, (worker, workers) => {
    peak = Math.max(peak, workers.filter((item) => item.threadId !== -1).length);
    const terminate = worker.terminate.bind(worker);
    t.mock.method(worker, "terminate", async () => {
      await release.promise;
      return terminate();
    });
  });
  const first = new BatchDiffs();
  const second = new BatchDiffs();
  const third = new BatchDiffs();
  try {
    const expected = await first.patch(input, bytes);
    await first.patch(input, bytes);
    assert.equal(spawned.length, 2);
    const closingFirst = first[Symbol.asyncDispose]();
    const patchingSecond = second.patch(input, bytes);
    const closingSecond = second[Symbol.asyncDispose]();
    release.resolve();
    const [patched] = await Promise.all([patchingSecond, closingFirst, closingSecond]);
    assert.deepEqual(patched, expected);
    assert.equal(spawned.length, 2);
    assert.equal(peak, 2);
    assert.deepEqual(
      spawned.map((worker) => worker.threadId),
      [-1, -1],
    );
    const after = await third.patch(input, bytes);
    assert.deepEqual(after, expected);
    assert.equal(spawned.length, 3);
    await withTimeout(third[Symbol.asyncDispose](), "disposal must release the replacement");
    assert.deepEqual(
      spawned.map((worker) => worker.threadId),
      [-1, -1, -1],
    );
    assert.equal(peak, 2);
  } finally {
    release.resolve();
    await Promise.allSettled([
      first[Symbol.asyncDispose](),
      second[Symbol.asyncDispose](),
      third[Symbol.asyncDispose](),
    ]);
  }
});

nodeTest("reusing a disposed batch instance cannot revive an older queued patch", async (t) => {
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let peak = 0;
  const spawned = observeWorkers(t, (worker, workers) => {
    peak = Math.max(peak, workers.filter((item) => item.threadId !== -1).length);
    const terminate = worker.terminate.bind(worker);
    t.mock.method(worker, "terminate", async () => {
      await release.promise;
      return terminate();
    });
  });
  const blocker = new BatchDiffs();
  const batch = new BatchDiffs();
  try {
    const expected = await blocker.patch(input, bytes);
    await blocker.patch(input, bytes);
    assert.equal(spawned.length, 2);
    const blockingClose = blocker[Symbol.asyncDispose]();
    const oldPatch = batch.patch(input, bytes);
    const firstClose = batch[Symbol.asyncDispose]();
    const freshPatch = batch.patch(input, bytes);
    release.resolve();
    const [oldResult, freshResult] = await Promise.all([
      oldPatch,
      freshPatch,
      blockingClose,
      firstClose,
    ]);
    assert.deepEqual(oldResult, expected);
    assert.deepEqual(freshResult, expected);
    assert.equal(spawned.length, 3);
    assert.equal(peak, 2);
    await withTimeout(batch[Symbol.asyncDispose](), "disposal must release the reusable worker");
    assert.deepEqual(
      spawned.map((worker) => worker.threadId),
      [-1, -1, -1],
    );
    assert.equal(peak, 2);
  } finally {
    release.resolve();
    await Promise.allSettled([blocker[Symbol.asyncDispose](), batch[Symbol.asyncDispose]()]);
  }
});
