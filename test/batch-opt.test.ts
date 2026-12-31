import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import nodeFs from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test as nodeTest, type MockTracker, type TestContext } from "node:test";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import type { Worker } from "node:worker_threads";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import { writeFiles } from "../src/apply-edits.ts";
import { computeDiff } from "../src/editing/diff.ts";
import { BatchDiffs } from "../src/editing/diff-runner.ts";
import { withRacingEditing } from "./racing.ts";

const execFile = promisify(execFileCallback);
const originalOpen = nodeFs.promises.open;
const originalRename = nodeFs.promises.rename;

async function withTimeout<T>(promise: Promise<T>, message: string, ms = 10000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function fixture(t: TestContext, count: number, parentCount = 1) {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "pi-edit-batch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const parents = Array.from({ length: parentCount }, (_, index) => join(cwd, `dir-${index}`));
  await Promise.all(parents.map((parent) => mkdir(parent)));
  const files = Array.from({ length: count }, (_, index) => ({
    path: join(cwd, `dir-${index % parentCount}`, `file-${index}`),
    content: `after ${index}\n`,
    mode: "replace" as const,
  }));
  const paths = files.map((file) => file.path);
  await Promise.all(paths.map((path, index) => writeFile(path, `before ${index}\n`)));
  return { cwd, files, paths, parents };
}

nodeTest(
  "computeDiff and worker diffs emit old/new headers when newPath is provided",
  async (t) => {
    const movedSync = computeDiff({
      path: "src/old.ts",
      newPath: "src/new.ts",
      oldText: "alpha\n",
      newText: "beta\n",
    });
    assert.equal(movedSync.diffTruncated, false);
    assert.equal(movedSync.addedLines, 1);
    assert.equal(movedSync.deletedLines, 1);
    assert(movedSync.diff.startsWith("--- src/old.ts\n+++ src/new.ts\n"));

    const samePathSync = computeDiff({
      path: "src/same.ts",
      oldText: "alpha\n",
      newText: "beta\n",
    });
    assert(samePathSync.diff.startsWith("--- src/same.ts\n+++ src/same.ts\n"));

    const spawned: Worker[] = [];
    const observe = (worker: Worker) => {
      spawned.push(worker);
    };
    process.on("worker", observe);
    t.after(async () => {
      process.off("worker", observe);
      await Promise.allSettled(spawned.map((worker) => worker.terminate()));
    });

    const oldText = "same\n".repeat(1000);
    const newText = `${oldText}moved\n`;
    const input = {
      path: "src/old-large.ts",
      newPath: "src/new-large.ts",
      oldText,
      newText,
    };
    const batch = new BatchDiffs();
    try {
      const workerResult = await batch.patch(input, oldText.length + newText.length);
      assert.equal(spawned.length, 1);
      assert(workerResult.diff.startsWith("--- src/old-large.ts\n+++ src/new-large.ts\n"));
      assert.deepEqual(workerResult, computeDiff(input));
    } finally {
      await batch[Symbol.asyncDispose]();
    }
    assert.deepEqual(
      spawned.map((worker) => worker.threadId),
      [-1],
    );
  },
);

nodeTest(
  "diffs under 1000 lines run synchronously even above 64 KiB and match jsdiff output",
  async (t) => {
    const spawned: Worker[] = [];
    const observe = (worker: Worker) => {
      spawned.push(worker);
    };
    process.on("worker", observe);
    t.after(async () => {
      process.off("worker", observe);
      await Promise.allSettled(spawned.map((worker) => worker.terminate()));
    });

    const oldText = Array.from({ length: 100 }, (_, i) => `line ${i} ${"x".repeat(360)}\n`).join(
      "",
    );
    const newText = oldText.replace("line 50 ", "changed 50 ");
    const bytes = Buffer.byteLength(oldText) + Buffer.byteLength(newText);
    assert(bytes > 64 * 1024);

    const input = { path: "wide.txt", oldText, newText };
    const batch = new BatchDiffs();
    try {
      const actual = await batch.patch(input, bytes);
      assert.equal(spawned.length, 0);
      assert.deepEqual(actual, computeDiff(input));
      const expected = structuredPatch(
        input.path,
        input.path,
        oldText,
        newText,
        undefined,
        undefined,
        { context: 3, maxEditLength: 4000 },
      );
      assert(expected);
      assert.equal(actual.diff, formatPatch(expected, FILE_HEADERS_ONLY));
      assert.equal(actual.addedLines, 1);
      assert.equal(actual.deletedLines, 1);
    } finally {
      await batch[Symbol.asyncDispose]();
    }
  },
);

nodeTest("BatchDiffs dispatches to the idle worker when the other worker is busy", async (t) => {
  const spawned: Worker[] = [];
  const bothObserved: PromiseWithResolvers<void> = Promise.withResolvers();
  const observe = (worker: Worker) => {
    spawned.push(worker);
    if (spawned.length === 2) {
      bothObserved.resolve();
    }
  };
  process.on("worker", observe);
  t.after(async () => {
    process.off("worker", observe);
    await Promise.allSettled(spawned.map((worker) => worker.terminate()));
  });

  const oldText = "same\n".repeat(1000);
  const newText = `${oldText}new\n`;
  const bytes = oldText.length + newText.length;
  const batch = new BatchDiffs();
  let firstSettled = false;
  try {
    // Warm up both worker slots so next === 2 (even -> slot 0 under round-robin).
    await batch.patch({ path: "warmup-0", oldText, newText }, bytes);
    await batch.patch({ path: "warmup-1", oldText, newText }, bytes);
    await withTimeout(bothObserved.promise, "both diff workers must start");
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
  "large diffs share bounded workers, preserve jsdiff output and exit before returning",
  async (t) => {
    const { cwd, files, paths } = await fixture(t, 6);
    const workers: Worker[] = [];
    const replies: unknown[] = [];
    const observe = (worker: Worker) => {
      workers.push(worker);
      worker.on("message", (reply: unknown) => replies.push(reply));
    };
    process.on("worker", observe);
    t.after(() => {
      process.off("worker", observe);
    });
    const tiny = await writeFiles({ files, preview: true }, cwd);
    assert.equal(tiny.details.error, undefined);
    assert.deepEqual(tiny.details.modifiedFiles, []);
    assert.equal(workers.length, 0);
    const oldText = Array.from({ length: 1300 }, (_, i) => `before ${i}\r\n`).join("");
    await Promise.all(paths.map((path) => writeFile(path, oldText)));
    const updates = files.map((file, i) => ({
      ...file,
      content: oldText.replaceAll(/before (\d*7)\r\n/g, `after ${i} $1\r\n`),
    }));
    const preview = await writeFiles({ files: updates, preview: true }, cwd);
    assert.equal(preview.details.error, undefined);
    assert.deepEqual(preview.details.modifiedFiles, []);
    assert.equal(workers.length, 2);
    assert.equal(replies.length, files.length);
    assert.deepEqual(
      workers.map((worker) => worker.threadId),
      [-1, -1],
    );
    for (const [index, { path, content }] of updates.entries()) {
      const name = path.slice(cwd.length + 1);
      const expected = structuredPatch(name, name, oldText, content, undefined, undefined, {
        context: 3,
        maxEditLength: 4000,
      });
      assert(expected);
      const receipt = preview.details.files[index];
      assert.equal(receipt?.status, "unattempted");
      assert.equal(receipt.diff, formatPatch(expected, FILE_HEADERS_ONLY));
      assert.equal(receipt.addedLines, 130);
      assert.equal(receipt.deletedLines, 130);
      assert.equal(await readFile(path, "utf8"), oldText);
    }
  },
);

nodeTest(
  "worker slots remain occupied until the previous batch finishes terminating",
  async (t) => {
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const workers: Worker[] = [];
    let peak = 0;
    const observe = (worker: Worker) => {
      workers.push(worker);
      peak = Math.max(peak, workers.filter((item) => item.threadId !== -1).length);
      const terminate = worker.terminate.bind(worker);
      t.mock.method(worker, "terminate", async () => {
        await release.promise;
        return terminate();
      });
    };
    process.on("worker", observe);
    t.after(() => {
      process.off("worker", observe);
    });
    const oldText = "same\n".repeat(1000);
    const newText = oldText + "new\n";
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
      await Promise.allSettled(workers.map((worker) => worker.terminate()));
    }
  },
);

nodeTest(
  "disposing a diff batch twice is idempotent across active windows and later workers",
  async (t) => {
    const spawned: Worker[] = [];
    const observe = (worker: Worker) => {
      spawned.push(worker);
    };
    process.on("worker", observe);
    t.after(async () => {
      process.off("worker", observe);
      await Promise.all(spawned.map((worker) => worker.terminate()));
    });
    const oldText = "same\n".repeat(1000);
    const newText = oldText + "new\n";
    const input = { path: "a", oldText, newText };
    const bytes = oldText.length + newText.length;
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
      await Promise.allSettled(spawned.map((worker) => worker.terminate()));
    }
  },
);

nodeTest(
  "stopped and crashed diff workers are evicted and replaced on their next slot",
  async (t) => {
    const spawned: Worker[] = [];
    const observe = (worker: Worker) => {
      spawned.push(worker);
    };
    process.on("worker", observe);
    t.after(async () => {
      process.off("worker", observe);
      await Promise.all(spawned.map((worker) => worker.terminate()));
    });
    const oldText = "same\n".repeat(1000);
    const newText = oldText + "new\n";
    const input = { path: "a", oldText, newText };
    const bytes = oldText.length + newText.length;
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
      await Promise.allSettled(spawned.map((worker) => worker.terminate()));
    }
  },
);

nodeTest(
  "a worker messageerror settles pending diffs, serializes replacement, and delays disposal until exit",
  async (t) => {
    const spawned: Worker[] = [];
    let peak = 0;
    const observed: PromiseWithResolvers<void> = Promise.withResolvers();
    const replacementObserved: PromiseWithResolvers<void> = Promise.withResolvers();
    const observe = (worker: Worker) => {
      spawned.push(worker);
      peak = Math.max(peak, spawned.filter((item) => item.threadId !== -1).length);
      if (spawned.length === 2) {
        observed.resolve();
      }
      if (spawned.length === 3) {
        replacementObserved.resolve();
      }
    };
    process.on("worker", observe);
    t.after(async () => {
      process.off("worker", observe);
      await Promise.all(spawned.map((worker) => worker.terminate()));
    });
    const oldText = "same\n".repeat(1000);
    const newText = oldText + "new\n";
    const input = { path: "a", oldText, newText };
    const bytes = oldText.length + newText.length;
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
      await withTimeout(observed.promise, "both diff workers must start");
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
      await sent.promise;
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
      await withTimeout(replacementObserved.promise, "failed slot must spawn a replacement worker");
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
      await Promise.allSettled(spawned.map((worker) => worker.terminate()));
    }
  },
);

nodeTest("concurrent patch and disposal across shutdown never spawn or leak workers", async (t) => {
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const spawned: Worker[] = [];
  let peak = 0;
  const observedThird: PromiseWithResolvers<void> = Promise.withResolvers();
  const observe = (worker: Worker) => {
    spawned.push(worker);
    peak = Math.max(peak, spawned.filter((item) => item.threadId !== -1).length);
    if (spawned.length === 3) {
      observedThird.resolve();
    }
    const terminate = worker.terminate.bind(worker);
    t.mock.method(worker, "terminate", async () => {
      await release.promise;
      return terminate();
    });
  };
  process.on("worker", observe);
  t.after(async () => {
    process.off("worker", observe);
    release.resolve();
    await Promise.all(spawned.map((worker) => worker.terminate()));
  });
  const oldText = "same\n".repeat(1000);
  const newText = oldText + "new\n";
  const input = { path: "a", oldText, newText };
  const bytes = oldText.length + newText.length;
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
    await observedThird.promise;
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
    await Promise.allSettled(spawned.map((worker) => worker.terminate()));
  }
});

nodeTest("reusing a disposed batch instance cannot revive an older queued patch", async (t) => {
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const spawned: Worker[] = [];
  let peak = 0;
  const observe = (worker: Worker) => {
    spawned.push(worker);
    peak = Math.max(peak, spawned.filter((item) => item.threadId !== -1).length);
    const terminate = worker.terminate.bind(worker);
    t.mock.method(worker, "terminate", async () => {
      await release.promise;
      return terminate();
    });
  };
  process.on("worker", observe);
  t.after(async () => {
    process.off("worker", observe);
    release.resolve();
    await Promise.all(spawned.map((worker) => worker.terminate()));
  });
  const oldText = "same\n".repeat(1000);
  const newText = oldText + "new\n";
  const input = { path: "a", oldText, newText };
  const bytes = oldText.length + newText.length;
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
    await Promise.allSettled(spawned.map((worker) => worker.terminate()));
  }
});

nodeTest(
  "a failed planning window releases workers and retains omitted-diff receipts",
  async (t) => {
    const { cwd, files, paths } = await fixture(t, 2);
    const [first, second] = files;
    assert(first && second);
    const firstBefore = "alpha\n".repeat(2100) + "beta\n".repeat(2100);
    const firstAfter = "beta\n".repeat(2100) + "alpha\n".repeat(2100);
    await writeFile(first.path, firstBefore);
    const workers: Worker[] = [];
    const observe = (worker: Worker) => {
      workers.push(worker);
    };
    process.on("worker", observe);
    t.after(() => {
      process.off("worker", observe);
    });
    const result = await writeFiles(
      {
        files: [
          { ...first, content: firstAfter },
          { ...second, path: "missing" },
        ],
        preview: true,
      },
      cwd,
    );
    assert.match(result.details.error ?? "", /does not exist/);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["unattempted", "failed"],
    );
    assert.equal(result.details.files[0]?.diffTruncated, true);
    assert.equal(
      result.details.files[0].diff,
      "[Diff omitted: input size or diff work exceeded the bounded budget.]",
    );
    assert.deepEqual(
      workers.map((worker) => worker.threadId),
      [-1],
    );
    assert.deepEqual(await Promise.all(paths.map((path) => readFile(path, "utf8"))), [
      firstBefore,
      "before 1\n",
    ]);
  },
);

function observeSyncs(
  mock: MockTracker,
  parents: readonly string[],
  syncs: string[],
  fail = false,
): void {
  mock.method(
    nodeFs.promises,
    "open",
    async (...args: Readonly<Parameters<typeof originalOpen>>) => {
      const handle = await originalOpen(...args);
      const [path] = args;
      if (typeof path === "string" && parents.includes(path)) {
        const sync = handle.sync.bind(handle);
        mock.method(handle, "sync", async () => {
          syncs.push(path);
          if (fail) {
            throw new Error("injected parent sync failure");
          }
          await sync();
        });
      }
      return handle;
    },
  );
}

for (const count of [4, 16, 64]) {
  for (const parentCount of [1, Math.min(count, 7)]) {
    nodeTest(
      `${count} ordered replacements sync each of ${parentCount} parents once`,
      async (t) => {
        const { cwd, files, paths, parents } = await fixture(t, count, parentCount);
        const syncs: string[] = [];
        const planned: string[] = [];
        const completed: string[] = [];
        await withRacingEditing(
          (mock) => observeSyncs(mock, parents, syncs),
          async (editing) => {
            const result = await editing.writeFiles({ files }, cwd, undefined, (message) => {
              if (message.startsWith("Planned ")) {
                planned.push(message);
              } else if (message.startsWith("Completed ")) {
                completed.push(message);
              }
            });
            assert.equal(result.details.error, undefined, result.summary);
            assert.deepEqual(result.details.modifiedFiles, paths);
            assert.deepEqual(
              result.details.files.map(({ path, status }) => [path, status]),
              paths.map((path) => [path, "applied"]),
            );
            assert.deepEqual(syncs.toSorted(), parents.toSorted());
          },
        );
        assert.deepEqual(
          await Promise.all(paths.map((path) => readFile(path, "utf8"))),
          files.map((file) => file.content),
        );
        const names = paths.map((path) => path.slice(cwd.length + 1));
        assert.deepEqual(
          planned,
          names.map(
            (name, index) => `Planned ${index + 1}/${count}: ${name}. No targets published.`,
          ),
        );
        assert.deepEqual(
          completed,
          names.map((name, index) => `Completed ${index + 1}/${count}: ${name}.`),
        );
        for (const parent of parents) {
          assert.deepEqual(
            (await readdir(parent)).sort(),
            paths
              .filter((path) => dirname(path) === parent)
              .map((path) => basename(path))
              .sort(),
          );
        }
      },
    );
  }
}

function firstWindow() {
  const ready: PromiseWithResolvers<void> = Promise.withResolvers();
  let started = 0;
  return {
    enter() {
      started++;
      if (started === 4) {
        ready.resolve();
      }
      return ready.promise;
    },
    count: () => started,
  };
}

nodeTest(
  "four files plan and stage together; a speculative failure waits for its turn",
  {
    timeout: 10_000,
  },
  async (t) => {
    const { cwd, files, paths, parents } = await fixture(t, 8);
    const planning = firstWindow();
    const staging = firstWindow();
    let planned = false;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const [path, flags] = args;
            if (typeof path !== "string") {
              return originalOpen(...args);
            }
            if (!planned && paths.includes(path)) {
              await planning.enter();
            }
            if (
              basename(path) === "replacement" &&
              flags === (nodeFs.constants.O_RDWR | nodeFs.constants.O_NOFOLLOW)
            ) {
              await staging.enter();
              const handle = await originalOpen(...args);
              const write = handle.writeFile.bind(handle);
              handle.writeFile = async (data, options) => {
                if (Buffer.isBuffer(data) && data.toString("utf8") === "after 2\n") {
                  throw new Error("injected preparation failure");
                }
                return write(data, options);
              };
              return handle;
            }
            return originalOpen(...args);
          },
        );
      },
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd, undefined, (message) => {
          if (message.startsWith("Planned 1/")) {
            assert.equal(planning.count(), 4);
          }
          if (message.startsWith("Planned 8/")) {
            planned = true;
          }
          if (message.startsWith("Completed 1/")) {
            assert.equal(staging.count(), 4);
          }
        });
        assert.match(
          result.details.error ?? "",
          /publishing files\[2\].*injected preparation failure/,
        );
        assert.deepEqual(result.details.modifiedFiles, paths.slice(0, 2));
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          [
            "applied",
            "applied",
            "failed",
            "unattempted",
            "unattempted",
            "unattempted",
            "unattempted",
            "unattempted",
          ],
        );
      },
    );
    for (const parent of parents) {
      assert.deepEqual((await readdir(parent)).sort(), paths.map((path) => basename(path)).sort());
    }
  },
);

function failRename(mock: MockTracker, target: string): void {
  mock.method(
    nodeFs.promises,
    "rename",
    async (...args: Readonly<Parameters<typeof originalRename>>) => {
      const [source, destination] = args;
      if (
        destination === target &&
        typeof source === "string" &&
        basename(source) === "replacement"
      ) {
        throw new Error("injected rename failure");
      }
      return originalRename(...args);
    },
  );
}

nodeTest(
  "an earlier rename failure still reports incomplete speculative cleanup",
  { skip: process.platform === "android" },
  async (t) => {
    const { cwd, files, paths, parents } = await fixture(t, 3, 3);
    const [first] = paths;
    const [, leaking, clean] = parents;
    assert(first !== undefined && leaking !== undefined && clean !== undefined);
    const originalRmdir = nodeFs.promises.rmdir;
    const failedOpens: string[] = [];
    const retained: string[] = [];
    await withRacingEditing(
      (mock) => {
        failRename(mock, first);
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const [path, flags] = args;
            if (
              typeof path === "string" &&
              basename(path) === "replacement" &&
              flags === (nodeFs.constants.O_RDWR | nodeFs.constants.O_NOFOLLOW)
            ) {
              const parent = dirname(dirname(path));
              if (parent === leaking || parent === clean) {
                failedOpens.push(parent);
                throw new Error(`injected speculative open failure in ${parent}`);
              }
            }
            return originalOpen(...args);
          },
        );
        mock.method(
          nodeFs.promises,
          "rmdir",
          async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
            const [path] = args;
            if (typeof path === "string" && dirname(path) === leaking) {
              retained.push(path);
              throw new Error("injected speculative rmdir failure");
            }
            return originalRmdir(...args);
          },
        );
      },
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd);
        assert.deepEqual(failedOpens.toSorted(), [leaking, clean].sort());
        assert.equal(retained.length, 1);
        const [directory] = retained;
        assert(directory !== undefined);
        assert.deepEqual(await readdir(directory), []);
        assert.deepEqual(await readdir(clean), ["file-2"]);
        assert.match(result.details.error ?? "", /publishing files\[0\].*injected rename failure/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["failed", "unattempted", "unattempted"],
        );
        assert.match(
          result.summary,
          /Staged replacement cleanup was incomplete:.*injected speculative rmdir failure/,
        );
        assert(result.summary.includes(directory));
        assert(!result.summary.includes(`injected speculative open failure in ${clean}`));
      },
    );
  },
);

for (const count of [1, 2]) {
  nodeTest(
    `verified recovery conflict preserves parent sync warnings in a ${count}-file batch`,
    { skip: process.platform === "android" },
    async (t) => {
      const { cwd, files, paths, parents } = await fixture(t, count);
      const [first] = paths;
      const [parent] = parents;
      assert(first !== undefined && parent !== undefined);
      let syncAttempts = 0;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              await originalRename(...args);
              if (args[1] === first) {
                const recovery = (await readdir(parent)).find((name) => name.endsWith(".tmp"));
                assert(recovery !== undefined);
                await writeFile(join(parent, recovery), "external change in recovery\n");
              }
            },
          );
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const directoryOpenFlags =
                nodeFs.constants.O_RDONLY |
                nodeFs.constants.O_DIRECTORY |
                nodeFs.constants.O_NONBLOCK;
              if (args[0] === parent && (args[1] === "r" || args[1] === directoryOpenFlags)) {
                syncAttempts++;
                throw new Error("injected directory open failure");
              }
              return originalOpen(...args);
            },
          );
        },
        async (editing) => {
          const result = await editing.writeFiles({ files }, cwd);
          assert.match(
            result.details.error ?? "",
            /File versions changed during commit: .*The edit was published to the target/,
          );
          assert.deepEqual(result.details.modifiedFiles, [first]);
          assert.deepEqual(
            result.details.files.map((file) => file.status),
            ["applied", "unattempted"].slice(0, count),
          );
          assert.equal(await readFile(first, "utf8"), "after 0\n");
          assert.equal(syncAttempts, 1);
          const warning =
            "The edit was committed, but the parent directory could not be synced: injected directory open failure";
          assert.deepEqual(
            result.details.files.map((file) => file.warnings),
            [[warning], []].slice(0, count),
          );
          assert.equal(result.summary.split(warning).length, 2);
        },
      );
    },
  );
}

const interruptions = [
  { kind: "rename", commits: 3, error: /injected rename failure/ },
  { kind: "abort", commits: 1, error: /aborted/ },
  { kind: "external write", commits: 1, error: /changed before commit/ },
] as const;
for (const interruption of interruptions) {
  const { kind, commits, error } = interruption;
  nodeTest(
    `replacement ${kind} commits only its prefix, drains staging and syncs before return`,
    {
      skip: kind === "rename" && process.platform === "android",
    },
    async (t) => {
      const { cwd, parents, paths, files } = await fixture(t, 8);
      const target = paths[commits];
      assert(target !== undefined);
      const controller = new AbortController();
      const syncs: string[] = [];
      await withRacingEditing(
        (mock) => {
          observeSyncs(mock, parents, syncs, true);
          if (kind === "rename") {
            failRename(mock, target);
          }
        },
        async (editing) => {
          const result = await editing.writeFiles({ files }, cwd, controller.signal, (message) => {
            if (!message.startsWith("Completed 1/")) {
              return;
            }
            switch (kind) {
              case "abort":
                controller.abort();
                break;
              case "external write":
                nodeFs.writeFileSync(target, "external\n");
                break;
              case "rename":
                break;
            }
          });
          assert.match(result.details.error ?? "", error);
          assert.match(
            result.summary,
            /Earlier warnings from completed files:.*injected parent sync failure/,
          );
          assert.deepEqual(result.details.modifiedFiles, paths.slice(0, commits));
          assert.deepEqual(
            result.details.files.map((file) => file.path),
            paths,
          );
          const statuses = paths.map(() => "unattempted");
          statuses.fill("applied", 0, commits);
          statuses[commits] = "failed";
          assert.deepEqual(
            result.details.files.map((file) => file.status),
            statuses,
          );
          assert.deepEqual(
            result.details.files.map((file) => file.warnings.length),
            paths.map((_, index) => Number(index < commits)),
          );
          assert.deepEqual(syncs, parents);
          assert.deepEqual(
            (await readdir(dirname(target))).sort(),
            paths.map((path) => basename(path)).sort(),
          );
        },
      );
      const expected = files.map((file, index) =>
        index < commits ? file.content : `before ${index}\n`,
      );
      if (kind === "external write") {
        expected[commits] = "external\n";
      }
      assert.deepEqual(await Promise.all(paths.map((path) => readFile(path, "utf8"))), expected);
    },
  );
}

nodeTest(
  "a deferred sync failure reaches every replacement and direct create in that parent only",
  async (t) => {
    const { cwd, files, parents } = await fixture(t, 8, 2);
    const parent = parents[0];
    assert(parent !== undefined);
    const syncs: string[] = [];
    await withRacingEditing(
      (mock) => observeSyncs(mock, [parent], syncs, true),
      async (editing) => {
        const created = { path: join(parent, "created"), mode: "create" as const, content: "new" };
        const result = await editing.writeFiles({ files: [...files, created] }, cwd);
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(syncs, [parent]);
        assert.equal(result.summary.split("injected parent sync failure").length, 2);
        const warning =
          "The edit was committed, but the parent directory could not be synced: injected parent sync failure";
        for (const file of result.details.files) {
          assert.deepEqual(file.warnings, dirname(file.path) === parent ? [warning] : []);
        }
        assert.equal(await readFile(created.path, "utf8"), created.content);
      },
    );
  },
);

nodeTest(
  "a fatal preflight keeps later speculative evidence out of receipts and never stages",
  async (t) => {
    const { cwd, files, paths, parents } = await fixture(t, 4);
    const invalid = paths[1];
    assert(invalid !== undefined);
    await rm(invalid);
    await mkdir(invalid);
    const stages: string[] = [];
    const originalMkdir = nodeFs.promises.mkdir;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "mkdir",
          async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
            const [path] = args;
            if (typeof path === "string" && parents.includes(dirname(path))) {
              stages.push(path);
            }
            return originalMkdir(...args);
          },
        );
      },
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd);
        assert.match(result.details.error ?? "", /files\[1\].*not a regular file/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => [file.status, file.bytesBefore]),
          [
            ["unattempted", 9],
            ["failed", undefined],
            ["unattempted", undefined],
            ["unattempted", undefined],
          ],
        );
        assert.deepEqual(stages, []);
      },
    );
  },
);

nodeTest(
  "a pending sync follows its pinned directory even when the original name is reused",
  async (t) => {
    const { cwd, files, parents } = await fixture(t, 2, 2);
    const first = parents[0];
    assert(first !== undefined);
    const original = await stat(first, { bigint: true });
    const synced: bigint[] = [];
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const handle = await originalOpen(...args);
            if (args[0] === first) {
              const sync = handle.sync.bind(handle);
              mock.method(handle, "sync", async () => {
                synced.push((await handle.stat({ bigint: true })).ino);
                await sync();
              });
            }
            return handle;
          },
        );
      },
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd, undefined, (message) => {
          if (message.startsWith("Completed 1/")) {
            assert.deepEqual(synced, []);
            nodeFs.renameSync(first, join(cwd, "moved"));
            nodeFs.mkdirSync(first);
          }
        });
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(synced, [original.ino]);
      },
    );
  },
);

for (const lifecycle of ["delete", "move", "nested"] as const) {
  nodeTest(`dirty parents flush before ${lifecycle} publication`, async (t) => {
    const { cwd, parents } = await fixture(t, 2);
    const operations = {
      delete: "*** Delete File: dir-0/file-1",
      move: "*** Update File: dir-0/file-1\n*** Move to: dir-0/moved",
      nested: "*** Add File: nested/file-2\n+created",
    };
    const patch = `*** Begin Patch\n*** Update File: dir-0/file-0\n@@\n-before 0\n+after 0\n${operations[lifecycle]}\n*** End Patch`;
    const syncs: string[] = [];
    const before: string[][] = [];
    await withRacingEditing(
      (mock) => observeSyncs(mock, parents, syncs),
      async (editing) => {
        const result = await editing.applyPatchToFiles(patch, cwd, false, undefined, (message) => {
          if (message.startsWith("Publishing ")) {
            before.push([...syncs]);
          }
        });
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(before, [[], parents]);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["applied", "applied"],
        );
      },
    );
  });
}

for (const first of ["delete", "move"] as const) {
  nodeTest(`multi-file ${first} coalesces parent sync with a sibling`, async (t) => {
    const { cwd, parents } = await fixture(t, 2);
    const [parent] = parents;
    assert(parent !== undefined);
    const operation =
      first === "delete"
        ? "*** Delete File: dir-0/file-0"
        : "*** Update File: dir-0/file-0\n*** Move to: dir-0/moved";
    const patch = `*** Begin Patch\n${operation}\n*** Update File: dir-0/file-1\n@@\n-before 1\n+after 1\n*** End Patch`;
    const syncs: string[] = [];
    await withRacingEditing(
      (mock) => observeSyncs(mock, parents, syncs),
      async (editing) => {
        const result = await editing.applyPatchToFiles(patch, cwd);
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["applied", "applied"],
        );
        assert.deepEqual(syncs, [parent]);
      },
    );
  });
}

for (const change of ["growth", "shrink"] as const) {
  nodeTest(`staging verification rejects ${change} before publication`, async (t) => {
    const { cwd, files, paths } = await fixture(t, 2);
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const handle = await originalOpen(...args);
            const [path, flags] = args;
            if (
              typeof path !== "string" ||
              basename(path) !== "replacement" ||
              (flags !== (nodeFs.constants.O_RDONLY | nodeFs.constants.O_NONBLOCK) &&
                flags !==
                  (nodeFs.constants.O_RDONLY |
                    nodeFs.constants.O_NONBLOCK |
                    nodeFs.constants.O_NOFOLLOW))
            ) {
              return handle;
            }
            const inspect = handle.stat.bind(handle);
            mock.method(
              handle,
              "stat",
              async (...options: Readonly<Parameters<typeof inspect>>) => {
                const before = await inspect(...options);
                if (change === "growth") {
                  nodeFs.appendFileSync(path, "more");
                } else {
                  nodeFs.truncateSync(path, 1);
                }
                return before;
              },
              { times: 1 },
            );
            return handle;
          },
        );
      },
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd);
        assert.match(result.details.error ?? "", /File changed while verifying/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["failed", "unattempted"],
        );
        assert.deepEqual(await Promise.all(paths.map((path) => readFile(path, "utf8"))), [
          "before 0\n",
          "before 1\n",
        ]);
      },
    );
  });
}

async function acl(path: string): Promise<string> {
  const result = await execFile("/bin/ls", ["-lde", path]);
  return result.stdout.split("\n").slice(1).join("\n");
}

nodeTest(
  "two-stage macOS replacements preserve each mode, ACL and xattr",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
  },
  async (t) => {
    const { cwd, files, paths } = await fixture(t, 4);
    const attribute = "user.pi-apply-edits.batch";
    const acls = await Promise.all(
      paths.map(async (path, index) => {
        await chmod(path, 0o740 + index);
        await execFile("/usr/bin/xattr", ["-w", attribute, `value-${index}`, path]);
        await execFile("/bin/chmod", ["+a", "user:_www allow read", path]);
        return acl(path);
      }),
    );
    const result = await writeFiles({ files }, cwd);
    assert.equal(result.details.error, undefined, result.summary);
    assert.deepEqual(result.details.modifiedFiles, paths);
    for (const [index, path] of paths.entries()) {
      assert.equal((await stat(path)).mode & 0o777, 0o740 + index);
      assert.equal(await acl(path), acls[index]);
      assert.equal(
        (await execFile("/usr/bin/xattr", ["-p", attribute, path])).stdout.trim(),
        `value-${index}`,
      );
      assert.equal(await readFile(path, "utf8"), `after ${index}\n`);
    }
  },
);

nodeTest("a failed worker dispatch attempts the synchronous fallback only once", async (t) => {
  const workers: Worker[] = [];
  const observe = (worker: Worker) => {
    workers.push(worker);
  };
  process.on("worker", observe);
  t.after(() => {
    process.off("worker", observe);
  });
  await using batch = new BatchDiffs();
  const oldText = "same\n".repeat(1000);
  const newText = oldText + "addition\n";
  const bytes = oldText.length + newText.length;
  for (const path of ["first", "second"]) {
    await batch.patch({ path, oldText, newText }, bytes);
  }
  assert.equal(workers.length, 2);
  for (const worker of workers) {
    t.mock.method(worker, "postMessage", () => {
      queueMicrotask(() => worker.emit("messageerror", new Error("injected IPC fault")));
    });
  }
  const failure = new Error("failed to read fallback input path");
  let attempts = 0;
  await assert.rejects(
    batch.patch(
      {
        get path(): string {
          attempts++;
          throw failure;
        },
        oldText,
        newText,
      },
      bytes,
    ),
    (error: unknown) => error === failure,
  );
  assert.equal(attempts, 1);
});

nodeTest("full rewrites are omitted before a diff worker starts", async (t) => {
  const workers: Worker[] = [];
  const observe = (worker: Worker) => {
    workers.push(worker);
  };
  process.on("worker", observe);
  t.after(() => {
    process.off("worker", observe);
  });
  await using batch = new BatchDiffs();
  const oldText = "before\r\n".repeat(2600);
  const newText = "after\r\n".repeat(2600);
  const result = await batch.patch(
    { path: "file", oldText, newText },
    oldText.length + newText.length,
  );
  assert.deepEqual(result, { diff: "", diffTruncated: true });
  assert.deepEqual(workers, []);
});
