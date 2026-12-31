import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { chmod, link, lstat, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  PublicationError,
  captureEntrySnapshot,
  captureSnapshot,
  discardPreparedNestedFiles,
  planEntryMove,
  planNewFile,
  preparePlannedNestedFiles,
  publishEntryMove,
  publishNewFile,
  publishPreparedNestedFiles,
} from "../src/file-system.ts";
import {
  spoofStatField,
  filePath,
  inCanonicalTemporaryDirectory,
  inTemporaryDirectory,
} from "./editing-support.ts";
import { existingText } from "./publication-support.ts";
import { withRacingFileSystem } from "./racing.ts";

nodeTest("aborted nested creates remove created parents and honor commit aborts", async (t) => {
  await t.test("abort during file publish removes parent directories created by call", async () => {
    await inTemporaryDirectory(async (directory) => {
      const firstParent = join(directory, "a");
      const path = join(firstParent, "b", "file.txt");
      const controller = new AbortController();
      let hookRan = false;

      await assert.rejects(
        publishNewFile(path, Buffer.from("content"), controller.signal, undefined, {
          async beforeFilePublish() {
            hookRan = true;
            assert.equal((await lstat(firstParent)).isDirectory(), true);
            controller.abort();
          },
        }),
        /aborted/,
      );
      assert.equal(hookRan, true);
      await assert.rejects(lstat(firstParent), /ENOENT/);
      assert.deepEqual(
        (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  });

  await t.test("abort from final commit hook leaves target absent", async () => {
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
});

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
    });
  },
);

nodeTest(
  "nested publication refuses missing ownership before reservation and reports vanished reserved directories",
  async (t) => {
    for (const race of ["missing identities", "reserved directory moved"] as const) {
      await t.test(race, async () =>
        inCanonicalTemporaryDirectory(async (root) => {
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
  "nested create cleanup never follows a swapped directory entry to an unrelated path",
  async () => {
    await inCanonicalTemporaryDirectory(async (root) => {
      const victim = join(root, "victim");
      await nodeFs.promises.mkdir(victim);
      const input = join(root, "missing", "sub", "child.txt");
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
              const mkdirResult = await originalMkdir(...args);
              if (phase === "armed" && filePath(args[0]) === subdirectory) {
                await rename(subdirectory, `${subdirectory}.saved`);
                await nodeFs.promises.symlink(victim, subdirectory);
                phase = "move-root";
              }
              return mkdirResult;
            },
          );
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              if (phase === "move-root" && filePath(args[0]) === publishRoot) {
                phase = "done";
                await rename(publishRoot, `${publishRoot}.moved`);
                await nodeFs.promises.mkdir(publishRoot);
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

      assert.equal((await lstat(victim)).isDirectory(), true);
      assert.deepEqual(await readdir(victim), []);
    });
  },
);

nodeTest(
  "nested link rollback preserves changes to the target and staging",
  { skip: process.platform === "android" || process.platform === "win32" },
  async (t) => {
    for (const side of ["changed target", "changed staging"] as const) {
      await t.test(side, async () => {
        await inCanonicalTemporaryDirectory(async (root) => {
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
  "nested move uses the reserved traversal directory without trying to create it again",
  async () => {
    await inCanonicalTemporaryDirectory(async (root) => {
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

nodeTest(
  "nested replacement move rollback refreshes staged identity before cleanup",
  { skip: process.platform === "win32" },
  async () => {
    await inCanonicalTemporaryDirectory(async (root) => {
      const source = join(root, "source.txt");
      const target = join(root, "missing", "sub", "target.txt");
      let publishRoot = "";
      await writeFile(source, "before\n");
      const originalLstat = nodeFs.promises.lstat;
      let armed = false;
      let spoofed = false;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const stats = await originalLstat(...args);
              // Spoof publishRoot only after target has been published, so verifyReservedDirectories
              // triggers destination rollback and exercises staged-identity refresh during cleanup.
              if (armed && filePath(args[0]) === publishRoot && nodeFs.existsSync(target)) {
                spoofed = true;
                return spoofStatField(stats, "ino");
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

      assert.equal(spoofed, true);
      assert.equal(await readFile(source, "utf8"), "before\n");
      assert.deepEqual(await readdir(root), ["source.txt"]);
    });
  },
);

nodeTest(
  "nested replacement refresh does not adopt changed staged metadata",
  { skip: process.platform === "win32" || process.platform === "android" },
  async (t) => {
    for (const phase of [
      "successful move",
      "failed move",
      "failed with external staged link",
    ] as const) {
      await t.test(phase, async () => {
        await inCanonicalTemporaryDirectory(async (root) => {
          const source = join(root, "source");
          const target = join(root, "missing", "file");
          const externalLink = join(root, "external-link");
          await writeFile(source, "original", { mode: 0o600 });
          const entry = await captureEntrySnapshot(source);
          const snapshot = await captureSnapshot(source);
          assert.ok(entry && snapshot);
          const { destination: plan } = await planEntryMove(entry, target);
          let stagedPath = "";
          const prepared = await preparePlannedNestedFiles([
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
            publishPreparedNestedFiles(prepared),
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
  "deferred parent sync warns once on failed content respelling or same-directory linked move",
  { skip: process.platform === "win32" },
  async (t) => {
    await t.test("failed content respelling hook", async () => {
      await inCanonicalTemporaryDirectory(async (parent) => {
        const source = join(parent, "notes.txt");
        const target = join(parent, "NOTES.txt");
        await writeFile(source, "before");
        const entry = await captureEntrySnapshot(source);
        const snapshot = await captureSnapshot(source);
        assert(entry && snapshot);
        const plan = await planEntryMove(entry, target);
        const hookFailure = new Error("respelling observer refused");
        const synced: string[] = [];
        await assert.rejects(
          publishEntryMove(
            { ...plan, respelling: true },
            { snapshot, bytes: Buffer.from("after") },
            undefined,
            {
              afterCommit() {
                throw hookFailure;
              },
              async deferParentSync(path) {
                synced.push(path);
                throw new Error("respelling sync refused");
              },
            },
          ),
          (error: unknown) => {
            assert(error instanceof PublicationError);
            assert.equal(error.cause, hookFailure);
            assert.deepEqual(error.modifiedFiles, [source, target]);
            assert.deepEqual(error.uncertainFiles, []);
            assert.deepEqual("warnings" in error && error.warnings, [
              "The edit was committed, but the parent directory could not be synced: respelling sync refused",
            ]);
            return true;
          },
        );
        assert.deepEqual(synced, [parent]);
        assert.deepEqual(await readdir(parent), [basename(target)]);
        assert.equal(await readFile(target, "utf8"), "after");
      });
    });

    await t.test(
      "failed source cleanup in same-directory linked move",
      { skip: process.platform === "android" },
      async () => {
        await inCanonicalTemporaryDirectory(async (parent) => {
          const source = join(parent, "from.txt");
          const target = join(parent, "to.txt");
          await writeFile(source, "original");
          const originalRename = nodeFs.promises.rename;
          const originalUnlink = nodeFs.promises.unlink;
          let retained: string | undefined;
          let quarantined: string | undefined;
          const synced: string[] = [];
          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "rename",
                async (...args: Parameters<typeof originalRename>) => {
                  await originalRename(...args);
                  if (filePath(args[0]) === source) {
                    retained = filePath(args[1]);
                  } else if (filePath(args[0]) === retained) {
                    quarantined = filePath(args[1]);
                  }
                },
              );
              mock.method(
                nodeFs.promises,
                "unlink",
                async (...args: Parameters<typeof originalUnlink>) => {
                  if (filePath(args[0]) === quarantined) {
                    throw new Error("source unlink refused");
                  }
                  await originalUnlink(...args);
                },
              );
            },
            async (module) => {
              const entry = await module.captureEntrySnapshot(source);
              assert(entry);
              const plan = await module.planEntryMove(entry, target);
              await assert.rejects(
                module.publishEntryMove(plan, undefined, undefined, {
                  async deferParentSync(path) {
                    synced.push(path);
                    throw new Error("move sync refused");
                  },
                }),
                (error: unknown) => {
                  assert(error instanceof Error);
                  assert.match(error.message, /source unlink refused/);
                  assert.equal(error.message.match(/move sync refused/g)?.length, 1);
                  assert.deepEqual("modifiedFiles" in error && error.modifiedFiles, [
                    target,
                    source,
                  ]);
                  assert.deepEqual("uncertainFiles" in error && error.uncertainFiles, []);
                  return true;
                },
              );
            },
          );
          assert(quarantined !== undefined);
          assert.deepEqual(synced, [parent]);
          await assert.rejects(lstat(source), /ENOENT/);
          assert.equal(await readFile(target, "utf8"), "original");
          assert.equal(await readFile(quarantined, "utf8"), "original");
        });
      },
    );
  },
);
