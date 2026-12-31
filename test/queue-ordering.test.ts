import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { lstat, readFile, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as immediate } from "node:timers/promises";
import * as pi from "@earendil-works/pi-coding-agent";
import { replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import {
  withTimeout,
  filePath,
  inCanonicalTemporaryDirectory,
  inTemporaryDirectory,
} from "./editing-support.ts";
import { withFsMocks } from "./file-system-support.ts";
import { assertStatuses, awaitRegistrationTurn, useQueueAdapter } from "./queue-support.ts";

const { createEditTool, withFileMutationQueue } = pi;

for (const viaSymlink of [false, true] as const) {
  nodeTest(
    `concurrent calls on ${viaSymlink ? "real and symbolic" : "one"} path serialize through Pi's mutation queue`,
    async (t) => {
      useQueueAdapter(t);
      await inTemporaryDirectory(async (directory) => {
        const target = join(directory, "target.txt");
        const firstPath = viaSymlink ? join(directory, "alias.txt") : target;
        await writeFile(target, "one\n");
        if (viaSymlink) {
          await symlink("target.txt", firstPath);
        }

        const results = await Promise.all([
          replaceTextInFiles(
            { files: [{ path: firstPath, edits: [{ oldText: "one", newText: "two" }] }] },
            directory,
          ),
          replaceTextInFiles(
            { files: [{ path: target, edits: [{ oldText: "two", newText: "three" }] }] },
            directory,
          ),
        ]);

        for (const result of results) {
          assert.equal(result.details.error, undefined, result.summary);
        }
        assert.equal(await readFile(target, "utf8"), "three\n");
        if (viaSymlink) {
          assert.equal((await lstat(firstPath)).isSymbolicLink(), true);
        }
      });
    },
  );
}

nodeTest(
  "focused single and batch mutations register in invocation order despite delayed key discovery",
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      const sibling = join(directory, "sibling.txt");
      for (const [firstBatch, secondBatch] of [
        [false, true],
        [true, false],
        [true, true],
      ] as const) {
        await writeFile(path, "one\n");
        await writeFile(sibling, "one\n");
        const discovered: PromiseWithResolvers<void> = Promise.withResolvers();
        const release: PromiseWithResolvers<void> = Promise.withResolvers();
        let held = false;
        const originalRealpath = nodeFs.promises.realpath;
        t.mock.method(
          nodeFs.promises,
          "realpath",
          async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
            if (filePath(args[0]) === path) {
              if (!held) {
                held = true;
                discovered.resolve();
                await release.promise;
              }
              return path;
            }
            return originalRealpath(...args);
          },
        );
        await withFsMocks(t, async () => {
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
        });
      }
    });
  },
);

nodeTest(
  "a batch aborted while waiting for Pi returns before the host releases the file",
  async (t) => {
    useQueueAdapter(t);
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
        await awaitRegistrationTurn();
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

nodeTest("a blocked batch reserves its later keys without blocking unrelated files", async (t) => {
  useQueueAdapter(t);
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
  { timeout: 15_000 },
  async (t) => {
    useQueueAdapter(t);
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
      assertStatuses(result.details.files, ["applied", "applied"], result.summary);
      assert.equal(await later, "two");
      assert.equal(await readFile(b, "utf8"), "two");
    });
  },
);

nodeTest("a blocked batch reserves both spellings before a later native edit", async (t) => {
  useQueueAdapter(t);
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
      await awaitRegistrationTurn();
      const native = createEditTool(directory).execute("native", {
        path: plain,
        edits: [{ oldText: "batch", newText: "native" }],
      });
      return { batch: editing, edit: native };
    });
    const [result] = await withTimeout(Promise.all([batch, edit]), "overlapping native edit");
    assert.equal(result.details.error, undefined, result.summary);
    assertStatuses(result.details.files, ["applied", "applied"], result.summary);
    assert.equal(await readFile(plain, "utf8"), "native\n");
    assert.equal(await readFile(narrow, "utf8"), "other\n");
  });
});

nodeTest("a failed queue reservation releases keys still waiting on another writer", async (t) => {
  useQueueAdapter(t);
  await inTemporaryDirectory(async (directory) => {
    const first = join(directory, "a");
    const alias = join(directory, "alias");
    const second = join(directory, "b");
    await Promise.all([writeFile(first, "one"), writeFile(second, "two"), symlink("a", alias)]);
    const key = await realpath(first);
    const original = nodeFs.promises.realpath;
    t.mock.method(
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
    await withFsMocks(t, async () => {
      const result = await withFileMutationQueue(second, () =>
        withTimeout(
          writeFiles(
            {
              files: [alias, second].map((path) => ({ path, mode: "replace", content: "new" })),
            },
            directory,
          ),
          "failed reservation",
        ),
      );
      assert.match(result.details.error ?? "", /queue lookup failed/);
      assertStatuses(result.details.files, ["unattempted", "unattempted"]);
      const next = withFileMutationQueue(second, () => readFile(second, "utf8"));
      assert.equal(await withTimeout(next, "subsequent writer"), "two");
      assert.equal(await readFile(first, "utf8"), "one");
    });
  });
});

nodeTest(
  "post-host-lock refresh retargets locks when a symlink moves during Pi host queue wait",
  async (t) => {
    await inCanonicalTemporaryDirectory(async (canonical) => {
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

      useQueueAdapter(t, {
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
      }
    });
  },
);

nodeTest(
  "a create batch reenters Pi's host queue when its existing target disappears",
  async (t) => {
    await inCanonicalTemporaryDirectory(async (canonical) => {
      const targetPath = join(canonical, "ephemeral.txt");
      await writeFile(targetPath, "present\n");
      const queued: PromiseWithResolvers<void> = Promise.withResolvers();
      const hostPaths: string[] = [];
      let pendingWrite: ReturnType<typeof writeFiles> | undefined;
      useQueueAdapter(t, {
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
      }
    });
  },
);
