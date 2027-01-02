import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  copyFile,
  link,
  lstat,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  runWithUnsupportedFilesystemHandler,
  supportsExistingFileReplacement,
} from "../src/file-system.ts";
import type { assertPublicationFilesystem } from "../src/fs/volume-support.ts";
import { withFsMocks } from "./file-system-support.ts";
import { runtimeWorkspace } from "./runtime-support.ts";

type LinkArgs = Parameters<typeof link>;
type RenameArgs = Parameters<typeof rename>;
type StatArgs = Parameters<typeof lstat>;

const skip =
  process.platform !== "darwin" && process.platform !== "linux"
    ? "only hard-link publication probes its filesystem"
    : !(await supportsExistingFileReplacement()) && "existing-file replacement is unavailable";

async function fixture(t: TestContext): Promise<string> {
  const { root } = await runtimeWorkspace(t, "pi-edit-volume-probe-");
  await writeFile(join(root, "code.py"), "print('hello')\n");
  return root;
}

function isVolumeProbe(value: unknown): value is {
  readonly assertPublicationFilesystem: typeof assertPublicationFilesystem;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "assertPublicationFilesystem" in value &&
    typeof value.assertPublicationFilesystem === "function"
  );
}

async function freshVolumeProbe(id: string) {
  const url = new URL("../src/fs/volume-support.ts", import.meta.url);
  url.search = id;
  const loaded: unknown = await import(url.href);
  assert(isVolumeProbe(loaded));
  return loaded.assertPublicationFilesystem;
}

function refuseHardLinks(t: TestContext): void {
  t.mock.method(nodeFs.promises, "link", async () => {
    throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
  });
}

nodeTest(
  "volume probe cleans recovery links and replacements when their first verification lstat fails",
  { skip },
  async (t) => {
    for (const step of ["link", "rename"] as const) {
      await t.test(step, async (subtest) => {
        const cwd = await fixture(subtest);
        const nativeLink = link;
        const nativeLstat = lstat;
        const nativeRename = rename;
        const probe = await freshVolumeProbe(`cleanup-${step}`);
        let interrupted = false;
        let unreadable: StatArgs[0] | undefined;
        const failure = Object.assign(new Error("probe verification interrupted"), { code: "EIO" });
        subtest.mock.method(nodeFs.promises, "link", async (...[source, target]: LinkArgs) => {
          await nativeLink(source, target);
          if (step === "link") {
            unreadable = target;
          }
        });
        subtest.mock.method(nodeFs.promises, "rename", async (...[source, target]: RenameArgs) => {
          await nativeRename(source, target);
          if (step === "rename" && typeof target === "string" && dirname(target) === cwd) {
            unreadable = target;
          }
        });
        subtest.mock.method(nodeFs.promises, "lstat", async (...[path, options]: StatArgs) => {
          if (!interrupted && path === unreadable) {
            interrupted = true;
            throw failure;
          }
          return nativeLstat(path, options);
        });
        await withFsMocks(subtest, async () => {
          await assert.rejects(
            probe(cwd, "publication", false),
            /Could not check the filesystem.*probe verification interrupted/u,
          );
          assert.deepEqual(await readdir(cwd), ["code.py"]);
          await probe(cwd, "publication", true);
          assert.deepEqual(await readdir(cwd), ["code.py"]);
        });
      });
    }
  },
);

nodeTest(
  "create preflight rejects incoherent rename identity and link counts on no-link filesystems",
  { skip },
  async (t) => {
    for (const mutation of [
      "identity",
      "link count",
      "original nlink",
      "replacement nlink",
    ] as const) {
      await t.test(mutation, async (subtest) => {
        const cwd = await fixture(subtest);
        const nativeLstat = lstat;
        const nativeRename = rename;
        const probe = await freshVolumeProbe(`bad-rename-${mutation}`);
        let published: string | undefined;
        let creationChecks = 0;
        refuseHardLinks(subtest);
        subtest.mock.method(nodeFs.promises, "rename", async (...[source, target]: RenameArgs) => {
          if (typeof target === "string" && dirname(target) === cwd) {
            published = target;
            if (mutation === "identity") {
              await copyFile(source, target);
              await unlink(source);
              return;
            }
          }
          await nativeRename(source, target);
        });
        subtest.mock.method(nodeFs.promises, "lstat", async (...[path, options]: StatArgs) => {
          const info = await nativeLstat(path, options);
          if (
            typeof path === "string" &&
            dirname(path) === cwd &&
            path.includes(".tmp") &&
            published === undefined
          ) {
            creationChecks++;
            if (
              (mutation === "original nlink" && creationChecks === 1) ||
              (mutation === "replacement nlink" && creationChecks === 2)
            ) {
              Object.assign(info, { nlink: 2n });
            }
          }
          if (mutation === "link count" && path === published) {
            published = undefined;
            Object.assign(info, { nlink: 2n });
          }
          return info;
        });
        const listener = subtest.mock.fn();
        await withFsMocks(subtest, async () => {
          await assert.rejects(
            runWithUnsupportedFilesystemHandler(listener, () => probe(cwd, "create target", false)),
            /does not keep file identity and link counts consistent across a rename/,
          );
        });
        assert.equal(listener.mock.callCount(), 1);
        assert.deepEqual(await readdir(cwd), ["code.py"]);
        assert.equal(await readFile(join(cwd, "code.py"), "utf8"), "print('hello')\n");
      });
    }
  },
);

nodeTest(
  "volume probe rejects distinct created files that report one inode",
  { skip },
  async (t) => {
    const cwd = await fixture(t);
    const probe = await freshVolumeProbe("aliased-created-inodes");
    const nativeOpen = nodeFs.promises.open;
    const nativeLstat = lstat;
    let sharedInode: bigint | undefined;
    const alias = <Stats extends { ino: number | bigint }>(stats: Stats): Stats => {
      if (typeof stats.ino === "bigint") {
        sharedInode ??= stats.ino;
        Object.assign(stats, { ino: sharedInode });
      }
      return stats;
    };
    refuseHardLinks(t);
    t.mock.method(nodeFs.promises, "open", async (...args: Parameters<typeof nativeOpen>) => {
      const handle = await nativeOpen(...args);
      if (args[1] === "wx") {
        const handleStat = handle.stat.bind(handle);
        t.mock.method(handle, "stat", async (...statArgs: Parameters<typeof handleStat>) => {
          const stats = await handleStat(...statArgs);
          return stats === undefined ? stats : alias(stats);
        });
      }
      return handle;
    });
    t.mock.method(nodeFs.promises, "lstat", async (...args: StatArgs) => {
      const stats = await nativeLstat(...args);
      const [path] = args;
      return typeof path === "string" &&
        path.startsWith(`${cwd}/`) &&
        path !== join(cwd, "code.py") &&
        stats.isFile()
        ? alias(stats)
        : stats;
    });
    const listener = t.mock.fn();
    await withFsMocks(t, async () => {
      await assert.rejects(
        runWithUnsupportedFilesystemHandler(listener, () => probe(cwd, "create target", false)),
        /does not keep file identity and link counts consistent across a rename/,
      );
    });
    assert.equal(listener.mock.callCount(), 1);
    assert.deepEqual(await readdir(cwd), ["code.py"]);
    assert.equal(await readFile(join(cwd, "code.py"), "utf8"), "print('hello')\n");
  },
);

nodeTest(
  "volume cache key failures keep context and notify on capability errors",
  { skip },
  async (t) => {
    const cwd = await fixture(t);
    const nativeStat = stat;
    const probe = await freshVolumeProbe("cache-key");
    const listener = t.mock.fn();
    const failure = Object.assign(new Error("mount stat unsupported"), { code: "ENOSYS" });
    t.mock.method(nodeFs.promises, "stat", async (...[path, options]: StatArgs) => {
      if (path === cwd) {
        throw failure;
      }
      return nativeStat(path, options);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(
        runWithUnsupportedFilesystemHandler(listener, () => probe(cwd, "publication", false)),
        {
          message:
            `Could not check the filesystem at ${cwd} before publishing publication: ` +
            "mount stat unsupported. No changes were written.",
          cause: failure,
        },
      );
    });
    assert.equal(listener.mock.callCount(), 1);
    assert.deepEqual(await readdir(cwd), ["code.py"]);
  },
);

nodeTest(
  "a shared failed volume probe reports and notifies each caller in its own context",
  { skip },
  async (t) => {
    const first = await fixture(t);
    const second = await fixture(t);
    const probe = await freshVolumeProbe("coalesced-failure");
    const firstKeyRead = Promise.withResolvers<undefined>();
    const secondKeyRead = Promise.withResolvers<undefined>();
    const probeStarted = Promise.withResolvers<undefined>();
    const continueProbe = Promise.withResolvers<undefined>();
    const nativeOpen = nodeFs.promises.open;
    const nativeStat = nodeFs.promises.stat;
    const failure = Object.assign(new Error("mount refused private entry"), { code: "ENOSYS" });
    let opens = 0;
    t.mock.method(nodeFs.promises, "open", async (...args: Parameters<typeof nativeOpen>) => {
      if (args[1] === "wx") {
        opens++;
        probeStarted.resolve(undefined);
        await continueProbe.promise;
        throw failure;
      }
      return nativeOpen(...args);
    });
    t.mock.method(nodeFs.promises, "stat", async (...args: Parameters<typeof nativeStat>) => {
      const stats = await nativeStat(...args);
      if (args[0] === first) {
        firstKeyRead.resolve(undefined);
      } else if (args[0] === second) {
        secondKeyRead.resolve(undefined);
      }
      return stats;
    });
    const listeners = [t.mock.fn(), t.mock.fn()];
    await withFsMocks(t, async () => {
      const checks = [first, second].map((path, index) => {
        const listener = listeners[index];
        assert(listener);
        return assert.rejects(
          runWithUnsupportedFilesystemHandler(listener, () =>
            probe(path, `target ${index}`, false),
          ),
          {
            message: `Could not check the filesystem at ${path} before publishing target ${index}: ${failure.message}. No changes were written.`,
          },
        );
      });
      await Promise.all([firstKeyRead.promise, secondKeyRead.promise, probeStarted.promise]);
      await setImmediate();
      continueProbe.resolve(undefined);
      const results = await Promise.allSettled(checks);
      assert.deepEqual(results, [
        { status: "fulfilled", value: undefined },
        { status: "fulfilled", value: undefined },
      ]);
    });
    assert.equal(opens, 1);
    assert.deepEqual(
      listeners.map((listener) => listener.mock.callCount()),
      [1, 1],
    );
    assert.deepEqual(await readdir(first), ["code.py"]);
    assert.deepEqual(await readdir(second), ["code.py"]);
  },
);
