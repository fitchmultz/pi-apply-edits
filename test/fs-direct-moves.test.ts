import assert from "node:assert/strict";
import nodeFs, { type PathLike } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest, type MockTracker } from "node:test";
import { PublicationError } from "../src/fs/errors.ts";
import {
  planEntryMove,
  publishDirectEntryMove,
  publishMoveDestination,
} from "../src/fs/entry-move.ts";
import { publishEntryDelete } from "../src/fs/entry-delete.ts";
import { planNewFile } from "../src/fs/planning.ts";
import { publishReplacement } from "../src/fs/replacement.ts";
import { captureEntrySnapshot, captureSnapshot } from "../src/fs/snapshot.ts";
import {
  fixture,
  openPrivateFs,
  pathText,
  type PrivateFsModules,
  type PrivateFsOptions,
} from "./fs-direct-support.ts";
import { withRacingFileSystem } from "./racing.ts";

async function withPrivateFs(
  patch: (tracker: MockTracker) => void,
  run: (modules: PrivateFsModules) => Promise<void>,
  options: PrivateFsOptions = {},
): Promise<void> {
  const session = await openPrivateFs(patch, options);
  try {
    await run(session.modules);
  } finally {
    await session.close();
  }
}

// ---------------------------------------------------------------------------
// #066: src/fs/entry-move.ts
// ---------------------------------------------------------------------------

nodeTest(
  "#066(a): failed verifyReservedDirectories rollback keeps destination uncertain, not modified",
  async (t) => {
    const cwd = await fixture(t);
    const source = join(cwd, "src.txt");
    const dest = join(cwd, "dst.txt");
    const reserved = join(cwd, "reserved");
    await writeFile(source, "hello\n");
    await mkdir(reserved);
    const reservedStats = await lstat(reserved, { bigint: true });
    const entry = await captureEntrySnapshot(source);
    assert(entry !== undefined);
    const plan = await planEntryMove(entry, dest);
    const originalLstat = nodeFs.promises.lstat;
    let checks = 0;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            if (pathText(args[0]) === reserved && ++checks === 2) {
              // The directory escaped after link verification; preserve a same-inode writer.
              await rm(reserved, { recursive: true, force: true });
              await writeFile(dest, "external\n");
            }
            return originalLstat(...args);
          },
        );
      },
      async ({ entryMove, errors }) => {
        let caught: unknown;
        try {
          await entryMove.publishMoveDestination(
            plan,
            { path: entry.actualPath, stats: entry.stats },
            undefined,
            new Map([[reserved, reservedStats]]),
          );
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof errors.PublicationError);
        assert.deepEqual(caught.modifiedFiles, []);
        assert.deepEqual(caught.uncertainFiles, [dest]);
        assert.match(caught.message, /Destination rollback was incomplete/);
        assert.equal(await readFile(dest, "utf8"), "external\n");
        assert.equal(await readFile(source, "utf8"), "external\n");
        assert.equal((await lstat(dest)).ino, (await lstat(source)).ino);
      },
    );
  },
);

nodeTest(
  "#066(b): ReplacementMove.cleanup checks CleanupOutcome and reports escaped prepared candidate",
  async (t) => {
    const cwd = await fixture(t);
    const source = join(cwd, "source.txt");
    const dest = join(cwd, "dest.txt");
    const escaped = join(cwd, "escaped-candidate");
    await writeFile(source, "old\n");
    const entry = await captureEntrySnapshot(source);
    const snapshot = await captureSnapshot(source);
    assert(entry !== undefined && snapshot !== undefined);
    const plan = await planEntryMove(entry, dest);

    const warnings = await publishDirectEntryMove(
      plan,
      { snapshot, bytes: Buffer.from("new\n") },
      undefined,
      {
        afterCommit: async () => {
          const stagingDir = (await readdir(cwd)).find((name) => name.endsWith(".tmpdir"));
          assert(stagingDir !== undefined);
          await rename(join(cwd, stagingDir, "move"), escaped);
        },
      },
    );

    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /Prepared move file is no longer at/);
    assert.equal(await readFile(dest, "utf8"), "new\n");
    assert.equal(await readFile(escaped, "utf8"), "new\n");
    const leftoverDirs = (await readdir(cwd)).filter((name) => name.endsWith(".tmpdir"));
    assert.deepEqual(leftoverDirs, []);
  },
);

nodeTest(
  "#066(c): Android atomic-entry rollback checks parent, published state, and post-rollback verification",
  async (t) => {
    const cwd = await fixture(t);
    const source = join(cwd, "atomic-src.txt");
    const dest = join(cwd, "atomic-dst.txt");
    const reserved = join(cwd, "reserved");
    await writeFile(source, "atomic\n");
    await mkdir(reserved);
    const reservedStats = await lstat(reserved, { bigint: true });
    const originalLstat = nodeFs.promises.lstat;
    let checks = 0;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            if (pathText(args[0]) === reserved && ++checks === 2) {
              await rm(reserved, { recursive: true, force: true });
              // Mutate mode on destination (same inode, different samePublishedState).
              await chmod(dest, 0o600);
            }
            return originalLstat(...args);
          },
        );
      },
      async ({ entryMove, snapshot, errors }) => {
        const entry = await snapshot.captureEntrySnapshot(source);
        assert(entry !== undefined);
        const plan = await entryMove.planEntryMove(entry, dest);
        let caught: unknown;
        try {
          await entryMove.publishMoveDestination(
            plan,
            { path: entry.actualPath, stats: entry.stats },
            undefined,
            new Map([[reserved, reservedStats]]),
          );
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof errors.PublicationError);
        assert.match(caught.message, /Move destination changed before rollback/);
        assert.deepEqual(caught.modifiedFiles, []);
        assert.deepEqual(new Set(caught.uncertainFiles), new Set([dest, source]));
      },
      { simulateAndroid: true },
    );

    // Clean atomic-entry rollback succeeds and restores source with destination absent.
    const source2 = join(cwd, "atomic-src2.txt");
    const dest2 = join(cwd, "atomic-dst2.txt");
    const reserved2 = join(cwd, "reserved2");
    await writeFile(source2, "atomic2\n");
    await mkdir(reserved2);
    const reserved2Stats = await lstat(reserved2, { bigint: true });
    let checks2 = 0;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            if (pathText(args[0]) === reserved2 && ++checks2 === 2) {
              await rm(reserved2, { recursive: true, force: true });
            }
            return originalLstat(...args);
          },
        );
      },
      async ({ entryMove, snapshot, errors }) => {
        const entry = await snapshot.captureEntrySnapshot(source2);
        assert(entry !== undefined);
        const plan = await entryMove.planEntryMove(entry, dest2);
        let caught: unknown;
        try {
          await entryMove.publishMoveDestination(
            plan,
            { path: entry.actualPath, stats: entry.stats },
            undefined,
            new Map([[reserved2, reserved2Stats]]),
          );
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof errors.PublicationError);
        assert.deepEqual(caught.modifiedFiles, []);
        assert.deepEqual(caught.uncertainFiles, []);
      },
      { simulateAndroid: true },
    );

    assert.equal(await readFile(source2, "utf8"), "atomic2\n");
    await assert.rejects(lstat(dest2), /ENOENT/);
  },
);

nodeTest(
  "#066(d): DestinationMove.run checks throwIfAborted immediately before filesystem checks",
  async (t) => {
    const cwd = await fixture(t);
    const source = join(cwd, "src.txt");
    const dest = join(cwd, "dst.txt");
    await writeFile(source, "hello\n");
    const entry = await captureEntrySnapshot(source);
    assert(entry !== undefined);
    const plan = await planEntryMove(entry, dest);
    const controller = new AbortController();
    controller.abort();
    let hookCalled = false;

    await assert.rejects(
      publishMoveDestination(
        plan,
        {
          path: entry.actualPath,
          stats: entry.stats,
          hooks: {
            beforeCommit: () => {
              hookCalled = true;
            },
          },
        },
        controller.signal,
      ),
      /Operation aborted before file content was committed/,
    );
    assert.equal(hookCalled, false);
    await assert.rejects(lstat(dest), /ENOENT/);
  },
);

nodeTest(
  "#066(e): DestinationMove.validate rejects non-writable source parent before publishing destination",
  { skip: process.getuid?.() === 0 && "root can write to 0o500 directories" },
  async (t) => {
    const cwd = await fixture(t);
    const srcDir = join(cwd, "src-dir");
    const dstDir = join(cwd, "dst-dir");
    await mkdir(srcDir);
    await mkdir(dstDir);
    const source = join(srcDir, "file.txt");
    const dest = join(dstDir, "file.txt");
    await writeFile(source, "hello\n");
    const entry = await captureEntrySnapshot(source);
    assert(entry !== undefined);
    const plan = await planEntryMove(entry, dest);

    await chmod(srcDir, 0o500);
    try {
      await assert.rejects(
        publishMoveDestination(plan, { path: entry.actualPath, stats: entry.stats }),
        /Directory must be writable to publish/,
      );
    } finally {
      await chmod(srcDir, 0o700);
    }
    await assert.rejects(lstat(dest), /ENOENT/);
    assert.equal(await readFile(source, "utf8"), "hello\n");
  },
);

nodeTest(
  "#066(f): probeEntryLink verifies sameLinkedSnapshot and cleans up probe files on error",
  async (t) => {
    const cwd = await fixture(t);
    const source = join(cwd, "src.txt");
    const dest = join(cwd, "dst.txt");
    await writeFile(source, "hello\n");
    const originalLink = nodeFs.promises.link;

    // Simulate a broken filesystem where link() copies to a new inode instead of hard-linking.
    await withRacingFileSystem(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "link",
          async (...args: Readonly<Parameters<typeof originalLink>>) => {
            await writeFile(pathText(args[1]), "");
          },
        );
      },
      async (fsMod) => {
        const entry = await fsMod.captureEntrySnapshot(source);
        assert(entry !== undefined);
        await assert.rejects(
          fsMod.planEntryMove(entry, dest),
          /No-clobber moves are unavailable.*did not preserve the source entry/,
        );
      },
    );

    // Probe source (which had our expected identity) was removed even though probe target had a foreign inode.
    const tmpFiles = (await readdir(cwd)).filter((name) => name.startsWith(".pi-apply-edits-"));
    assert.equal(tmpFiles.length, 1);
  },
);

nodeTest(
  "#066(f): probeEntryLink uses fd stat for regular probes and discloses unverified probe path when probe stat fails",
  async (t) => {
    const cwd = await fixture(t);
    const linkSource = join(cwd, "sym-src");
    const linkDest = join(cwd, "sym-dst");
    await symlink("target-file", linkSource);
    const originalLstat = nodeFs.promises.lstat;
    const originalSymlink = nodeFs.promises.symlink;
    let probePath = "";

    // Inject lstat(probe) failure immediately after symlink probe creation.
    await withRacingFileSystem(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "symlink",
          async (...args: Readonly<Parameters<typeof originalSymlink>>) => {
            probePath = pathText(args[1]);
            return originalSymlink(...args);
          },
        );
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            if (probePath.length > 0 && pathText(args[0]) === probePath) {
              throw Object.assign(new Error("forced probe lstat failure"), { code: "EIO" });
            }
            return originalLstat(...args);
          },
        );
      },
      async (fsMod) => {
        const entry = await fsMod.captureEntrySnapshot(linkSource);
        assert(entry !== undefined);
        let caught: unknown;
        try {
          await fsMod.planEntryMove(entry, linkDest);
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof Error);
        assert.match(caught.message, /forced probe lstat failure/);
        assert.match(
          caught.message,
          /Probe identity could not be verified; an unverified probe entry may remain at/,
        );
        assert.ok(caught.message.includes(probePath));
        assert.doesNotMatch(caught.message, /No changes were written/);
      },
    );
    assert.ok((await lstat(probePath)).isSymbolicLink());

    // Regular-file probe captures stats from open("wx") fd; handle.stat failure discloses probe path.
    const regularDir = join(cwd, "regular");
    await mkdir(regularDir);
    const regularSource = join(regularDir, "file.txt");
    const regularDest = join(regularDir, "moved.txt");
    await writeFile(regularSource, "hello\n");
    const originalOpen = nodeFs.promises.open;
    let openedProbePath = "";

    await withRacingFileSystem(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const handle = await originalOpen(...args);
            const path = pathText(args[0]);
            if (args[1] === "wx" && basename(path).startsWith(".pi-apply-edits-")) {
              openedProbePath = path;
              tracker.method(handle, "stat", async () => {
                throw Object.assign(new Error("forced probe fstat failure"), { code: "EIO" });
              });
            }
            return handle;
          },
        );
      },
      async (fsMod) => {
        const entry = await fsMod.captureEntrySnapshot(regularSource);
        assert(entry !== undefined);
        let caught: unknown;
        try {
          await fsMod.planEntryMove(entry, regularDest);
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof Error);
        assert.match(caught.message, /forced probe fstat failure/);
        assert.match(
          caught.message,
          /Probe identity could not be verified; an unverified probe entry may remain at/,
        );
        assert.ok(caught.message.includes(openedProbePath));
        assert.doesNotMatch(caught.message, /No changes were written/);
      },
    );
    assert.ok((await lstat(openedProbePath)).isFile());
  },
);

nodeTest(
  "#066(g): finishSource does not duplicate parent sync already performed by publishEntryDelete",
  async (t) => {
    const cwd = await fixture(t);
    const source = join(cwd, "a.txt");
    const dest = join(cwd, "b.txt");
    await writeFile(source, "same-dir\n");
    const entry = await captureEntrySnapshot(source);
    assert(entry !== undefined);
    const plan = await planEntryMove(entry, dest);
    const synced: string[] = [];

    await publishMoveDestination(plan, {
      path: entry.actualPath,
      stats: entry.stats,
      hooks: {
        deferParentSync: async (directory) => {
          synced.push(directory);
        },
      },
    });
    assert.deepEqual(synced, [cwd]);

    // Cross-directory move syncs source parent once (via publishEntryDelete) and dest parent once.
    const sub = join(cwd, "sub");
    await mkdir(sub);
    const destCross = join(sub, "c.txt");
    const entry2 = await captureEntrySnapshot(dest);
    assert(entry2 !== undefined);
    const plan2 = await planEntryMove(entry2, destCross);
    const syncedCross: string[] = [];

    await publishMoveDestination(plan2, {
      path: entry2.actualPath,
      stats: entry2.stats,
      hooks: {
        deferParentSync: async (directory) => {
          syncedCross.push(directory);
        },
      },
    });
    assert.deepEqual(syncedCross, [cwd, sub]);
  },
);

// ---------------------------------------------------------------------------
// #067: src/fs/entry-delete.ts
// ---------------------------------------------------------------------------

nodeTest(
  "#067: EntryDeletion syncs parent directory even when afterCommit or unlinkOwnedPath throws after deletion-verified",
  async (t) => {
    const cwd = await fixture(t);
    const file1 = join(cwd, "after-commit-fail.txt");
    await writeFile(file1, "gone\n");
    const entry1 = await captureEntrySnapshot(file1);
    assert(entry1 !== undefined);
    const synced1: string[] = [];

    let caught1: unknown;
    try {
      await publishEntryDelete(entry1, undefined, {
        deferParentSync: async (directory) => {
          synced1.push(directory);
          throw new Error("forced post-delete sync refusal");
        },
        afterCommit: () => {
          throw new Error("forced afterCommit failure");
        },
      });
    } catch (error) {
      caught1 = error;
    }
    assert(caught1 instanceof PublicationError);
    assert.deepEqual(caught1.modifiedFiles, [file1]);
    assert.match(caught1.message, /forced afterCommit failure.*forced post-delete sync refusal/s);
    assert.deepEqual(synced1, [cwd]);

    // Unlink failure after deletion-verified also syncs parent exactly once.
    const file2 = join(cwd, "unlink-fail.txt");
    await writeFile(file2, "gone2\n");
    const entry2 = await captureEntrySnapshot(file2);
    assert(entry2 !== undefined);
    const synced2: string[] = [];
    const originalUnlink = nodeFs.promises.unlink;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "unlink",
          async (...args: Readonly<Parameters<typeof originalUnlink>>) => {
            if (basename(pathText(args[0])) === "entry") {
              throw Object.assign(new Error("forced unlink failure"), { code: "EIO" });
            }
            return originalUnlink(...args);
          },
        );
      },
      async ({ entryDelete, errors }) => {
        let caught2: unknown;
        try {
          await entryDelete.publishEntryDelete(entry2, undefined, {
            deferParentSync: async (directory) => {
              synced2.push(directory);
            },
          });
        } catch (error) {
          caught2 = error;
        }
        assert(caught2 instanceof errors.PublicationError);
        assert.deepEqual(caught2.modifiedFiles, [file2]);
        assert.deepEqual(synced2, [cwd]);
      },
    );

    // Normal delete syncs parent exactly once (not twice).
    const file3 = join(cwd, "normal-delete.txt");
    await writeFile(file3, "gone3\n");
    const entry3 = await captureEntrySnapshot(file3);
    assert(entry3 !== undefined);
    const synced3: string[] = [];
    const warnings3 = await publishEntryDelete(entry3, undefined, {
      deferParentSync: async (directory) => {
        synced3.push(directory);
        const artifacts = (await readdir(cwd)).filter((name) => name.endsWith(".tmpdir"));
        assert.equal(artifacts.length, 2, "only the two failed deletions retain staging");
      },
    });
    assert.deepEqual(synced3, [cwd]);
    assert.deepEqual(warnings3, []);
  },
);

nodeTest(
  "verified moves and respellings sync their changed parents when a hook fails",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    for (const operation of ["move", "respelling", "atomic-move"] as const) {
      await t.test(operation, async (subtest) => {
        const cwd = await fixture(subtest);
        const source = join(cwd, "original");
        const destinationParent = operation === "respelling" ? cwd : join(cwd, "other");
        if (destinationParent !== cwd) {
          await mkdir(destinationParent);
        }
        const dest = join(destinationParent, "renamed");
        await writeFile(source, "content");
        await withPrivateFs(
          () => {},
          async ({ entryMove, entryRespelling, planning, snapshot, errors }) => {
            const entry = await snapshot.captureEntrySnapshot(source);
            assert(entry);
            const destination = await planning.planNewFile(dest);
            const synced: string[] = [];
            const failure = new Error("hook failed after verification");
            const hooks = {
              afterCommit() {
                throw failure;
              },
              async deferParentSync(directory: string) {
                synced.push(directory);
                throw new Error(`sync refused for ${directory}`);
              },
            };
            const plan = { entry, destination };
            const publish =
              operation === "respelling"
                ? entryRespelling.publishRespelling(plan, undefined, undefined, hooks)
                : entryMove.publishDirectEntryMove(plan, undefined, undefined, hooks);
            await assert.rejects(publish, (error: unknown) => {
              assert(error instanceof errors.PublicationError);
              assert.deepEqual(
                new Set(error.modifiedFiles),
                new Set(operation === "move" ? [dest] : [source, dest]),
              );
              assert.deepEqual(error.uncertainFiles, []);
              assert.equal(error.cause, failure);
              assert.match(error.message, /hook failed after verification.*sync refused/s);
              return true;
            });
            assert.deepEqual(
              new Set(synced),
              new Set(operation === "atomic-move" ? [cwd, destinationParent] : [destinationParent]),
            );
            assert.equal(await readFile(dest, "utf8"), "content");
            const sourcePresent = (await readdir(cwd)).includes("original");
            assert.equal(
              sourcePresent ? await readFile(source, "utf8") : null,
              operation === "move" ? "content" : null,
            );
          },
          { simulateAndroid: operation === "atomic-move" },
        );
      });
    }
  },
);

nodeTest(
  "verified replacement and replacement move clean staging before parent sync, even when cleanup fails",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    for (const operation of ["replace", "move"] as const) {
      for (const obstructed of [false, true]) {
        await t.test(
          `${operation}, cleanup ${obstructed ? "blocked" : "complete"}`,
          async (subtest) => {
            const cwd = await fixture(subtest);
            const source = join(cwd, "source");
            const dest = join(cwd, "dest");
            await writeFile(source, "original");
            const snapshot = await captureSnapshot(source);
            const entry = await captureEntrySnapshot(source);
            assert(snapshot && entry);
            const plan = await planEntryMove(entry, dest);
            const bytes = Buffer.from("edited");
            const observed: string[][] = [];
            const deferParentSync = async (path: string) => {
              observed.push((await readdir(path)).filter((name) => name.endsWith(".tmpdir")));
            };
            const blockCleanup = async () => {
              if (!obstructed) {
                return;
              }
              const staging = (await readdir(cwd)).find((name) => name.endsWith(".tmpdir"));
              assert(staging !== undefined);
              await writeFile(join(cwd, staging, "neighbor"), "external");
            };
            const warnings =
              operation === "replace"
                ? await publishReplacement(snapshot, bytes, undefined, {
                    deferParentSync,
                    beforeRecoveryCleanup: blockCleanup,
                  })
                : await publishDirectEntryMove(plan, { snapshot, bytes }, undefined, {
                    deferParentSync,
                    afterCommit: blockCleanup,
                  });
            assert.equal(observed.length, 1);
            const [remaining = []] = observed;
            assert.equal(remaining.length, obstructed ? 1 : 0);
            assert.equal(warnings.length, obstructed ? 1 : 0);
            assert.equal(await readFile(operation === "replace" ? source : dest, "utf8"), "edited");
          },
        );
      }
    }
  },
);

nodeTest(
  "owned-path cleanup distinguishes a lost quarantine from a lost entry and discloses probe failures",
  async (t) => {
    for (const race of [
      "quarantine lost before rename",
      "entry lost before read",
      "entry lstat refused",
    ] as const) {
      await t.test(race, async (subtest) => {
        const cwd = await fixture(subtest);
        const target = join(cwd, "target");
        const escaped = join(cwd, "escaped");
        const bytes = Buffer.from("keep me");
        await writeFile(target, bytes);
        const stats = await lstat(target, { bigint: true });
        const nativeRename = nodeFs.promises.rename;
        const nativeOpen = nodeFs.promises.open;
        const nativeLstat = nodeFs.promises.lstat;
        let quarantined: string | undefined;
        await withPrivateFs(
          (tracker) => {
            tracker.method(
              nodeFs.promises,
              "rename",
              async (...args: Parameters<typeof nativeRename>) => {
                if (args[0] === target) {
                  quarantined = pathText(args[1]);
                  if (race === "quarantine lost before rename") {
                    await rm(dirname(quarantined), { recursive: true });
                  }
                }
                await nativeRename(...args);
              },
            );
            tracker.method(
              nodeFs.promises,
              "open",
              async (...args: Parameters<typeof nativeOpen>) => {
                if (
                  quarantined !== undefined &&
                  args[0] === quarantined &&
                  race === "entry lost before read"
                ) {
                  await nativeRename(quarantined, escaped);
                }
                return nativeOpen(...args);
              },
            );
            tracker.method(
              nodeFs.promises,
              "lstat",
              async (...args: Parameters<typeof nativeLstat>) => {
                if (
                  quarantined !== undefined &&
                  args[0] === quarantined &&
                  race === "entry lstat refused"
                ) {
                  throw Object.assign(new Error("injected lstat refusal"), { code: "EIO" });
                }
                return nativeLstat(...args);
              },
            );
          },
          async ({ cleanup }) => {
            const outcome = cleanup.unlinkOwnedPath(target, stats, "Owned test file", {
              stats,
              bytes,
            });
            const receipt = await outcome.then(
              (result) => result.kind,
              (error: unknown) => String(error),
            );
            assert.match(
              receipt,
              {
                "entry lost before read": /^moved-elsewhere$/,
                "quarantine lost before rename":
                  /could not be quarantined.*source path still exists/,
                "entry lstat refused":
                  /could not be verified after quarantine.*injected lstat refusal/,
              }[race],
            );
          },
        );
        assert(quarantined !== undefined);
        const kept = {
          "entry lost before read": escaped,
          "quarantine lost before rename": target,
          "entry lstat refused": quarantined,
        }[race];
        assert.deepEqual(await readdir(cwd), [
          race === "entry lstat refused" ? basename(dirname(kept)) : basename(kept),
        ]);
        assert.deepEqual(await readFile(kept), bytes);
      });
    }
  },
);

nodeTest("chmod failure survives a second descriptor close failure", async (t) => {
  const cwd = await fixture(t);
  const expected = await lstat(cwd, { bigint: true });
  const original = nodeFs.promises.open;
  await withPrivateFs(
    (tracker) => {
      tracker.method(nodeFs.promises, "open", async (...args: Parameters<typeof original>) => {
        const handle = await original(...args);
        if (args[0] === cwd) {
          const close = handle.close.bind(handle);
          tracker.method(handle, "close", async () => {
            await close();
            throw new Error("secondary close failure");
          });
        }
        return handle;
      });
    },
    async ({ cleanup }) => {
      await assert.rejects(
        cleanup.chmodOwnedDirectory(cwd, { ...expected, ino: expected.ino + 1n }, 0o777),
        /Published create directory changed identity/,
      );
    },
  );
  assert.equal((await lstat(cwd, { bigint: true })).mode & 0o777n, expected.mode & 0o777n);
});

nodeTest(
  "move staging cleanup preserves the original failure and the unowned traversal entry",
  async (t) => {
    const cwd = await fixture(t);
    const source = join(cwd, "source");
    const traversal = join(cwd, "traverse");
    const target = join(cwd, "target");
    const neighbor = join(traversal, "neighbor");
    await writeFile(source, "original");
    const entry = await captureEntrySnapshot(source);
    assert(entry);
    const destination = await planNewFile(`${traversal}/../target`);
    const primary = new Error("move link refused");
    const original = nodeFs.promises.link;
    await withPrivateFs(
      (tracker) => {
        tracker.method(nodeFs.promises, "link", async (...args: Parameters<typeof original>) => {
          if (args[1] === target) {
            await writeFile(neighbor, "external");
            throw primary;
          }
          return original(...args);
        });
      },
      async ({ entryMove, errors }) => {
        await assert.rejects(
          entryMove.publishMoveDestination(
            { entry, destination },
            { path: source, stats: entry.stats },
          ),
          (error: unknown) => {
            assert(error instanceof errors.PublicationError);
            assert.equal(error.cause, primary);
            assert.match(error.message, /move link refused.*Cleanup was incomplete/s);
            assert.deepEqual(error.modifiedFiles, []);
            assert.deepEqual(error.uncertainFiles, []);
            return true;
          },
        );
      },
    );
    await assert.rejects(lstat(target), /ENOENT/);
    assert.equal(await readFile(source, "utf8"), "original");
    assert.equal(await readFile(neighbor, "utf8"), "external");
  },
);
nodeTest("create publication never qualifies Linux replacement tools", async (t) => {
  const cwd = await fixture(t);
  const originalAccess = nodeFs.promises.access;
  let replacementProbes = 0;
  const unsupported = t.mock.fn();
  await withPrivateFs(
    (tracker) => {
      t.mock.property(process, "platform", "linux");
      tracker.method(
        nodeFs.promises,
        "access",
        async (...args: Parameters<typeof originalAccess>) => {
          if (args[0] === "/bin/cp") {
            replacementProbes++;
            throw new Error("replacement cp unavailable");
          }
          return originalAccess(...args);
        },
      );
    },
    async ({ planning, singleCreate, stage, publishStaged, onUnsupported }) => {
      const bytes = Buffer.from("payload");
      const single = await planning.planNewFile(join(cwd, "single"));
      const nested = await planning.planNewFile(join(cwd, "new", "nested"));
      await onUnsupported(unsupported, async () => {
        assert.deepEqual(await singleCreate.publishSingleNewFile(single, bytes), []);
        assert.deepEqual(await publishStaged(await stage([{ plan: nested, bytes }])), []);
      });
      assert.deepEqual(await readFile(single.targetPath), bytes);
      assert.deepEqual(await readFile(nested.targetPath), bytes);
    },
    { skipProbe: true },
  );
  assert.equal(replacementProbes, 0);
  assert.equal(unsupported.mock.callCount(), 0);
});

nodeTest("aborted publications stop before probes or staging syscalls", async (t) => {
  const cwd = await fixture(t);
  const source = join(cwd, "source");
  await writeFile(source, "original");
  const snapshot = await captureSnapshot(source);
  const entry = await captureEntrySnapshot(source);
  assert(snapshot && entry);
  const single = await planNewFile(join(cwd, "single"));
  const nested = await planNewFile(join(cwd, "new", "file"));
  const origMkdir = nodeFs.promises.mkdir;
  const origAccess = nodeFs.promises.access;
  const origOpen = nodeFs.promises.open;
  const controller = new AbortController();
  let abortOnCheck = false;
  let stagingDirectories = 0;
  let probes = 0;
  let copies = 0;
  await withPrivateFs(
    (tracker) => {
      t.mock.property(process, "platform", "linux");
      tracker.method(nodeFs.promises, "mkdir", (...args: Parameters<typeof origMkdir>) => {
        if (pathText(args[0]).startsWith(cwd)) {
          stagingDirectories++;
        }
        return origMkdir(...args);
      });
      tracker.method(nodeFs.promises, "access", (...args: Parameters<typeof origAccess>) => {
        if (abortOnCheck && args[0] === nested.ancestorPath) {
          controller.abort();
        }
        if (args[0] === "/bin/cp") {
          probes++;
        }
        return origAccess(...args);
      });
      tracker.method(nodeFs.promises, "open", (...args: Parameters<typeof origOpen>) => {
        if (args[0] === join(cwd, "copy")) {
          copies++;
        }
        return origOpen(...args);
      });
    },
    async ({ singleCreate, stage, clonePrivate, entryMove }) => {
      const bytes = Buffer.from("edited");
      const aborted = AbortSignal.abort();
      await assert.rejects(
        singleCreate.publishSingleNewFile(single, bytes, aborted),
        /Operation aborted/,
      );
      await assert.rejects(
        entryMove.publishDirectEntryMove(
          { entry, destination: single },
          { snapshot, bytes },
          aborted,
        ),
        /Operation aborted/,
      );
      await assert.rejects(
        clonePrivate(source, { path: join(cwd, "copy"), ownsPrivateTree: true }, aborted),
        /Operation aborted/,
      );
      abortOnCheck = true;
      await assert.rejects(
        stage([{ plan: nested, bytes }], controller.signal),
        /Operation aborted/,
      );
      assert.equal(controller.signal.aborted, true);
    },
    { skipProbe: true },
  );
  await assert.rejects(
    publishReplacement(snapshot, Buffer.from("edited"), AbortSignal.abort()),
    /Operation aborted/,
  );
  assert.deepEqual([probes, stagingDirectories, copies], [0, 0, 0]);
  assert.deepEqual(await readdir(cwd), ["source"]);
  assert.equal(await readFile(source, "utf8"), "original");
});

nodeTest(
  "a move probe fails cleanup if its verified link escapes",
  {
    skip: process.platform === "android" || process.platform === "win32",
  },
  async (t) => {
    const cwd = await fixture(t);
    const source = join(cwd, "source");
    const dest = join(cwd, "target");
    const escaped = join(cwd, "escaped");
    const nativeLink = nodeFs.promises.link;
    const nativeLstat = nodeFs.promises.lstat;
    await writeFile(source, "original");
    const entry = await captureEntrySnapshot(source);
    assert(entry);
    let linked: PathLike | undefined;
    let checks = 0;
    await withPrivateFs(
      (tracker) => {
        tracker.method(nodeFs.promises, "link", async (...args: Parameters<typeof nativeLink>) => {
          await nativeLink(...args);
          linked = args[1];
        });
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Parameters<typeof nativeLstat>) => {
            if (linked !== undefined && args[0] === linked && ++checks === 2) {
              await rename(pathText(linked), escaped);
            }
            return nativeLstat(...args);
          },
        );
      },
      async ({ entryMove }) => {
        await assert.rejects(
          entryMove.planEntryMove(entry, dest),
          /move probe cleanup failed.*location is uncertain/,
        );
      },
    );
    assert.deepEqual(await readdir(cwd), ["escaped", "source"]);
    assert.equal(await readFile(source, "utf8"), "original");
    assert.equal(await readFile(escaped, "utf8"), "");
  },
);

nodeTest("delete reports when its retained entry leaves the recorded path", async (t) => {
  for (const phase of ["verify", "cleanup"] as const) {
    await t.test(phase, async (subtest) => {
      const cwd = await fixture(subtest);
      const source = join(cwd, "source");
      const escaped = join(cwd, "escaped");
      const originalRename = nodeFs.promises.rename;
      await writeFile(source, "original");
      const entry = await captureEntrySnapshot(source);
      assert(entry);
      let retained = "";
      await withPrivateFs(
        (tracker) => {
          tracker.method(
            nodeFs.promises,
            "rename",
            async (...args: Parameters<typeof originalRename>) => {
              await originalRename(...args);
              if (args[0] === source) {
                retained = pathText(args[1]);
                if (phase === "verify") {
                  await originalRename(retained, escaped);
                }
              }
            },
          );
        },
        async ({ entryDelete, errors }) => {
          await assert.rejects(
            entryDelete.publishEntryDelete(entry, undefined, {
              async afterCommit() {
                await rename(retained, escaped);
              },
            }),
            (error: unknown) => {
              assert(error instanceof errors.PublicationError);
              assert.match(error.message, /retained|removed entry/i);
              assert.match(error.message, /location is uncertain.*elsewhere/);
              assert.doesNotMatch(error.message, /The removed entry may remain at/);
              assert.deepEqual(error.modifiedFiles, phase === "verify" ? [] : [source]);
              assert.deepEqual(error.uncertainFiles, phase === "verify" ? [source] : []);
              return true;
            },
          );
        },
      );
      assert.deepEqual(await readdir(cwd), ["escaped"]);
      assert.equal(await readFile(escaped, "utf8"), "original");
    });
  }
});
