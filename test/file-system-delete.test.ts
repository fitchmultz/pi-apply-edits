import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { captureEntrySnapshot, publishEntryDelete } from "../src/file-system.ts";
import { filePath, inCanonicalTemporaryDirectory as fixture } from "./editing-support.ts";
import { outcome, withFsMocks } from "./file-system-support.ts";

nodeTest("delete removes only a regular entry and never accepts a directory", async () => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    await writeFile(path, "old");
    const entry = await captureEntrySnapshot(path);
    assert.ok(entry);
    await publishEntryDelete(entry);
    await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.deepEqual(await readdir(directory), []);
    await assert.rejects(captureEntrySnapshot(directory), /not a regular file or symbolic link/);
  });
});

nodeTest("delete of dangling and directory symlinks preserves their targets", async () => {
  await fixture(async (directory) => {
    const target = join(directory, "target");
    await mkdir(target);
    await writeFile(join(target, "kept"), "keep");
    await Promise.all(
      ["target", "missing"].map(async (name) => {
        const path = join(directory, `link-${name}`);
        await symlink(name, path);
        const entry = await captureEntrySnapshot(path);
        assert.ok(entry?.symbolicLink === true);
        await publishEntryDelete(entry);
        await assert.rejects(lstat(path), { code: "ENOENT" });
      }),
    );
    assert.equal(await readFile(join(target, "kept"), "utf8"), "keep");
  });
});

nodeTest(
  "delete cancellation before commit and failure after commit report different outcomes",
  async () => {
    await fixture(async (directory) => {
      const path = join(directory, "file");
      await writeFile(path, "old");
      const entry = await captureEntrySnapshot(path);
      assert.ok(entry);
      const abort = new AbortController();
      await assert.rejects(
        publishEntryDelete(entry, abort.signal, { beforeCommit: () => abort.abort() }),
        outcome([], []),
      );
      assert.equal(await readFile(path, "utf8"), "old");
      await assert.rejects(
        publishEntryDelete(entry, undefined, {
          afterCommit: () => {
            throw new Error("cleanup unavailable");
          },
        }),
        outcome([path], []),
      );
      await assert.rejects(lstat(path), { code: "ENOENT" });
      const retainedDirectory = (await readdir(directory))[0];
      assert(retainedDirectory !== undefined);
      assert.equal(await readFile(join(directory, retainedDirectory, "entry"), "utf8"), "old");
    });
  },
);

nodeTest(
  "delete keeps its committed receipt when retained-entry cleanup is already complete",
  async () => {
    await fixture(async (directory) => {
      const path = join(directory, "file");
      await writeFile(path, "old");
      const entry = await captureEntrySnapshot(path);
      assert.ok(entry);
      await assert.rejects(
        publishEntryDelete(entry, undefined, {
          afterCommit: async () => {
            const retainedDirectory = (await readdir(directory))[0];
            assert(retainedDirectory !== undefined);
            await rm(join(directory, retainedDirectory, "entry"));
          },
        }),
        (error: unknown) => {
          assert(outcome([path], [])(error));
          assert.match(error.message, /cleanup could not be verified/);
          return true;
        },
      );
      assert.deepEqual(await readdir(directory), []);
    });
  },
);

nodeTest(
  "verified deletion syncs its parent after a hook or cleanup fails",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const phase of ["hook failure", "unlink failure", "success"] as const) {
      await t.test(phase, async (subtest) => {
        await fixture(async (directory) => {
          const path = join(directory, "file");
          await writeFile(path, "original");
          const entry = await captureEntrySnapshot(path);
          assert(entry);
          const nativeUnlink = nodeFs.promises.unlink;
          if (phase === "unlink failure") {
            subtest.mock.method(
              nodeFs.promises,
              "unlink",
              async (...args: Parameters<typeof nativeUnlink>) => {
                if (basename(filePath(args[0])) === "entry") {
                  throw Object.assign(new Error("unlink refused"), { code: "EIO" });
                }
                return nativeUnlink(...args);
              },
            );
          }

          const synced: string[] = [];
          await withFsMocks(subtest, async () => {
            const published = publishEntryDelete(entry, undefined, {
              deferParentSync: async (parent) => {
                synced.push(parent);
                if (phase === "hook failure") {
                  throw new Error("sync refused");
                }
              },
              afterCommit: () => {
                if (phase === "hook failure") {
                  throw new Error("hook failed");
                }
              },
            });
            if (phase === "success") {
              assert.deepEqual(await published, []);
            } else {
              await assert.rejects(published, (error: unknown) => {
                assert(outcome([path], [])(error));
                assert.match(
                  error.message,
                  phase === "hook failure" ? /hook failed.*sync refused/s : /unlink refused/,
                );
                return true;
              });
            }
          });
          assert.deepEqual(synced, [directory]);
          await assert.rejects(lstat(path), { code: "ENOENT" });
          if (phase === "success") {
            assert.deepEqual(await readdir(directory), []);
          }
        });
      });
    }
  },
);

nodeTest("delete reports when its retained entry leaves the recorded path", async (t) => {
  for (const phase of ["verify", "cleanup"] as const) {
    await t.test(phase, async (subtest) => {
      await fixture(async (directory) => {
        const source = join(directory, "source");
        const escaped = join(directory, "escaped");
        const originalRename = nodeFs.promises.rename;
        await writeFile(source, "original");
        const entry = await captureEntrySnapshot(source);
        assert(entry);
        let retained = "";
        subtest.mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Parameters<typeof originalRename>) => {
            await originalRename(...args);
            if (args[0] === source) {
              retained = filePath(args[1]);
              if (phase === "verify") {
                await originalRename(retained, escaped);
              }
            }
          },
        );
        await withFsMocks(subtest, async () => {
          await assert.rejects(
            publishEntryDelete(entry, undefined, {
              async afterCommit() {
                await rename(retained, escaped);
              },
            }),
            (error: unknown) => {
              assert(
                outcome(
                  phase === "verify" ? [] : [source],
                  phase === "verify" ? [source] : [],
                )(error),
              );
              assert.match(error.message, /retained|removed entry/i);
              assert.match(error.message, /location is uncertain.*elsewhere/);
              assert.doesNotMatch(error.message, /The removed entry may remain at/);
              return true;
            },
          );
        });
        assert.deepEqual(await readdir(directory), ["escaped"]);
        assert.equal(await readFile(escaped, "utf8"), "original");
      });
    });
  }
});
