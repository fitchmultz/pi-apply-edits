import assert from "node:assert/strict";
import nodeFs, { type BigIntStats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest, type MockTracker } from "node:test";
import { assertCreatedDirectoryOwner, chmodOwnedDirectory } from "../src/fs/cleanup.ts";
import { publishRespelling } from "../src/fs/entry-respelling.ts";
import { planNewFile } from "../src/fs/planning.ts";
import { publishReplacement, ReplacementPublicationError } from "../src/fs/replacement.ts";
import { publishSingleNewFile } from "../src/fs/single-create.ts";
import { captureEntrySnapshot, captureSnapshot } from "../src/fs/snapshot.ts";
import {
  fixture,
  openPrivateFs,
  pathText,
  type PrivateFsModules,
  type PrivateFsOptions,
} from "./fs-direct-support.ts";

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
// #060: src/fs/cleanup.ts
// ---------------------------------------------------------------------------

nodeTest(
  "#060(a): chmodOwnedDirectory rejects symlinks and regular files without following them",
  async (t) => {
    const cwd = await fixture(t);
    const realDir = join(cwd, "real-dir");
    await mkdir(realDir, { mode: 0o700 });
    const dirStats = await lstat(realDir, { bigint: true });
    const linkDir = join(cwd, "link-dir");
    await symlink(realDir, linkDir);
    const regularFile = join(cwd, "plain-file");
    await writeFile(regularFile, "hello\n", { mode: 0o600 });

    await assert.rejects(
      chmodOwnedDirectory(linkDir, dirStats, 0o755),
      /Published create directory changed identity at/,
    );
    assert.equal((await lstat(realDir)).mode & 0o777, 0o700);

    await assert.rejects(
      chmodOwnedDirectory(regularFile, dirStats, 0o755),
      /Published create directory changed identity at/,
    );
    assert.equal((await lstat(regularFile)).mode & 0o777, 0o600);
  },
);

nodeTest(
  "#060(b): assertCreatedDirectoryOwner rejects non-directories and symlinks even without geteuid",
  async (t) => {
    const cwd = await fixture(t);
    const realDir = join(cwd, "dir");
    const linkDir = join(cwd, "dir-link");
    const plain = join(cwd, "file");
    await mkdir(realDir);
    await symlink(realDir, linkDir);
    await writeFile(plain, "x\n");
    const fileStats = await lstat(plain, { bigint: true });
    const linkStats = await lstat(linkDir, { bigint: true });

    const originalGeteuid = process.geteuid;
    try {
      Object.defineProperty(process, "geteuid", { value: undefined, configurable: true });
      assert.throws(
        () => assertCreatedDirectoryOwner(fileStats, plain),
        /Created directory changed type at/,
      );
      assert.throws(
        () => assertCreatedDirectoryOwner(linkStats, linkDir),
        /Created directory changed type at/,
      );
    } finally {
      Object.defineProperty(process, "geteuid", { value: originalGeteuid, configurable: true });
    }
  },
);

nodeTest(
  "#060(c): quarantineOwnedPath removes empty quarantine directory on post-rename ENOENT",
  async (t) => {
    const cwd = await fixture(t);
    const target = join(cwd, "victim");
    await writeFile(target, "data\n");
    const stats = await lstat(target, { bigint: true });
    const originalLstat = nodeFs.promises.lstat;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            const p = pathText(args[0]);
            if (basename(p) === "entry" && dirname(p).endsWith(".tmpdir")) {
              await unlink(p);
            }
            return originalLstat(...args);
          },
        );
      },
      async ({ cleanup }) => {
        const outcome = await cleanup.unlinkOwnedPath(target, stats, "Test file");
        assert.deepEqual(outcome, { kind: "moved-elsewhere" });
      },
    );

    const remaining = await readdir(cwd);
    assert.deepEqual(remaining, []);
  },
);

nodeTest(
  "#060(d): quarantineOwnedPath preserves original rename error and cause when quarantine rmdir fails",
  async (t) => {
    const cwd = await fixture(t);
    const target = join(cwd, "victim");
    await writeFile(target, "data\n");
    const stats = await lstat(target, { bigint: true });
    const renameFailure = Object.assign(new Error("forced rename failure"), { code: "EACCES" });
    const rmdirFailure = Object.assign(new Error("forced rmdir failure"), { code: "EIO" });

    await withPrivateFs(
      (tracker) => {
        tracker.method(nodeFs.promises, "rename", async () => {
          throw renameFailure;
        });
        tracker.method(nodeFs.promises, "rmdir", async () => {
          throw rmdirFailure;
        });
      },
      async ({ cleanup }) => {
        let caught: unknown;
        try {
          await cleanup.unlinkOwnedPath(target, stats, "Test file");
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof Error);
        assert.match(caught.message, /forced rename failure/);
        assert.match(caught.message, /forced rmdir failure/);
        assert.equal(caught.cause, renameFailure);
      },
    );
  },
);

// ---------------------------------------------------------------------------
// #061: src/fs/single-create.ts
// ---------------------------------------------------------------------------

nodeTest("#061(a): publishLink rejects same-inode metadata mutation after link", async (t) => {
  const cwd = await fixture(t);
  const target = join(cwd, "created.txt");
  const plan = await planNewFile(target);

  await assert.rejects(
    publishSingleNewFile(plan, Buffer.from("hello\n"), undefined, {
      afterFilePublish: async ({ target: published }) => {
        await chmod(published, 0o600);
      },
    }),
    /Created file changed during publication/,
  );
});

nodeTest(
  "#061(b): publishMove verifyPublication checks full published state beyond identity",
  async (t) => {
    const cwd = await fixture(t);
    const target = join(cwd, "moved-create.txt");

    await withPrivateFs(
      () => {},
      async ({ planning, singleCreate }) => {
        const plan = await planning.planNewFile(target);
        await assert.rejects(
          singleCreate.publishSingleNewFile(plan, Buffer.from("hello\n"), undefined, {
            afterFilePublish: async ({ target: published }) => {
              await chmod(published, 0o600);
            },
          }),
          /Created file changed during publication/,
        );
      },
      { simulateAndroid: true },
    );
  },
);

// ---------------------------------------------------------------------------
// #062: src/fs/single-create.ts
// ---------------------------------------------------------------------------

nodeTest(
  "#062(a): verifyParent forwards FileState to unlinkOwnedPath so concurrent same-inode edits are preserved",
  async (t) => {
    const cwd = await fixture(t);
    const parent = join(cwd, "dir");
    await mkdir(parent);
    const target = join(parent, "file.txt");
    const originalStat = nodeFs.promises.stat;
    let published = false;
    let triggered = false;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "stat",
          async (...args: Readonly<Parameters<typeof originalStat>>) => {
            if (published && !triggered && pathText(args[0]) === parent) {
              triggered = true;
              await writeFile(target, "concurrent-edit\n");
              throw Object.assign(new Error("parent vanished"), { code: "ENOENT" });
            }
            return originalStat(...args);
          },
        );
      },
      async ({ planning, singleCreate }) => {
        const plan = await planning.planNewFile(target);
        await assert.rejects(
          singleCreate.publishSingleNewFile(plan, Buffer.from("initial\n"), undefined, {
            afterFilePublish: () => {
              published = true;
            },
          }),
          /Escaped create file changed after verification and was preserved at/,
        );
      },
    );

    const quarantineDirs = (await readdir(parent)).filter((name) => name.endsWith(".tmpdir"));
    assert.equal(quarantineDirs.length, 1);
    const preserved = await readFile(join(parent, quarantineDirs[0] ?? "", "entry"), "utf8");
    assert.equal(preserved, "concurrent-edit\n");
  },
);

nodeTest(
  "#062(b): single-create surfaces before-fallback cleanup warnings when exclusive create retains source",
  async (t) => {
    const cwd = await fixture(t);
    const parent = join(cwd, "dir");
    await mkdir(parent);
    const target = join(parent, "file.txt");
    const escaped = join(cwd, "escaped-temp");
    const originalLink = nodeFs.promises.link;
    const originalStat = nodeFs.promises.stat;
    const originalOpen = nodeFs.promises.open;
    let fallbackStarted = false;
    let exclusiveWritten = false;
    let failedParentCheck = false;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "link",
          async (...args: Readonly<Parameters<typeof originalLink>>) => {
            if (pathText(args[1]) === target) {
              fallbackStarted = true;
              await rename(pathText(args[0]), escaped);
              throw Object.assign(new Error("hard link unsupported"), { code: "EPERM" });
            }
            return originalLink(...args);
          },
        );
        tracker.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const handle = await originalOpen(...args);
            if (fallbackStarted && pathText(args[0]) === target && args[1] === "wx") {
              const originalSync = handle.sync.bind(handle);
              tracker.method(handle, "sync", async () => {
                await originalSync();
                exclusiveWritten = true;
              });
            }
            return handle;
          },
        );
        tracker.method(
          nodeFs.promises,
          "stat",
          async (...args: Readonly<Parameters<typeof originalStat>>) => {
            if (exclusiveWritten && !failedParentCheck && pathText(args[0]) === parent) {
              failedParentCheck = true;
              throw Object.assign(new Error("post-verify parent failure"), { code: "EIO" });
            }
            return originalStat(...args);
          },
        );
      },
      async ({ planning, singleCreate }) => {
        const plan = await planning.planNewFile(target);
        let caught: unknown;
        try {
          await singleCreate.publishSingleNewFile(plan, Buffer.from("payload\n"));
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof Error);
        assert.match(caught.message, /Create parent changed after planning/);
        assert.match(caught.message, /Cleanup was incomplete:/);
        assert.match(caught.message, /temporary create file is no longer at/);
      },
    );
    assert.equal(await readFile(escaped, "utf8"), "payload\n");
    assert.equal(await readFile(target, "utf8"), "payload\n");
  },
);

nodeTest(
  "#062(c): publishMove readPublishedTarget cleans empty temporaryDirectory and omits vanished temporary path",
  async (t) => {
    const cwd = await fixture(t);
    const target = join(cwd, "moved-vanish.txt");

    await withPrivateFs(
      () => {},
      async ({ planning, singleCreate }) => {
        const plan = await planning.planNewFile(target);
        let caught: unknown;
        try {
          await singleCreate.publishSingleNewFile(plan, Buffer.from("payload\n"), undefined, {
            afterFilePublish: async ({ target: published }) => {
              await unlink(published);
            },
          });
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof Error);
        assert.match(caught.message, /Commit status is uncertain/);
        assert.doesNotMatch(caught.message, /temporary source/);
      },
      { simulateAndroid: true },
    );

    const remaining = (await readdir(cwd)).filter((name) => name.endsWith(".tmpdir"));
    assert.deepEqual(remaining, []);
  },
);

// ---------------------------------------------------------------------------
// #063: src/fs/exclusive-create.ts
// ---------------------------------------------------------------------------

nodeTest(
  "#063(a): exclusive-create detects same-inode post-open stat change and preserves target untouched",
  async (t) => {
    const cwd = await fixture(t);
    const target = join(cwd, "exclusive.txt");
    const originalLink = nodeFs.promises.link;
    const originalLstat = nodeFs.promises.lstat;
    let fallbackStarted = false;
    let mutated = false;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "link",
          async (...args: Readonly<Parameters<typeof originalLink>>) => {
            if (pathText(args[1]) === target) {
              fallbackStarted = true;
              throw Object.assign(new Error("no links"), { code: "EPERM" });
            }
            return originalLink(...args);
          },
        );
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            if (fallbackStarted && !mutated && pathText(args[0]) === target) {
              mutated = true;
              await writeFile(target, "external-writer\n");
            }
            return originalLstat(...args);
          },
        );
      },
      async ({ planning, singleCreate }) => {
        const plan = await planning.planNewFile(target);
        await assert.rejects(
          singleCreate.publishSingleNewFile(plan, Buffer.from("ours\n")),
          /Created file path changed during publication/,
        );
      },
    );

    assert.equal(await readFile(target, "utf8"), "external-writer\n");
  },
);

nodeTest(
  "#063(b): exclusive-create pre-write abort preserves concurrent same-inode edits in quarantine",
  async (t) => {
    const cwd = await fixture(t);
    const parent = join(cwd, "dir");
    await mkdir(parent);
    const target = join(parent, "exclusive-abort.txt");
    const controller = new AbortController();
    const originalLink = nodeFs.promises.link;
    const originalStat = nodeFs.promises.stat;
    let fallbackStarted = false;
    let postOpenChecks = 0;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "link",
          async (...args: Readonly<Parameters<typeof originalLink>>) => {
            if (pathText(args[1]) === target) {
              fallbackStarted = true;
              throw Object.assign(new Error("no links"), { code: "EPERM" });
            }
            return originalLink(...args);
          },
        );
        tracker.method(
          nodeFs.promises,
          "stat",
          async (...args: Readonly<Parameters<typeof originalStat>>) => {
            if (fallbackStarted && pathText(args[0]) === parent) {
              postOpenChecks++;
              if (postOpenChecks === 2) {
                await writeFile(target, "external-before-abort\n");
                controller.abort();
              }
            }
            return originalStat(...args);
          },
        );
      },
      async ({ planning, singleCreate }) => {
        const plan = await planning.planNewFile(target);
        await assert.rejects(
          singleCreate.publishSingleNewFile(plan, Buffer.from("ours\n"), controller.signal),
          /Incomplete fallback create file changed after verification and was preserved at/,
        );
      },
    );

    const quarantineDirs = (await readdir(parent)).filter((name) => name.endsWith(".tmpdir"));
    assert.equal(quarantineDirs.length, 1);
    assert.equal(
      await readFile(join(parent, quarantineDirs[0] ?? "", "entry"), "utf8"),
      "external-before-abort\n",
    );
  },
);

nodeTest(
  "#063(c): exclusive-create preserves original error message and cause when incomplete target moves before unlink",
  async (t) => {
    const cwd = await fixture(t);
    const parent = join(cwd, "dir");
    await mkdir(parent);
    const target = join(parent, "exclusive-moved.txt");
    const moved = join(cwd, "moved-elsewhere.txt");
    const originalLink = nodeFs.promises.link;
    const originalStat = nodeFs.promises.stat;
    const parentError = new Error("forced parent drift");
    let fallbackStarted = false;
    let statCount = 0;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "link",
          async (...args: Readonly<Parameters<typeof originalLink>>) => {
            if (pathText(args[1]) === target) {
              fallbackStarted = true;
              throw Object.assign(new Error("no links"), { code: "EPERM" });
            }
            return originalLink(...args);
          },
        );
        tracker.method(
          nodeFs.promises,
          "stat",
          async (...args: Readonly<Parameters<typeof originalStat>>) => {
            if (fallbackStarted && pathText(args[0]) === parent) {
              statCount++;
              if (statCount === 2) {
                await rename(target, moved);
                throw parentError;
              }
            }
            return originalStat(...args);
          },
        );
      },
      async ({ planning, singleCreate }) => {
        const plan = await planning.planNewFile(target);
        let caught: unknown;
        try {
          await singleCreate.publishSingleNewFile(plan, Buffer.from("ours\n"));
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof Error);
        assert.match(
          caught.message,
          /Create publication location changed after exclusive open\. Commit status is uncertain; inspect the moved parent\. Cause: Create parent changed after planning/,
        );
        assert(caught.cause instanceof Error);
        assert(caught.cause.cause instanceof Error);
        assert.equal(caught.cause.cause.cause, parentError);
      },
    );

    assert.equal((await lstat(moved)).size, 0);
  },
);

// ---------------------------------------------------------------------------
// #064: src/fs/replacement.ts
// ---------------------------------------------------------------------------

nodeTest(
  "#064: reportConflict reports verified commit when targetMatches is true and conflict hook fails",
  async (t) => {
    const cwd = await fixture(t);
    const target = join(cwd, "file.txt");
    await writeFile(target, "before\n");
    const snapshot = await captureSnapshot(target);
    assert(snapshot !== undefined);

    let caught: unknown;
    try {
      await publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
        afterRename: async ({ recovery }) => {
          await writeFile(recovery, "external-recovery-change\n");
        },
        beforeConflictReturn: () => {
          throw new Error("forced conflict hook failure");
        },
      });
    } catch (error) {
      caught = error;
    }

    assert(caught instanceof ReplacementPublicationError);
    assert.deepEqual(caught.modifiedFiles, [snapshot.actualPath]);
    assert.deepEqual(caught.uncertainFiles, []);
    assert.match(
      caught.message,
      /The edit was verified committed to .*, but conflict handling failed\. Inspect the target and recovery path .*\. Cause: forced conflict hook failure/,
    );
    assert.doesNotMatch(caught.message, /Commit status is uncertain/);
    assert.equal(await readFile(target, "utf8"), "after\n");
  },
);

// ---------------------------------------------------------------------------
// #065: src/fs/entry-respelling.ts
// ---------------------------------------------------------------------------

nodeTest(
  "#065(a): verifyRespelling checks parent currency, full published state, and symlink target",
  async (t) => {
    const cwd = await fixture(t);
    const parent = join(cwd, "sub");
    await mkdir(parent);
    const source = join(parent, "readme.md");
    const dest = join(parent, "README.md");
    await writeFile(source, "hello\n");

    const entry = await captureEntrySnapshot(source);
    assert(entry !== undefined);
    const basePlan = {
      entry,
      destination: {
        inputPath: dest,
        targetPath: dest,
        ancestorPath: parent,
        ancestorDev: entry.parentStats.dev,
        ancestorIno: entry.parentStats.ino,
        missingDirectories: [],
        traversalDirectories: [],
        traversalParents: new Map<string, BigIntStats>(),
      },
      respelling: true,
    };

    // Mutate mode right after rename on originalEntry -> sameIdentity true, samePublishedState false.
    const originalRename = nodeFs.promises.rename;
    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            await originalRename(...args);
            if (pathText(args[0]) === source && pathText(args[1]) === dest) {
              await chmod(dest, 0o600);
            }
          },
        );
      },
      async ({ entryRespelling, errors }) => {
        let caught: unknown;
        try {
          await entryRespelling.publishRespelling(basePlan, undefined, undefined, undefined);
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof errors.PublicationError);
        assert.match(caught.message, /Move destination could not be verified/);
        assert.deepEqual(caught.modifiedFiles, []);
        assert.deepEqual(caught.uncertainFiles, [source, dest]);
      },
    );

    // Symlink respelling where link target changes right after rename -> readlink check fails.
    const linkSrc = join(parent, "alias");
    const linkDst = join(parent, "ALIAS");
    await symlink("target-a", linkSrc);
    const linkEntry = await captureEntrySnapshot(linkSrc);
    assert(linkEntry !== undefined);
    const linkPlan = {
      entry: linkEntry,
      destination: {
        inputPath: linkDst,
        targetPath: linkDst,
        ancestorPath: parent,
        ancestorDev: linkEntry.parentStats.dev,
        ancestorIno: linkEntry.parentStats.ino,
        missingDirectories: [],
        traversalDirectories: [],
        traversalParents: new Map<string, BigIntStats>(),
      },
      respelling: true,
    };
    const originalReadlink = nodeFs.promises.readlink;
    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "readlink",
          async (...args: Readonly<Parameters<typeof originalReadlink>>) => {
            if (pathText(args[0]) === linkDst) {
              return Buffer.from("target-b");
            }
            return originalReadlink(...args);
          },
        );
      },
      async ({ entryRespelling, errors }) => {
        let caught: unknown;
        try {
          await entryRespelling.publishRespelling(linkPlan, undefined, undefined, undefined);
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof errors.PublicationError);
        assert.match(caught.message, /Move destination could not be verified/);
      },
    );

    // Parent swap right after rename -> assertEntryParentCurrent catches it.
    const file2 = join(parent, "doc.txt");
    const file2Dst = join(parent, "DOC.txt");
    await writeFile(file2, "body\n");
    const entry2 = await captureEntrySnapshot(file2);
    assert(entry2 !== undefined);
    const plan2 = {
      entry: entry2,
      destination: {
        inputPath: file2Dst,
        targetPath: file2Dst,
        ancestorPath: parent,
        ancestorDev: entry2.parentStats.dev,
        ancestorIno: entry2.parentStats.ino,
        missingDirectories: [],
        traversalDirectories: [],
        traversalParents: new Map<string, BigIntStats>(),
      },
      respelling: true,
    };
    const movedParent = join(cwd, "sub-moved");
    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            await originalRename(...args);
            if (pathText(args[0]) === file2 && pathText(args[1]) === file2Dst) {
              await originalRename(parent, movedParent);
              await mkdir(parent);
              await writeFile(file2Dst, "imposter\n");
            }
          },
        );
      },
      async ({ entryRespelling, errors }) => {
        let caught: unknown;
        try {
          await entryRespelling.publishRespelling(plan2, undefined, undefined, undefined);
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof errors.PublicationError);
        assert.match(caught.message, /Move destination could not be verified|Entry parent changed/);
      },
    );
  },
);

nodeTest(
  "#065(b): pure publishRespelling checks assertPublicationFilesystem before assertEntryCurrent",
  async (t) => {
    const cwd = await fixture(t);
    const source = join(cwd, "a.txt");
    const dest = join(cwd, "A.txt");
    await writeFile(source, "hello\n");
    const entry = await captureEntrySnapshot(source);
    assert(entry !== undefined);
    const plan = {
      entry,
      destination: {
        inputPath: dest,
        targetPath: dest,
        ancestorPath: cwd,
        ancestorDev: entry.parentStats.dev,
        ancestorIno: entry.parentStats.ino,
        missingDirectories: [],
        traversalDirectories: [],
        traversalParents: new Map<string, BigIntStats>(),
      },
      respelling: true,
    };

    const originalOpen = nodeFs.promises.open;
    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            if (args[1] === "wx") {
              throw Object.assign(new Error("volume probe failure"), { code: "EIO" });
            }
            return originalOpen(...args);
          },
        );
      },
      async ({ entryRespelling }) => {
        await assert.rejects(
          entryRespelling.publishRespelling(plan, undefined, undefined, undefined),
          /Could not check the filesystem.*volume probe failure/,
        );
      },
      { skipProbe: true },
    );
  },
);

nodeTest(
  "#065(c)-(d): content respelling forwards deferParentSync once and preserves replacement warnings on post-replacement error",
  async (t) => {
    const cwd = await fixture(t);
    const source = join(cwd, "note.txt");
    const dest = join(cwd, "NOTE.txt");
    await writeFile(source, "old\n");
    const entry = await captureEntrySnapshot(source);
    const snapshot = await captureSnapshot(source);
    assert(entry !== undefined && snapshot !== undefined);
    const plan = {
      entry,
      destination: {
        inputPath: dest,
        targetPath: dest,
        ancestorPath: cwd,
        ancestorDev: entry.parentStats.dev,
        ancestorIno: entry.parentStats.ino,
        missingDirectories: [],
        traversalDirectories: [],
        traversalParents: new Map<string, BigIntStats>(),
      },
      respelling: true,
    };

    // (d) Successful content respelling with deferParentSync calls deferParentSync only once.
    const deferred: string[] = [];
    const warnings = await publishRespelling(
      plan,
      { snapshot, bytes: Buffer.from("new\n") },
      undefined,
      {
        deferParentSync: async (directory) => {
          deferred.push(directory);
        },
      },
    );
    assert.deepEqual(warnings, []);
    assert.deepEqual(deferred, [cwd]);
    assert.equal(await readFile(dest, "utf8"), "new\n");

    // (c) Post-replacement failure preserves warnings via ReplacementPublicationError.
    const source2 = join(cwd, "warn.txt");
    const dest2 = join(cwd, "WARN.txt");
    await writeFile(source2, "old2\n");
    const entry2 = await captureEntrySnapshot(source2);
    const snapshot2 = await captureSnapshot(source2);
    assert(entry2 !== undefined && snapshot2 !== undefined);
    const plan2 = {
      entry: entry2,
      destination: {
        inputPath: dest2,
        targetPath: dest2,
        ancestorPath: cwd,
        ancestorDev: entry2.parentStats.dev,
        ancestorIno: entry2.parentStats.ino,
        missingDirectories: [],
        traversalDirectories: [],
        traversalParents: new Map<string, BigIntStats>(),
      },
      respelling: true,
    };

    let caught: unknown;
    try {
      await publishRespelling(
        plan2,
        { snapshot: snapshot2, bytes: Buffer.from("new2\n") },
        undefined,
        {
          deferParentSync: async () => {
            throw new Error("forced sync warning");
          },
          beforeCommit: () => {
            throw new Error("forced rename abort");
          },
        },
      );
    } catch (error) {
      caught = error;
    }
    assert(caught instanceof ReplacementPublicationError);
    assert.deepEqual(caught.modifiedFiles, [source2]);
    assert.equal(caught.warnings.length, 1);
    assert.match(caught.warnings[0] ?? "", /forced sync warning/);
    assert.match(caught.message, /forced rename abort/);
  },
);
