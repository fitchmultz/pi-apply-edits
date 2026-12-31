import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { readFile, readdir, realpath, writeFile, lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { writeFiles, replaceTextInFiles } from "../src/apply-edits.ts";
import { withRacingEditing, withRacingFileSystem } from "./racing.ts";
import { PublicationError, type MutationInput } from "../src/editing/contracts.ts";
import {
  BatchPublicationError,
  BatchReceipts,
  failedExecution,
  type ReceiptPlan,
} from "../src/editing/receipts.ts";
import { filePath, assertFailure, inTemporaryDirectory } from "./editing-support.ts";

nodeTest(
  "batch failure lists completed out-of-order nested creates, failed, and unattempted paths",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "same.txt"), "same\n");
      await writeFile(join(directory, "failed.txt"), "old\n");
      await writeFile(join(directory, "last.txt"), "old\n");
      const originalRename = nodeFs.promises.rename;
      const updates: string[] = [];
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                basename(filePath(source)) === "replacement" &&
                basename(filePath(target)) === "failed.txt"
              ) {
                throw Object.assign(new Error("forced publication failure"), { code: "EIO" });
              }
              return originalRename(...args);
            },
          );
        },
        async () => {
          await assertFailure(
            writeFiles(
              {
                files: [
                  { path: "same.txt", content: "same\n", mode: "replace" },
                  { path: "shared/a.txt", content: "A\n", mode: "create" },
                  { path: "failed.txt", content: "new\n", mode: "replace" },
                  { path: "shared/b.txt", content: "B\n", mode: "create" },
                  { path: "last.txt", content: "new\n", mode: "replace" },
                ],
              },
              directory,
              undefined,
              (update) => {
                updates.push(update);
              },
            ),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /after 2 verified path changes/);
              assert.match(
                error.message,
                /Completed: same\.txt \(unchanged\), shared\/a\.txt, shared\/b\.txt\n/,
              );
              assert.match(error.message, /Failed or uncertain: failed\.txt\n/);
              assert.match(error.message, /Unattempted: last\.txt\n/);
              return true;
            },
          );
        },
      );
      assert(
        updates.some((update) => /Completed 3\/5: shared\/a\.txt, shared\/b\.txt/.test(update)),
      );
      assert.equal(await readFile(join(directory, "same.txt"), "utf8"), "same\n");
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/b.txt"), "utf8"), "B\n");
      assert.equal(await readFile(join(directory, "failed.txt"), "utf8"), "old\n");
      assert.equal(await readFile(join(directory, "last.txt"), "utf8"), "old\n");
    });
  },
);

nodeTest(
  "combined planning and publication failures report only committed corrections once",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const edits = [{ oldText: "    old", newText: "    new" }];
      await writeFile(join(directory, "first"), "  old\n");
      await writeFile(join(directory, "last"), "  old\n");
      const controller = new AbortController();
      const result = await replaceTextInFiles(
        { files: ["first", "missing", "last"].map((path) => ({ path, edits })) },
        directory,
        controller.signal,
        (progress) => {
          if (progress.startsWith("Completed")) {
            controller.abort();
          }
        },
      );
      assert.equal(result.details.error, result.summary);
      assert.match(result.summary, /Earlier planning failures/);
      assert.match(result.summary, /Failed or uncertain: missing, last\n/);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "failed", "failed"],
      );
      assert.match(result.summary, /first: edits\[0\] used indent-normalized matching/);
      assert.equal(result.summary.match(/used indent-normalized matching/g)?.length, 1);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(join(directory, "first"))]);
      assert.equal(await readFile(join(directory, "first"), "utf8"), "  new\n");
      assert.equal(await readFile(join(directory, "last"), "utf8"), "  old\n");
    });
  },
);

nodeTest(
  "a claimed but unverified nested create is not reported as completed",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "first.txt"), "old\n");
      const originalLink = nodeFs.promises.link;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              await originalLink(source, target);
              if (filePath(target).endsWith("shared/a.txt")) {
                await writeFile(target, "external\n");
              }
            },
          );
        },
        async () => {
          await assertFailure(
            writeFiles(
              {
                files: [
                  { path: "first.txt", content: "new\n", mode: "replace" },
                  { path: "shared/a.txt", content: "A\n", mode: "create" },
                  { path: "shared/b.txt", content: "B\n", mode: "create" },
                  { path: "last.txt", content: "last\n", mode: "create" },
                ],
              },
              directory,
            ),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /after 1 verified path change/);
              assert.match(error.message, /Partial create publication retained 1 file/);
              assert.match(error.message, /Completed: first\.txt\n/);
              assert.match(error.message, /Failed or uncertain: shared\/a\.txt, shared\/b\.txt\n/);
              assert.match(error.message, /Unattempted: last\.txt\n/);
              return true;
            },
          );
        },
      );
      assert.equal(await readFile(join(directory, "first.txt"), "utf8"), "new\n");
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "external\n");
      await assert.rejects(lstat(join(directory, "last.txt")), /ENOENT/);
    });
  },
);

for (const boundary of [
  { method: "stat", closes: 1, bytes: "" },
  { method: "close", closes: 2, bytes: "created\n" },
] as const) {
  nodeTest(
    `nested fallback closes its descriptor and retains uncertainty after first ${boundary.method} failure`,
    { skip: process.platform === "android" },
    async () => {
      await inTemporaryDirectory(async (directory) => {
        const target = join(await realpath(directory), "missing", "file");
        const originalLink = nodeFs.promises.link;
        const originalOpen = nodeFs.promises.open;
        let closes = 0;
        let closed = false;
        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "link",
              async (...args: Readonly<Parameters<typeof originalLink>>) => {
                if (filePath(args[1]) === target) {
                  throw Object.assign(new Error("forced link failure"), { code: "EPERM" });
                }
                return originalLink(...args);
              },
            );
            mock.method(
              nodeFs.promises,
              "open",
              async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                const handle = await originalOpen(...args);
                if (filePath(args[0]) !== target || args[1] !== "wx") {
                  return handle;
                }
                if (boundary.method === "stat") {
                  mock.method(
                    handle,
                    "stat",
                    async () => {
                      throw new Error("forced first stat failure");
                    },
                    { times: 1 },
                  );
                }
                const close = handle.close.bind(handle);
                mock.method(handle, "close", async () => {
                  closes += 1;
                  if (boundary.method === "close" && closes === 1) {
                    throw new Error("forced first close failure");
                  }
                  await close();
                  closed = true;
                });
                return handle;
              },
            );
          },
          async (module) => {
            const result = await module.writeFiles(
              { files: [{ path: "missing/file", content: "created\n", mode: "create" }] },
              directory,
            );
            assert.match(
              result.details.error ?? "",
              new RegExp(`forced first ${boundary.method} failure`),
            );
            assert.deepEqual(result.details.modifiedFiles, []);
            assert.equal(
              result.details.error?.split("\n").find((line) => line.startsWith("Uncertain paths:")),
              `Uncertain paths: ${target}`,
            );
            assert.deepEqual(
              result.details.files.map(({ path, status }) => ({ path, status })),
              [{ path: join(directory, "missing", "file"), status: "uncertain" }],
            );
          },
        );
        assert.equal(closes, boundary.closes);
        assert.equal(closed, true);
        assert.equal(await readFile(target, "utf8"), boundary.bytes);
      });
    },
  );
}

nodeTest(
  "a failed respelling discloses the whitespace correction committed at the source",
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const source = join(directory, "lower");
      const destination = join(directory, "LOWER");
      await writeFile(source, "  old\n");
      const caseInsensitive =
        nodeFs.statSync(source).ino ===
        nodeFs.statSync(destination, { throwIfNoEntry: false })?.ino;
      if (!caseInsensitive) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }
      const originalRename = nodeFs.promises.rename;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [from, to] = args;
              if (basename(filePath(from)) === "lower" && basename(filePath(to)) === "LOWER") {
                throw Object.assign(new Error("forced respelling failure"), { code: "EIO" });
              }
              return originalRename(...args);
            },
          );
        },
        async (module) => {
          const result = await module.applyPatchToFiles(
            "*** Begin Patch\n*** Update File: lower\n*** Move to: LOWER\n@@\n-old\n+new\n*** End Patch",
            directory,
          );
          assert.match(result.details.error ?? "", /forced respelling failure/);
          assert.match(
            result.summary,
            /Applied corrections: lower: matches\[0\] used whitespace matching/,
          );
          assert.equal(result.summary.split("Applied corrections:").length, 2);
          assert.deepEqual(result.details.modifiedFiles, [await realpath(source)]);
          assert.deepEqual(
            result.details.files.map((file) => file.status),
            ["failed"],
          );
          assert.equal(await readFile(source, "utf8"), "new\n");
          assert.deepEqual(await readdir(directory), ["lower"]);
        },
      );
    });
  },
);

nodeTest("aborting after replacement staging discards all private replacements", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "first"), "old\n");
    await writeFile(join(directory, "second"), "old\n");
    const controller = new AbortController();
    const originalOpen = nodeFs.promises.open;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const [path, flags] = args;
            const handle = await originalOpen(...args);
            if (
              basename(filePath(path)) === "replacement" &&
              flags === (nodeFs.constants.O_RDWR | nodeFs.constants.O_NOFOLLOW)
            ) {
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
          {
            files: [
              { path: "first", mode: "replace", content: "new\n" },
              { path: "second", mode: "replace", content: "old\n" },
            ],
          },
          directory,
          controller.signal,
        );
        assert.equal(controller.signal.aborted, true);
        assert.match(result.details.error ?? "", /Operation aborted/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["failed", "unattempted"],
        );
      },
    );
    assert.deepEqual((await readdir(directory)).sort(), ["first", "second"]);
    assert.equal(await readFile(join(directory, "first"), "utf8"), "old\n");
    assert.equal(await readFile(join(directory, "second"), "utf8"), "old\n");
  });
});

nodeTest("nested publication warnings reach every file in the group once", async () => {
  await inTemporaryDirectory(async (directory) => {
    const parent = await realpath(directory);
    const warning = "forced nested parent sync failure";
    const originalOpen = nodeFs.promises.open;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const handle = await originalOpen(...args);
            if (filePath(args[0]) === parent) {
              mock.method(handle, "sync", async () => {
                throw new Error(warning);
              });
            }
            return handle;
          },
        );
      },
      async (module) => {
        const paths = ["shared/first", "shared/second"];
        const result = await module.writeFiles(
          { files: paths.map((path) => ({ path, mode: "create", content: `${path}\n` })) },
          directory,
        );
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["applied", "applied"],
        );
        assert.deepEqual(
          result.details.files.map(
            (file) => file.warnings.filter((text) => text.includes(warning)).length,
          ),
          [1, 1],
        );
        assert.equal(result.summary.split(warning).length, 2);
        assert.deepEqual(
          result.details.modifiedFiles,
          paths.map((path) => join(parent, path)),
        );
        for (const path of paths) {
          assert.equal(await readFile(join(directory, path), "utf8"), `${path}\n`);
        }
      },
    );
  });
});

nodeTest(
  "partially committed move warnings surface and deduplicate after punctuation normalization",
  () => {
    const cwd = "/work";
    const source = "/work/lower.txt";
    const destination = "/work/LOWER.txt";
    const inputs: readonly MutationInput[] = [
      {
        kind: "patch",
        path: "lower.txt",
        patch: { kind: "update", path: "lower.txt", moveTo: "LOWER.txt", chunks: [] },
      },
    ];
    const plan: ReceiptPlan = {
      inputPath: source,
      displayPath: "lower.txt",
      operation: "move",
      matches: [],
      bytesBefore: 4,
      bytesAfter: 4,
      committedPaths: [source, destination],
      moveTo: destination,
    };
    const receipts = new BatchReceipts(inputs, cwd, false, (path) => join(cwd, path));
    receipts.warnings(0, ["  parent sync failed  ", "   "]);
    const publishError = new PublicationError(
      "rename failed",
      [source],
      [destination, destination],
    );
    const failure = receipts.publicationFailure(publishError, 0, [0], new Map([[0, plan]]));

    assert.deepEqual(receipts.completedWarnings(), ["  parent sync failed  ", "   "]);
    assert.doesNotMatch(failure.message, /Earlier warnings from completed files/);
    assert.match(
      failure.message,
      /\nWarnings from partially committed files: parent sync failed\.$/,
    );
    assert.equal(
      failure.message.split("\n").find((line) => line.startsWith("Uncertain paths:")),
      `Uncertain paths: ${destination}`,
    );

    // failedExecution must not append a duplicate warning when message already includes it normalized.
    const executed = failedExecution(failure, false, [], cwd);
    assert.equal(executed.summary.split("parent sync failed.").length - 1, 1);
    assert.doesNotMatch(executed.summary, /\n\nWarnings:/);

    // When a BatchPublicationError message omits the warning, failedExecution surfaces it once.
    const bareFailure = new BatchPublicationError(
      "rename failed",
      failure.details,
      failure.partiallyCommittedMoves,
    );
    const bareExecuted = failedExecution(bareFailure, false, [], cwd);
    assert.match(bareExecuted.summary, /\n\nWarnings: parent sync failed\.$/);
  },
);

nodeTest(
  "single-file pre-commit replacement preparation failure does not claim publication started",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "single.txt");
      await writeFile(target, "before\n");
      const originalMkdir = nodeFs.promises.mkdir;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              if (basename(filePath(args[0])).startsWith(".pi-apply-edits-")) {
                throw Object.assign(new Error("forced staging failure"), { code: "EACCES" });
              }
              return originalMkdir(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "single.txt", content: "after\n", mode: "replace" }] },
            directory,
          );
          assert.match(result.details.error ?? "", /^files\[0\]: .*No changes were written\.$/);
          assert.doesNotMatch(result.details.error ?? "", /failed while publishing after 0/);
          assert.deepEqual(result.details.modifiedFiles, []);
          assert.deepEqual(
            result.details.files.map((file) => file.status),
            ["failed"],
          );
        },
      );
      assert.equal(await readFile(target, "utf8"), "before\n");
    });
  },
);
