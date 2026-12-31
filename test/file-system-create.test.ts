import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  captureEntrySnapshot,
  captureSnapshot,
  PartialCreatePublishError,
  planNewFile,
  preparePlannedNestedFiles,
  publishNewFile,
  publishPreparedNestedFiles,
} from "../src/file-system.ts";
import { filePath, inCanonicalTemporaryDirectory as fixture } from "./editing-support.ts";
import { publishSingleNewFile } from "../src/fs/single-create.ts";
import { outcome, withFsMocks, temporaryDirectory } from "./file-system-support.ts";
import { withPrivateFs } from "./fs-direct-support.ts";

type StatArgs = Parameters<typeof lstat>;

nodeTest(
  "single create reports an unverified committed entry without inventing a verified path",
  async () => {
    await fixture(async (directory) => {
      const path = join(directory, "file");
      await assert.rejects(
        publishNewFile(path, Buffer.from("new"), undefined, await planNewFile(path), {
          afterFilePublish: () => {
            throw new Error("fixture observer failed");
          },
        }),
        outcome([], [path]),
      );
      assert.equal(await readFile(path, "utf8"), "new");
    });
  },
);

nodeTest(
  "grouped partial creation separates verified files from claimed but unverified entries",
  async () => {
    await fixture(async (directory) => {
      const first = join(directory, "new", "first");
      const second = join(directory, "new", "second");
      const prepared = await preparePlannedNestedFiles(
        [
          { plan: await planNewFile(first), bytes: Buffer.from("first") },
          { plan: await planNewFile(second), bytes: Buffer.from("second") },
        ],
        undefined,
        {
          afterFilePublish: ({ target }) => {
            if (target === second) {
              throw new Error("fixture observer failed");
            }
          },
        },
      );
      await assert.rejects(publishPreparedNestedFiles(prepared), (error: unknown) => {
        assert.ok(error instanceof PartialCreatePublishError);
        assert.equal(error.publishedFiles, 2);
        return outcome([first], [second])(error);
      });
      assert.equal(await readFile(first, "utf8"), "first");
      assert.equal(await readFile(second, "utf8"), "second");
    });
  },
);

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

nodeTest("publishLink rejects same-inode metadata mutation after link", async (t) => {
  const cwd = await temporaryDirectory(t);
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

nodeTest("publishMove verifyPublication checks full published state beyond identity", async (t) => {
  const cwd = await temporaryDirectory(t);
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
});

nodeTest(
  "verifyParent forwards FileState to unlinkOwnedPath so concurrent same-inode edits are preserved",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const parent = join(cwd, "dir");
    await mkdir(parent);
    const target = join(parent, "file.txt");
    const originalStat = nodeFs.promises.stat;
    let published = false;
    let triggered = false;

    t.mock.method(
      nodeFs.promises,
      "stat",
      async (...args: Readonly<Parameters<typeof originalStat>>) => {
        if (published && !triggered && filePath(args[0]) === parent) {
          triggered = true;
          await writeFile(target, "concurrent-edit\n");
          throw Object.assign(new Error("parent vanished"), { code: "ENOENT" });
        }
        return originalStat(...args);
      },
    );
    await withFsMocks(t, async () => {
      const plan = await planNewFile(target);
      await assert.rejects(
        publishSingleNewFile(plan, Buffer.from("initial\n"), undefined, {
          afterFilePublish: () => {
            published = true;
          },
        }),
        /Escaped create file changed after verification and was preserved at/,
      );
    });

    const quarantineDirs = (await readdir(parent)).filter((name) => name.endsWith(".tmpdir"));
    assert.equal(quarantineDirs.length, 1);
    const preserved = await readFile(join(parent, quarantineDirs[0] ?? "", "entry"), "utf8");
    assert.equal(preserved, "concurrent-edit\n");
  },
);

nodeTest(
  "single-create surfaces before-fallback cleanup warnings when exclusive create retains source",
  async (t) => {
    const cwd = await temporaryDirectory(t);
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

    t.mock.method(
      nodeFs.promises,
      "link",
      async (...args: Readonly<Parameters<typeof originalLink>>) => {
        if (filePath(args[1]) === target) {
          fallbackStarted = true;
          await rename(filePath(args[0]), escaped);
          throw Object.assign(new Error("hard link unsupported"), { code: "EPERM" });
        }
        return originalLink(...args);
      },
    );
    t.mock.method(
      nodeFs.promises,
      "open",
      async (...args: Readonly<Parameters<typeof originalOpen>>) => {
        const handle = await originalOpen(...args);
        if (fallbackStarted && filePath(args[0]) === target && args[1] === "wx") {
          const originalSync = handle.sync.bind(handle);
          t.mock.method(handle, "sync", async () => {
            await originalSync();
            exclusiveWritten = true;
          });
        }
        return handle;
      },
    );
    t.mock.method(
      nodeFs.promises,
      "stat",
      async (...args: Readonly<Parameters<typeof originalStat>>) => {
        if (exclusiveWritten && !failedParentCheck && filePath(args[0]) === parent) {
          failedParentCheck = true;
          throw Object.assign(new Error("post-verify parent failure"), { code: "EIO" });
        }
        return originalStat(...args);
      },
    );
    await withFsMocks(t, async () => {
      const plan = await planNewFile(target);
      let caught: unknown;
      try {
        await publishSingleNewFile(plan, Buffer.from("payload\n"));
      } catch (error) {
        caught = error;
      }
      assert(caught instanceof Error);
      assert.match(caught.message, /Create parent changed after planning/);
      assert.match(caught.message, /Cleanup was incomplete:/);
      assert.match(caught.message, /temporary create file is no longer at/);
    });
    assert.equal(await readFile(escaped, "utf8"), "payload\n");
    assert.equal(await readFile(target, "utf8"), "payload\n");
  },
);

nodeTest(
  "publishMove readPublishedTarget cleans empty temporaryDirectory and omits vanished temporary path",
  async (t) => {
    const cwd = await temporaryDirectory(t);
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

nodeTest(
  "exclusive-create detects same-inode post-open stat change and preserves target untouched",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const target = join(cwd, "exclusive.txt");
    const originalLink = nodeFs.promises.link;
    const originalLstat = nodeFs.promises.lstat;
    let fallbackStarted = false;
    let mutated = false;

    t.mock.method(
      nodeFs.promises,
      "link",
      async (...args: Readonly<Parameters<typeof originalLink>>) => {
        if (filePath(args[1]) === target) {
          fallbackStarted = true;
          throw Object.assign(new Error("no links"), { code: "EPERM" });
        }
        return originalLink(...args);
      },
    );
    t.mock.method(
      nodeFs.promises,
      "lstat",
      async (...args: Readonly<Parameters<typeof originalLstat>>) => {
        if (fallbackStarted && !mutated && filePath(args[0]) === target) {
          mutated = true;
          await writeFile(target, "external-writer\n");
        }
        return originalLstat(...args);
      },
    );
    await withFsMocks(t, async () => {
      const plan = await planNewFile(target);
      await assert.rejects(
        publishSingleNewFile(plan, Buffer.from("ours\n")),
        /Created file path changed during publication/,
      );
    });

    assert.equal(await readFile(target, "utf8"), "external-writer\n");
  },
);

nodeTest(
  "exclusive-create pre-write abort preserves concurrent same-inode edits in quarantine",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const parent = join(cwd, "dir");
    await mkdir(parent);
    const target = join(parent, "exclusive-abort.txt");
    const controller = new AbortController();
    const originalLink = nodeFs.promises.link;
    const originalStat = nodeFs.promises.stat;
    let fallbackStarted = false;
    let postOpenChecks = 0;

    t.mock.method(
      nodeFs.promises,
      "link",
      async (...args: Readonly<Parameters<typeof originalLink>>) => {
        if (filePath(args[1]) === target) {
          fallbackStarted = true;
          throw Object.assign(new Error("no links"), { code: "EPERM" });
        }
        return originalLink(...args);
      },
    );
    t.mock.method(
      nodeFs.promises,
      "stat",
      async (...args: Readonly<Parameters<typeof originalStat>>) => {
        if (fallbackStarted && filePath(args[0]) === parent) {
          postOpenChecks++;
          if (postOpenChecks === 2) {
            await writeFile(target, "external-before-abort\n");
            controller.abort();
          }
        }
        return originalStat(...args);
      },
    );
    await withFsMocks(t, async () => {
      const plan = await planNewFile(target);
      await assert.rejects(
        publishSingleNewFile(plan, Buffer.from("ours\n"), controller.signal),
        /Incomplete fallback create file changed after verification and was preserved at/,
      );
    });

    const quarantineDirs = (await readdir(parent)).filter((name) => name.endsWith(".tmpdir"));
    assert.equal(quarantineDirs.length, 1);
    assert.equal(
      await readFile(join(parent, quarantineDirs[0] ?? "", "entry"), "utf8"),
      "external-before-abort\n",
    );
  },
);

nodeTest(
  "exclusive-create preserves original error message and cause when incomplete target moves before unlink",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const parent = join(cwd, "dir");
    await mkdir(parent);
    const target = join(parent, "exclusive-moved.txt");
    const moved = join(cwd, "moved-elsewhere.txt");
    const originalLink = nodeFs.promises.link;
    const originalStat = nodeFs.promises.stat;
    const parentError = new Error("forced parent drift");
    let fallbackStarted = false;
    let statCount = 0;

    t.mock.method(
      nodeFs.promises,
      "link",
      async (...args: Readonly<Parameters<typeof originalLink>>) => {
        if (filePath(args[1]) === target) {
          fallbackStarted = true;
          throw Object.assign(new Error("no links"), { code: "EPERM" });
        }
        return originalLink(...args);
      },
    );
    t.mock.method(
      nodeFs.promises,
      "stat",
      async (...args: Readonly<Parameters<typeof originalStat>>) => {
        if (fallbackStarted && filePath(args[0]) === parent) {
          statCount++;
          if (statCount === 2) {
            await rename(target, moved);
            throw parentError;
          }
        }
        return originalStat(...args);
      },
    );
    await withFsMocks(t, async () => {
      const plan = await planNewFile(target);
      let caught: unknown;
      try {
        await publishSingleNewFile(plan, Buffer.from("ours\n"));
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
    });

    assert.equal((await lstat(moved)).size, 0);
  },
);

nodeTest("create publication never qualifies Linux replacement tools", async (t) => {
  const cwd = await temporaryDirectory(t);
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
  const cwd = await temporaryDirectory(t);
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
        if (filePath(args[0]).startsWith(cwd)) {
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
    async ({ singleCreate, stage, clonePrivate, entryMove, replacement }) => {
      const bytes = Buffer.from("edited");
      const aborted = AbortSignal.abort();
      await assert.rejects(
        replacement.publishReplacement(snapshot, bytes, aborted),
        /Operation aborted/,
      );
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
  assert.deepEqual([probes, stagingDirectories, copies], [0, 0, 0]);
  assert.deepEqual(await readdir(cwd), ["source"]);
  assert.equal(await readFile(source, "utf8"), "original");
});
