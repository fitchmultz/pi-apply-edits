import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import * as pi from "@earendil-works/pi-coding-agent";
import { writeFiles, replaceTextInFiles, resolveInputPath } from "../src/apply-edits.ts";
import { registerMutation, setDefaultMutationQueueAdapter } from "../src/editing/queue.ts";

import { withRacingFileSystem, withRacingEditing } from "./racing.ts";
import { filePath, singleDetails, assertFailure, inTemporaryDirectory } from "./editing-support.ts";

setDefaultMutationQueueAdapter(pi);
const { createEditTool, withFileMutationQueue } = pi;

async function caseInsensitiveDirectory(directory: string): Promise<boolean> {
  const probe = join(directory, "CaseProbe.tmp");
  await writeFile(probe, "");
  try {
    return nodeFs.statSync(probe).ino === nodeFs.statSync(join(directory, "caseprobe.tmp")).ino;
  } catch {
    return false;
  } finally {
    await nodeFs.promises.unlink(probe);
  }
}

async function withTimeout<T>(promise: Promise<T>, label: string, milliseconds = 3000): Promise<T> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(milliseconds, undefined, { signal: controller.signal }).then(() => {
        throw new Error(`timeout: ${label}`);
      }),
    ]);
  } finally {
    controller.abort();
  }
}

nodeTest("concurrent calls on one path serialize through Pi's mutation queue", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    await writeFile(path, "one\n");

    await Promise.all([
      replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: "one", newText: "two" }] }] },
        directory,
      ),
      replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: "two", newText: "three" }] }] },
        directory,
      ),
    ]);

    assert.equal(await readFile(path, "utf8"), "three\n");
  });
});

nodeTest(
  "focused single and batch mutations register in invocation order despite delayed key discovery",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      const sibling = join(directory, "sibling.txt");
      async function verifyInvocationOrder(
        firstBatch: boolean,
        secondBatch: boolean,
      ): Promise<void> {
        await writeFile(path, "one\n");
        await writeFile(sibling, "one\n");
        const canonical = await realpath(path);
        const discovered: PromiseWithResolvers<void> = Promise.withResolvers();
        const release: PromiseWithResolvers<void> = Promise.withResolvers();
        let held = false;
        await withRacingFileSystem(
          (mock) => {
            const originalRealpath = nodeFs.promises.realpath;
            mock.method(
              nodeFs.promises,
              "realpath",
              async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
                if (filePath(args[0]) === path || filePath(args[0]) === canonical) {
                  if (!held) {
                    held = true;
                    discovered.resolve();
                    await release.promise;
                  }
                  return canonical;
                }
                return originalRealpath(...args);
              },
            );
          },
          async () => {
            const first = { path, edits: [{ oldText: "one", newText: "two" }] };
            const second = { path, edits: [{ oldText: "two", newText: "three" }] };
            const firstCall = replaceTextInFiles(
              { files: firstBatch ? [first, { ...first, path: sibling }] : [first] },
              directory,
            );
            await discovered.promise;
            const secondCall = replaceTextInFiles(
              {
                files: secondBatch
                  ? [
                      second,
                      {
                        path: sibling,
                        edits: [{ oldText: firstBatch ? "two" : "one", newText: "three" }],
                      },
                    ]
                  : [second],
              },
              directory,
            );
            // Drain the second call's ready key lookups while the first lookup remains held.
            const finished = Promise.allSettled([firstCall, secondCall]);
            await immediate();
            release.resolve();
            const results = await withTimeout(finished, "ordered single/batch calls");
            for (const result of results) {
              assert.ok(result.status === "fulfilled");
              assert.equal(result.value.details.error, undefined);
            }
            assert.equal(await readFile(path, "utf8"), "three\n");
            assert.equal(await readFile(sibling, "utf8"), secondBatch ? "three\n" : "two\n");
          },
        );
      }
      for (const [firstBatch, secondBatch] of [
        [false, true],
        [true, false],
        [true, true],
      ] as const) {
        await verifyInvocationOrder(firstBatch, secondBatch);
      }
    });
  },
);

nodeTest(
  "a batch aborted while waiting for Pi returns before the host releases the file",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "held.txt");
      await writeFile(path, "before\n");
      const controller = new AbortController();
      await withFileMutationQueue(path, async () => {
        const pending = writeFiles(
          { files: [{ path, mode: "replace", content: "cancelled\n" }] },
          directory,
          controller.signal,
        );
        await registerMutation(() => Promise.resolve({ operation: Promise.resolve() }));
        controller.abort();
        const aborted = await withTimeout(pending, "abort during host lock wait");
        assert.match(aborted.details.error ?? "", /Operation aborted/);
        assert.deepEqual(aborted.details.modifiedFiles, []);
        assert.equal(aborted.details.files[0]?.status, "unattempted");
      });
      const next = await replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
        directory,
      );
      assert.equal(next.details.error, undefined, next.summary);
      assert.equal(await readFile(path, "utf8"), "after\n");
    });
  },
);

nodeTest("a blocked batch reserves its later keys without blocking unrelated files", async () => {
  await inTemporaryDirectory(async (directory) => {
    const a = join(directory, "a.txt");
    const b = join(directory, "b.txt");
    const c = join(directory, "c.txt");
    await Promise.all([a, b, c].map((path) => writeFile(path, "one\n")));
    const acquired: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const blocker = withFileMutationQueue(a, async () => {
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;
    const batch = replaceTextInFiles(
      {
        files: [a, b].map((path) => ({
          path,
          edits: [{ oldText: "one", newText: "two" }],
        })),
      },
      directory,
    );
    const later = replaceTextInFiles(
      { files: [{ path: b, edits: [{ oldText: "two", newText: "three" }] }] },
      directory,
    );
    const finished = Promise.allSettled([batch, later]);
    try {
      await withTimeout(
        writeFiles({ files: [{ path: c, content: "unrelated\n", mode: "replace" }] }, directory),
        "unrelated file stays parallel",
      );
      assert.equal(await readFile(c, "utf8"), "unrelated\n");
      assert.equal(await readFile(b, "utf8"), "one\n");
    } finally {
      release.resolve();
      await blocker;
    }
    const results = await withTimeout(finished, "batch and later-key edit");
    for (const result of results) {
      assert.ok(result.status === "fulfilled");
      assert.equal(result.value.details.error, undefined);
    }
    assert.equal(await readFile(a, "utf8"), "two\n");
    assert.equal(await readFile(b, "utf8"), "three\n");
  });
});

nodeTest(
  "a reversed batch shares both of Pi's single-file queues in sorted order",
  { timeout: 5000 },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const a = join(directory, "a.txt");
      const b = join(directory, "b.txt");
      await Promise.all([writeFile(a, "one"), writeFile(b, "one")]);
      const { batch, later } = await withFileMutationQueue(b, async () => {
        const editing = replaceTextInFiles(
          {
            files: [
              { path: b, edits: [{ oldText: "native", newText: "two" }] },
              { path: a, edits: [{ oldText: "one", newText: "two" }] },
            ],
          },
          directory,
        );
        // This independent preview completes after the batch requests its first queue.
        const preview = await writeFiles(
          { files: [{ path: "other", mode: "create", content: "other" }], preview: true },
          directory,
        );
        assert.equal(preview.details.error, undefined, preview.summary);
        const observation = withFileMutationQueue(a, () => readFile(a, "utf8"));
        await writeFile(b, "native");
        return { batch: editing, later: observation };
      });
      const result = await batch;
      assert.equal(result.details.error, undefined, result.summary);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "applied"],
      );
      assert.equal(await later, "two");
      assert.equal(await readFile(b, "utf8"), "two");
    });
  },
);

nodeTest("a blocked batch reserves both spellings before a later native edit", async () => {
  await inTemporaryDirectory(async (directory) => {
    const plain = join(directory, "A PM.txt");
    const narrow = join(directory, "A\u202fPM.txt");
    await Promise.all([writeFile(plain, "plain\n"), writeFile(narrow, "narrow\n")]);
    const { batch, edit } = await withFileMutationQueue(plain, async () => {
      const editing = replaceTextInFiles(
        {
          files: [
            { path: plain, edits: [{ oldText: "plain", newText: "batch" }] },
            { path: narrow, edits: [{ oldText: "narrow", newText: "other" }] },
          ],
        },
        directory,
      );
      // Wait for discovery, not publication. Native edit queues both spellings;
      // a batch that asks for the second only after getting the first would deadlock.
      await registerMutation(() => Promise.resolve({ operation: Promise.resolve() }));
      const native = createEditTool(directory).execute("native", {
        path: plain,
        edits: [{ oldText: "batch", newText: "native" }],
      });
      return { batch: editing, edit: native };
    });
    const [result] = await withTimeout(Promise.all([batch, edit]), "overlapping native edit");
    assert.equal(result.details.error, undefined, result.summary);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["applied", "applied"],
    );
    assert.equal(await readFile(plain, "utf8"), "native\n");
    assert.equal(await readFile(narrow, "utf8"), "other\n");
  });
});

nodeTest("a failed queue reservation releases keys still waiting on another writer", async () => {
  await inTemporaryDirectory(async (directory) => {
    const first = join(directory, "a");
    const alias = join(directory, "alias");
    const second = join(directory, "b");
    await Promise.all([writeFile(first, "one"), writeFile(second, "two"), symlink("a", alias)]);
    const key = await realpath(first);
    const original = nodeFs.promises.realpath;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "realpath",
          async (...args: Readonly<Parameters<typeof original>>) => {
            // Discovery resolves the alias; only Pi looks up its canonical queue key.
            if (filePath(args[0]) === key) {
              throw new Error("queue lookup failed");
            }
            return original(...args);
          },
        );
      },
      async (module) => {
        const result = await withFileMutationQueue(second, () =>
          withTimeout(
            module.writeFiles(
              {
                files: [alias, second].map((path) => ({ path, mode: "replace", content: "new" })),
              },
              directory,
            ),
            "failed reservation",
          ),
        );
        assert.match(result.details.error ?? "", /queue lookup failed/);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["unattempted", "unattempted"],
        );
        const next = withFileMutationQueue(second, () => readFile(second, "utf8"));
        assert.equal(await withTimeout(next, "subsequent writer"), "two");
        assert.equal(await readFile(first, "utf8"), "one");
      },
    );
  });
});

nodeTest("real and symbolic paths share Pi's mutation queue", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "target.txt");
    const alias = join(directory, "alias.txt");
    await writeFile(target, "one\n");
    await symlink("target.txt", alias);

    await Promise.all([
      replaceTextInFiles(
        { files: [{ path: alias, edits: [{ oldText: "one", newText: "two" }] }] },
        directory,
      ),
      replaceTextInFiles(
        { files: [{ path: target, edits: [{ oldText: "two", newText: "three" }] }] },
        directory,
      ),
    ]);

    assert.equal(await readFile(target, "utf8"), "three\n");
    assert.equal((await lstat(alias)).isSymbolicLink(), true);
  });
});

nodeTest("literal Unicode spaces and leading @ path segments are never rewritten", async () => {
  await inTemporaryDirectory(async (directory) => {
    const unicodePath = join(directory, "a\u00a0b.txt");
    const asciiPath = join(directory, "a b.txt");
    const atDirectory = join(directory, "@src");
    const atPath = join(atDirectory, "file.txt");
    await mkdir(atDirectory);
    await writeFile(unicodePath, "unicode\n");
    await writeFile(asciiPath, "ascii\n");
    await writeFile(atPath, "before\n");

    assert.equal(resolveInputPath("a\u00a0b.txt", directory), unicodePath);
    assert.equal(resolveInputPath("@src/file.txt", directory), atPath);
    await replaceTextInFiles(
      { files: [{ path: "a\u00a0b.txt", edits: [{ oldText: "unicode", newText: "changed" }] }] },
      directory,
    );
    await replaceTextInFiles(
      { files: [{ path: "@src/file.txt", edits: [{ oldText: "before", newText: "after" }] }] },
      directory,
    );
    assert.equal(await readFile(unicodePath, "utf8"), "changed\n");
    assert.equal(await readFile(asciiPath, "utf8"), "ascii\n");
    assert.equal(await readFile(atPath, "utf8"), "after\n");

    const literalTilde = join(directory, "~");
    await mkdir(literalTilde);
    assert.equal(resolveInputPath("~", directory), homedir());
    assert.equal(resolveInputPath("~/file.txt", directory), join(homedir(), "file.txt"));
    assert.equal(resolveInputPath("./~", directory), `${directory}/./~`);
    assert.equal(await realpath(resolveInputPath("./~", directory)), await realpath(literalTilde));
  });
});

nodeTest("leading ~/ expands to home while literal cwd ~ paths stay prefixed with ./", async () => {
  await inTemporaryDirectory(async (directory) => {
    const home = join(directory, "home");
    const workspace = join(directory, "workspace");
    await mkdir(home);
    await mkdir(workspace);
    const previousHome = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      const homeCreated = await writeFiles(
        { files: [{ path: "~/settings.json", content: "{}\n", mode: "create" }] },
        workspace,
      );
      assert.equal(homeCreated.summary, `Created 1 file (+1/-0): ${join(home, "settings.json")}.`);
      assert.equal(await readFile(join(home, "settings.json"), "utf8"), "{}\n");
      await assert.rejects(lstat(join(workspace, "~")), /ENOENT/);

      const created = await writeFiles(
        {
          files: [{ path: join(workspace, "~", "settings.json"), content: "{}\n", mode: "create" }],
        },
        workspace,
      );
      assert.equal(created.summary, "Created 1 file (+1/-0): ./~/settings.json.");
      assert.equal(await readFile(join(workspace, "~", "settings.json"), "utf8"), "{}\n");

      const missing = await replaceTextInFiles(
        { files: [{ path: "~/.zshrc", edits: [{ oldText: "a", newText: "b" }] }] },
        workspace,
      );
      assert.equal(
        missing.details.error,
        `files[0]: Cannot edit missing file ${join(home, ".zshrc")}. Use write_files with mode: "create" to create it.`,
      );
    } finally {
      if (previousHome === undefined) {
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = previousHome;
      }
    }
  });
});

nodeTest("file URL-shaped paths are always literal", async () => {
  await inTemporaryDirectory(async (directory) => {
    const literalDirectory = join(directory, "file:", "host");
    const literalPath = join(literalDirectory, "x.txt");
    await mkdir(literalDirectory, { recursive: true });
    await writeFile(literalPath, "literal\n");

    assert.equal(
      resolveInputPath("file://host/x.txt", directory),
      `${directory}/file://host/x.txt`,
    );
    assert.equal(
      await readFile(resolveInputPath("file://host/x.txt", directory), "utf8"),
      "literal\n",
    );
    assert.equal(
      resolveInputPath("file://missing/y.txt", directory),
      `${directory}/file://missing/y.txt`,
    );
  });
});

// Mixed case is covered because the Pi key for a create is the exact-case path. A folded key
// would name a different queue than the realpath-derived key an edit takes after publication.
for (const relative of ["missing/target.txt", "Missing/Target.txt"]) {
  nodeTest(
    `a rewrite of ${relative} while it is being created waits for the create to finish`,
    async () => {
      await inTemporaryDirectory(async (directory) => {
        const originalRm = nodeFs.promises.rm;
        let heldOnce = false;
        const linked: PromiseWithResolvers<void> = Promise.withResolvers();
        const held: PromiseWithResolvers<void> = Promise.withResolvers();

        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "rm",
              async (...args: Readonly<Parameters<typeof originalRm>>) => {
                const [path] = args;
                // Hold the staged copy so the published target stays at two links, widening the
                // window in which a concurrent rewrite could observe a transient hard link.
                if (!heldOnce && filePath(path).includes(".tmpdir")) {
                  heldOnce = true;
                  linked.resolve();
                  await held.promise;
                }
                return originalRm(...args);
              },
            );
          },
          async (module, registered) => {
            const create = module.writeFiles(
              { files: [{ path: relative, content: "created\n", mode: "create" }] },
              directory,
            );
            await linked.promise;
            let rewriteSettled = false;
            const settle = <T>(value: T) => {
              rewriteSettled = true;
              return value;
            };
            const rewrite = module
              .writeFiles(
                { files: [{ path: relative, content: "rewritten\n", mode: "replace" }] },
                directory,
              )
              .then(settle, (error: unknown) => {
                settle(undefined);
                throw error;
              });
            try {
              await withTimeout(registered(), "rewrite reservation");
              assert.equal(rewriteSettled, false, "the rewrite must wait for the create lock");
            } finally {
              held.resolve();
            }
            const results = await Promise.all([create, rewrite]);
            assert.deepEqual(
              results.map((result) => result.details.error),
              [undefined, undefined],
            );
          },
        );

        assert.equal(await readFile(join(directory, relative), "utf8"), "rewritten\n");
      });
    },
  );
}

nodeTest(
  "a rewrite that resolves a path before it is created still completes",
  { skip: process.platform === "android" },
  async () => {
    // Pi canonicalizes each lock key with realpath when the lock is taken, so a create must
    // never hold two keys that name the same file once it exists. This is the window that
    // would expose it: the rewrite resolves its key while the target is still missing.
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const beforeLink: PromiseWithResolvers<void> = Promise.withResolvers();
      const released: PromiseWithResolvers<void> = Promise.withResolvers();
      let holding = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [, to] = args;
              if (!holding && filePath(to).endsWith("Target.txt")) {
                holding = true;
                beforeLink.resolve();
                await released.promise;
              }
              return originalLink(...args);
            },
          );
        },
        async (module, registered) => {
          const create = module.writeFiles(
            { files: [{ path: "Target.txt", content: "created\n", mode: "create" }] },
            directory,
          );
          await beforeLink.promise;
          const rewrite = module.writeFiles(
            { files: [{ path: "Target.txt", content: "rewritten\n", mode: "replace" }] },
            directory,
          );
          try {
            await withTimeout(registered(), "rewrite reservation before linking");
          } finally {
            released.resolve();
          }
          const results = await withTimeout(Promise.all([create, rewrite]), "create and rewrite");
          assert.deepEqual(
            results.map((result) => result.details.error),
            [undefined, undefined],
          );
          assert.equal(await readFile(join(directory, "Target.txt"), "utf8"), "rewritten\n");
        },
      );
    });
  },
);

nodeTest(
  "concurrent creates under one missing root serialize instead of racing the claim",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      // Both creates must claim the same missing root. Without a lock that survives the root
      // coming into existence, one wins the exclusive mkdir and the other fails closed.
      await Promise.all([
        writeFiles(
          { files: [{ path: "shared/a.txt", content: "A\n", mode: "create" }] },
          directory,
        ),
        writeFiles(
          { files: [{ path: "shared/b.txt", content: "B\n", mode: "create" }] },
          directory,
        ),
      ]);
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/b.txt"), "utf8"), "B\n");
    });
  },
);

nodeTest("concurrent creates three deep under one missing root all publish", async () => {
  await inTemporaryDirectory(async (directory) => {
    await Promise.all([
      writeFiles({ files: [{ path: "r/x/a.txt", content: "A\n", mode: "create" }] }, directory),
      writeFiles({ files: [{ path: "r/y/b.txt", content: "B\n", mode: "create" }] }, directory),
      writeFiles({ files: [{ path: "r/z/c.txt", content: "C\n", mode: "create" }] }, directory),
    ]);
    assert.equal(await readFile(join(directory, "r/x/a.txt"), "utf8"), "A\n");
    assert.equal(await readFile(join(directory, "r/y/b.txt"), "utf8"), "B\n");
    assert.equal(await readFile(join(directory, "r/z/c.txt"), "utf8"), "C\n");
  });
});

nodeTest(
  "concurrent creates of one path spelled two ways do not both claim it",
  { skip: process.platform !== "darwin" },
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      if (!(await caseInsensitiveDirectory(directory))) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }
      // Two create-only requests cannot both claim one native target.
      const outcomes = await Promise.all([
        writeFiles(
          { files: [{ path: "case/Target.txt", content: "A\n", mode: "create" }] },
          directory,
        ),
        writeFiles(
          { files: [{ path: "case/target.txt", content: "B\n", mode: "create" }] },
          directory,
        ),
      ]);
      assert.equal(outcomes.filter((outcome) => outcome.details.error === undefined).length, 1);
      assert.match(
        outcomes.find((outcome) => outcome.details.error !== undefined)?.details.error ?? "",
        /File now exists/,
      );
      const entries = await readdir(join(directory, "case"));
      assert.equal(entries.length, 1);
      const [entry] = entries;
      assert(entry !== undefined);
      assert.match(await readFile(join(directory, "case", entry), "utf8"), /^[AB]\n$/);
    });
  },
);

nodeTest(
  "a newly claimed directory owned by another user is never adopted for publication or cleanup",
  { skip: typeof process.geteuid !== "function" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const input = join(directory, "missing", "sub", "child.txt");
      const originalLstat = nodeFs.promises.lstat;
      let publishRoot = "";
      let armed = false;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              const stats = await originalLstat(...args);
              if (!armed || filePath(path) !== publishRoot) {
                return stats;
              }
              armed = false;
              // Stand in for a cross-user rename swap in the mkdir-to-lstat gap. Only uid is
              // changed: the name and inode still look internally consistent, so main adopts
              // the entry, publishes into it, and records it for cleanup.
              return new Proxy(stats, {
                get(target, property, receiver) {
                  if (property === "uid") {
                    return typeof target.uid === "bigint" ? target.uid + 1n : target.uid + 1;
                  }
                  const value: unknown = Reflect.get(target, property, receiver);
                  return value;
                },
              });
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          await assert.rejects(
            () =>
              module.publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
                beforeRootReserve({ target }) {
                  publishRoot = target;
                  armed = true;
                },
              }),
            /owner changed.*left untouched/,
          );
        },
      );

      assert.equal((await lstat(publishRoot)).isDirectory(), true);
      assert.deepEqual(await readdir(publishRoot), []);
    });
  },
);

nodeTest(
  "a batch rejects a dangling alias before its lock can collapse onto the target",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const alias = join(directory, "a");
      const target = join(directory, "b");
      await symlink("b", alias);
      const canonicalDirectory = await realpath(directory);
      const queueAlias = join(canonicalDirectory, "a");
      const originalRealpath = nodeFs.promises.realpath;
      let aliasFailed = false;
      let targetFailed = false;
      let injected = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "realpath",
            async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
              const [path] = args;
              const value = filePath(path);
              // Both entries must first be classified as distinct missing targets. When Pi later
              // resolves the first queue key, make the dangling alias resolve onto the second.
              // Main then acquires that queue twice and waits on itself.
              if (!injected && aliasFailed && targetFailed && value === queueAlias) {
                await writeFile(target, "external\n");
                injected = true;
              }
              try {
                return await originalRealpath(...args);
              } catch (error) {
                if (value === alias || value === queueAlias) {
                  aliasFailed = true;
                }
                if (value === target || value === join(canonicalDirectory, "b")) {
                  targetFailed = true;
                }
                throw error;
              }
            },
          );
        },
        async (module) => {
          const operation = module.writeFiles(
            {
              files: [
                { path: "a", content: "one\n", mode: "replace" },
                { path: "b", content: "two\n", mode: "replace" },
              ],
            },
            directory,
          );
          const outcome = await Promise.race([
            operation.then((result) =>
              result.details.error !== undefined ? `failed: ${result.details.error}` : "settled",
            ),
            delay(1000, "timeout", { ref: false }),
          ]);
          assert.match(outcome, /^failed: .*Cannot mutate dangling symbolic link/);
          assert.equal(injected, false, "the operation must reject before Pi acquires a queue key");
        },
      );

      await assert.rejects(lstat(target), /ENOENT/);
    });
  },
);

nodeTest("successful inserts retain exact separators without warnings", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "imports.ts");
    await writeFile(target, 'import fs from "node:fs";\n');
    const result = await replaceTextInFiles(
      {
        files: [
          {
            path: target,
            edits: [
              {
                oldText: 'import fs from "node:fs";',
                newText: '\nimport path from "node:path";',
                insert: "after",
              },
            ],
          },
        ],
      },
      directory,
    );
    assert.deepEqual(singleDetails(result.details).warnings, []);
    assert.doesNotMatch(result.summary, /Warning:/);
    assert.equal(
      await readFile(target, "utf8"),
      'import fs from "node:fs";\nimport path from "node:path";\n',
    );
  });
});

nodeTest(
  "a batch rejects a dangling ancestor before its lock can collapse onto the target",
  async () => {
    await inTemporaryDirectory(async (unresolved) => {
      // Exercise identical discovery/queue spellings on macOS too (/tmp is a symlink).
      const directory = await realpath(unresolved);
      const aliasParent = join(directory, "a");
      const targetParent = join(directory, "b");
      const alias = join(aliasParent, "child.txt");
      const target = join(targetParent, "child.txt");
      await symlink("b", aliasParent);
      const canonicalDirectory = await realpath(directory);
      const queueAlias = join(canonicalDirectory, "a", "child.txt");
      const originalRealpath = nodeFs.promises.realpath;
      let aliasFailed = false;
      let targetFailed = false;
      let injected = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "realpath",
            async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
              const [path] = args;
              const value = filePath(path);
              if (!injected && aliasFailed && targetFailed && value === queueAlias) {
                await mkdir(targetParent);
                await writeFile(target, "external\n");
                injected = true;
              }
              try {
                return await originalRealpath(...args);
              } catch (error) {
                if (value === alias || value === queueAlias) {
                  aliasFailed = true;
                }
                if (value === target || value === join(canonicalDirectory, "b", "child.txt")) {
                  targetFailed = true;
                }
                throw error;
              }
            },
          );
        },
        async (module) => {
          const operation = module.writeFiles(
            {
              files: [
                { path: "a/child.txt", content: "one\n", mode: "replace" },
                { path: "b/child.txt", content: "two\n", mode: "replace" },
              ],
            },
            directory,
          );
          const outcome = await Promise.race([
            operation.then((result) =>
              result.details.error !== undefined ? `failed: ${result.details.error}` : "settled",
            ),
            delay(1000, "timeout", { ref: false }),
          ]);
          assert.match(outcome, /^failed: .*Cannot mutate dangling symbolic link/);
          assert.equal(injected, false, "the operation must reject before Pi acquires a queue key");
        },
      );

      await assert.rejects(lstat(targetParent), /ENOENT/);
    });
  },
);

nodeTest("local create locks stay stable as missing ancestors are published", async () => {
  await inTemporaryDirectory(async (directory) => {
    const canonicalDirectory = await realpath(directory);
    const root = join(canonicalDirectory, "r");
    const shiftedRoot = join(root, "y");
    await writeFile(join(directory, "sentinel.txt"), "old\n");
    const originalMkdir = nodeFs.promises.mkdir;
    const rootReached: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseRoot: PromiseWithResolvers<void> = Promise.withResolvers();
    const shiftedReached: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseShifted: PromiseWithResolvers<void> = Promise.withResolvers();
    let heldRoot = false;
    let heldShifted = false;

    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "mkdir",
          async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
            const [path] = args;
            const value = filePath(path);
            if (value === root && !heldRoot) {
              heldRoot = true;
              rootReached.resolve();
              await releaseRoot.promise;
            } else if (value === shiftedRoot && !heldShifted) {
              heldShifted = true;
              shiftedReached.resolve();
              await releaseShifted.promise;
            }
            return originalMkdir(...args);
          },
        );
      },
      async (module, registered) => {
        let first: Promise<unknown> | undefined;
        let batch: Promise<unknown> | undefined;
        let later: Promise<unknown> | undefined;
        try {
          first = module.writeFiles(
            { files: [{ path: "r/x/a.txt", content: "A\n", mode: "create" }] },
            directory,
          );
          await withTimeout(rootReached.promise, "first create reaching r");

          batch = module.writeFiles(
            {
              files: [
                { path: "sentinel.txt", content: "new\n", mode: "replace" },
                { path: "r/y/b.txt", content: "B\n", mode: "create" },
              ],
            },
            directory,
          );
          await withTimeout(registered(), "batch reservation");
          releaseRoot.resolve();
          await withTimeout(first, "first create finishing");
          await withTimeout(shiftedReached.promise, "batch reaching r/y");

          let laterSettled = false;
          later = module
            .writeFiles(
              { files: [{ path: "r/y/c.txt", content: "C\n", mode: "create" }] },
              directory,
            )
            .finally(() => {
              laterSettled = true;
            });
          await withTimeout(registered(), "later create reservation");
          assert.equal(
            laterSettled,
            false,
            "the later create bypassed the batch's stale root lock",
          );
          releaseShifted.resolve();
          await withTimeout(batch, "batch finishing");
          await withTimeout(later, "later create finishing");
        } finally {
          releaseRoot.resolve();
          releaseShifted.resolve();
          await Promise.allSettled([first, batch, later].filter((item) => item !== undefined));
        }
      },
    );

    assert.equal(await readFile(join(directory, "sentinel.txt"), "utf8"), "new\n");
    assert.equal(await readFile(join(root, "y/b.txt"), "utf8"), "B\n");
    assert.equal(await readFile(join(root, "y/c.txt"), "utf8"), "C\n");
  });
});

nodeTest(
  "whole-path folding dedupes a batch when an ancestor appears with different case",
  { skip: process.platform !== "darwin" },
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const canonicalDirectory = await realpath(directory);
      if (!(await caseInsensitiveDirectory(canonicalDirectory))) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }
      const root = join(canonicalDirectory, "R");
      const upperTarget = join(root, "b.txt");
      const lowerTarget = join(canonicalDirectory, "r/b.txt");
      const lowerResolved: PromiseWithResolvers<void> = Promise.withResolvers();
      const upperStarted: PromiseWithResolvers<void> = Promise.withResolvers();
      let lowerCalls = 0;
      const originalMkdir = nodeFs.promises.mkdir;
      const originalRealpath = nodeFs.promises.realpath;
      const rootReached: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseRoot: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseUpperDiscovery: PromiseWithResolvers<void> = Promise.withResolvers();
      let heldRoot = false;
      let heldUpperDiscovery = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              const [path] = args;
              if (filePath(path) === root && !heldRoot) {
                heldRoot = true;
                rootReached.resolve();
                await releaseRoot.promise;
              }
              return originalMkdir(...args);
            },
          );
          mock.method(
            nodeFs.promises,
            "realpath",
            async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
              const [path] = args;
              if (filePath(path) === upperTarget && !heldUpperDiscovery) {
                heldUpperDiscovery = true;
                upperStarted.resolve();
                await releaseUpperDiscovery.promise;
              }
              // The second lookup uses the canonical prospective parent.
              if (filePath(path) === lowerTarget && ++lowerCalls === 2) {
                return originalRealpath(...args).finally(lowerResolved.resolve);
              }
              return originalRealpath(...args);
            },
          );
        },
        async (module) => {
          let rootCreate: Promise<unknown> | undefined;
          let batchOutcome: Promise<string> | undefined;
          try {
            rootCreate = module.writeFiles(
              { files: [{ path: "R/x/a.txt", content: "A\n", mode: "create" }] },
              canonicalDirectory,
            );
            await withTimeout(rootReached.promise, "root reservation");

            // Lowercase discovery completes while R is absent. Uppercase discovery waits
            // until R exists and realpath returns that spelling. Suffix-only folding assigned
            // different target keys; whole-path folding rejects them as the same file.
            batchOutcome = module
              .writeFiles(
                {
                  files: [
                    { path: "r/b.txt", content: "one\n", mode: "create" },
                    { path: "R/b.txt", content: "two\n", mode: "create" },
                  ],
                },
                canonicalDirectory,
              )
              .then((result) =>
                result.details.error !== undefined
                  ? `failed: ${result.details.error}`
                  : "fulfilled",
              );
            await withTimeout(
              Promise.all([lowerResolved.promise, upperStarted.promise]),
              "both case variants discovered",
            );
            releaseRoot.resolve();
            await withTimeout(rootCreate, "root create finishing");

            releaseUpperDiscovery.resolve();
            const outcome = await withTimeout(batchOutcome, "batch duplicate rejection", 1000);
            assert.match(outcome, /^failed: .*refers to the same file/);
          } finally {
            releaseRoot.resolve();
            releaseUpperDiscovery.resolve();
            await Promise.allSettled([rootCreate, batchOutcome]);
          }
        },
      );
    });
  },
);

nodeTest(
  "batch dedupe stays stable when a missing target appears between discoveries",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonicalDirectory = await realpath(directory);
      const root = join(canonicalDirectory, "R");
      const target = join(root, "B.txt");
      await mkdir(root);
      const originalRealpath = nodeFs.promises.realpath;
      const secondDiscoveryReached: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseSecondDiscovery: PromiseWithResolvers<void> = Promise.withResolvers();
      let targetCalls = 0;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "realpath",
            async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
              const [path] = args;
              if (filePath(path) === target && ++targetCalls === 2) {
                secondDiscoveryReached.resolve();
                await releaseSecondDiscovery.promise;
              }
              return originalRealpath(...args);
            },
          );
        },
        async (module) => {
          let batch: Promise<string> | undefined;
          try {
            batch = module
              .writeFiles(
                {
                  files: [
                    { path: "R/B.txt", content: "one\n", mode: "create" },
                    { path: "R/B.txt", content: "two\n", mode: "create" },
                  ],
                },
                canonicalDirectory,
              )
              .then((result) =>
                result.details.error !== undefined
                  ? `failed: ${result.details.error}`
                  : "fulfilled",
              );
            await withTimeout(secondDiscoveryReached.promise, "second target discovery");
            // An external writer can publish while this call's discovery is held.
            await writeFile(target, "outside\n");
            releaseSecondDiscovery.resolve();
            const outcome = await withTimeout(batch, "batch duplicate rejection");
            assert.match(outcome, /^failed: .*refers to the same file/);
          } finally {
            releaseSecondDiscovery.resolve();
          }
        },
      );

      assert.equal(await readFile(target, "utf8"), "outside\n");
    });
  },
);

nodeTest(
  "whole-path folding keeps APFS-distinct i and dotless-i paths separate",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await mkdir(join(directory, "i"));
      await mkdir(join(directory, "ı"));
      assert.deepEqual(new Set(await readdir(directory)), new Set(["i", "ı"]));
      await writeFiles(
        {
          files: [
            { path: "i/new", content: "one\n", mode: "create" },
            { path: "ı/new/child", content: "two\n", mode: "create" },
          ],
        },
        directory,
      );
      assert.equal(await readFile(join(directory, "i/new"), "utf8"), "one\n");
      assert.equal(await readFile(join(directory, "ı/new/child"), "utf8"), "two\n");
    });
  },
);

nodeTest("an already-aborted batch does no filesystem key discovery", async () => {
  let filesystemCalls = 0;
  const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
  await withRacingEditing(
    (mock) => {
      for (const name of ["realpath", "lstat"] as const) {
        mock.method(nodeFs.promises, name, async () => {
          filesystemCalls++;
          throw missing();
        });
      }
    },
    async (module) => {
      const files = Array.from({ length: 64 }, (_, file) => ({
        path: [`u${file}`, ...Array.from({ length: 256 }, () => "x"), "f"].join("/"),
        content: "x",
        mode: "create" as const,
      }));
      const controller = new AbortController();
      controller.abort();
      await assertFailure(
        module.writeFiles({ files }, "/e", controller.signal),
        /Operation aborted/,
      );
    },
  );
  assert.equal(filesystemCalls, 0);
});
