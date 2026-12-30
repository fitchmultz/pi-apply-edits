import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  discardPreparedNestedFiles,
  planNewFile,
  preparePlannedNestedFiles,
  publishNewFile,
  publishPreparedNestedFiles,
} from "../src/file-system.ts";
import { withRacingFileSystem, withRacingEditing } from "./racing.ts";
import { filePath, inTemporaryDirectory } from "./editing-support.ts";
import { existingText, openFakeAndroidEnvironment, refuseLinkTo } from "./publication-support.ts";

async function withFakeAndroidEnvironment(run: (bin: string) => Promise<void>): Promise<void> {
  const env = await openFakeAndroidEnvironment();
  try {
    await run(env.bin);
  } finally {
    await env.close();
  }
}

nodeTest(
  "planned nested create never replaces a directory appearing at final reservation",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "missing", "child.txt");
      const plan = await planNewFile(target);
      let appearedStats: Awaited<ReturnType<typeof lstat>> | undefined;

      await assert.rejects(
        publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
          beforeRootReserve: async ({ target: publishRoot }) => {
            await mkdir(publishRoot);
            appearedStats = await lstat(publishRoot);
          },
        }),
        /Create parent changed after planning/,
      );

      const current = await lstat(join(directory, "missing"));
      assert.equal(current.ino, appearedStats?.ino);
      assert.deepEqual(await readdir(join(directory, "missing")), []);
      assert.equal(
        (await readdir(directory)).some((name) => name.startsWith(".pi-apply-edits-")),
        false,
      );
    });
  },
);

nodeTest(
  "planned nested create preserves an entry appearing inside its reserved root",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const firstPlan = await planNewFile(join(directory, "shared", "a.txt"));
      const secondPlan = await planNewFile(join(directory, "shared", "b.txt"));
      const prepared = await preparePlannedNestedFiles(
        [
          { plan: firstPlan, bytes: Buffer.from("A\n") },
          { plan: secondPlan, bytes: Buffer.from("B\n") },
        ],
        undefined,
        {
          afterRootReserve: async ({ target: publishRoot }) => {
            await writeFile(join(publishRoot, "b.txt"), "EXTERNAL\n");
          },
        },
      );

      await assert.rejects(
        publishPreparedNestedFiles(prepared),
        /File appeared before create.*Partial create publication retained 1 file.*private staging remains/s,
      );

      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/b.txt"), "utf8"), "EXTERNAL\n");
      assert.equal(await readFile(join(prepared.staging, "a.txt"), "utf8"), "A\n");
      assert.equal(prepared.discardAttempted, true);
      await discardPreparedNestedFiles(prepared);
      await discardPreparedNestedFiles(prepared);
      assert.equal(await readFile(join(prepared.staging, "a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      await rm(join(directory, "shared"), { recursive: true });
      await rm(prepared.container, { recursive: true });
    });
  },
);

nodeTest("planned nested create rejects staged content tampering", async () => {
  await inTemporaryDirectory(async (directory) => {
    const inputPath = join(directory, "missing", "nested", "child.txt");
    const plan = await planNewFile(inputPath);
    let staging = "";

    await assert.rejects(
      publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
        beforeDirectoryCommit: async (paths) => {
          staging = paths.staging;
          await writeFile(join(staging, "nested", "child.txt"), "tampered\n");
        },
      }),
      /Staged create file changed before publish/,
    );
    await assert.rejects(readFile(inputPath, "utf8"), /ENOENT/);
    await rm(staging, { recursive: true });
  });
});

nodeTest(
  "initial nested inspection preserves foreign entries",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const change of [
      "unexpected entry",
      "same-content substitution",
      "new hard link",
      "change during stable read",
      "symlink before open",
    ]) {
      await t.test(change, async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const originalLstat = nodeFs.promises.lstat;
          const originalOpen = nodeFs.promises.open;
          let stagedFile = "";
          let evidence = "";
          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "lstat",
                async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                  const stats = await originalLstat(...args);
                  if (filePath(args[0]) === stagedFile && evidence === "") {
                    if (change === "same-content substitution") {
                      evidence = stagedFile;
                      await rename(stagedFile, join(root, "original"));
                      await writeFile(stagedFile, "payload");
                    } else if (change === "new hard link") {
                      evidence = stagedFile;
                      await link(stagedFile, join(root, "alias"));
                    }
                  }
                  return stats;
                },
              );
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                  const inspecting = filePath(args[0]) === stagedFile && evidence === "";
                  if (inspecting && change === "symlink before open") {
                    evidence = stagedFile;
                    const original = join(root, "original");
                    await rename(stagedFile, original);
                    await symlink(original, stagedFile);
                  }
                  const handle = await originalOpen(...args);
                  if (inspecting && change === "change during stable read") {
                    evidence = stagedFile;
                    const originalRead = handle.readFile.bind(handle);
                    mock.method(handle, "readFile", async () => {
                      const bytes = await originalRead();
                      await chmod(stagedFile, 0o700);
                      return bytes;
                    });
                  }
                  return handle;
                },
              );
            },
            async (module) => {
              const target = join(root, "missing", "file");
              const plan = await module.planNewFile(target);
              await assert.rejects(
                module.preparePlannedNestedFiles(
                  [{ plan, bytes: Buffer.from("payload") }],
                  undefined,
                  {
                    async deferParentSync(path) {
                      if (basename(path) === "publish") {
                        stagedFile = join(path, "file");
                        if (change === "unexpected entry") {
                          evidence = join(path, "foreign");
                          await writeFile(evidence, "payload");
                        }
                      }
                    },
                  },
                ),
                /Staged create (?:tree contains an unexpected entry|file changed before publish).*staging container was left untouched/s,
              );
              await assert.rejects(lstat(target), /ENOENT/);
            },
          );
          assert.equal(await readFile(evidence, "utf8"), "payload");
        });
      });
    }
  },
);

nodeTest(
  "transient staging I/O failure allows cleanup unless the private directory changed",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const changed of [false, true]) {
      await t.test(changed ? "changed staging directory" : "unchanged staging", async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const originalOpen = nodeFs.promises.open;
          const transient = Object.assign(new Error("transient staging I/O failure"), {
            code: "EIO",
          });
          let stagedFile = "";
          let failed = false;
          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                  if (!failed && filePath(args[0]) === stagedFile) {
                    failed = true;
                    if (changed) {
                      const staging = dirname(stagedFile);
                      await chmod(staging, ((await stat(staging)).mode & 0o777) ^ 0o020);
                    }
                    throw transient;
                  }
                  return originalOpen(...args);
                },
              );
            },
            async (module) => {
              const plan = await module.planNewFile(join(root, "missing", "file"));
              await assert.rejects(
                module.preparePlannedNestedFiles(
                  [{ plan, bytes: Buffer.from("payload") }],
                  undefined,
                  {
                    deferParentSync(path) {
                      if (basename(path) === "publish") {
                        stagedFile = join(path, "file");
                      }
                      return Promise.resolve();
                    },
                  },
                ),
                changed
                  ? /transient staging I\/O failure.*directory changed after validation and was preserved/s
                  : (error: unknown) => error === transient,
              );
            },
          );
          assert.equal(failed, true);
          assert.equal((await readdir(root)).length, changed ? 1 : 0);
          const quarantinedFile = join(dirname(dirname(stagedFile)), "q", "file");
          assert.equal(
            changed ? await readFile(quarantinedFile, "utf8") : null,
            changed ? "payload" : null,
          );
        });
      });
    }
  },
);

nodeTest("planned nested cleanup leaves a swapped-in directory untouched", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "missing", "child.txt");
    const victim = join(directory, "victim");
    await mkdir(victim);
    await writeFile(join(victim, "important.txt"), "KEEP\n");
    const plan = await planNewFile(target);
    let staging = "";
    let displaced = "";

    await assert.rejects(
      publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
        beforeDirectoryPublish: async (paths) => {
          staging = paths.staging;
          displaced = `${staging}.saved`;
          await rename(staging, displaced);
          await rename(victim, staging);
        },
      }),
      /Staged create entry changed.*Cleanup was incomplete/s,
    );

    assert.equal(await readFile(join(staging, "important.txt"), "utf8"), "KEEP\n");
    assert.equal(await readFile(join(displaced, "child.txt"), "utf8"), "created\n");
    await assert.rejects(readFile(target), /ENOENT/);
    await rm(staging, { recursive: true });
    await rm(displaced, { recursive: true });
  });
});

nodeTest("planned nested create revalidates its ancestor at final root reservation", async () => {
  await inTemporaryDirectory(async (directory) => {
    const ancestor = join(directory, "ancestor");
    const moved = join(directory, "moved");
    const target = join(ancestor, "missing", "child.txt");
    await mkdir(ancestor);
    const plan = await planNewFile(target);

    await assert.rejects(
      publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
        beforeRootReserve: async () => {
          await rename(ancestor, moved);
          await mkdir(ancestor);
        },
      }),
      /Create parent changed after planning.*Cleanup was incomplete/s,
    );

    await assert.rejects(readFile(target), /ENOENT/);
    await assert.rejects(readFile(join(moved, "missing", "child.txt")), /ENOENT/);
    await rm(moved, { recursive: true });
  });
});

nodeTest(
  "nested finalization does not inherit setgid from a substituted ancestor",
  { skip: process.platform === "win32" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const root = await realpath(directory);
      const ancestor = join(root, "ancestor");
      const displaced = join(root, "displaced");
      const publishRoot = join(ancestor, "missing");
      const target = join(publishRoot, "file");
      await mkdir(ancestor);
      const originalStat = nodeFs.promises.stat;
      let published = false;
      let swapped = false;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "stat",
            async (...args: Readonly<Parameters<typeof originalStat>>) => {
              if (published && !swapped && filePath(args[0]) === ancestor) {
                swapped = true;
                await rename(ancestor, displaced);
                await mkdir(ancestor, { mode: 0o700 });
                await chmod(ancestor, 0o2700);
                await rename(join(displaced, "missing"), publishRoot);
              }
              return originalStat(...args);
            },
          );
        },
        async (module) => {
          await assert.rejects(
            module.publishNewFile(target, Buffer.from("payload"), undefined, undefined, {
              afterFilePublish() {
                published = true;
              },
            }),
            { message: /Create parent changed during publication/, modifiedFiles: [target] },
          );
        },
      );
      assert.equal(swapped, true);
      assert.equal(await readFile(target, "utf8"), "payload");
      assert.equal((await stat(publishRoot)).mode & 0o2000, 0);
      assert.equal((await stat(ancestor)).mode & 0o2000, 0o2000);
    });
  },
);

nodeTest("planned nested create preserves inherited setgid directory mode", async () => {
  await inTemporaryDirectory(async (directory) => {
    const parent = join(directory, "setgid-parent");
    const target = join(parent, "missing", "child.txt");
    await mkdir(parent);
    await chmod(parent, 0o2775);
    const plan = await planNewFile(target);

    await publishNewFile(target, Buffer.from("created\n"), undefined, plan);

    assert.equal((await stat(join(parent, "missing"))).mode & 0o2000, 0o2000);
  });
});

nodeTest(
  "planned nested create rejects a replaced ancestor immediately before commit",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const parent = join(directory, "parent");
      const moved = join(directory, "moved");
      const target = join(parent, "missing", "child.txt");
      await mkdir(parent);
      const plan = await planNewFile(target);

      await assert.rejects(
        publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
          beforeDirectoryCommit: async () => {
            await rename(parent, moved);
            await mkdir(parent);
          },
        }),
        /Create parent changed after planning/,
      );

      await assert.rejects(readFile(target), /ENOENT/);
      await assert.rejects(readFile(join(moved, "missing", "child.txt")), /ENOENT/);
    });
  },
);

nodeTest("planned nested create honors an abort from the final commit hook", async () => {
  await inTemporaryDirectory(async (directory) => {
    const inputPath = join(directory, "missing", "child.txt");
    const plan = await planNewFile(inputPath);
    const controller = new AbortController();

    await assert.rejects(
      publishNewFile(inputPath, Buffer.from("created\n"), controller.signal, plan, {
        beforeDirectoryCommit: () => controller.abort(),
      }),
      /Operation aborted before file content was committed/,
    );
    await assert.rejects(readFile(inputPath), /ENOENT/);
  });
});

nodeTest(
  "nested discard is idempotent and later prepared groups can still be cleaned",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const firstPlan = await planNewFile(join(directory, "first", "child.txt"));
      const secondPlan = await planNewFile(join(directory, "second", "child.txt"));
      const controller = new AbortController();
      const first = await preparePlannedNestedFiles(
        [{ plan: firstPlan, bytes: Buffer.from("first\n") }],
        undefined,
        { beforeDirectoryCommit: () => controller.abort() },
      );
      const second = await preparePlannedNestedFiles([
        { plan: secondPlan, bytes: Buffer.from("second\n") },
      ]);

      await assert.rejects(
        publishPreparedNestedFiles(first, controller.signal),
        /Operation aborted before file content was committed/,
      );
      await discardPreparedNestedFiles(first);
      await discardPreparedNestedFiles(second);

      assert.equal(first.discardAttempted, true);
      assert.equal(second.discardAttempted, true);
      await assert.rejects(lstat(first.container), /ENOENT/);
      await assert.rejects(lstat(second.container), /ENOENT/);
    });
  },
);

nodeTest(
  "nested discard leaves the container untouched when cleanupBlocked names a path",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const plan = await planNewFile(join(directory, "missing", "child.txt"));
      const prepared = await preparePlannedNestedFiles([{ plan, bytes: Buffer.from("staged\n") }]);
      // As in v1.1.0, the public field holds the path whose ownership blocks cleanup.
      prepared.cleanupBlocked = prepared.staging;

      await assert.rejects(discardPreparedNestedFiles(prepared), {
        message: `Staging cleanup was skipped because ${prepared.staging} is not owned by this user; the staging container was left untouched at ${prepared.container}`,
      });
      assert.equal(prepared.discardAttempted, true);
      // Clearing the block does not turn a previous failed attempt into cleanup authority.
      prepared.cleanupBlocked = undefined;
      await discardPreparedNestedFiles(prepared);
      await discardPreparedNestedFiles(prepared);
      assert.equal(await readFile(join(prepared.staging, "child.txt"), "utf8"), "staged\n");
    });
  },
);

nodeTest(
  "nested owner honors explicit resets of writable cleanup compatibility flags",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const plan = await planNewFile(join(directory, "missing", "child.txt"));
      const entries = [{ plan, bytes: Buffer.from("staged\n") }];
      const hooks = {};
      const prepared = await preparePlannedNestedFiles(entries, undefined, hooks);
      assert.equal(prepared.entries, entries);
      assert.equal(prepared.firstPlan, plan);
      assert.equal(prepared.hooks, hooks);
      prepared.published = true;
      await discardPreparedNestedFiles(prepared);
      assert.equal(prepared.discardAttempted, false);
      assert.equal(await readFile(join(prepared.staging, "child.txt"), "utf8"), "staged\n");
      prepared.published = false;
      prepared.discardAttempted = true;
      await discardPreparedNestedFiles(prepared);
      assert.equal(prepared.discardAttempted, true);
      assert.equal(await readFile(join(prepared.staging, "child.txt"), "utf8"), "staged\n");
      prepared.discardAttempted = false;
      await discardPreparedNestedFiles(prepared);
      assert.equal(prepared.discardAttempted, true);
      await assert.rejects(lstat(prepared.container), /ENOENT/);
    });
  },
);

nodeTest("planned nested create rejects staged symbolic links", async () => {
  await inTemporaryDirectory(async (directory) => {
    const inputPath = join(directory, "missing", "nested", "child.txt");
    const outside = join(directory, "outside.txt");
    await writeFile(outside, "outside\n");
    const plan = await planNewFile(inputPath);
    let staging = "";

    await assert.rejects(
      publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
        beforeDirectoryPublish: async (paths) => {
          staging = paths.staging;
          const staged = join(staging, "nested", "child.txt");
          await unlink(staged);
          await symlink(outside, staged);
        },
      }),
      /(?:contains a symbolic link|Staged create entry changed)/,
    );
    assert.equal(await readFile(outside, "utf8"), "outside\n");
    await assert.rejects(readFile(inputPath, "utf8"), /ENOENT/);
    await rm(staging, { recursive: true });
  });
});

nodeTest(
  "planned nested create never follows a parent symlink appearing after validation",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const outside = join(directory, "outside");
      const gate = join(directory, "gate");
      const inputPath = join(gate, "sub", "child.txt");
      await mkdir(outside);
      const plan = await planNewFile(inputPath);

      await assert.rejects(
        () =>
          publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
            beforeDirectoryPublish: async () => symlink(outside, gate),
          }),
        /Create parent changed after planning/,
      );

      await assert.rejects(() => readFile(join(outside, "sub", "child.txt"), "utf8"), /ENOENT/);
      assert.equal((await lstat(gate)).isSymbolicLink(), true);
      assert.equal(
        (await readdir(directory)).some((name) => name.startsWith(".pi-apply-edits-")),
        false,
      );
    });
  },
);

nodeTest("ancestor replacement leaves displaced private staging for inspection", async () => {
  await inTemporaryDirectory(async (directory) => {
    const ancestor = join(directory, "ancestor");
    const movedAncestor = join(directory, "moved-ancestor");
    const inputPath = join(ancestor, "missing", "child.txt");
    await mkdir(ancestor);
    const plan = await planNewFile(inputPath);
    let staging = "";

    await assert.rejects(
      () =>
        publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
          beforeDirectoryPublish: async (paths) => {
            staging = paths.staging;
            await rename(ancestor, movedAncestor);
            await mkdir(ancestor);
          },
        }),
      /Create parent changed after planning.*Cleanup was incomplete/s,
    );

    const movedContainer = join(movedAncestor, basename(dirname(staging)));
    const movedStaging = join(movedContainer, basename(staging));
    assert.equal(await readFile(join(movedStaging, "child.txt"), "utf8"), "created\n");
    await assert.rejects(readFile(inputPath), /ENOENT/);
    await rm(movedContainer, { recursive: true });
  });
});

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
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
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
              assert.deepEqual(
                result.details.files.map(({ path, status, editsApplied }) => ({
                  path,
                  status,
                  editsApplied,
                })),
                [
                  {
                    path: target,
                    status: step === "write" ? "failed" : "uncertain",
                    editsApplied: 0,
                  },
                ],
              );
            },
          );
          assert.equal(failed, true);
          assert.equal(
            await readFile(target, "utf8").catch((error: unknown) => {
              if (error instanceof Error && "code" in error && error.code === "ENOENT") {
                return null;
              }
              throw error;
            }),
            content,
          );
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
  "nested create rejects metadata changed after link, copy, or atomic move",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const strategy of ["link", "copy", "atomic move"]) {
      await t.test(
        strategy,
        { skip: process.platform === "android" && strategy !== "atomic move" },
        async () => {
          await inTemporaryDirectory(async (directory) => {
            const root = await realpath(directory);
            const target = join(root, "missing", "file");
            const environment =
              strategy === "atomic move"
                ? withFakeAndroidEnvironment
                : (run: () => Promise<void>) => run();
            await environment(() =>
              withRacingFileSystem(
                (mock) => {
                  if (strategy === "copy") {
                    refuseLinkTo(mock, target);
                  }
                },
                async (module) => {
                  await assert.rejects(
                    module.publishNewFile(target, Buffer.from("payload"), undefined, undefined, {
                      async afterFilePublish({ target: published }) {
                        await chmod(published, 0o700);
                      },
                    }),
                    {
                      message: /(?:Staged create file|Created file) changed during publication/,
                      modifiedFiles: [],
                      uncertainFiles: [target],
                    },
                  );
                },
                { native: strategy !== "atomic move" },
              ),
            );
            assert.equal(await readFile(target, "utf8"), "payload");
            assert.equal((await stat(target)).mode & 0o777, 0o700);
          });
        },
      );
    }
  },
);

nodeTest(
  "nested link rollback preserves changes to the target and staging",
  { skip: process.platform === "android" || process.platform === "win32" },
  async (t) => {
    for (const side of ["changed target", "changed staging"]) {
      await t.test(side, async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const publishRoot = join(root, "missing");
          const target = join(publishRoot, "file");
          const originalLstat = nodeFs.promises.lstat;
          const originalRename = nodeFs.promises.rename;
          const originalUnlink = nodeFs.promises.unlink;
          let armed = false;
          let stagedPath = "";
          let quarantined = "";
          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "lstat",
                async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                  if (armed && filePath(args[0]) === publishRoot) {
                    armed = false;
                    if (side === "changed target") {
                      await writeFile(target, "external payload");
                    }
                    throw new Error("forced published directory recheck failure");
                  }
                  return originalLstat(...args);
                },
              );
              mock.method(
                nodeFs.promises,
                "rename",
                async (...args: Readonly<Parameters<typeof originalRename>>) => {
                  await originalRename(...args);
                  if (filePath(args[0]) === target) {
                    quarantined = filePath(args[1]);
                  }
                },
              );
              mock.method(
                nodeFs.promises,
                "unlink",
                async (...args: Readonly<Parameters<typeof originalUnlink>>) => {
                  await originalUnlink(...args);
                  if (side === "changed staging" && filePath(args[0]) === quarantined) {
                    await chmod(stagedPath, 0o700);
                  }
                },
              );
            },
            async (module) => {
              await assert.rejects(
                module.publishNewFile(target, Buffer.from("payload"), undefined, undefined, {
                  beforeFilePublish({ temporary }) {
                    stagedPath = temporary;
                  },
                  afterFilePublish() {
                    armed = true;
                  },
                }),
                {
                  message:
                    side === "changed target"
                      ? /forced published directory recheck failure.*was preserved/s
                      : /forced published directory recheck failure.*Staged create file changed during rollback/s,
                  modifiedFiles: [],
                  uncertainFiles: [target],
                },
              );
            },
          );
          await assert.rejects(lstat(target), /ENOENT/);
          const preserved = side === "changed target" ? quarantined : stagedPath;
          assert.equal(
            await readFile(preserved, "utf8"),
            side === "changed target" ? "external payload" : "payload",
          );
          assert.equal((await stat(preserved)).mode & 0o100, side === "changed target" ? 0 : 0o100);
        });
      });
    }
  },
);

nodeTest(
  "nested create cleanup never follows a swapped directory entry to an unrelated path",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await mkdir(join(directory, "victim"));
      const victim = await realpath(join(directory, "victim"));
      const input = join(directory, "missing", "sub", "child.txt");
      const originalMkdir = nodeFs.promises.mkdir;
      const originalLstat = nodeFs.promises.lstat;
      let publishRoot = "";
      let subdirectory = "";
      let phase = "idle";

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              const [path] = args;
              const mkdirResult = await originalMkdir(...args);
              if (phase === "armed" && filePath(path) === subdirectory) {
                // Replace the just-claimed entry with a link to an unrelated directory.
                await rename(subdirectory, `${subdirectory}.saved`);
                await symlink(victim, subdirectory);
                phase = "move-root";
              }
              return mkdirResult;
            },
          );
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              // Then invalidate the reserved root, so the revalidation guarding it fails and
              // the cleanup branch for the new directory runs.
              if (phase === "move-root" && filePath(path) === publishRoot) {
                phase = "done";
                await rename(publishRoot, `${publishRoot}.moved`);
                await mkdir(publishRoot);
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          await assert.rejects(
            () =>
              module.publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
                afterRootReserve({ target }) {
                  publishRoot = target;
                  subdirectory = join(target, "sub");
                  phase = "armed";
                },
              }),
            /changed identity/,
          );
        },
      );

      // Following the swapped entry would have published into the unrelated directory, or
      // deleted it during cleanup.
      assert.equal((await lstat(victim)).isDirectory(), true);
      assert.deepEqual(await readdir(victim), []);
    });
  },
);

nodeTest(
  "nested publication recheck failure discards owned staging and preserves unrelated entries",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const keep = join(directory, "keep.txt");
      await writeFile(keep, "keep\n");
      const target = join(directory, "missing", "sub", "child.txt");
      let armed = false;

      await withRacingFileSystem(
        (mock) => {
          const access = nodeFs.promises.access;
          mock.method(
            nodeFs.promises,
            "access",
            async (...args: Readonly<Parameters<typeof access>>) => {
              if (armed) {
                throw Object.assign(new Error("forced directory access refusal"), {
                  code: "EACCES",
                });
              }
              return access(...args);
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(target);
          const prepared = await module.preparePlannedNestedFiles([
            { plan, bytes: Buffer.from("created\n") },
          ]);
          assert.equal((await lstat(prepared.container)).isDirectory(), true);
          armed = true;
          await assert.rejects(module.publishPreparedNestedFiles(prepared), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /Directory must be writable/);
            assert.doesNotMatch(error.message, /Cleanup was incomplete/);
            return true;
          });
          armed = false;
          await assert.rejects(lstat(plan.targetPath), /ENOENT/);
        },
      );

      assert.deepEqual(await readdir(directory), ["keep.txt"]);
      assert.equal(await readFile(keep, "utf8"), "keep\n");
    });
  },
);

nodeTest(
  "nested replacement move rollback refreshes staged identity before cleanup",
  { skip: process.platform === "win32" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const source = join(directory, "source.txt");
      const target = join(directory, "missing", "sub", "target.txt");
      let publishRoot = "";
      await writeFile(source, "before\n");
      const originalLstat = nodeFs.promises.lstat;
      let armed = false;
      let publishRootChecks = 0;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const stats = await originalLstat(...args);
              if (armed && filePath(args[0]) === publishRoot) {
                publishRootChecks += 1;
                if (publishRootChecks === 4) {
                  armed = false;
                  return new Proxy(stats, {
                    get(value, property, receiver) {
                      if (property === "ino") {
                        return typeof value.ino === "bigint" ? value.ino + 1n : value.ino + 1;
                      }
                      const entry: unknown = Reflect.get(value, property, receiver);
                      return entry;
                    },
                  });
                }
              }
              return stats;
            },
          );
        },
        async (module) => {
          const entry = await module.captureEntrySnapshot(source);
          const snapshot = await module.captureSnapshot(source);
          assert.ok(entry && snapshot);
          const plan = await module.planEntryMove(entry, target);
          publishRoot = dirname(dirname(plan.destination.targetPath));
          await assert.rejects(
            module.publishEntryMove(plan, { snapshot, bytes: Buffer.from("after\n") }, undefined, {
              beforeCommit() {
                armed = true;
              },
            }),
            (error: unknown) => {
              assert.ok(error instanceof Error);
              assert.match(error.message, /Published create directory changed identity/);
              assert.doesNotMatch(error.message, /Cleanup was incomplete/);
              return true;
            },
          );
        },
      );

      assert.equal(publishRootChecks, 4);
      assert.equal(await readFile(source, "utf8"), "before\n");
      assert.deepEqual(await readdir(directory), ["source.txt"]);
    });
  },
);

nodeTest(
  "nested replacement refresh does not adopt changed staged metadata",
  { skip: process.platform === "win32" || process.platform === "android" },
  async (t) => {
    for (const phase of ["successful move", "failed move", "failed with external staged link"]) {
      await t.test(phase, async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const source = join(root, "source");
          const target = join(root, "missing", "file");
          const externalLink = join(root, "external-link");
          await writeFile(source, "original", { mode: 0o600 });
          let stagedPath = "";
          await withRacingFileSystem(
            () => {},
            async (module) => {
              const entry = await module.captureEntrySnapshot(source);
              const snapshot = await module.captureSnapshot(source);
              assert.ok(entry && snapshot);
              const { destination: plan } = await module.planEntryMove(entry, target);
              const prepared = await module.preparePlannedNestedFiles([
                {
                  plan,
                  bytes: Buffer.from("edited"),
                  move: {
                    entry,
                    snapshot,
                    hooks: {
                      async beforeCommit() {
                        if (phase !== "successful move") {
                          if (phase === "failed move") {
                            await chmod(stagedPath, 0o700);
                          } else {
                            await link(stagedPath, externalLink);
                          }
                          throw new Error("forced move failure");
                        }
                      },
                      async beforeSourceDelete() {
                        await chmod(stagedPath, 0o700);
                      },
                    },
                  },
                },
              ]);
              stagedPath = join(prepared.staging, "file");
              await assert.rejects(
                module.publishPreparedNestedFiles(prepared),
                phase !== "successful move"
                  ? /forced move failure.*Cleanup was incomplete.*Staged create (?:entry|file) changed/s
                  : {
                      message: /Staged create file changed during publication/,
                      modifiedFiles: [target, source],
                    },
              );
              const remaining = phase !== "successful move" ? source : target;
              const removed = phase !== "successful move" ? target : source;
              await assert.rejects(lstat(removed), /ENOENT/);
              assert.equal(
                await readFile(remaining, "utf8"),
                phase !== "successful move" ? "original" : "edited",
              );
            },
          );
          assert.equal(await readFile(stagedPath, "utf8"), "edited");
          const linked = phase === "failed with external staged link";
          assert.equal(await existingText(externalLink), linked ? "edited" : null);
          const stagedStats = await lstat(stagedPath);
          assert.equal(stagedStats.mode & 0o777, linked ? 0o600 : 0o700);
          assert.equal(stagedStats.nlink, phase === "failed move" ? 1 : 2);
        });
      });
    }
  },
);

nodeTest(
  "nested fallback verifies the copy across hooks and retains pre-write edits or the primary abort",
  {
    skip: process.platform === "android",
  },
  async (t) => {
    for (const race of [
      "no hook",
      "after hook",
      "initial edit",
      "quarantine edit",
      "abort and bad close",
    ] as const) {
      await t.test(race, async () =>
        inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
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

nodeTest(
  "nested publication refuses missing ownership before reservation and reports vanished reserved directories",
  async (t) => {
    for (const race of ["missing identities", "reserved directory moved"] as const) {
      await t.test(race, async () =>
        inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const target = join(root, "new", "file");
          const escaped = join(root, "escaped");
          const plan = await planNewFile(target);
          let reserved = false;
          const prepared = await preparePlannedNestedFiles(
            [{ plan, bytes: Buffer.from("payload") }],
            undefined,
            {
              async afterRootReserve({ target: reservedRoot }) {
                reserved = true;
                if (race === "reserved directory moved") {
                  await rename(reservedRoot, escaped);
                  throw new Error("injected reservation failure");
                }
              },
            },
          );
          if (race === "missing identities") {
            prepared.stagedIdentities = undefined;
          }
          await assert.rejects(
            publishPreparedNestedFiles(prepared),
            race === "missing identities"
              ? /Staged create identities were not recorded/
              : /injected reservation failure.*Cleanup was incomplete.*location is uncertain/s,
          );
          assert.equal(reserved, race === "reserved directory moved");
          await assert.rejects(lstat(target), /ENOENT/);
          assert.deepEqual(
            await readdir(root),
            race === "reserved directory moved" ? ["escaped"] : [],
          );
        }),
      );
    }
  },
);

nodeTest(
  "discard compatibility resets cannot start a second in-flight staging cleanup",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const arrived = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      let staging = "";
      let attempts = 0;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Parameters<typeof originalRename>) => {
              if (filePath(args[0]) === staging && ++attempts === 1) {
                arrived.resolve(undefined);
                await release.promise;
              }
              await originalRename(...args);
            },
          );
        },
        async () => {
          const plan = await planNewFile(join(directory, "new", "file"));
          const prepared = await preparePlannedNestedFiles([
            { plan, bytes: Buffer.from("payload") },
          ]);
          staging = prepared.staging;
          const first = discardPreparedNestedFiles(prepared);
          await arrived.promise;
          prepared.discardAttempted = false;
          try {
            assert.equal(prepared.discardAttempted, true);
            await discardPreparedNestedFiles(prepared);
          } finally {
            release.resolve(undefined);
            await first;
          }
          assert.equal(attempts, 1);
          await assert.rejects(lstat(prepared.container), /ENOENT/);
        },
      );
    });
  },
);

nodeTest(
  "staging rejects missing expected empty directories and avoids opening substituted files",
  async (t) => {
    for (const race of ["empty directory escaped", "same-byte file substituted"] as const) {
      await t.test(race, async () =>
        inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const escaped = join(root, "escaped");
          const destination = `${root}/missing/walk/../file`;
          const bytes = Buffer.from("payload");
          const originalOpen = nodeFs.promises.open;
          const originalLstat = nodeFs.promises.lstat;
          let newPath = "";
          let reads = 0;
          let moved = false;
          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "lstat",
                async (...args: Parameters<typeof originalLstat>) => {
                  if (!moved && filePath(args[0]) === newPath) {
                    await rename(newPath, escaped);
                    await writeFile(newPath, bytes);
                    moved = true;
                  }
                  return originalLstat(...args);
                },
              );
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Parameters<typeof originalOpen>) => {
                  if (moved && filePath(args[0]) === newPath) {
                    reads++;
                  }
                  return originalOpen(...args);
                },
              );
            },
            async (module) => {
              const plan = await module.planNewFile(destination);
              const preparing = module.preparePlannedNestedFiles([{ plan, bytes }], undefined, {
                async deferParentSync(path) {
                  if (race === "empty directory escaped" && basename(path) === "walk") {
                    await rename(path, escaped);
                    moved = true;
                  }
                },
                beforeDirectoryPublish({ staging }) {
                  if (race === "same-byte file substituted") {
                    newPath = join(staging, "file");
                  }
                },
              });
              const emptyDirectory = race === "empty directory escaped";
              await assert.rejects(
                preparing.then((prepared) => module.publishPreparedNestedFiles(prepared)),
                emptyDirectory
                  ? /Staged create tree is incomplete/
                  : /Staged create file changed before publish/,
              );
              assert.equal((await lstat(escaped)).isDirectory(), emptyDirectory);
              assert.equal(await existingText(newPath), emptyDirectory ? null : "payload");
              assert.equal(
                emptyDirectory ? null : await readFile(escaped, "utf8"),
                emptyDirectory ? null : "payload",
              );
              assert.equal(reads, 0);
              assert.equal(moved, true);
              await assert.rejects(lstat(join(root, "missing")), /ENOENT/);
            },
          );
        }),
      );
    }
  },
);

nodeTest(
  "nested move uses the reserved traversal directory without trying to create it again",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const root = await realpath(directory);
      const source = join(root, "source");
      const walk = join(root, "new", "walk");
      const target = join(root, "new", "file");
      const originalMkdir = nodeFs.promises.mkdir;
      const originalOpen = nodeFs.promises.open;
      await writeFile(source, "original");
      let reservations = 0;
      let bodyReads = 0;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Parameters<typeof originalMkdir>) => {
              if (filePath(args[0]) === walk) {
                reservations++;
              }
              return originalMkdir(...args);
            },
          );
          mock.method(nodeFs.promises, "open", (...args: Parameters<typeof originalOpen>) => {
            if ([source, target].includes(filePath(args[0]))) {
              bodyReads++;
              return Promise.reject(
                Object.assign(new Error("pure move cannot read the file"), { code: "EACCES" }),
              );
            }
            return originalOpen(...args);
          });
        },
        async (module) => {
          const entry = await module.captureEntrySnapshot(source);
          assert(entry);
          const plan = await module.planEntryMove(entry, `${walk}/../file`);
          assert.deepEqual(await module.publishEntryMove(plan), []);
          assert.equal(reservations, 1);
          assert.equal(bodyReads, 0);
          assert.equal(await readFile(`${walk}/../file`, "utf8"), "original");
          await assert.rejects(lstat(source), /ENOENT/);
        },
      );
    });
  },
);
