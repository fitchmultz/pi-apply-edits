import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { chmod, link, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { publishNewFile } from "../src/file-system.ts";
import { filePath, inCanonicalTemporaryDirectory } from "./editing-support.ts";
import { existingText, fileOutcomes, refuseLinkTo } from "./publication-support.ts";
import { withRacingEditing, withRacingFileSystem } from "./racing.ts";

nodeTest(
  "nested create rejects metadata changed after link or copy",
  { skip: process.platform === "win32" || process.platform === "android" },
  async (t) => {
    for (const strategy of ["link", "copy"] as const) {
      await t.test(strategy, async () => {
        await inCanonicalTemporaryDirectory(async (root) => {
          const target = join(root, "missing", "file");
          const expected = {
            message: /(?:Staged create file|Created file) changed during publication/,
            modifiedFiles: [],
            uncertainFiles: [target],
          };
          const hooks = {
            async afterFilePublish({ target: published }: { readonly target: string }) {
              await chmod(published, 0o700);
            },
          };
          if (strategy === "link") {
            await assert.rejects(
              publishNewFile(target, Buffer.from("payload"), undefined, undefined, hooks),
              expected,
            );
          } else {
            await withRacingFileSystem(
              (mock) => refuseLinkTo(mock, target),
              async (module) => {
                await assert.rejects(
                  module.publishNewFile(
                    target,
                    Buffer.from("payload"),
                    undefined,
                    undefined,
                    hooks,
                  ),
                  expected,
                );
              },
            );
          }
          assert.equal(await readFile(target, "utf8"), "payload");
          assert.equal((await stat(target)).mode & 0o777, 0o700);
        });
      });
    }
  },
);

nodeTest(
  "nested copy fallback removes only an incomplete target it still owns",
  { skip: process.platform === "android" },
  async (t) => {
    for (const { step, content, entries } of [
      { step: "write", content: null, entries: 0 },
      { step: "edited write", content: "external", entries: 2 },
      { step: "displaced write", content: "external", entries: 3 },
      { step: "chmod write", content: "comp", entries: 2 },
      { step: "linked write", content: "comp", entries: 3 },
      { step: "sync", content: "complete", entries: 2 },
      { step: "close", content: "complete", entries: 2 },
    ] as const) {
      const skip = process.platform === "win32" && step === "chmod write";
      await t.test(step, { skip }, async () => {
        await inCanonicalTemporaryDirectory(async (root) => {
          const target = join(root, "missing", "file");
          const displaced = join(root, "displaced");
          const originalOpen = nodeFs.promises.open;
          let failed = false;
          await withRacingEditing(
            (mock) => {
              refuseLinkTo(mock, target);
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                  const handle = await originalOpen(...args);
                  if (filePath(args[0]) === target && args[1] === "wx") {
                    if (step === "sync" || step === "close") {
                      const original = handle[step].bind(handle);
                      mock.method(handle, step, async () => {
                        await original();
                        failed = true;
                        throw new Error(`forced ${step} failure`);
                      });
                    } else {
                      mock.method(handle, "writeFile", async () => {
                        await handle.write("comp");
                        if (step === "edited write") {
                          await writeFile(target, "external");
                        } else if (step === "displaced write") {
                          await rename(target, displaced);
                          await writeFile(target, "external");
                        } else if (step === "chmod write") {
                          await chmod(target, 0o700);
                        } else if (step === "linked write") {
                          await link(target, displaced);
                        }
                        failed = true;
                        throw new Error(`forced ${step} failure`);
                      });
                    }
                  }
                  return handle;
                },
              );
            },
            async (module) => {
              const result = await module.writeFiles(
                { files: [{ path: "missing/file", content: "complete", mode: "create" }] },
                root,
              );
              assert.match(result.details.error ?? "", new RegExp(`forced ${step} failure`));
              assert.deepEqual(result.details.modifiedFiles, []);
              assert.deepEqual(fileOutcomes(result.details), [
                {
                  path: target,
                  status: step === "write" ? "failed" : "uncertain",
                  editsApplied: 0,
                },
              ]);
            },
          );
          assert.equal(failed, true);
          assert.equal(await existingText(target), content);
          const otherPath = step === "displaced write" || step === "linked write";
          assert.equal(
            otherPath ? await readFile(displaced, "utf8") : null,
            otherPath ? "comp" : null,
          );
          assert.equal(
            step === "chmod write" ? (await stat(target)).mode & 0o777 : null,
            step === "chmod write" ? 0o700 : null,
          );
          assert.equal((await readdir(root)).length, entries);
        });
      });
    }
  },
);

nodeTest(
  "nested fallback verifies the copy across hooks and retains pre-write edits or the primary abort",
  { skip: process.platform === "android" },
  async (t) => {
    for (const race of [
      "no hook",
      "after hook",
      "initial edit",
      "quarantine edit",
      "abort and bad close",
    ] as const) {
      await t.test(race, async () =>
        inCanonicalTemporaryDirectory(async (root) => {
          const target = join(root, "missing", "file");
          const controller = new AbortController();
          const originalOpen = nodeFs.promises.open;
          const originalRename = nodeFs.promises.rename;
          let reads = 0;
          await withRacingFileSystem(
            (mock) => {
              refuseLinkTo(mock, target);
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Parameters<typeof originalOpen>) => {
                  const handle = await originalOpen(...args);
                  if (filePath(args[0]) !== target) {
                    return handle;
                  }
                  if (typeof args[1] === "number") {
                    reads++;
                  }
                  if (args[1] !== "wx" || race === "no hook" || race === "after hook") {
                    return handle;
                  }
                  const originalStat = handle.stat.bind(handle);
                  const close = handle.close.bind(handle);
                  mock.method(
                    handle,
                    "stat",
                    async (...statArgs: Parameters<typeof originalStat>) => {
                      const stats = await originalStat(...statArgs);
                      if (race === "initial edit") {
                        await writeFile(target, "outside");
                      }
                      controller.abort();
                      return stats;
                    },
                  );
                  mock.method(handle, "close", async () => {
                    await close();
                    throw new Error("secondary close failure");
                  });
                  return handle;
                },
              );
              mock.method(
                nodeFs.promises,
                "rename",
                async (...args: Parameters<typeof originalRename>) => {
                  if (filePath(args[0]) === target && race === "quarantine edit") {
                    await writeFile(target, "outside");
                  }
                  await originalRename(...args);
                },
              );
            },
            async (module) => {
              const plan = await module.planNewFile(target);
              const prepared = await module.preparePlannedNestedFiles(
                [{ plan, bytes: Buffer.from("payload") }],
                undefined,
                race === "after hook"
                  ? { afterFilePublish: () => writeFile(target, "outside") }
                  : undefined,
              );
              const result = await module
                .publishPreparedNestedFiles(prepared, controller.signal)
                .then(
                  (warnings) => ({ message: warnings.join(" "), uncertain: [] }),
                  (error: unknown) => {
                    assert(error instanceof Error);
                    return {
                      message: error.message,
                      uncertain: "uncertainFiles" in error ? error.uncertainFiles : [],
                    };
                  },
                );
              const expected = {
                "no hook": {
                  pattern: /exclusive create fallback/,
                  target: "payload",
                  reads: 1,
                  uncertain: [],
                },
                "after hook": {
                  pattern: /Created file changed/,
                  target: "outside",
                  reads: 2,
                  uncertain: [target],
                },
                "initial edit": {
                  pattern: /Created file path changed/,
                  target: "outside",
                  reads: 0,
                  uncertain: [target],
                },
                "quarantine edit": {
                  pattern: /Operation aborted.*Cleanup was incomplete/s,
                  target: null,
                  reads: 0,
                  uncertain: [target],
                },
                "abort and bad close": {
                  pattern: /Operation aborted before file content was committed/,
                  target: null,
                  reads: 0,
                  uncertain: [],
                },
              }[race];
              assert.doesNotMatch(result.message, /secondary close failure/);
              assert.match(result.message, expected.pattern);
              assert.deepEqual(result.uncertain, expected.uncertain);
              assert.equal(await existingText(target), expected.target);
              const siblings = nodeFs.existsSync(dirname(target))
                ? await readdir(dirname(target))
                : [];
              const quarantine = siblings.find((name) => name.endsWith(".tmpdir"));
              assert.equal(
                quarantine === undefined
                  ? null
                  : await existingText(join(dirname(target), quarantine, "entry")),
                race === "quarantine edit" ? "outside" : null,
              );
              assert.equal(reads, expected.reads);
            },
          );
        }),
      );
    }
  },
);
