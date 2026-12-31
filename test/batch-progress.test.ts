import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { writeFiles, replaceTextInFiles } from "../src/apply-edits.ts";
import { withRacingEditing } from "./racing.ts";
import { filePath, inTemporaryDirectory } from "./editing-support.ts";

nodeTest("progress cannot change a later file's requested edit list", async () => {
  await inTemporaryDirectory(async (directory) => {
    const edits = [{ oldText: "before", newText: "after" }];
    const files = ["first", "last"].map((path) => ({ path, edits }));
    for (const { path } of files) {
      await writeFile(join(directory, path), "before\n");
    }
    const result = await replaceTextInFiles({ files }, directory, undefined, (progress) => {
      if (progress.startsWith("Planned 1/")) {
        const noop = { oldText: "after", newText: "after" };
        edits.push(noop, noop);
      }
    });
    assert.equal(edits.length, 3);
    assert.equal(result.details.error, undefined);
    assert.deepEqual(
      result.details.files.map((file) => [
        file.editsRequested,
        file.editsApplied,
        file.matches.length,
      ]),
      [
        [1, 1, 1],
        [1, 1, 1],
      ],
    );
    assert.equal(await readFile(join(directory, "last"), "utf8"), "after\n");
  });
});

nodeTest("progress callback failures do not abort edits or discard receipts", async () => {
  await inTemporaryDirectory(async (directory) => {
    const result = await writeFiles(
      {
        files: [
          { path: "first.txt", content: "first\n", mode: "create" },
          { path: "last.txt", content: "last\n", mode: "create" },
        ],
      },
      directory,
      undefined,
      (progress) => {
        if (progress.startsWith("Completed")) {
          throw new Error("progress consumer failed");
        }
      },
    );
    assert.equal(result.details.error, undefined, result.summary);
    const root = await realpath(directory);
    assert.deepEqual(result.details.modifiedFiles, [
      join(root, "first.txt"),
      join(root, "last.txt"),
    ]);
    assert.equal(await readFile(join(directory, "first.txt"), "utf8"), "first\n");
    assert.equal(await readFile(join(directory, "last.txt"), "utf8"), "last\n");
  });
});

nodeTest(
  "cancellation after reading a snapshot retains its size and takes precedence over decoding",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(await realpath(directory), "source");
      const invalid = Buffer.from([0xff]);
      await writeFile(path, invalid);
      const controller = new AbortController();
      const originalOpen = nodeFs.promises.open;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const handle = await originalOpen(...args);
              if (filePath(args[0]) === path) {
                const close = handle.close.bind(handle);
                mock.method(handle, "close", async () => {
                  await close();
                  controller.abort();
                });
              }
              return handle;
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path, mode: "replace", content: "changed\n" }] },
            directory,
            controller.signal,
          );
          assert.equal(controller.signal.aborted, true);
          assert.match(result.details.error ?? "", /Operation aborted/);
          assert.deepEqual(result.details.modifiedFiles, []);
          assert.deepEqual(
            result.details.files.map((file) => [file.status, file.bytesBefore]),
            [["failed", invalid.length]],
          );
        },
      );
      assert.deepEqual(await readFile(path), invalid);
    });
  },
);
