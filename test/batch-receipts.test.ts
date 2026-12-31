import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { writeFiles, replaceTextInFiles, type WriteFilesRequest } from "../src/apply-edits.ts";
import { withRacingEditing } from "./racing.ts";
import { errorMessage } from "../src/editing/contracts.ts";
import { joinWarnings, stripNoWritesSuffix } from "../src/editing/receipts.ts";
import { toolResult } from "../src/tool-results.ts";
import { filePath, inTemporaryDirectory } from "./editing-support.ts";

nodeTest("nested create staging failures are detected before earlier batch writes", async () => {
  await inTemporaryDirectory(async (directory) => {
    const sentinel = join(directory, "sentinel.txt");
    await writeFile(sentinel, "old\n");

    const result = await writeFiles(
      {
        files: [
          { path: "sentinel.txt", content: "new\n", mode: "replace" },
          { path: "ready/child.txt", content: "ready\n", mode: "create" },
          {
            path: `missing/${"x".repeat(300)}.txt`,
            content: "content\n",
            mode: "create",
          },
        ],
      },
      directory,
    );
    assert.match(result.details.error ?? "", /could not be prepared|ENAMETOOLONG/);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["unattempted", "unattempted", "failed"],
    );
    assert.equal(await readFile(sentinel, "utf8"), "old\n");
    assert.deepEqual(await readdir(directory), ["sentinel.txt"]);
  });
});

nodeTest(
  "ambiguous batch anchors commit valid sibling files and identify the failing file and edit",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "a.txt"), "first\n");
      await writeFile(join(directory, "b.txt"), "target\ntarget\n");

      const result = await replaceTextInFiles(
        {
          files: [
            { path: "a.txt", edits: [{ oldText: "first", newText: "FIRST" }] },
            { path: "b.txt", edits: [{ oldText: "target", newText: "changed" }] },
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.details.error, /Applied 1\/2 files.*Retry only the failed file/s);
      assert.match(result.details.error, /files\[1\].*matched 2 locations/s);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(join(directory, "a.txt"))]);
      assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "FIRST\n");
      assert.equal(await readFile(join(directory, "b.txt"), "utf8"), "target\ntarget\n");
    });
  },
);

nodeTest(
  "summary deduplicates repeated warnings so unique ones stay visible",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          writeFile(join(directory, `existing-${index}`), "a"),
        ),
      );
      const canonicalDirectory = await realpath(directory);
      const directorySyncFailure = "forced directory fsync failure";
      const originalOpen = nodeFs.promises.open;
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-temporary-link");
      let moved = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const [path] = args;
              const handle = await originalOpen(...args);
              if (filePath(path) === canonicalDirectory) {
                mock.method(handle, "sync", async () => {
                  throw Object.assign(new Error(directorySyncFailure), { code: "EIO" });
                });
              }
              return handle;
            },
          );
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                !moved &&
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "entry"
              ) {
                await originalRename(source, escaped);
                moved = true;
              }
              return originalRename(source, target);
            },
          );
        },
        async (module) => {
          const files: Array<WriteFilesRequest["files"][number]> = Array.from(
            { length: 4 },
            (_, index) => ({
              path: `existing-${index}`,
              content: "ab",
              mode: "replace",
            }),
          );
          files.push({ path: "created", content: "secret\n", mode: "create" });
          const result = await module.writeFiles({ files }, directory);
          assert("files" in result.details);
          const repeatedWarnings = result.details.files
            .flatMap((file) => file.warnings)
            .filter((warning) => warning.includes(directorySyncFailure));
          assert.equal(repeatedWarnings.length, files.length);
          assert.equal(new Set(repeatedWarnings).size, 1);
          assert.equal(result.summary.split(directorySyncFailure).length - 1, 1);
          assert.match(result.summary, /may remain hard-linked/);
          assert.doesNotMatch(result.summary, / more\b/);
        },
      );
      assert(moved);
    });
  },
);

nodeTest(
  "multi-file planning failures commit valid files and report every failing file together",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await Promise.all([
        writeFile(join(directory, "ok.txt"), "before\n"),
        writeFile(join(directory, "bad-1.txt"), "actual one\n"),
        writeFile(join(directory, "bad-2.txt"), "actual two\n"),
      ]);
      const result = await replaceTextInFiles(
        {
          files: [
            { path: "ok.txt", edits: [{ oldText: "before", newText: "after" }] },
            { path: "bad-1.txt", edits: [{ oldText: "missing one", newText: "x" }] },
            { path: "bad-2.txt", edits: [{ oldText: "missing two", newText: "y" }] },
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.details.error, /Applied 1\/3 files \(ok\.txt\); 2 files failed/);
      assert.match(result.details.error, /Retry only the failed files/);
      assert.match(result.details.error, /files\[1\]: Could not find edits\[0\]\.oldText/);
      assert.match(result.details.error, /files\[2\]: Could not find edits\[0\]\.oldText/);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(join(directory, "ok.txt"))]);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "failed", "failed"],
      );
      assert.equal(await readFile(join(directory, "ok.txt"), "utf8"), "after\n");
      assert.equal(await readFile(join(directory, "bad-1.txt"), "utf8"), "actual one\n");
      assert.equal(await readFile(join(directory, "bad-2.txt"), "utf8"), "actual two\n");
    });
  },
);

nodeTest(
  "partial planning failures beyond caps identify omitted indices and nested summary names attention indices",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const okFiles = Array.from({ length: 9 }, (_, index) => `ok-${index}.txt`);
      const badFiles = Array.from({ length: 6 }, (_, index) => `bad-${index}.txt`);
      await Promise.all([
        ...okFiles.map((name) => writeFile(join(directory, name), "before\n")),
        ...badFiles.map((name) => writeFile(join(directory, name), "actual\n")),
      ]);
      const result = await replaceTextInFiles(
        {
          files: [
            ...okFiles.map((path) => ({ path, edits: [{ oldText: "before", newText: "after" }] })),
            ...badFiles.map((path) => ({ path, edits: [{ oldText: "missing", newText: "x" }] })),
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.summary, /^Applied 9\/15 files \(.*… 1 more\); 6 files failed/);
      assert.equal((result.summary.match(/Could not find edits\[0\]\.oldText/g) ?? []).length, 4);
      assert.match(
        result.summary,
        /\(2 additional failing files omitted: files\[13\], files\[14\]\.\)/,
      );
      assert.doesNotMatch(result.summary, /No changes were written/);
      assert.partialDeepStrictEqual(toolResult(result).structuredContent, {
        summary:
          "Editing partially failed (9 verified committed paths). files[9] failed; files[10] failed; files[11] failed; files[12] failed; files[13] failed; files[14] failed. Inspect error before retrying.",
        error: result.details.error,
      });
    });
  },
);

nodeTest("stripNoWritesSuffix and joinWarnings handle CRLF, standalone, and blank entries", () => {
  assert.equal(stripNoWritesSuffix("No changes were written."), "");
  assert.equal(stripNoWritesSuffix("Failed.\r\nNo changes were written."), "Failed.");
  assert.equal(stripNoWritesSuffix("Failed.\nNo changes were written."), "Failed.");
  assert.equal(stripNoWritesSuffix("Failed. No changes were written."), "Failed.");

  assert.equal(joinWarnings(["", "   ", "\t\n"]), "");
  assert.equal(joinWarnings(["  ", "first", "", "second!"]), "first. second!");
});

nodeTest(
  "errorMessage formats AggregateError members while preserving empty Error messages",
  () => {
    assert.equal(
      errorMessage(new AggregateError([new Error("e1"), new Error("e2")])),
      "AggregateError: e1; e2",
    );
    assert.equal(
      errorMessage(new AggregateError([new Error("e1"), new Error("e2")], "outer")),
      "outer: e1; e2",
    );
    assert.equal(errorMessage(new AggregateError([], "outer")), "outer");
    assert.equal(errorMessage(new AggregateError([])), "");
    assert.equal(errorMessage(new Error("")), "");
    assert.equal(errorMessage(new TypeError()), "");

    const cyclic = new AggregateError([]);
    cyclic.errors.push(cyclic);
    assert.equal(errorMessage(cyclic), "AggregateError: AggregateError");
  },
);
