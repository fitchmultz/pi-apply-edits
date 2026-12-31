import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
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
import {
  filePath,
  inCanonicalTemporaryDirectory,
  inTemporaryDirectory,
} from "./editing-support.ts";
import { existingText } from "./publication-support.ts";
import { withRacingFileSystem } from "./racing.ts";

nodeTest("planned nested create rejects a replaced ancestor at each commit boundary", async (t) => {
  for (const boundary of [
    "beforeDirectoryPublish",
    "beforeDirectoryCommit",
    "beforeRootReserve",
  ] as const) {
    await t.test(boundary, async () => {
      await inTemporaryDirectory(async (directory) => {
        const ancestor = join(directory, "ancestor");
        const moved = join(directory, "moved");
        const target = join(ancestor, "missing", "child.txt");
        await mkdir(ancestor);
        const plan = await planNewFile(target);
        let staging = "";

        await assert.rejects(
          publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
            [boundary]: async (paths: { readonly staging: string; readonly target: string }) => {
              staging = paths.staging;
              await rename(ancestor, moved);
              await mkdir(ancestor);
            },
          }),
          boundary === "beforeDirectoryCommit"
            ? /Create parent changed after planning/
            : /Create parent changed after planning.*Cleanup was incomplete/s,
        );

        await assert.rejects(readFile(target), /ENOENT/);
        await assert.rejects(readFile(join(moved, "missing", "child.txt")), /ENOENT/);
        if (boundary === "beforeDirectoryPublish") {
          const movedStaging = join(moved, basename(dirname(staging)), basename(staging));
          assert.equal(await readFile(join(movedStaging, "child.txt"), "utf8"), "created\n");
        }
      });
    });
  }
});

nodeTest(
  "planned nested create rejects staged tampering, symlinks, and swapped directories",
  async (t) => {
    await t.test("staged content tampering", async () => {
      await inTemporaryDirectory(async (directory) => {
        const inputPath = join(directory, "missing", "nested", "child.txt");
        const plan = await planNewFile(inputPath);

        await assert.rejects(
          publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
            beforeDirectoryCommit: async ({ staging }) => {
              await writeFile(join(staging, "nested", "child.txt"), "tampered\n");
            },
          }),
          /Staged create file changed before publish/,
        );
        await assert.rejects(readFile(inputPath, "utf8"), /ENOENT/);
      });
    });

    await t.test("staged symbolic link", async () => {
      await inTemporaryDirectory(async (directory) => {
        const inputPath = join(directory, "missing", "nested", "child.txt");
        const outside = join(directory, "outside.txt");
        await writeFile(outside, "outside\n");
        const plan = await planNewFile(inputPath);

        await assert.rejects(
          publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
            beforeDirectoryPublish: async ({ staging }) => {
              const staged = join(staging, "nested", "child.txt");
              await unlink(staged);
              await symlink(outside, staged);
            },
          }),
          /(?:contains a symbolic link|Staged create entry changed)/,
        );
        assert.equal(await readFile(outside, "utf8"), "outside\n");
        await assert.rejects(readFile(inputPath, "utf8"), /ENOENT/);
      });
    });

    await t.test("swapped-in staging directory left untouched", async () => {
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
      });
    });
  },
);

nodeTest(
  "planned nested create never replaces an appearing directory or follows a late parent symlink",
  async (t) => {
    await t.test("directory appearing at final reservation", async () => {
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
    });

    await t.test("parent symlink appearing after validation", async () => {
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
  "nested finalization does not inherit setgid from a substituted ancestor",
  { skip: process.platform === "win32" },
  async () => {
    await inCanonicalTemporaryDirectory(async (root) => {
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
    ] as const) {
      await t.test(change, async () => {
        await inCanonicalTemporaryDirectory(async (root) => {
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
        await inCanonicalTemporaryDirectory(async (root) => {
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
          assert.equal(await existingText(quarantinedFile), changed ? "payload" : null);
        });
      });
    }
  },
);

nodeTest(
  "staging rejects missing expected empty directories and avoids opening substituted files",
  async (t) => {
    for (const race of ["empty directory escaped", "same-byte file substituted"] as const) {
      await t.test(race, async () =>
        inCanonicalTemporaryDirectory(async (root) => {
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
  "nested discard enforces idempotency, cleanupBlocked, and writable compatibility flags",
  async (t) => {
    await t.test("idempotent discard allows later prepared groups to be cleaned", async () => {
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
    });

    await t.test("cleanupBlocked leaves container untouched even after clearing", async () => {
      await inTemporaryDirectory(async (directory) => {
        const plan = await planNewFile(join(directory, "missing", "child.txt"));
        const prepared = await preparePlannedNestedFiles([
          { plan, bytes: Buffer.from("staged\n") },
        ]);
        prepared.cleanupBlocked = prepared.staging;

        await assert.rejects(discardPreparedNestedFiles(prepared), {
          message: `Staging cleanup was skipped because ${prepared.staging} is not owned by this user; the staging container was left untouched at ${prepared.container}`,
        });
        assert.equal(prepared.discardAttempted, true);
        prepared.cleanupBlocked = undefined;
        await discardPreparedNestedFiles(prepared);
        await discardPreparedNestedFiles(prepared);
        assert.equal(await readFile(join(prepared.staging, "child.txt"), "utf8"), "staged\n");
      });
    });

    await t.test("explicit resets of writable compatibility flags", async () => {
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
    });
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
