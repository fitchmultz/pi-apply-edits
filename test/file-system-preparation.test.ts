import assert from "node:assert/strict";
import nodeFs, { constants } from "node:fs";
import {
  link as hardLink,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  captureEntrySnapshot,
  captureSnapshot,
  planEntryMove,
  preparePlannedNestedFiles,
} from "../src/file-system.ts";
import { PrivateEntryChangedError } from "../src/fs/errors.ts";
import { clonePrivateFile } from "../src/fs/platform.ts";
import { preparePrivateCopy } from "../src/fs/preparation.ts";
import { assertSafeToReplace } from "../src/fs/snapshot.ts";
import { inCanonicalTemporaryDirectory as fixture } from "./editing-support.ts";
import { withFsMocks } from "./file-system-support.ts";

type OpenArgs = Parameters<typeof open>;

type StatArgs = Parameters<typeof lstat>;

nodeTest(
  "a nested move preserves a symlink substituted before reopening its private copy",
  { skip: !["darwin", "linux"].includes(process.platform) },
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const dest = join(directory, "new", "target");
      const foreign = join(directory, "foreign");
      const saved = join(directory, "saved-copy");
      await writeFile(source, "original");
      await writeFile(foreign, "keep");
      const entry = await captureEntrySnapshot(source);
      const snapshot = await captureSnapshot(source);
      assert.ok(entry && snapshot);
      const { destination } = await planEntryMove(entry, dest);
      const originalOpen = open;
      let substituted = "";
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, mode]: OpenArgs) => {
        if (
          typeof path === "string" &&
          basename(path) === "target" &&
          basename(dirname(path)) === "publish" &&
          flags === (constants.O_RDWR | constants.O_NOFOLLOW)
        ) {
          substituted = path;
          await rename(path, saved);
          await symlink(foreign, path);
        }
        return originalOpen(path, flags, mode);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePlannedNestedFiles([
            { plan: destination, bytes: Buffer.from("new"), move: { entry, snapshot } },
          ]),
          /Prepared move file changed identity: .*Staging cleanup was skipped/s,
        );
      });
      assert.equal(await readlink(substituted), foreign);
      assert.equal(await readFile(foreign, "utf8"), "keep");
      assert.equal(await readFile(source, "utf8"), "original");
      await assert.rejects(lstat(dest), { code: "ENOENT" });
    });
  },
);

nodeTest(
  "native macOS copies never claim a substituted directory as their private file",
  { skip: process.platform !== "darwin" || process.arch !== "arm64" },
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const target = join(directory, "private");
      const saved = join(directory, "original-copy");
      await writeFile(source, "original");
      const nativeLstat = lstat;
      let swapped = false;
      t.mock.method(nodeFs.promises, "lstat", async (...[path, options]: StatArgs) => {
        if (path === target && !swapped) {
          swapped = true;
          await rename(target, saved);
          await mkdir(target);
          await writeFile(join(target, "foreign"), "keep");
        }
        return nativeLstat(path, options);
      });
      const own = t.mock.fn();
      await withFsMocks(t, async () => {
        await assert.rejects(
          clonePrivateFile(source, { path: target, own }),
          PrivateEntryChangedError,
        );
      });
      assert.equal(own.mock.callCount(), 0);
      assert.equal(await readFile(join(target, "foreign"), "utf8"), "keep");
      assert.equal(await readFile(saved, "utf8"), "original");
    });
  },
);

nodeTest(
  "a failed private-copy open checks identity even when errno does not identify a substitution",
  { skip: !["darwin", "linux"].includes(process.platform) },
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const target = join(directory, "private");
      const saved = join(directory, "saved");
      await writeFile(source, "original");
      const snapshot = await captureSnapshot(source);
      assert(snapshot);
      const originalOpen = open;
      const denied = Object.assign(new Error("open denied"), { code: "EACCES" });
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, mode]: OpenArgs) => {
        if (path === target && flags === (constants.O_RDWR | constants.O_NOFOLLOW)) {
          await rename(target, saved);
          await writeFile(target, "foreign");
          throw denied;
        }
        return originalOpen(path, flags, mode);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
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
            assert.equal(error.cause, denied);
            return true;
          },
        );
      });
      assert.equal(await readFile(target, "utf8"), "foreign");
      assert.equal(await readFile(source, "utf8"), "original");
    });
  },
);

nodeTest(
  "private copy preparation stops at cancellation and rejects changed inode state",
  { skip: !["darwin", "linux"].includes(process.platform) },
  async (t) => {
    for (const phase of [
      "after clone",
      "before truncate",
      "before sync",
      "hard link before write",
      "hard link after sync",
      "size changed after sync",
    ] as const) {
      await t.test(phase, async (subtest) => {
        await fixture(async (directory) => {
          const source = join(directory, "source");
          const target = join(directory, "private");
          const alias = join(directory, "alias");
          const original = "original";
          const edited = "edited";
          const external = "different length payload";
          await writeFile(source, original);
          const snapshot = await captureSnapshot(source);
          assert(snapshot);

          const controller = new AbortController();
          const rdwrNoFollow = constants.O_RDWR | constants.O_NOFOLLOW;
          const originalOpen = open;
          const copy = { path: target, ownsPrivateTree: true } as const;
          const messages = {
            identity: "Private copy identity lost",
            preserve: "Metadata was not preserved",
            changed: "Metadata changed",
          };
          let reopened = false;
          let synced = false;
          subtest.mock.method(nodeFs.promises, "open", async (...args: OpenArgs) => {
            if (args[0] !== target || args[1] !== rdwrNoFollow) {
              return originalOpen(...args);
            }
            reopened = true;
            if (phase === "hard link before write") {
              await hardLink(target, alias);
            }
            const handle = await originalOpen(...args);
            if (phase === "before truncate") {
              const statHandle = handle.stat.bind(handle);
              subtest.mock.method(handle, "stat", async () => {
                const info = await statHandle({ bigint: true });
                await handle.writeFile(external);
                controller.abort();
                return info;
              });
            }
            if (phase === "before sync") {
              const writeHandle = handle.writeFile.bind(handle);
              subtest.mock.method(
                handle,
                "writeFile",
                async (...writeArgs: Parameters<typeof writeHandle>) => {
                  await writeHandle(...writeArgs);
                  controller.abort();
                },
              );
            }
            const syncHandle = handle.sync.bind(handle);
            subtest.mock.method(handle, "sync", async () => {
              synced = true;
              await syncHandle();
              if (phase === "hard link after sync") {
                await hardLink(target, alias);
              } else if (phase === "size changed after sync") {
                await writeFile(target, external);
              }
            });
            return handle;
          });

          await withFsMocks(subtest, async () => {
            const publication = preparePrivateCopy(
              phase === "after clone" ? { path: target, own: () => controller.abort() } : copy,
              snapshot,
              Buffer.from(edited),
              controller.signal,
              messages,
            );
            if (phase === "hard link before write" || phase === "hard link after sync") {
              await assert.rejects(
                publication,
                (error: unknown) =>
                  error instanceof PrivateEntryChangedError && error.message === messages.identity,
              );
            } else {
              await assert.rejects(
                publication,
                phase === "size changed after sync" ? /Metadata changed/ : /aborted/,
              );
            }
          });
          assert.equal(await readFile(source, "utf8"), original);
          switch (phase) {
            case "after clone":
              assert.equal(reopened, false);
              break;
            case "before truncate":
              assert.equal(await readFile(target, "utf8"), external);
              break;
            case "before sync":
              assert.equal(await readFile(target, "utf8"), edited);
              assert.equal(synced, false);
              break;
            case "hard link before write":
              assert.notEqual(await readFile(alias, "utf8"), edited);
              break;
            case "hard link after sync":
              assert.equal(await readFile(alias, "utf8"), edited);
              break;
            case "size changed after sync":
              assert.equal(await readFile(target, "utf8"), external);
              break;
          }
        });
      });
    }
  },
);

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
