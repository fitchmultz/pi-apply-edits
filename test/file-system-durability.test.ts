import assert from "node:assert/strict";
import nodeFs, { constants } from "node:fs";
import {
  link as hardLink,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { scheduler } from "node:timers/promises";
import {
  captureEntrySnapshot,
  captureSnapshot,
  DirtyParentSyncTracker,
  planEntryMove,
  publishReplacement,
} from "../src/file-system.ts";
import { FILE_IO_CONCURRENCY } from "../src/fs/contracts.ts";
import { publishDirectEntryMove, publishMoveDestination } from "../src/fs/entry-move.ts";
import { PrivateEntryChangedError } from "../src/fs/errors.ts";
import { readStableFile, readStableRegularEntry } from "../src/fs/observation.ts";
import { preparePrivateCopy } from "../src/fs/preparation.ts";
import { assertLinkedTargetCurrent, assertSnapshotCurrent } from "../src/fs/snapshot.ts";
import {
  execFile as execText,
  inCanonicalTemporaryDirectory as fixture,
} from "./editing-support.ts";
import { withFsMocks, temporaryDirectory } from "./file-system-support.ts";
import { withPrivateFs } from "./fs-direct-support.ts";

type OpenArgs = Parameters<typeof open>;

nodeTest(
  "directory sync and file verification reject a FIFO with no writer",
  { skip: process.platform === "win32" },
  async () => {
    await fixture(async (directory) => {
      const fifo = join(directory, "pipe");
      await execText("mkfifo", [fifo]);
      const source = `
        import {
          DirtyParentSyncTracker, readStableFile, syncDirectory,
        } from ${JSON.stringify(new URL("../src/fs/observation.ts", import.meta.url).href)};
        const path = process.argv[1];
        const tracker = new DirtyParentSyncTracker();
        process.stdout.write(JSON.stringify([
          await syncDirectory(path),
          await tracker.register(path, 0).catch((error) => error.code),
          await readStableFile(path).catch((error) => error.message),
        ]));
      `;
      const { stdout } = await execText(
        process.execPath,
        ["--input-type=module", "-e", source, fifo],
        { timeout: 5_000 },
      );
      assert.match(
        stdout,
        /could not be synced: ENOTDIR:.*","ENOTDIR","File changed while verifying .*pipe"\]$/u,
      );
    });
  },
);

nodeTest(
  "concurrent dirty-parent registrations sync once, warn per edit, and close every handle",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const opened: Awaited<ReturnType<typeof open>>[] = [];
      const firstOpen = Promise.withResolvers<undefined>();
      const resume = Promise.withResolvers<undefined>();
      const originalOpen = open;
      const directoryStats = await lstat(directory, { bigint: true });
      // Keep the first descriptor pending while the other registrations reach the same inode.
      t.mock.method(nodeFs.promises, "lstat", async () => directoryStats);
      let syncs = 0;
      t.mock.method(nodeFs.promises, "open", async (...args: OpenArgs) => {
        const handle = await originalOpen(...args);
        opened.push(handle);
        if (opened.length === 1) {
          firstOpen.resolve(undefined);
          await resume.promise;
        }
        t.mock.method(handle, "sync", async () => {
          syncs++;
          throw new Error("filesystem sync failed");
        });
        return handle;
      });

      const tracker = new DirtyParentSyncTracker();
      const warnings: [number, string][] = [];
      try {
        await withFsMocks(t, async () => {
          const initial = tracker.register(directory, 3);
          await Promise.race([initial, firstOpen.promise]);
          const subsequent = [tracker.register(directory, 8), tracker.register(directory, 3)];
          await scheduler.yield();
          resume.resolve(undefined);
          await Promise.all([initial, ...subsequent]);
          await tracker.flush((index, warning) => {
            warnings.push([index, warning]);
          });
        });
        assert.equal(syncs, 1);
        const warning =
          "The edit was committed, but the parent directory could not be synced: filesystem sync failed";
        assert.deepEqual(
          warnings.sort(([a], [b]) => a - b),
          [
            [3, warning],
            [8, warning],
          ],
        );
        assert(opened.every((handle) => handle.fd === -1));
      } finally {
        resume.resolve(undefined);
        await Promise.all(
          opened.filter((handle) => handle.fd !== -1).map((handle) => handle.close()),
        );
      }
    });
  },
);

nodeTest(
  "handle close failures do not mask primary errors and still propagate on success",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const file = join(directory, "file");
      const recovery = join(directory, "recovery");
      const privateTarget = join(directory, "private");
      const dirA = join(directory, "dir-a");
      await writeFile(file, "keep");
      await mkdir(dirA);
      const snapshot = await captureSnapshot(file);
      assert(snapshot);

      const closeFailure = Object.assign(new Error("injected close EIO"), { code: "EIO" });
      const originalOpen = open;
      let mode: "fail-read" | "fail-prepare" | "fail-dir-stat" | "succeed" = "fail-read";
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(path, flags, openMode);
        const realClose = handle.close.bind(handle);
        t.mock.method(handle, "close", async () => {
          await realClose();
          throw closeFailure;
        });
        if (mode === "fail-read" && path === file) {
          t.mock.method(handle, "readFile", async () => {
            throw new Error("primary read failure");
          });
        } else if (
          mode === "fail-prepare" &&
          path === privateTarget &&
          flags === (constants.O_RDWR | constants.O_NOFOLLOW)
        ) {
          t.mock.method(handle, "stat", async () => lstat(file, { bigint: true }));
        } else if (mode === "fail-dir-stat" && path === dirA) {
          t.mock.method(handle, "stat", async () => {
            throw new Error("primary dir stat failure");
          });
        }
        return handle;
      });

      await withFsMocks(t, async () => {
        mode = "fail-read";
        await assert.rejects(readStableRegularEntry(file), { message: "primary read failure" });
        await assert.rejects(readStableFile(file), { message: "primary read failure" });
        await assert.rejects(captureSnapshot(file), { message: "primary read failure" });
        await assert.rejects(assertSnapshotCurrent(snapshot), { message: "primary read failure" });

        mode = "fail-prepare";
        await assert.rejects(
          preparePrivateCopy(
            { path: privateTarget, ownsPrivateTree: true },
            snapshot,
            Buffer.from("next"),
            undefined,
            {
              identity: "Private copy identity lost",
              preserve: "Metadata was not preserved",
              changed: "Metadata changed",
            },
          ),
          (error: unknown) => {
            assert(error instanceof PrivateEntryChangedError);
            assert.equal(error.message, "Private copy identity lost");
            return true;
          },
        );

        mode = "fail-dir-stat";
        const tracker = new DirtyParentSyncTracker();
        await assert.rejects(tracker.register(dirA, 0), { message: "primary dir stat failure" });

        mode = "succeed";
        await assert.rejects(readStableFile(file), closeFailure);
        await assert.rejects(assertSnapshotCurrent(snapshot), closeFailure);

        await hardLink(file, recovery);
        mode = "fail-read";
        await assert.rejects(assertLinkedTargetCurrent(snapshot), {
          message: "primary read failure",
        });
      });
    });
  },
);

nodeTest(
  "DirtyParentSyncTracker.flush syncs and closes all remaining handles even when warn throws",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const count = FILE_IO_CONCURRENCY + 2;
      const dirs: string[] = [];
      const handles = new Map<string, Awaited<ReturnType<typeof open>>>();
      const synced: string[] = [];
      for (let i = 0; i < count; i++) {
        const dir = join(directory, `dir-${i}`);
        await mkdir(dir);
        dirs.push(dir);
      }

      const originalOpen = open;
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(path, flags, openMode);
        if (typeof path === "string" && dirs.includes(path)) {
          handles.set(path, handle);
          t.mock.method(handle, "sync", async () => {
            synced.push(path);
            if (path === dirs[0] || path === dirs[count - 1]) {
              throw new Error(`sync failed for ${basename(path)}`);
            }
          });
        }
        return handle;
      });

      const tracker = new DirtyParentSyncTracker();
      const firstWarnError = new Error("first warn exploded");
      await withFsMocks(t, async () => {
        for (const [index, dir] of dirs.entries()) {
          await tracker.register(dir, index);
        }
        await assert.rejects(
          tracker.flush((index) => {
            if (index === 0) {
              throw firstWarnError;
            }
            throw new Error(`later warn ${index}`);
          }),
          firstWarnError,
        );
      });
      assert.equal(synced.length, count);
      for (const handle of handles.values()) {
        assert.equal(handle.fd, -1);
      }
    });
  },
);

nodeTest(
  "DirtyParentSyncTracker.register rejects a symbolic link to a directory without opening it",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const realDir = join(directory, "real");
      const linkDir = join(directory, "link");
      await mkdir(realDir);
      await symlink(realDir, linkDir);
      const openSpy = t.mock.method(nodeFs.promises, "open", open);
      const tracker = new DirtyParentSyncTracker();
      await withFsMocks(t, async () => {
        await assert.rejects(tracker.register(linkDir, 0), { code: "ENOTDIR" });
      });
      assert.equal(openSpy.mock.callCount(), 0);
    });
  },
);

nodeTest(
  "finishSource does not duplicate parent sync already performed by publishEntryDelete",
  async (t) => {
    const cwd = await temporaryDirectory(t);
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

nodeTest(
  "verified moves and respellings sync their changed parents when a hook fails",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    for (const operation of ["move", "respelling", "atomic-move"] as const) {
      await t.test(operation, async (subtest) => {
        const cwd = await temporaryDirectory(subtest);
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
            const cwd = await temporaryDirectory(subtest);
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
