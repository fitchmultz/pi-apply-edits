import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test as nodeTest } from "node:test";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import { writeFiles } from "../src/apply-edits.ts";
import { computeDiff } from "../src/editing/diff.ts";
import { BatchDiffs } from "../src/editing/diff-runner.ts";
import { observeWorkers, replacementFixture } from "./batch-test-support.ts";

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

    const spawned = observeWorkers(t);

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
    const spawned = observeWorkers(t);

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

nodeTest(
  "large diffs share bounded workers, preserve jsdiff output and exit before returning",
  async (t) => {
    const { cwd, files, paths } = await replacementFixture(t, 6);
    const workers = observeWorkers(t);
    const oldText = Array.from({ length: 1300 }, (_, i) => `before ${i}\r\n`).join("");
    await Promise.all(paths.map((path) => writeFile(path, oldText)));
    const updates = files.map(({ path, mode }, i) => ({
      path,
      mode,
      content: oldText.replaceAll(/before (\d*7)\r\n/g, `after ${i} $1\r\n`),
    }));
    const preview = await writeFiles({ files: updates, preview: true }, cwd);
    assert.equal(preview.details.error, undefined);
    assert.deepEqual(preview.details.modifiedFiles, []);
    assert.equal(workers.length, 2);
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
  "a failed planning window releases workers and retains omitted-diff receipts",
  async (t) => {
    const { cwd, files, paths } = await replacementFixture(t, 2);
    const [first, second] = files;
    assert(first && second);
    const firstBefore = "alpha\n".repeat(2100) + "beta\n".repeat(2100);
    const firstAfter = "beta\n".repeat(2100) + "alpha\n".repeat(2100);
    await writeFile(first.path, firstBefore);
    const workers = observeWorkers(t);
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

nodeTest("full rewrites are omitted before a diff worker starts", async (t) => {
  const workers = observeWorkers(t);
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
