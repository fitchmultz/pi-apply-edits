import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import nodeFs from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative as relativePath, sep } from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import * as pi from "@earendil-works/pi-coding-agent";
import { writeFiles, replaceTextInFiles, resolveInputPath } from "../src/apply-edits.ts";
import { FILE_IO_CONCURRENCY } from "../src/fs/contracts.ts";
import {
  assertDistinctTargets,
  entryMutationQueueKeys,
  registerMutation,
  setDefaultMutationQueueAdapter,
} from "../src/editing/queue.ts";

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
    const previousHome = process.env.HOME;
    process.env.HOME = home;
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
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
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

// Budget tests need long paths, not hundreds of nested directory publications.
function paddedPath(base: string, bytes: number): string {
  let path = base;
  let remaining = bytes - Buffer.byteLength(base);
  while (remaining > 256) {
    path = join(path, "x".repeat(199));
    remaining -= 200;
  }
  path = join(path, "x".repeat(remaining - 1));
  assert.equal(Buffer.byteLength(path), bytes);
  return path;
}

nodeTest(
  "near-limit replacement is rejected during planning before staging",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonicalDirectory = await realpath(directory);
      const relative = join(
        relativePath(canonicalDirectory, paddedPath(canonicalDirectory, 898)),
        "f",
      );
      assert.equal(Buffer.byteLength(join(canonicalDirectory, relative)), 900);

      const result = await writeFiles(
        { files: [{ path: relative, content: "ok\n", mode: "create" }] },
        canonicalDirectory,
      );
      const warnings = singleDetails(result.details).warnings;
      assert.doesNotMatch(warnings.join("\n"), /cleanup was incomplete/);
      assert.equal((await stat(join(canonicalDirectory, relative))).nlink, 1);

      await assertFailure(
        writeFiles(
          { files: [{ path: relative, content: "next\n", mode: "replace" }] },
          canonicalDirectory,
        ),
        /planned staging and cleanup.*supported 991 bytes.*PATH_MAX 1024.*No changes were written/s,
      );
      assert.equal(await readFile(join(canonicalDirectory, relative), "utf8"), "ok\n");
      assert.deepEqual(
        (await readdir(canonicalDirectory)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "batch rejects a near-limit create before an earlier planned write",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonicalDirectory = await realpath(directory);
      const ancestor = paddedPath(canonicalDirectory, 953);
      await mkdir(ancestor, { recursive: true });

      const ordinary = join(canonicalDirectory, "ordinary");
      const deepTarget = join(ancestor, "a", "f");
      await writeFile(ordinary, "old\n");
      await assertFailure(
        writeFiles(
          {
            files: [
              { path: ordinary, content: "new\n", mode: "replace" },
              { path: deepTarget, content: "deep\n", mode: "create" },
            ],
          },
          canonicalDirectory,
        ),
        /planned staging and cleanup.*No changes were written/s,
      );
      assert.equal(await readFile(ordinary, "utf8"), "old\n");
      await assert.rejects(lstat(deepTarget), /ENOENT/);
      assert.deepEqual(
        (await readdir(ancestor)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "nested create whose rollback cleanup would exceed the budget is rejected during planning",
  {
    skip:
      process.platform !== "darwin" &&
      process.platform !== "linux" &&
      process.platform !== "android",
  },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const limit = process.platform === "darwin" ? 1024 : 4096;
      const base = await realpath(directory);
      // Long missing root keeps the staged copy of the tree well under the budget while the
      // target itself stays legal; only the rollback quarantine beside the target overflows.
      const root = "r".repeat(255);
      const desiredParent = limit - 33 - 10;
      let remaining = desiredParent - Buffer.byteLength(join(base, root));
      const segments: string[] = [root];
      while (remaining > 0) {
        const length = Math.min(200, remaining - 1 > 0 ? remaining - 1 : 1);
        segments.push("d".repeat(length));
        remaining -= length + 1;
      }
      const target = join(base, ...segments, "f");
      assert(Buffer.byteLength(target) <= limit - 33);
      assert(Buffer.byteLength(dirname(target)) + 67 > limit - 33);

      await assertFailure(
        writeFiles({ files: [{ path: target, content: "x\n", mode: "create" }] }, base),
        /planned staging and cleanup.*No changes were written/s,
      );
      await assert.rejects(lstat(join(base, root)), /ENOENT/);
      assert.deepEqual(
        (await readdir(base)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "near-limit direct create is rejected during planning on supported POSIX platforms",
  {
    skip:
      process.platform !== "darwin" &&
      process.platform !== "linux" &&
      process.platform !== "android",
  },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const limit = process.platform === "darwin" ? 1024 : 4096;
      const desiredLength = limit - 75;
      const ancestor = paddedPath(await realpath(directory), desiredLength);
      await mkdir(ancestor, { recursive: true });
      const target = join(ancestor, "f");

      await assertFailure(
        writeFiles({ files: [{ path: target, content: "secret\n", mode: "create" }] }, directory),
        new RegExp(
          `planned staging and cleanup.*safety margin below PATH_MAX ${limit}.*No changes were written`,
          "s",
        ),
      );
      await assert.rejects(lstat(target), /ENOENT/);
      assert.deepEqual(
        (await readdir(ancestor)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "replacement failure discloses an unverifiable recovery link",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const originalLstat = nodeFs.promises.lstat;
      let failed = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                basename(filePath(source)) === "replacement" &&
                basename(filePath(target)) === "file"
              ) {
                failed = true;
                throw Object.assign(new Error("forced commit failure"), { code: "EACCES" });
              }
              return originalRename(source, target);
            },
          );
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              if (failed && basename(filePath(path)).endsWith(".tmp")) {
                throw Object.assign(new Error("forced verification failure"), { code: "EACCES" });
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          await writeFile(join(directory, "file"), "before\n");
          await assertFailure(
            module.writeFiles(
              { files: [{ path: "file", content: "after\n", mode: "replace" }] },
              directory,
            ),
            /the pre-edit recovery link's cleanup failed and its final state is unknown; it may remain at .* or elsewhere, possibly hard-linked to the target, or only leftover temporary directories may remain/s,
          );
        },
      );
      assert(failed);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "before\n");
    });
  },
);

nodeTest(
  "successful create discloses an unverifiable temporary link",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalMkdir = nodeFs.promises.mkdir;
      let published = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              await originalLink(source, target);
              if (
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "file"
              ) {
                published = true;
              }
              return;
            },
          );
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              const [path] = args;
              if (published && basename(filePath(path)).endsWith(".tmpdir")) {
                throw Object.assign(new Error("forced quarantine failure"), { code: "EACCES" });
              }
              return originalMkdir(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "secret\n", mode: "create" }] },
            directory,
          );
          const warnings = singleDetails(result.details).warnings;
          assert.match(
            warnings.join("\n"),
            /temporary link's cleanup failed and its final state is unknown; it may remain at .* or elsewhere, possibly hard-linked to the created file, or only leftover temporary directories may remain/s,
          );
        },
      );
      assert(published);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "secret\n");
      assert.equal((await stat(join(directory, "file"))).nlink, 2);
    });
  },
);

nodeTest(
  "post-unlink quarantine failure reports unknown state, not a retained link",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalRmdir = nodeFs.promises.rmdir;
      let published = false;
      let forced = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              await originalLink(source, target);
              if (
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "file"
              ) {
                published = true;
              }
              return;
            },
          );
          mock.method(
            nodeFs.promises,
            "rmdir",
            async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
              const [path] = args;
              // The entry is already verified, quarantined, and unlinked; only the empty
              // quarantine directory removal fails. The warning must not claim the link remains.
              if (published && !forced && basename(filePath(path)).endsWith(".tmpdir")) {
                forced = true;
                throw Object.assign(new Error("forced quarantine directory failure"), {
                  code: "EACCES",
                });
              }
              return originalRmdir(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "secret\n", mode: "create" }] },
            directory,
          );
          const warnings = singleDetails(result.details).warnings;
          assert.match(
            warnings.join("\n"),
            /temporary link's cleanup failed and its final state is unknown.*or only leftover temporary directories may remain/s,
          );
        },
      );
      assert(forced);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "secret\n");
      // The temporary link really was removed; only directories linger. nlink must be 1.
      assert.equal((await stat(join(directory, "file"))).nlink, 1);
    });
  },
);

nodeTest("create succeeds when realpath is unavailable for every ancestor", async () => {
  await inTemporaryDirectory(async (unresolved) => {
    // Resolve first: the walk crosses every ancestor, and a real symlink like /var would
    // correctly fail the dangling-link check before the root terminator is reached.
    const directory = await realpath(unresolved);
    const originalRealpath = nodeFs.promises.realpath;
    let walked = false;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "realpath",
          async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
            const [path] = args;
            // Fail every ancestor during key discovery so the walk reaches the root terminator;
            // later callers (planning, Pi's queue) see the real filesystem again.
            if (!walked) {
              if (dirname(filePath(path)) === filePath(path)) {
                walked = true;
              }
              throw Object.assign(new Error("forced missing"), { code: "ENOENT" });
            }
            return originalRealpath(...args);
          },
        );
      },
      async (module) => {
        // Forces mutationQueueKeys onto its root-terminator branch: every ancestor, including
        // the filesystem root, reports missing, so the exact resolved path is the queue key.
        const result = await module.writeFiles(
          { files: [{ path: "sub/file.txt", content: "rooted\n", mode: "create" }] },
          directory,
        );
        assert.equal(singleDetails(result.details).operation, "create");
      },
    );
    assert(walked);
    assert.equal(await readFile(join(directory, "sub", "file.txt"), "utf8"), "rooted\n");
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
      [],
    );
  });
});

nodeTest("batch ancestor rejection survives realpath loss on every ancestor", async () => {
  await inTemporaryDirectory(async (unresolved) => {
    const directory = await realpath(unresolved);
    const originalRealpath = nodeFs.promises.realpath;
    let rootMisses = 0;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "realpath",
          async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
            const [path] = args;
            // Both batch entries must walk to the root terminator, so keep failing until the
            // second walk arrives there; the corrupted-key regression only shows on that branch.
            if (rootMisses < 2) {
              if (dirname(filePath(path)) === filePath(path)) {
                rootMisses += 1;
              }
              throw Object.assign(new Error("forced missing"), { code: "ENOENT" });
            }
            return originalRealpath(...args);
          },
        );
      },
      async (module) => {
        await assertFailure(
          module.writeFiles(
            {
              files: [
                { path: "a", content: "parent\n", mode: "create" },
                { path: join("a", "b"), content: "child\n", mode: "create" },
              ],
            },
            directory,
          ),
          /is nested under files\[0\].*cannot target a path and one of its ancestors/s,
        );
      },
    );
    assert.equal(rootMisses, 2);
    await assert.rejects(lstat(join(directory, "a")), /ENOENT/);
  });
});

nodeTest(
  "post-host-lock refresh retargets locks when a symlink moves during Pi host queue wait",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonical = await realpath(directory);
      const oldTarget = join(canonical, "old.txt");
      const newTarget = join(canonical, "new.txt");
      const link = join(canonical, "link.txt");
      await writeFile(oldTarget, "old-before\n");
      await writeFile(newTarget, "new-before\n");
      await symlink("old.txt", link);

      const newTargetHeld: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseNewTarget: PromiseWithResolvers<void> = Promise.withResolvers();
      const oldTargetQueued: PromiseWithResolvers<void> = Promise.withResolvers();
      const newTargetQueued: PromiseWithResolvers<void> = Promise.withResolvers();
      let newTargetBlocker: Promise<void> | undefined;

      let pendingWrite: ReturnType<typeof writeFiles> | undefined;
      setDefaultMutationQueueAdapter({
        withFileMutationQueue(path, operation) {
          if (path === oldTarget) {
            oldTargetQueued.resolve();
          } else if (path === newTarget) {
            newTargetQueued.resolve();
          }
          return withFileMutationQueue(path, operation);
        },
      });
      try {
        await withFileMutationQueue(oldTarget, async () => {
          pendingWrite = writeFiles(
            { files: [{ path: link, content: "updated\n", mode: "replace" }] },
            canonical,
          );
          await withTimeout(oldTargetQueued.promise, "write queued on the original target");
          // Hold the new target in Pi's queue before retargeting the symlink so the
          // retried acquisition must wait on newTarget instead of racing into it.
          newTargetBlocker = withFileMutationQueue(newTarget, async () => {
            newTargetHeld.resolve();
            await releaseNewTarget.promise;
          });
          await withTimeout(newTargetHeld.promise, "new target host queue held");
          await unlink(link);
          await symlink("new.txt", link);
        });
        assert(pendingWrite !== undefined);
        await withTimeout(newTargetQueued.promise, "write queued on the new target");
        assert.equal(await readFile(newTarget, "utf8"), "new-before\n");
        releaseNewTarget.resolve();
        await newTargetBlocker;
        const result = await withTimeout(pendingWrite, "retargeted write completion");
        assert.equal(result.details.error, undefined, result.summary);
        assert.equal(await readFile(oldTarget, "utf8"), "old-before\n");
        assert.equal(await readFile(newTarget, "utf8"), "updated\n");
      } finally {
        releaseNewTarget.resolve();
        await Promise.allSettled([newTargetBlocker, pendingWrite].filter((p) => p !== undefined));
        setDefaultMutationQueueAdapter(pi);
      }
    });
  },
);

nodeTest(
  "a create batch reenters Pi's host queue when its existing target disappears",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonical = await realpath(directory);
      const targetPath = join(canonical, "ephemeral.txt");
      await writeFile(targetPath, "present\n");
      const queued: PromiseWithResolvers<void> = Promise.withResolvers();
      const hostPaths: string[] = [];
      let pendingWrite: ReturnType<typeof writeFiles> | undefined;
      setDefaultMutationQueueAdapter({
        withFileMutationQueue(path, operation) {
          hostPaths.push(path);
          queued.resolve();
          return withFileMutationQueue(path, operation);
        },
      });
      try {
        await withFileMutationQueue(targetPath, async () => {
          pendingWrite = writeFiles(
            { files: [{ path: targetPath, content: "created\n", mode: "create" }] },
            canonical,
          );
          await withTimeout(queued.promise, "create queued while the target still exists");
          await unlink(targetPath);
        });
        assert(pendingWrite !== undefined);
        const result = await withTimeout(pendingWrite, "create after refreshing its reservation");
        assert.equal(result.details.error, undefined, result.summary);
        // Neither path key changed; acquiring this same host key again proves the
        // change in the batch's create-lock requirement forced a fresh reservation.
        assert.deepEqual(hostPaths, [targetPath, targetPath]);
        assert.equal(await readFile(targetPath, "utf8"), "created\n");
      } finally {
        await pendingWrite?.catch(() => undefined);
        setDefaultMutationQueueAdapter(pi);
      }
    });
  },
);

nodeTest(
  "registerMutation aborts queued and pre-aborted callers promptly without running discovery",
  async (t) => {
    const preAbortedDiscover = t.mock.fn(async () => ({ operation: Promise.resolve("never") }));
    await assert.rejects(
      registerMutation(preAbortedDiscover, AbortSignal.abort()),
      /Operation aborted/,
    );
    assert.equal(preAbortedDiscover.mock.callCount(), 0);

    const firstEntered: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseFirst: PromiseWithResolvers<void> = Promise.withResolvers();
    const first = registerMutation(async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
      return { operation: Promise.resolve("first") };
    });
    await firstEntered.promise;

    const controller = new AbortController();
    const secondDiscover = t.mock.fn(async () => ({ operation: Promise.resolve("second") }));
    const second = registerMutation(secondDiscover, controller.signal);
    const third = registerMutation(async () => ({ operation: Promise.resolve("third") }));
    try {
      controller.abort();
      await withTimeout(
        assert.rejects(second, /Operation aborted/),
        "aborted queued registerMutation must reject before predecessor finishes",
      );
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      assert.equal(secondDiscover.mock.callCount(), 0);
    } finally {
      releaseFirst.resolve();
    }
    assert.equal(await first, "first");
    assert.equal(await third, "third");
    assert.equal(secondDiscover.mock.callCount(), 0);
  },
);

nodeTest(
  "transient ENOENT during case-insensitivity probes does not poison mount cache",
  { skip: process.platform !== "darwin" },
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const canonical = await realpath(directory);
      if (!(await caseInsensitiveDirectory(canonical))) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }

      // 1. probeCaseInsensitivity: vanish the probed child right before flipped-name lstat.
      const subDir = join(canonical, "probe-ancestor");
      await mkdir(subDir);
      const transientFile = join(subDir, "Transient.txt");
      const flippedFile = join(subDir, "transient.txt");
      await writeFile(transientFile, "temp\n");
      const originalLstat = nodeFs.promises.lstat;
      let ancestorVanished = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              if (!ancestorVanished && filePath(args[0]) === flippedFile) {
                ancestorVanished = true;
                await unlink(transientFile);
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          // Triggers mountIsCaseInsensitive via normalizeLockKey on transientFile.
          await module.writeFiles(
            { files: [{ path: join(subDir, "Transient.txt"), content: "x\n", mode: "create" }] },
            canonical,
          );
          assert.equal(ancestorVanished, true);
          // Cache must still recognize this mount as case-insensitive and dedupe case variants.
          await assertFailure(
            module.writeFiles(
              {
                files: [
                  { path: "case-a/Target.txt", content: "1\n", mode: "create" },
                  { path: "case-a/target.txt", content: "2\n", mode: "create" },
                ],
              },
              canonical,
            ),
            /refers to the same file/,
          );
        },
      );

      // 2. probeMountRootEntries: treat mountRoot as a mount root and vanish its first entry.
      const mountRoot = join(canonical, "mount-root");
      await mkdir(mountRoot);
      await writeFile(join(mountRoot, "Alpha.txt"), "a\n");
      await writeFile(join(mountRoot, "Beta.txt"), "b\n");
      let rootEntryVanished = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const target = filePath(args[0]);
              if (
                !rootEntryVanished &&
                dirname(target) === mountRoot &&
                (basename(target) === "alpha.txt" || basename(target) === "beta.txt")
              ) {
                rootEntryVanished = true;
                const originalName = basename(target) === "alpha.txt" ? "Alpha.txt" : "Beta.txt";
                await unlink(join(mountRoot, originalName));
              }
              const stats = await originalLstat(...args);
              if (target === canonical) {
                // Report a different device for the parent so mountRoot is probed as a mount root.
                return new Proxy(stats, {
                  get(obj, property, receiver) {
                    if (property === "dev") {
                      return typeof obj.dev === "bigint" ? obj.dev + 1n : obj.dev + 1;
                    }
                    const value: unknown = Reflect.get(obj, property, receiver);
                    return value;
                  },
                });
              }
              return stats;
            },
          );
        },
        async (module) => {
          await module.writeFiles(
            {
              files: [
                { path: join(mountRoot, "NewFile.txt"), content: "created\n", mode: "create" },
              ],
            },
            canonical,
          );
          assert.equal(rootEntryVanished, true);
          await assertFailure(
            module.writeFiles(
              {
                files: [
                  { path: "case-b/Target.txt", content: "1\n", mode: "create" },
                  { path: "case-b/target.txt", content: "2\n", mode: "create" },
                ],
              },
              canonical,
            ),
            /refers to the same file/,
          );
        },
      );
    });
  },
);

nodeTest("resolveFiles bounds concurrency and aborts promptly between windows", async () => {
  await inTemporaryDirectory(async (directory) => {
    const names = Array.from({ length: 10 }, (_, index) => `file-${index}.txt`);
    await Promise.all(names.map((name) => writeFile(join(directory, name), "old\n")));
    const originalRealpath = nodeFs.promises.realpath;
    const firstResolution = new Set<string>();
    let inFlight = 0;
    let maxInFlight = 0;
    const seen = new Set<string>();
    const controller = new AbortController();

    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "realpath",
          async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
            const name = basename(filePath(args[0]));
            // Count only the first realpath per target (resolveFiles); host queue adapters such
            // as withFileMutationQueues may later resolve all queued keys in parallel.
            if (name.startsWith("file-") && !firstResolution.has(name)) {
              firstResolution.add(name);
              inFlight++;
              maxInFlight = Math.max(maxInFlight, inFlight);
              try {
                await delay(10);
                return await originalRealpath(...args);
              } finally {
                inFlight--;
              }
            }
            return originalRealpath(...args);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          {
            files: names.map((path) => ({ path, content: "new\n", mode: "replace" })),
            preview: true,
          },
          directory,
        );
        assert.equal(result.details.error, undefined, result.summary);
        assert.equal(firstResolution.size, names.length);
        assert(
          maxInFlight > 0 && maxInFlight <= FILE_IO_CONCURRENCY,
          `expected 1..${FILE_IO_CONCURRENCY} concurrent resolutions, saw ${maxInFlight}`,
        );
      },
    );

    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "realpath",
          async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
            const name = basename(filePath(args[0]));
            if (name.startsWith("file-")) {
              seen.add(name);
              if (name === "file-0.txt") {
                controller.abort();
              }
            }
            return originalRealpath(...args);
          },
        );
      },
      async (module) => {
        const aborted = await module.writeFiles(
          {
            files: names.map((path) => ({ path, content: "aborted\n", mode: "replace" })),
          },
          directory,
          controller.signal,
        );
        assert.match(aborted.details.error ?? "", /Operation aborted/);
        assert.equal(
          aborted.details.files.every((file) => file.status === "unattempted"),
          true,
        );
        assert(
          !seen.has("file-9.txt"),
          `expected abort before later resolution windows, saw: ${[...seen].join(", ")}`,
        );
      },
    );
  });
});

nodeTest(
  "aborting a batch stalled in discovery realpath releases the global registration queue immediately",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const stalled = join(directory, "stalled.txt");
      const other = join(directory, "other.txt");
      await Promise.all([writeFile(stalled, "old\n"), writeFile(other, "before\n")]);
      const originalRealpath = nodeFs.promises.realpath;
      const enteredStalled: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseStalled: PromiseWithResolvers<void> = Promise.withResolvers();
      let held = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "realpath",
            async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
              if (!held && basename(filePath(args[0])) === "stalled.txt") {
                held = true;
                enteredStalled.resolve();
                await releaseStalled.promise;
              }
              return originalRealpath(...args);
            },
          );
        },
        async (module) => {
          const controller = new AbortController();
          const first = module.writeFiles(
            { files: [{ path: "stalled.txt", content: "aborted\n", mode: "replace" }] },
            directory,
            controller.signal,
          );
          try {
            await withTimeout(enteredStalled.promise, "first batch reaches stalled realpath");
            controller.abort();
            const aborted = await withTimeout(first, "aborted batch exits while realpath stalls");
            assert.match(aborted.details.error ?? "", /Operation aborted/);
            assert.equal(aborted.details.files[0]?.status, "unattempted");

            // While the aborted batch's realpath is STILL pending, an unrelated write must complete.
            const unrelated = await withTimeout(
              module.writeFiles(
                { files: [{ path: "other.txt", content: "after\n", mode: "replace" }] },
                directory,
              ),
              "unrelated write must not block behind stalled aborted discovery",
            );
            assert.equal(unrelated.details.error, undefined, unrelated.summary);
            assert.equal(await readFile(other, "utf8"), "after\n");
          } finally {
            releaseStalled.resolve();
          }
          await immediate();
          assert.equal(await readFile(stalled, "utf8"), "old\n");
        },
      );
    });
  },
);

nodeTest("entryMutationQueueKeys normalizes relative and file URL symlink paths", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "target.txt");
    const linkPath = join(directory, "alias.txt");
    const danglingPath = join(directory, "dangling.txt");
    await writeFile(target, "content\n");
    await symlink("target.txt", linkPath);
    await symlink("absent.txt", danglingPath);

    const expectedLink = await entryMutationQueueKeys(linkPath);
    const fromLinkUrl = await entryMutationQueueKeys(pathToFileURL(linkPath).href);
    const fromLinkRelative = await entryMutationQueueKeys(relativePath(process.cwd(), linkPath));
    assert.deepEqual(fromLinkUrl, expectedLink);
    assert.deepEqual(fromLinkRelative, expectedLink);
    assert.notEqual(fromLinkUrl.targetKey, (await entryMutationQueueKeys(target)).targetKey);

    const expectedDangling = await entryMutationQueueKeys(danglingPath);
    const fromDanglingUrl = await entryMutationQueueKeys(pathToFileURL(danglingPath).href);
    assert.deepEqual(fromDanglingUrl, expectedDangling);
  });
});

nodeTest(
  "mountIsCaseInsensitive coalesces concurrent in-flight probes per device",
  { skip: process.platform !== "darwin" },
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const canonical = await realpath(directory);
      if (!(await caseInsensitiveDirectory(canonical))) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }
      const subDir = join(canonical, "CoalesceProbe");
      await mkdir(subDir);
      const flipped = join(canonical, "coalesceProbe");
      const originalLstat = nodeFs.promises.lstat;
      let probeCalls = 0;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              if (filePath(args[0]) === flipped) {
                probeCalls++;
                await delay(20);
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            {
              files: Array.from({ length: FILE_IO_CONCURRENCY }, (_, index) => ({
                path: join(subDir, `missing-${index}.txt`),
                content: `${index}\n`,
                mode: "create" as const,
              })),
              preview: true,
            },
            canonical,
          );
          assert.equal(result.details.error, undefined, result.summary);
          assert.equal(probeCalls, 1);
        },
      );
    });
  },
);

nodeTest(
  "mountIsCaseInsensitive does not share a failed mount-root probe across independent directories",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonical = await realpath(directory);
      const mountRoot = join(canonical, "mount-root");
      const numericDir = join(mountRoot, "123");
      const stableDir = join(mountRoot, "stable");
      const flippedStable = join(mountRoot, "Stable");
      await mkdir(numericDir, { recursive: true });
      await mkdir(stableDir, { recursive: true });

      const originalLstat = nodeFs.promises.lstat;
      const originalOpendir = nodeFs.promises.opendir;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const target = filePath(args[0]);
              // Simulate a case-sensitive mount for the readable nested directory.
              if (target === flippedStable) {
                throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
              }
              const stats = await originalLstat(...args);
              // Give canonical a different dev so mountRoot is probed as a mount root.
              if (target === canonical) {
                return new Proxy(stats, {
                  get(obj, property, receiver) {
                    if (property === "dev") {
                      return typeof obj.dev === "bigint" ? obj.dev + 1n : obj.dev + 1;
                    }
                    const value: unknown = Reflect.get(obj, property, receiver);
                    return value;
                  },
                });
              }
              return stats;
            },
          );
          mock.method(
            nodeFs.promises,
            "opendir",
            async (...args: Readonly<Parameters<typeof originalOpendir>>) => {
              if (filePath(args[0]) === mountRoot) {
                // Delay so sibling targets join the in-flight probe before EACCES occurs.
                await delay(20);
                throw Object.assign(new Error("EACCES: search-only mount root"), {
                  code: "EACCES",
                });
              }
              return originalOpendir(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            {
              files: [
                { path: join(numericDir, "only-digits.txt"), content: "0\n", mode: "create" },
                { path: join(stableDir, "Target"), content: "1\n", mode: "create" },
                { path: join(stableDir, "target"), content: "2\n", mode: "create" },
              ],
              preview: true,
            },
            canonical,
          );
          assert.equal(result.details.error, undefined, result.summary);
        },
      );
    });
  },
);

nodeTest(
  "aborting a batch stalled in mount case-sensitivity probe does not block a sibling write on the same device",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonical = await realpath(directory);
      const stalledDir = join(canonical, "StalledProbe");
      const otherDir = join(canonical, "OtherDir");
      const otherFile = join(otherDir, "sibling.txt");
      await mkdir(stalledDir);
      await mkdir(otherDir);
      await writeFile(otherFile, "before\n");

      const flippedStalled = join(canonical, "stalledProbe");
      const originalLstat = nodeFs.promises.lstat;
      const probeEntered: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseProbe: PromiseWithResolvers<void> = Promise.withResolvers();
      let held = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              if (!held && filePath(args[0]) === flippedStalled) {
                held = true;
                probeEntered.resolve();
                await releaseProbe.promise;
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          const controller = new AbortController();
          const first = module.writeFiles(
            {
              files: [{ path: join(stalledDir, "aborted.txt"), content: "x\n", mode: "create" }],
            },
            canonical,
            controller.signal,
          );
          try {
            await withTimeout(probeEntered.promise, "first batch enters mount case probe");
            controller.abort();
            const aborted = await withTimeout(
              first,
              "aborted batch exits while mount case probe stalls",
            );
            assert.match(aborted.details.error ?? "", /Operation aborted/);
            assert.equal(aborted.details.files[0]?.status, "unattempted");

            // While the aborted batch's mount probe is STILL pending, a sibling write on the
            // same device must run its own probe and complete immediately.
            const sibling = await withTimeout(
              module.writeFiles(
                { files: [{ path: otherFile, content: "after\n", mode: "replace" }] },
                canonical,
              ),
              "sibling write on the same device must not await an abandoned mount probe",
            );
            assert.equal(sibling.details.error, undefined, sibling.summary);
            assert.equal(await readFile(otherFile, "utf8"), "after\n");
          } finally {
            releaseProbe.resolve();
          }
          await immediate();
          await assert.rejects(lstat(join(stalledDir, "aborted.txt")), /ENOENT/);
        },
      );
    });
  },
);

nodeTest("assertDistinctTargets handles interlopers, roots, and respellings", () => {
  const root = process.platform === "win32" ? "C:\\" : sep;
  const key = (...parts: string[]) => join(root, ...parts);
  const target = (targetKey: string, index: number) => ({
    inputPath: targetKey,
    targetKey,
    queueKeys: [targetKey],
    needsCreateLock: false,
    index,
  });

  // Multiple interlopers whose char codes sort before sep.
  assert.throws(
    () =>
      assertDistinctTargets([
        target(key("d", "a"), 0),
        target(key("d", "a-"), 1),
        target(key("d", "a--"), 2),
        target(key("d", "a-0"), 3),
        target(key("d", "a."), 4),
        target(key("d", "a", "x"), 5),
      ]),
    (error: unknown) => {
      assert(error instanceof Error);
      assert(
        error.message.includes(
          `files[5] (${key("d", "a", "x")}) is nested under files[0] (${key("d", "a")})`,
        ),
        error.message,
      );
      return true;
    },
  );

  // Child listed before parent.
  assert.throws(
    () => assertDistinctTargets([target(key("d", "a", "x"), 0), target(key("d", "a"), 1)]),
    (error: unknown) => {
      assert(error instanceof Error);
      assert(
        error.message.includes(
          `files[0] (${key("d", "a", "x")}) is nested under files[1] (${key("d", "a")})`,
        ),
        error.message,
      );
      return true;
    },
  );

  // Root ancestor conflict.
  assert.throws(
    () => assertDistinctTargets([target(root, 0), target(key("file"), 1)]),
    (error: unknown) => {
      assert(error instanceof Error);
      assert(
        error.message.includes(`files[1] (${key("file")}) is nested under files[0] (${root})`),
        error.message,
      );
      return true;
    },
  );

  // Same-index respelling is allowed alongside disjoint siblings, but still catches nested children.
  assertDistinctTargets([
    target(key("d", "a"), 0),
    target(key("d", "a"), 0),
    target(key("d", "a-"), 1),
    target(key("d", "b"), 2),
  ]);
  assert.throws(
    () =>
      assertDistinctTargets([
        target(key("d", "a"), 0),
        target(key("d", "a"), 0),
        target(key("d", "a", "child"), 1),
      ]),
    (error: unknown) => {
      assert(error instanceof Error);
      assert(
        error.message.includes(
          `files[1] (${key("d", "a", "child")}) is nested under files[0] (${key("d", "a")})`,
        ),
        error.message,
      );
      return true;
    },
  );

  // Disjoint sibling prefixes pass without false positives.
  assertDistinctTargets(
    Array.from({ length: 128 }, (_, index) => target(key("d", `a-${index}`), index)).concat([
      target(key("d", "a"), 128),
      target(key("d", "a0"), 129),
      target(key("d", "ab"), 130),
    ]),
  );
});
