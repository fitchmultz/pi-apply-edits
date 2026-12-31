import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  link as hardLink,
  lstat,
  mkdir,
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
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { captureEntrySnapshot, captureSnapshot } from "../src/file-system.ts";
import {
  assertPreparedFileCurrent,
  lstatIfExists,
  readStableFile,
  sameIdentity,
} from "../src/fs/observation.ts";
import {
  assertEntryParentCurrent,
  assertLinkedTargetCurrent,
  assertSnapshotCurrent,
} from "../src/fs/snapshot.ts";
import { inCanonicalTemporaryDirectory as fixture } from "./editing-support.ts";
import { withErrorCode, withFsMocks } from "./file-system-support.ts";

type OpenArgs = Parameters<typeof open>;

type StatArgs = Parameters<typeof lstat>;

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
    assert.equal(await readFile(file, "utf8"), "real");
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
  "link capture recovers the stored spelling for unknown directory entry types",
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "link");
      const alternate = join(directory, "LINK");
      const unrelated = join(directory, "unrelated");
      await symlink("missing", source);
      await symlink("missing", unrelated);
      if (!(await lstatIfExists(alternate))) {
        t.skip("requires a case-insensitive temporary directory");
        return;
      }
      const dirents = await readdir(directory, { withFileTypes: true });
      const dirent = dirents.find((entry) => entry.name === "link");
      assert(dirent);
      t.mock.method(dirent, "isSymbolicLink", () => false);
      const nativeReaddir = readdir;
      t.mock.method(nodeFs.promises, "readdir", async (...args: Parameters<typeof nativeReaddir>) =>
        args[0] === directory ? dirents : nativeReaddir(...args),
      );
      const lookup = t.mock.method(nodeFs.promises, "lstat", lstat);
      await withFsMocks(t, async () => {
        const entry = await captureEntrySnapshot(alternate);
        assert(entry);
        assert.equal(entry.actualPath, source);
        assert.equal(entry.linkTarget?.toString(), "missing");
      });
      assert(!lookup.mock.calls.some(({ arguments: [path] }) => path === unrelated));
    });
  },
);
