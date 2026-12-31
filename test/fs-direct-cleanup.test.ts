import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  assertCreatedDirectoryOwner,
  chmodOwnedDirectory,
  unlinkOwnedPath,
} from "../src/fs/cleanup.ts";
import { temporaryDirectory, withFsMocks } from "./file-system-support.ts";
import { filePath } from "./editing-support.ts";

nodeTest(
  "chmodOwnedDirectory rejects symlinks and regular files without following them",
  async (t) => {
    const cwd = await temporaryDirectory(t);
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
  "assertCreatedDirectoryOwner rejects non-directories and symlinks even without geteuid",
  async (t) => {
    const cwd = await temporaryDirectory(t);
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
  "quarantineOwnedPath removes empty quarantine directory on post-rename ENOENT",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const target = join(cwd, "victim");
    await writeFile(target, "data\n");
    const stats = await lstat(target, { bigint: true });
    const originalLstat = nodeFs.promises.lstat;

    t.mock.method(
      nodeFs.promises,
      "lstat",
      async (...args: Readonly<Parameters<typeof originalLstat>>) => {
        const p = filePath(args[0]);
        if (basename(p) === "entry" && dirname(p).endsWith(".tmpdir")) {
          await unlink(p);
        }
        return originalLstat(...args);
      },
    );
    await withFsMocks(t, async () => {
      const outcome = await unlinkOwnedPath(target, stats, "Test file");
      assert.deepEqual(outcome, { kind: "moved-elsewhere" });
    });

    const remaining = await readdir(cwd);
    assert.deepEqual(remaining, []);
  },
);

nodeTest(
  "quarantineOwnedPath preserves original rename error and cause when quarantine rmdir fails",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const target = join(cwd, "victim");
    await writeFile(target, "data\n");
    const stats = await lstat(target, { bigint: true });
    const renameFailure = Object.assign(new Error("forced rename failure"), { code: "EACCES" });
    const rmdirFailure = Object.assign(new Error("forced rmdir failure"), { code: "EIO" });

    t.mock.method(nodeFs.promises, "rename", async () => {
      throw renameFailure;
    });
    t.mock.method(nodeFs.promises, "rmdir", async () => {
      throw rmdirFailure;
    });
    await withFsMocks(t, async () => {
      let caught: unknown;
      try {
        await unlinkOwnedPath(target, stats, "Test file");
      } catch (error) {
        caught = error;
      }
      assert(caught instanceof Error);
      assert.match(caught.message, /forced rename failure/);
      assert.match(caught.message, /forced rmdir failure/);
      assert.equal(caught.cause, renameFailure);
    });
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
        const cwd = await temporaryDirectory(subtest);
        const target = join(cwd, "target");
        const escaped = join(cwd, "escaped");
        const bytes = Buffer.from("keep me");
        await writeFile(target, bytes);
        const stats = await lstat(target, { bigint: true });
        const nativeRename = nodeFs.promises.rename;
        const nativeOpen = nodeFs.promises.open;
        const nativeLstat = nodeFs.promises.lstat;
        let quarantined: string | undefined;
        subtest.mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Parameters<typeof nativeRename>) => {
            if (args[0] === target) {
              quarantined = filePath(args[1]);
              if (race === "quarantine lost before rename") {
                await rm(dirname(quarantined), { recursive: true });
              }
            }
            await nativeRename(...args);
          },
        );
        subtest.mock.method(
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
        subtest.mock.method(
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
        await withFsMocks(subtest, async () => {
          const outcome = unlinkOwnedPath(target, stats, "Owned test file", {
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
              "quarantine lost before rename": /could not be quarantined.*source path still exists/,
              "entry lstat refused":
                /could not be verified after quarantine.*injected lstat refusal/,
            }[race],
          );
        });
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

nodeTest("a close failure does not mask a replaced cleanup directory", async (t) => {
  const cwd = await temporaryDirectory(t);
  const dir = join(cwd, "directory");
  await mkdir(dir, { mode: 0o700 });
  const expected = await lstat(dir, { bigint: true });
  await rename(dir, join(cwd, "moved"));
  await mkdir(dir, { mode: 0o700 });
  const original = nodeFs.promises.open;
  t.mock.method(nodeFs.promises, "open", async (...args: Parameters<typeof original>) => {
    const handle = await original(...args);
    if (args[0] === dir) {
      const close = handle.close.bind(handle);
      t.mock.method(handle, "close", async () => {
        await close();
        throw new Error("secondary close failure");
      });
    }
    return handle;
  });
  await withFsMocks(t, async () => {
    await assert.rejects(
      chmodOwnedDirectory(dir, expected, 0o777),
      /Published create directory changed identity/,
    );
  });
  assert.equal((await lstat(dir, { bigint: true })).mode & 0o777n, 0o700n);
});
