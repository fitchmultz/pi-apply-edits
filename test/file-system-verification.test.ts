import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import nodeFs, { constants } from "node:fs";
import {
  link as hardLink,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  captureEntrySnapshot,
  captureSnapshot,
  planEntryMove,
  planNewFile,
  PublicationError,
  publishNewFile,
} from "../src/file-system.ts";
import { FILE_IO_CONCURRENCY } from "../src/fs/contracts.ts";
import { PrivateEntryChangedError } from "../src/fs/errors.ts";
import {
  assertPreparedFileCurrent,
  DirtyParentSyncTracker,
  readStableFile,
  readStableRegularEntry,
  sameIdentity,
} from "../src/fs/observation.ts";
import { assertNewFilePlanCurrent, assertNewFileTargetAbsent } from "../src/fs/planning.ts";
import { preparePrivateCopy } from "../src/fs/preparation.ts";
import {
  assertEntryParentCurrent,
  assertLinkedTargetCurrent,
  assertSafeToReplace,
  assertSnapshotCurrent,
} from "../src/fs/snapshot.ts";

type OpenArgs = Parameters<typeof open>;
type StatArgs = Parameters<typeof lstat>;

const execText = promisify(execFile);

async function withFsMocks(t: TestContext, run: () => Promise<void>): Promise<void> {
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

async function fixture(run: (directory: string) => Promise<void>): Promise<void> {
  const temporary = await mkdtemp(join(tmpdir(), "pi-entry-test-"));
  const directory = await realpath(temporary);
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function longParent(directory: string, length: number): Promise<string> {
  let parent = directory;
  let remaining = length - Buffer.byteLength(parent);
  while (remaining > 0) {
    let segmentLength = Math.min(200, remaining - 1);
    if (remaining - segmentLength - 1 === 1) {
      segmentLength--;
    }
    assert(segmentLength > 0);
    parent = join(parent, "p".repeat(segmentLength));
    remaining -= segmentLength + 1;
  }
  await mkdir(parent, { recursive: true });
  return parent;
}

function outcome(modifiedFiles: readonly string[], uncertainFiles: readonly string[]) {
  return (error: unknown): error is PublicationError => {
    assert.ok(error instanceof PublicationError);
    assert.deepEqual(error.modifiedFiles, modifiedFiles);
    assert.deepEqual(error.uncertainFiles, uncertainFiles);
    return true;
  };
}

function withErrorCode(message: RegExp, code: string) {
  return (error: unknown): boolean => {
    assert(error instanceof Error);
    assert.match(error.message, message);
    const cause = error.cause;
    assert(cause instanceof Error && "code" in cause);
    assert.equal(cause.code, code);
    return true;
  };
}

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
  "a failed dirty-parent sync warns once per registered edit and closes its descriptor",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const handle = await open(directory, "r");
      const sync = t.mock.method(handle, "sync", async () => {
        throw new Error("filesystem sync failed");
      });
      const originalOpen = open;
      t.mock.method(nodeFs.promises, "open", (...[path, flags, mode]: OpenArgs) =>
        path === directory ? Promise.resolve(handle) : originalOpen(path, flags, mode),
      );
      const tracker = new DirtyParentSyncTracker();
      const indices: number[] = [];
      const warnings: string[] = [];
      await withFsMocks(t, async () => {
        await tracker.register(directory, 3);
        await tracker.register(directory, 8);
        await tracker.register(directory, 3);
        await tracker.flush((index, warning) => {
          indices.push(index);
          warnings.push(warning);
        });
      });
      assert.equal(sync.mock.callCount(), 1);
      assert.deepEqual(indices, [3, 8]);
      const warning =
        "The edit was committed, but the parent directory could not be synced: filesystem sync failed";
      assert.deepEqual(warnings, [warning, warning]);
      assert.equal(handle.fd, -1);
    });
  },
);

nodeTest(
  "file verification does not open a substituted symbolic link",
  { skip: process.platform === "win32" },
  async () => {
    await fixture(async (directory) => {
      const original = join(directory, "original");
      const path = join(directory, "verify");
      await writeFile(original, "keep");
      await symlink(original, path);
      await assert.rejects(
        readStableFile(path),
        withErrorCode(/File changed while verifying .*verify$/u, "ELOOP"),
      );
      assert.equal(await readFile(original, "utf8"), "keep");
    });
  },
);

nodeTest("file verification catches a late write to the same inode", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "verify");
    await writeFile(path, "before");
    const nativeLstat = lstat;
    const before = await nativeLstat(path, { bigint: true });
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      if (entry === path) {
        await writeFile(path, "new content on the same inode");
      }
      return nativeLstat(entry, options);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(readStableFile(path), {
        message: `File changed while verifying ${path}`,
      });
    });
    assert.equal(await readFile(path, "utf8"), "new content on the same inode");
    assert.equal((await nativeLstat(path, { bigint: true })).ino, before.ino);
  });
});

nodeTest("file verification explains a missing or replaced parent after reading", async (t) => {
  for (const code of ["ENOENT", "ENOTDIR"] as const) {
    await t.test(code, async (subtest) => {
      await fixture(async (directory) => {
        const parent = join(directory, "parent");
        const saved = join(directory, "saved");
        const path = join(parent, "verify");
        await mkdir(parent);
        await writeFile(path, "keep");
        const originalLstat = lstat;
        subtest.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
          if (entry === path) {
            await rename(parent, saved);
            if (code === "ENOTDIR") {
              await writeFile(parent, "foreign");
            }
          }
          return originalLstat(entry, options);
        });
        await withFsMocks(subtest, async () => {
          await assert.rejects(
            readStableFile(path),
            withErrorCode(/File changed while verifying .*verify$/u, code),
          );
        });
        assert.equal(await readFile(join(saved, "verify"), "utf8"), "keep");
      });
    });
  }
});

nodeTest("publication rejects and preserves a replaced traversal directory", async (t) => {
  await fixture(async (directory) => {
    const traveled = join(directory, "walk");
    const retired = join(directory, "retired");
    const path = `${directory}/walk/../created`;
    const plan = await planNewFile(path);
    await mkdir(traveled);
    await writeFile(join(traveled, "old"), "original");
    const nativeLstat = lstat;
    let swapped = false;
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      const stats = await nativeLstat(entry, options);
      if (entry === traveled && !swapped) {
        swapped = true;
        await rename(traveled, retired);
        await mkdir(traveled);
        await writeFile(join(traveled, "foreign"), "keep");
      }
      return stats;
    });
    await withFsMocks(t, async () => {
      await assert.rejects(publishNewFile(path, Buffer.from("new"), undefined, plan), {
        message: /Published create directory changed identity/,
        modifiedFiles: [],
        uncertainFiles: [],
      });
    });
    assert.equal(await readFile(join(traveled, "foreign"), "utf8"), "keep");
    assert.equal(await readFile(join(retired, "old"), "utf8"), "original");
    assert.deepEqual((await readdir(directory)).sort(), ["retired", "walk"]);
  });
});

nodeTest("a failed traversal lstat names the new directory left behind", async (t) => {
  await fixture(async (directory) => {
    const traveled = join(directory, "walk");
    const path = `${directory}/walk/../created`;
    const plan = await planNewFile(path);
    const nativeLstat = lstat;
    const failure = Object.assign(new Error("lstat unavailable"), { code: "EIO" });
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      if (entry === traveled) {
        throw failure;
      }
      return nativeLstat(entry, options);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(
        publishNewFile(path, Buffer.from("new"), undefined, plan),
        (error: unknown) => {
          assert(outcome([], [])(error));
          assert.equal(
            error.message,
            `Could not verify the created traversal directory at ${traveled}; ` +
              "it was left untouched.",
          );
          assert(error.cause instanceof Error);
          assert.equal(error.cause.cause, failure);
          return true;
        },
      );
    });
    assert.deepEqual(await readdir(directory), ["walk"]);
    assert.deepEqual(await readdir(traveled), []);
  });
});

nodeTest("create plan checks explain parent changes and preserve the cause", async (t) => {
  await fixture(async (directory) => {
    const ancestor = join(directory, "ancestor");
    const missing = join(ancestor, "missing");
    const path = join(missing, "created");
    await mkdir(ancestor);
    const plan = await planNewFile(path);
    const message = /Create parent changed after planning .*created\. No changes were written\./u;
    const nativeLstat = lstat;
    const failure = Object.assign(new Error("permission denied"), { code: "EACCES" });
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      if (entry === missing) {
        throw failure;
      }
      return nativeLstat(entry, options);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(assertNewFilePlanCurrent(plan), { message, cause: failure });
    });
    await writeFile(missing, "keep");
    await assert.rejects(assertNewFileTargetAbsent(plan), withErrorCode(message, "ENOTDIR"));
    await rename(ancestor, join(directory, "retired"));
    await assert.rejects(assertNewFilePlanCurrent(plan), withErrorCode(message, "ENOENT"));
    assert.equal(await readFile(join(directory, "retired", "missing"), "utf8"), "keep");
  });
});
nodeTest("file capture refreshes both inode and bytes after an atomic replacement", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const replacement = join(directory, "replacement");
    await writeFile(path, "before");
    await writeFile(replacement, "new version");
    const replacementStats = await lstat(replacement, { bigint: true });
    const originalOpen = open;
    let swapped = false;
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, mode]: OpenArgs) => {
      if (entry === path && !swapped) {
        swapped = true;
        await rename(replacement, path);
      }
      return originalOpen(entry, flags, mode);
    });
    await withFsMocks(t, async () => {
      const snapshot = await captureSnapshot(path);
      assert(snapshot);
      assert.equal(snapshot.inputStats.ino, replacementStats.ino);
      assert.equal(snapshot.stats.ino, replacementStats.ino);
      assert.equal(snapshot.bytes.toString(), "new version");
      await assertSnapshotCurrent(snapshot);
    });
    assert.deepEqual(await readdir(directory), ["file"]);
  });
});

nodeTest("link capture refreshes a redirected target without an inode change", async (t) => {
  await fixture(async (directory) => {
    const input = join(directory, "input");
    const bridge = join(directory, "bridge");
    const nextBridge = join(directory, "next-bridge");
    const before = join(directory, "before");
    const after = join(directory, "after");
    await writeFile(before, "old");
    await writeFile(after, "new");
    await symlink("bridge", input);
    await symlink("before", bridge);
    await symlink("after", nextBridge);
    const inputStats = await lstat(input, { bigint: true });
    const originalOpen = open;
    let swapped = false;
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, mode]: OpenArgs) => {
      if (entry === before && !swapped) {
        swapped = true;
        await rename(nextBridge, bridge);
      }
      return originalOpen(entry, flags, mode);
    });
    await withFsMocks(t, async () => {
      const snapshot = await captureSnapshot(input);
      assert(snapshot);
      assert.equal(snapshot.actualPath, after);
      assert.equal(snapshot.inputStats.ino, inputStats.ino);
      assert.equal(snapshot.bytes.toString(), "new");
      await assertSnapshotCurrent(snapshot);
    });
    assert.equal(await readFile(before, "utf8"), "old");
  });
});

nodeTest("link capture refreshes a replaced link that still points to the same file", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const link = join(directory, "link");
    const replacement = join(directory, "replacement");
    await writeFile(path, "keep");
    await symlink("file", link);
    await symlink("file", replacement);
    const expected = await lstat(replacement, { bigint: true });
    const originalOpen = open;
    let swapped = false;
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, mode]: OpenArgs) => {
      if (entry === path && !swapped) {
        swapped = true;
        await rename(replacement, link);
      }
      return originalOpen(entry, flags, mode);
    });
    await withFsMocks(t, async () => {
      const snapshot = await captureSnapshot(link);
      assert(snapshot);
      assert.equal(snapshot.inputStats.ino, expected.ino);
      assert.equal(snapshot.actualPath, path);
      assert.equal(snapshot.bytes.toString(), "keep");
      await assertSnapshotCurrent(snapshot);
    });
  });
});

nodeTest(
  "capture reports a disappeared file after opening it, with the original errno",
  async (t) => {
    await fixture(async (directory) => {
      const path = join(directory, "file");
      const saved = join(directory, "saved");
      await writeFile(path, "keep");
      const access = nodeFs.promises.access;
      t.mock.method(
        nodeFs.promises,
        "access",
        async (...[entry, mode]: Parameters<typeof access>) => {
          if (entry === path) {
            await rename(path, saved);
          }
          return access(entry, mode);
        },
      );
      await withFsMocks(t, async () => {
        await assert.rejects(
          captureSnapshot(path),
          withErrorCode(
            /File changed while it was being read: .*file\. Re-read and retry/u,
            "ENOENT",
          ),
        );
      });
      assert.equal(await readFile(saved, "utf8"), "keep");
    });
  },
);

nodeTest("capture identifies a symlink loop substituted immediately before open", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const saved = join(directory, "saved");
    await writeFile(path, "keep");
    const originalOpen = open;
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, mode]: OpenArgs) => {
      if (entry === path) {
        await rename(path, saved);
        await symlink("file", path);
      }
      return originalOpen(entry, flags, mode);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(
        captureSnapshot(path),
        withErrorCode(/a symbolic-link loop was detected\. No changes were written/u, "ELOOP"),
      );
    });
    assert.equal(await readlink(path), "file");
    assert.equal(await readFile(saved, "utf8"), "keep");
  });
});

nodeTest("linked commit verification wraps a path race between lstat and open", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const recovery = join(directory, "recovery");
    await writeFile(path, "keep");
    const snapshot = await captureSnapshot(path);
    assert(snapshot);
    await hardLink(path, recovery);
    const originalOpen = open;
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, mode]: OpenArgs) => {
      if (entry === path) {
        await rename(path, join(directory, "saved"));
      }
      return originalOpen(entry, flags, mode);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(
        assertLinkedTargetCurrent(snapshot),
        withErrorCode(/File changed before commit: .*file\. No changes were written/u, "ENOENT"),
      );
    });
    assert.equal(await readFile(recovery, "utf8"), "keep");
    assert.equal(await readFile(join(directory, "saved"), "utf8"), "keep");
  });
});

nodeTest("capture and commit checks explain path errors and retain causes", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const via = join(directory, "link");
    const dir = join(directory, "parent");
    const priorDir = join(directory, "old-parent");
    await writeFile(path, "keep");
    await symlink("file", via);
    await mkdir(dir);
    await writeFile(join(dir, "entry"), "preserve");
    const snapshot = await captureSnapshot(path);
    const linked = await captureSnapshot(via);
    const entry = await captureEntrySnapshot(join(dir, "entry"));
    assert(snapshot && linked && entry);

    const originalOpen = open;
    const failure = Object.assign(new Error("read denied"), { code: "EACCES" });
    t.mock.method(nodeFs.promises, "open", async (...[name, flags, mode]: OpenArgs) => {
      if (name === path) {
        throw failure;
      }
      return originalOpen(name, flags, mode);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(captureSnapshot(path, false), {
        message: /File must be readable: .*file\. No changes were written/,
        cause: failure,
      });
      await assert.rejects(assertSnapshotCurrent(snapshot), {
        message: /File changed before commit: .*file\. No changes were written/,
        cause: failure,
      });
    });
    await assert.rejects(
      captureEntrySnapshot(join(path, "invalid")),
      withErrorCode(/a parent path is not a directory/u, "ENOTDIR"),
    );
    await rename(path, join(directory, "saved"));
    await assert.rejects(
      assertSnapshotCurrent(linked),
      withErrorCode(/Symbolic-link target changed before commit/u, "ENOENT"),
    );
    await rename(dir, priorDir);
    await assert.rejects(
      assertEntryParentCurrent(entry),
      withErrorCode(/Entry parent changed before commit/u, "ENOENT"),
    );
    assert.equal(await readFile(join(priorDir, "entry"), "utf8"), "preserve");
    assert.equal(await readFile(join(directory, "saved"), "utf8"), "keep");
  });
});

nodeTest(
  "moves budget traversal directories canceled by .. after a short parent alias",
  { skip: !["darwin", "linux", "android"].includes(process.platform) },
  async () => {
    await fixture(async (directory) => {
      const supported = (process.platform === "darwin" ? 1024 : 4096) - 33;
      const parent = await longParent(directory, supported - 100);
      const traversed = "d".repeat(120);
      const source = join(directory, "source");
      const destination = `${directory}/alias/${traversed}/../target`;
      await writeFile(source, "keep");
      await symlink(parent, join(directory, "alias"));
      const entry = await captureEntrySnapshot(source);
      assert(entry);
      const preview = await planEntryMove(entry, destination, undefined, true);
      assert.deepEqual(preview.destination.missingDirectories, []);
      assert.deepEqual(preview.destination.traversalDirectories, [join(parent, traversed)]);
      await assert.rejects(
        planEntryMove(entry, destination),
        /planned staging and cleanup.*No changes were written/s,
      );
      assert.deepEqual(await readdir(parent), []);
      assert.equal(await readFile(source, "utf8"), "keep");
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
      let mode: "fail-read" | "fail-stat" | "fail-prepare" | "fail-dir-stat" | "succeed" =
        "fail-read";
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
        } else if (mode === "fail-stat" && path === file) {
          t.mock.method(handle, "stat", async () => {
            throw new Error("primary stat failure");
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
  "snapshot capture and commit verification refuse a substituted symlink with O_NOFOLLOW",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const target = join(directory, "file");
      const other = join(directory, "other");
      const saved = join(directory, "saved");
      const recovery = join(directory, "recovery");
      await writeFile(target, "keep");
      await writeFile(other, "other");
      const snapshot = await captureSnapshot(target);
      assert(snapshot);

      const originalOpen = open;
      let swapOnOpen = false;
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, openMode]: OpenArgs) => {
        if (swapOnOpen && path === target) {
          swapOnOpen = false;
          await rename(target, saved);
          await symlink(other, target);
        }
        return originalOpen(path, flags, openMode);
      });

      await withFsMocks(t, async () => {
        swapOnOpen = true;
        await assert.rejects(
          captureSnapshot(target),
          withErrorCode(
            /File changed while it was being read: .*file\. Re-read and retry/u,
            "ELOOP",
          ),
        );
        await rm(target);
        await rename(saved, target);

        swapOnOpen = true;
        await assert.rejects(
          assertSnapshotCurrent(snapshot),
          withErrorCode(/File changed before commit: .*file\. No changes were written/u, "ELOOP"),
        );
        await rm(target);
        await rename(saved, target);

        await hardLink(target, recovery);
        swapOnOpen = true;
        await assert.rejects(
          assertLinkedTargetCurrent(snapshot),
          withErrorCode(/File changed before commit: .*file\. No changes were written/u, "ELOOP"),
        );
      });
      assert.equal(await readFile(other, "utf8"), "other");
    });
  },
);

nodeTest(
  "storedSymlinkPath skips non-matching symlink names via foldName before lstat",
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "link");
      const alternate = join(directory, "LINK");
      const unrelated = join(directory, "unrelated-link");
      await symlink("missing", source);
      await symlink("missing", unrelated);
      if (!(await lstat(alternate).catch(() => undefined))) {
        t.skip("requires a case-insensitive temporary directory");
        return;
      }
      const nativeLstat = lstat;
      const lstatPaths: string[] = [];
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        lstatPaths.push(String(entry));
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        const entry = await captureEntrySnapshot(alternate);
        assert(entry);
        assert.equal(entry.actualPath, source);
      });
      assert(!lstatPaths.includes(unrelated));
    });
  },
);

nodeTest(
  "DirtyParentSyncTracker deduplicates concurrent registers and closes the duplicate handle",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const opened: Awaited<ReturnType<typeof open>>[] = [];
      const gate: PromiseWithResolvers<void> = Promise.withResolvers();
      const originalOpen = open;
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(path, flags, openMode);
        if (path === directory) {
          opened.push(handle);
          if (opened.length === 2) {
            gate.resolve();
          }
          await gate.promise;
        }
        return handle;
      });

      const tracker = new DirtyParentSyncTracker();
      await withFsMocks(t, async () => {
        await Promise.all([tracker.register(directory, 1), tracker.register(directory, 2)]);
      });
      assert.equal(opened.length, 2);
      const openHandles = opened.filter((handle) => handle.fd >= 0);
      const closedHandles = opened.filter((handle) => handle.fd === -1);
      assert.equal(openHandles.length, 1);
      assert.equal(closedHandles.length, 1);
      const [retained] = openHandles;
      assert(retained);

      t.mock.method(retained, "sync", async () => {
        throw new Error("sync failed");
      });
      const warned: number[] = [];
      await tracker.flush((index) => {
        warned.push(index);
      });
      assert.deepEqual(
        [...warned].sort((left, right) => left - right),
        [1, 2],
      );
      assert.equal(retained.fd, -1);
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
  "assertPreparedFileCurrent checks expected stats before calling handle.readFile",
  async (t) => {
    await fixture(async (directory) => {
      const path = join(directory, "prepared");
      await writeFile(path, "initial");
      const expected = await lstat(path, { bigint: true });
      await writeFile(path, "mutated content with different size");

      let readCalls = 0;
      const originalOpen = open;
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === path) {
          const realReadFile = handle.readFile.bind(handle);
          t.mock.method(handle, "readFile", async () => {
            readCalls++;
            return realReadFile();
          });
        }
        return handle;
      });

      await withFsMocks(t, async () => {
        await assert.rejects(
          assertPreparedFileCurrent(path, expected, Buffer.from("initial"), "Prepared file"),
          /Prepared file changed before commit: .*prepared\. No changes were written\./u,
        );
      });
      assert.equal(readCalls, 0);
    });
  },
);

nodeTest("sameIdentity distinguishes file types sharing dev and ino via S_IFMT", async () => {
  await fixture(async (directory) => {
    const file = join(directory, "file");
    const dir = join(directory, "dir");
    await writeFile(file, "data");
    await mkdir(dir);
    const fileStats = await lstat(file, { bigint: true });
    const dirStats = await lstat(dir, { bigint: true });
    const reusedInodeDir = Object.assign(dirStats, {
      dev: fileStats.dev,
      ino: fileStats.ino,
    });
    assert.equal(sameIdentity(fileStats, fileStats), true);
    assert.equal(sameIdentity(fileStats, reusedInodeDir), false);
  });
});

nodeTest(
  "preparePrivateCopy checks aborts before open/truncate/sync and classifies nlink and size races",
  { skip: !["darwin", "linux"].includes(process.platform) },
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      await writeFile(source, "original");
      const snapshot = await captureSnapshot(source);
      assert(snapshot);
      const messages = {
        identity: "Private copy identity lost",
        preserve: "Metadata was not preserved",
        changed: "Metadata changed",
      };

      const rdwrNoFollow = constants.O_RDWR | constants.O_NOFOLLOW;
      const originalOpen = open;

      // 1a. Already-aborted signal rejects before clonePrivateFile opens anything
      const preAborted = new AbortController();
      preAborted.abort();
      const preAbortTarget = join(directory, "private-0");
      const preOpenSpy = t.mock.method(nodeFs.promises, "open", originalOpen);
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: preAbortTarget, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            preAborted.signal,
            messages,
          ),
          /aborted/,
        );
      });
      assert.equal(preOpenSpy.mock.callCount(), 0);

      // 1b. Abort triggered during clonePrivateFile's own callback skips O_RDWR reopen
      const abortBeforeOpen = new AbortController();
      const target1 = join(directory, "private-1");
      let rdwrOpenCalls = 0;
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        if (entry === target1 && flags === rdwrNoFollow) {
          rdwrOpenCalls++;
        }
        return originalOpen(entry, flags, openMode);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            {
              path: target1,
              own: () => {
                abortBeforeOpen.abort();
              },
            },
            snapshot,
            Buffer.from("new"),
            abortBeforeOpen.signal,
            messages,
          ),
          /aborted/,
        );
      });
      assert.equal(rdwrOpenCalls, 0);

      // 2. Abort before truncate and before sync
      const target2 = join(directory, "private-2");
      const abortBeforeTruncate = new AbortController();
      let truncateCalls = 0;
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === target2 && flags === rdwrNoFollow) {
          const realStat = handle.stat.bind(handle);
          t.mock.method(handle, "stat", async () => {
            const info = await realStat({ bigint: true });
            abortBeforeTruncate.abort();
            return info;
          });
          t.mock.method(handle, "truncate", async () => {
            truncateCalls++;
          });
        }
        return handle;
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target2, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            abortBeforeTruncate.signal,
            messages,
          ),
          /aborted/,
        );
      });
      assert.equal(truncateCalls, 0);

      const target3 = join(directory, "private-3");
      const abortBeforeSync = new AbortController();
      let syncCalls = 0;
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === target3 && flags === rdwrNoFollow) {
          const realWrite = handle.writeFile.bind(handle);
          t.mock.method(handle, "writeFile", async (...args: Parameters<typeof realWrite>) => {
            await realWrite(...args);
            abortBeforeSync.abort();
          });
          t.mock.method(handle, "sync", async () => {
            syncCalls++;
          });
        }
        return handle;
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target3, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            abortBeforeSync.signal,
            messages,
          ),
          /aborted/,
        );
      });
      assert.equal(syncCalls, 0);

      // 3. Hard link added before initial stat -> PrivateEntryChangedError
      const target4 = join(directory, "private-4");
      const hardlink4 = join(directory, "hardlink-4");
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        if (entry === target4 && flags === rdwrNoFollow) {
          await hardLink(target4, hardlink4);
        }
        return originalOpen(entry, flags, openMode);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target4, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            undefined,
            messages,
          ),
          (error: unknown) => {
            assert(error instanceof PrivateEntryChangedError);
            assert.equal(error.message, messages.identity);
            return true;
          },
        );
      });

      // 4. Hard link added after write/sync -> PrivateEntryChangedError
      const target5 = join(directory, "private-5");
      const hardlink5 = join(directory, "hardlink-5");
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === target5 && flags === rdwrNoFollow) {
          const realSync = handle.sync.bind(handle);
          t.mock.method(handle, "sync", async () => {
            await realSync();
            await hardLink(target5, hardlink5);
          });
        }
        return handle;
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target5, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            undefined,
            messages,
          ),
          (error: unknown) => {
            assert(error instanceof PrivateEntryChangedError);
            assert.equal(error.message, messages.identity);
            return true;
          },
        );
      });

      // 5. Concurrent size change after sync -> messages.changed
      const target6 = join(directory, "private-6");
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === target6 && flags === rdwrNoFollow) {
          const realSync = handle.sync.bind(handle);
          t.mock.method(handle, "sync", async () => {
            await realSync();
            await writeFile(target6, "different length payload");
          });
        }
        return handle;
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target6, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            undefined,
            messages,
          ),
          { message: messages.changed },
        );
      });
    });
  },
);

nodeTest(
  "planNewFile detects redirected ancestors and unrecorded traversal parents between discovery and ancestor lookup",
  async (t) => {
    await fixture(async (directory) => {
      // 1. Missing ancestor becomes a symlink to elsewhere before findCreateAncestor
      const elsewhere = join(directory, "elsewhere");
      const missingA = join(directory, "a");
      const target1 = join(missingA, "b", "file");
      await mkdir(elsewhere);

      const nativeLstat = lstat;
      let calls1 = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === join(missingA, "b")) {
          calls1++;
          if (calls1 === 3) {
            await symlink(elsewhere, missingA);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(target1), /Create parent changed after planning/);
      });
      assert(calls1 >= 3);

      // 2. Missing staged root appears before findCreateAncestor, stranding a traversal dir
      const rootDir = join(directory, "new");
      const target2 = `${directory}/new/walk/../sub/file`;
      let calls2 = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === join(rootDir, "sub")) {
          calls2++;
          // Call 1 is candidate check in discoverProspectiveDirectory; call 2 is findCreateAncestor
          if (calls2 === 2) {
            await mkdir(rootDir);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(target2), /Create parent changed after planning/);
      });
      assert(calls2 >= 2);

      // 3. Discovered parent replaced with a new directory at the same pathname before findCreateAncestor
      const samePathParent = join(directory, "same-path");
      const movedParent = join(directory, "same-path-moved");
      await mkdir(samePathParent);
      const target3 = join(samePathParent, "file");
      let calls3 = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === samePathParent) {
          calls3++;
          // Call 1 is existingDirectory lstat in discoverProspectiveDirectory; call 2 is findCreateAncestor
          if (calls3 === 2) {
            await rename(samePathParent, movedParent);
            await mkdir(samePathParent);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(target3), /Create parent changed after planning/);
      });
      assert(calls3 >= 2);
    });
  },
);

nodeTest(
  "captureTraversalParents deduplicates parent checks and rejects symlinked traversal parents",
  async (t) => {
    await fixture(async (directory) => {
      const target = `${directory}/t1/../t2/../created`;
      const accessSpy = t.mock.method(nodeFs.promises, "access", nodeFs.promises.access);
      await withFsMocks(t, async () => {
        const plan = await planNewFile(target);
        assert.equal(plan.traversalDirectories.length, 2);
        assert.equal(plan.traversalParents.size, 1);
      });
      // Once in captureTraversalParents (deduped for t1 & t2) + once for ancestor in planNewFile
      assert.equal(accessSpy.mock.callCount(), 2);

      // Swapping a canonical traversal parent to a symlink before captureTraversalParents rejects
      const realParent = join(directory, "real-parent");
      const movedParent = join(directory, "moved-parent");
      await mkdir(realParent);
      const linkTarget = `${realParent}/walk/../created`;
      const nativeLstat = lstat;
      let realParentCalls = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === realParent) {
          realParentCalls++;
          // Calls 1 & 2 are inside discoverProspectiveDirectory; call 3 is captureTraversalParents
          if (realParentCalls === 3) {
            await rename(realParent, movedParent);
            await symlink(movedParent, realParent);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(linkTarget), /a parent path is not a directory/);
      });
    });
  },
);

nodeTest(
  "findCreateAncestor and assertNewFilePlanCurrent reject symlink-substituted ancestors and replaced traversal parents",
  async () => {
    await fixture(async (directory) => {
      const ancestor = join(directory, "ancestor");
      const moved = join(directory, "moved-ancestor");
      await mkdir(ancestor);
      const plan = await planNewFile(join(ancestor, "missing", "created"));

      // Replace canonical ancestor with a symlink pointing back to the SAME directory inode
      await rename(ancestor, moved);
      await symlink(moved, ancestor);
      await assert.rejects(assertNewFilePlanCurrent(plan), /Create parent changed after planning/);

      // assertNewFilePlanCurrent also validates plan.traversalParents even when ancestorPath is untouched
      const aux = join(directory, "aux");
      const auxMoved = join(directory, "aux-moved");
      const dest = join(directory, "dest");
      await mkdir(aux);
      await mkdir(dest);
      await symlink(dest, join(directory, "to-dest"));
      const auxPlan = await planNewFile(`${aux}/walk/../../to-dest/created`);
      assert.equal(auxPlan.ancestorPath, dest);
      assert(auxPlan.traversalParents.has(aux));
      await rename(aux, auxMoved);
      await mkdir(aux);
      await assert.rejects(
        assertNewFilePlanCurrent(auxPlan),
        /Published create directory changed identity/,
      );
    });
  },
);

nodeTest("tryCaptureSnapshot retries via lstat when actualPath becomes a symlink", async (t) => {
  await fixture(async (directory) => {
    const file = join(directory, "file");
    const saved = join(directory, "saved");
    const decoy = join(directory, "decoy");
    await writeFile(file, "real");
    await writeFile(decoy, "decoy");

    const originalRealpath = realpath;
    const nativeLstat = lstat;
    const originalOpen = open;
    let swapped = false;
    let openCalls = 0;
    let openedWhileSwapped = false;

    t.mock.method(
      nodeFs.promises,
      "realpath",
      async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
        const resolved = await originalRealpath(...args);
        if (args[0] === file && !swapped) {
          swapped = true;
          await rename(file, saved);
          await symlink(decoy, file);
        }
        return resolved;
      },
    );
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      const info = await nativeLstat(entry, options);
      if (entry === file && swapped && info.isSymbolicLink()) {
        await rm(file);
        await rename(saved, file);
      }
      return info;
    });
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
      if (entry === file) {
        openCalls++;
        if ((await nativeLstat(file)).isSymbolicLink()) {
          openedWhileSwapped = true;
        }
      }
      return originalOpen(entry, flags, openMode);
    });

    await withFsMocks(t, async () => {
      const snapshot = await captureSnapshot(file);
      assert(snapshot);
      assert.equal(snapshot.bytes.toString(), "real");
    });
    assert.equal(swapped, true);
    assert.equal(openedWhileSwapped, false);
    assert.equal(openCalls, 1);
  });
});

nodeTest(
  "assertEntryParentCurrent rejects a parent replaced by a symlink to the moved directory",
  async () => {
    await fixture(async (directory) => {
      const parent = join(directory, "parent");
      const moved = join(directory, "moved-parent");
      await mkdir(parent);
      await writeFile(join(parent, "entry"), "keep");
      const entry = await captureEntrySnapshot(join(parent, "entry"));
      assert(entry);

      await rename(parent, moved);
      await symlink(moved, parent);
      await assert.rejects(assertEntryParentCurrent(entry), /Entry parent changed before commit/);
    });
  },
);

nodeTest(
  "assertSnapshotCurrent verifies intermediate-symlink paths and re-verifies after pathAfter",
  async (t) => {
    await fixture(async (directory) => {
      const dir1 = join(directory, "dir1");
      const dir2 = join(directory, "dir2");
      const alias = join(directory, "alias");
      await mkdir(dir1);
      await mkdir(dir2);
      await writeFile(join(dir1, "file"), "same");
      await hardLink(join(dir1, "file"), join(dir2, "file"));
      await symlink("dir1", alias);

      const snapshot = await captureSnapshot(join(alias, "file"));
      assert(snapshot);
      assert.equal(snapshot.symbolicLink, false);
      assert.notEqual(snapshot.inputPath, snapshot.actualPath);

      // Redirecting the intermediate symlink to a hard link with the same inode must fail!
      await rm(alias);
      await symlink("dir2", alias);
      await assert.rejects(
        assertSnapshotCurrent(snapshot),
        /File path changed before commit: .*alias\/file\. No changes were written\./u,
      );

      // Restore alias and test retargeting mid-read (caught by post-pathAfter check)
      await rm(alias);
      await symlink("dir1", alias);
      const originalOpen = open;
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === snapshot.actualPath) {
          const realReadFile = handle.readFile.bind(handle);
          t.mock.method(handle, "readFile", async () => {
            const bytes = await realReadFile();
            await rm(alias);
            await symlink("dir2", alias);
            return bytes;
          });
        }
        return handle;
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          assertSnapshotCurrent(snapshot),
          /File path changed before commit: .*alias\/file\. No changes were written\./u,
        );
      });
    });
  },
);

nodeTest("assertLinkedTargetCurrent preserves non-snapshot-path errors such as EIO", async (t) => {
  await fixture(async (directory) => {
    const file = join(directory, "file");
    const recovery = join(directory, "recovery");
    await writeFile(file, "keep");
    const snapshot = await captureSnapshot(file);
    assert(snapshot);
    await hardLink(file, recovery);

    const eio = Object.assign(new Error("disk I/O error"), { code: "EIO" });
    const nativeLstat = lstat;
    for (const failOnCall of [1, 2, 3]) {
      let calls = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === file) {
          calls++;
          if (calls === failOnCall) {
            throw eio;
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(assertLinkedTargetCurrent(snapshot), eio);
      });
    }
  });
});

nodeTest(
  "assertSafeToReplace honors abort signals before async support and filesystem probes",
  async (t) => {
    await fixture(async (directory) => {
      const file = join(directory, "file");
      await writeFile(file, "keep");
      const snapshot = await captureSnapshot(file);
      assert(snapshot);

      // Aborted before entry: should reject immediately without touching access()
      const aborted = new AbortController();
      aborted.abort();
      const accessSpy = t.mock.method(nodeFs.promises, "access", nodeFs.promises.access);
      await withFsMocks(t, async () => {
        await assert.rejects(assertSafeToReplace(snapshot, aborted.signal), /aborted/);
      });
      assert.equal(accessSpy.mock.callCount(), 0);

      // Aborted during assertDirectoryWritableForPublish: should reject before assertPublicationFilesystem
      const abortMid = new AbortController();
      const originalAccess = nodeFs.promises.access;
      t.mock.method(
        nodeFs.promises,
        "access",
        async (...args: Parameters<typeof originalAccess>) => {
          await originalAccess(...args);
          abortMid.abort();
        },
      );
      await withFsMocks(t, async () => {
        await assert.rejects(assertSafeToReplace(snapshot, abortMid.signal), /aborted/);
      });
    });
  },
);
