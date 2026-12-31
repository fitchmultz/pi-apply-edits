import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { captureSnapshot, publishReplacement } from "../src/file-system.ts";
import { ReplacementPublicationError } from "../src/fs/replacement.ts";
import {
  execFile as execText,
  inCanonicalTemporaryDirectory as fixture,
} from "./editing-support.ts";
import { outcome, temporaryDirectory } from "./file-system-support.ts";

async function runDescriptorXattrReplacement(
  phase: "afterRename" | "beforeRecoveryCleanup",
  verifyPublication: (
    publication: Promise<readonly string[]>,
    path: string,
    getRetained: () => string,
  ) => Promise<string>,
): Promise<void> {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const attribute = "com.pi-apply-edits.test";
    await writeFile(path, "old");
    await execText("/usr/bin/xattr", ["-w", attribute, "original", path]);
    const writer = await open(path, "r+");
    try {
      const snapshot = await captureSnapshot(path);
      assert.ok(snapshot);
      let retained = "";
      const publication = publishReplacement(snapshot, Buffer.from("new"), undefined, {
        [phase]: async ({ recovery }: { readonly recovery: string }) => {
          retained = recovery;
          const before = await writer.stat({ bigint: true });
          // An ordinary writer holds the original inode, without knowing the recovery path.
          const exited: readonly unknown[] = await once(
            spawn(
              "python3",
              [
                "-c",
                `
import ctypes
libc = ctypes.CDLL(None, use_errno=True)
value = b"external metadata"
assert libc.fsetxattr(3, b"${attribute}", value, len(value), 0, 0) == 0, ctypes.get_errno()
`,
              ],
              { stdio: ["ignore", "ignore", "inherit", writer.fd] },
            ),
            "exit",
          );
          assert.equal(exited[0], 0);
          const after = await writer.stat({ bigint: true });
          assert.equal(after.mtimeNs, before.mtimeNs);
          assert.notEqual(after.ctimeNs, before.ctimeNs);
        },
      });
      const finalRetained = await verifyPublication(publication, path, () => retained);
      assert.equal(await readFile(path, "utf8"), "new");
      assert.equal(await readFile(finalRetained, "utf8"), "old");
      assert.equal((await writer.stat()).nlink, 1);
      assert.equal(
        (await execText("/usr/bin/xattr", ["-p", attribute, finalRetained])).stdout.trim(),
        "external metadata",
      );
      assert.equal(
        (await execText("/usr/bin/xattr", ["-p", attribute, path])).stdout.trim(),
        "original",
      );
    } finally {
      await writer.close();
    }
  });
}

nodeTest(
  "replacement errors distinguish no commit, unverified publication and verified cleanup failure",
  async (t) => {
    for (const phase of ["beforeRename", "afterRename", "beforeRecoveryCleanup"] as const) {
      await t.test(phase, async () => {
        await fixture(async (directory) => {
          const path = join(directory, phase);
          const failure = new Error("fixture observer failed");
          await writeFile(path, "old");
          const snapshot = await captureSnapshot(path);
          assert.ok(snapshot);
          await assert.rejects(
            publishReplacement(snapshot, Buffer.from("new"), undefined, {
              [phase]: () => {
                throw failure;
              },
            }),
            (error: unknown) => {
              assert(
                outcome(
                  phase === "beforeRecoveryCleanup" ? [path] : [],
                  phase === "afterRename" ? [path] : [],
                )(error),
              );
              // Publication context may add Error wrappers; the original failure must remain reachable.
              let cause: unknown = error;
              while (cause instanceof Error && cause.cause !== undefined) {
                cause = cause.cause;
              }
              assert.equal(cause, failure);
              return true;
            },
          );
          assert.equal(await readFile(path, "utf8"), phase === "beforeRename" ? "old" : "new");
        });
      });
    }
  },
);

nodeTest(
  "replacement retains concurrent macOS resource-fork writes on the original inode",
  {
    skip: process.platform !== "darwin",
  },
  async () => {
    await fixture(async (directory) => {
      const path = join(directory, "file");
      await writeFile(path, "old");
      await execText("/usr/bin/xattr", ["-w", "com.apple.ResourceFork", "original metadata", path]);
      const writer = await open(`${path}/..namedfork/rsrc`, "r+");
      try {
        const snapshot = await captureSnapshot(path);
        assert.ok(snapshot);
        let retained = "";
        await assert.rejects(
          publishReplacement(snapshot, Buffer.from("new"), undefined, {
            afterRename: async ({ recovery }) => {
              retained = recovery;
              await writer.writeFile("NEW EXTERNAL DATA");
              await writer.sync();
            },
          }),
          (error: unknown) => {
            assert(outcome([path], [])(error));
            assert.match(
              error.message,
              /File versions changed during commit: .*The edit was published to the target; no automatic rollback/,
            );
            assert.ok(error.message.includes(retained));
            return true;
          },
        );
        assert.equal(await readFile(path, "utf8"), "new");
        assert.equal(await readFile(retained, "utf8"), "old");
        assert.equal(
          (
            await execText("/usr/bin/xattr", ["-p", "com.apple.ResourceFork", retained])
          ).stdout.trim(),
          "NEW EXTERNAL DATA",
        );
        assert.equal(
          (await execText("/usr/bin/xattr", ["-p", "com.apple.ResourceFork", path])).stdout.trim(),
          "original metadata",
        );
      } finally {
        await writer.close();
      }
    });
  },
);

nodeTest(
  "replacement retains descriptor xattr writes in afterRename",
  { skip: process.platform !== "darwin" },
  async () => {
    await runDescriptorXattrReplacement("afterRename", async (publication, path, getRetained) => {
      await assert.rejects(publication, (error: unknown) => {
        assert(outcome([path], [])(error));
        assert.match(error.message, /File versions changed during commit/);
        assert.ok(error.message.includes(getRetained()));
        return true;
      });
      return getRetained();
    });
  },
);

nodeTest(
  "replacement retains descriptor xattr writes in beforeRecoveryCleanup",
  { skip: process.platform !== "darwin" },
  async () => {
    await runDescriptorXattrReplacement("beforeRecoveryCleanup", async (publication) => {
      const warnings = await publication;
      const preserved = /preserved at (.+)$/.exec(warnings.join(" "))?.[1];
      assert.ok(
        preserved !== undefined && preserved.length > 0,
        "cleanup must report the retained metadata",
      );
      return preserved;
    });
  },
);

nodeTest("post-commit cancellation keeps a verified replacement receipt", async () => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    await writeFile(path, "old");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);
    const abort = new AbortController();
    await publishReplacement(snapshot, Buffer.from("new"), abort.signal, {
      afterRename: () => abort.abort(),
    });
    assert.equal(await readFile(path, "utf8"), "new");
  });
});

nodeTest(
  "reportConflict reports verified commit when targetMatches is true and conflict hook fails",
  async (t) => {
    const cwd = await temporaryDirectory(t);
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
