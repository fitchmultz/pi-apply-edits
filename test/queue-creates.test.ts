import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { writeFiles } from "../src/apply-edits.ts";
import { planNewFile, publishNewFile } from "../src/file-system.ts";
import {
  withTimeout,
  spoofStatField,
  caseInsensitiveDirectory,
  filePath,
  inCanonicalTemporaryDirectory,
} from "./editing-support.ts";
import { withFsMocks } from "./file-system-support.ts";
import { awaitRegistrationTurn, useQueueAdapter } from "./queue-support.ts";

// Mixed case is covered because the Pi key for a create is the exact-case path. A folded key
// would name a different queue than the realpath-derived key an edit takes after publication.
for (const relative of ["missing/target.txt", "Missing/Target.txt"] as const) {
  nodeTest(
    `a rewrite of ${relative} while it is being created waits for the create to finish`,
    async (t) => {
      useQueueAdapter(t);
      await inCanonicalTemporaryDirectory(async (directory) => {
        const originalRm = nodeFs.promises.rm;
        let heldOnce = false;
        const linked: PromiseWithResolvers<void> = Promise.withResolvers();
        const held: PromiseWithResolvers<void> = Promise.withResolvers();

        t.mock.method(
          nodeFs.promises,
          "rm",
          async (...args: Readonly<Parameters<typeof originalRm>>) => {
            const path = filePath(args[0]);
            // Hold the staged copy so the published target stays at two links, widening the
            // window in which a concurrent rewrite could observe a transient hard link.
            if (!heldOnce && path.startsWith(directory) && path.includes(".tmpdir")) {
              heldOnce = true;
              linked.resolve();
              await held.promise;
            }
            return originalRm(...args);
          },
        );
        await withFsMocks(t, async () => {
          const create = writeFiles(
            { files: [{ path: relative, content: "created\n", mode: "create" }] },
            directory,
          );
          await linked.promise;
          let rewriteSettled = false;
          const rewrite = writeFiles(
            { files: [{ path: relative, content: "rewritten\n", mode: "replace" }] },
            directory,
          ).finally(() => {
            rewriteSettled = true;
          });
          try {
            await withTimeout(awaitRegistrationTurn(), "rewrite reservation");
            assert.equal(rewriteSettled, false, "the rewrite must wait for the create lock");
          } finally {
            held.resolve();
          }
          const results = await Promise.all([create, rewrite]);
          assert.deepEqual(
            results.map((result) => result.details.error),
            [undefined, undefined],
          );
        });

        assert.equal(await readFile(join(directory, relative), "utf8"), "rewritten\n");
      });
    },
  );
}

nodeTest(
  "a rewrite that resolves a path before it is created still completes",
  { skip: process.platform === "android" },
  async (t) => {
    useQueueAdapter(t);
    // Pi canonicalizes each lock key with realpath when the lock is taken, so a create must
    // never hold two keys that name the same file once it exists. This is the window that
    // would expose it: the rewrite resolves its key while the target is still missing.
    await inCanonicalTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const beforeLink: PromiseWithResolvers<void> = Promise.withResolvers();
      const released: PromiseWithResolvers<void> = Promise.withResolvers();
      let holding = false;

      t.mock.method(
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
      await withFsMocks(t, async () => {
        const create = writeFiles(
          { files: [{ path: "Target.txt", content: "created\n", mode: "create" }] },
          directory,
        );
        await beforeLink.promise;
        const rewrite = writeFiles(
          { files: [{ path: "Target.txt", content: "rewritten\n", mode: "replace" }] },
          directory,
        );
        try {
          await withTimeout(awaitRegistrationTurn(), "rewrite reservation before linking");
        } finally {
          released.resolve();
        }
        const results = await withTimeout(Promise.all([create, rewrite]), "create and rewrite");
        assert.deepEqual(
          results.map((result) => result.details.error),
          [undefined, undefined],
        );
        assert.equal(await readFile(join(directory, "Target.txt"), "utf8"), "rewritten\n");
      });
    });
  },
);

nodeTest(
  "concurrent creates under one missing root serialize across shallow and nested trees",
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      const shallow = [
        ["shared/a.txt", "A\n"],
        ["shared/b.txt", "B\n"],
      ] as const;
      const nested = [
        ["r/x/a.txt", "A\n"],
        ["r/y/b.txt", "B\n"],
        ["r/z/c.txt", "C\n"],
      ] as const;

      for (const group of [shallow, nested]) {
        const outcomes = await Promise.all(
          group.map(([path, content]) =>
            writeFiles({ files: [{ path, content, mode: "create" }] }, directory),
          ),
        );
        for (const outcome of outcomes) {
          assert.equal(outcome.details.error, undefined, outcome.summary);
        }
        for (const [path, content] of group) {
          assert.equal(await readFile(join(directory, path), "utf8"), content);
        }
      }
    });
  },
);

nodeTest(
  "concurrent creates of one path spelled two ways do not both claim it",
  { skip: process.platform !== "darwin" },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      if (!(await caseInsensitiveDirectory(directory))) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }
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

nodeTest("local create locks stay stable as missing ancestors are published", async (t) => {
  useQueueAdapter(t);
  await inCanonicalTemporaryDirectory(async (directory) => {
    const root = join(directory, "r");
    const shiftedRoot = join(root, "y");
    await writeFile(join(directory, "sentinel.txt"), "old\n");
    const originalMkdir = nodeFs.promises.mkdir;
    const rootReached: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseRoot: PromiseWithResolvers<void> = Promise.withResolvers();
    const shiftedReached: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseShifted: PromiseWithResolvers<void> = Promise.withResolvers();
    let heldRoot = false;
    let heldShifted = false;

    t.mock.method(
      nodeFs.promises,
      "mkdir",
      async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
        const value = filePath(args[0]);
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
    await withFsMocks(t, async () => {
      let first: Promise<unknown> | undefined;
      let batch: Promise<unknown> | undefined;
      let later: Promise<unknown> | undefined;
      try {
        first = writeFiles(
          { files: [{ path: "r/x/a.txt", content: "A\n", mode: "create" }] },
          directory,
        );
        await withTimeout(rootReached.promise, "first create reaching r");

        batch = writeFiles(
          {
            files: [
              { path: "sentinel.txt", content: "new\n", mode: "replace" },
              { path: "r/y/b.txt", content: "B\n", mode: "create" },
            ],
          },
          directory,
        );
        await withTimeout(awaitRegistrationTurn(), "batch reservation");
        releaseRoot.resolve();
        await withTimeout(first, "first create finishing");
        await withTimeout(shiftedReached.promise, "batch reaching r/y");

        let laterSettled = false;
        later = writeFiles(
          { files: [{ path: "r/y/c.txt", content: "C\n", mode: "create" }] },
          directory,
        ).finally(() => {
          laterSettled = true;
        });
        await withTimeout(awaitRegistrationTurn(), "later create reservation");
        assert.equal(laterSettled, false, "the later create bypassed the batch's stale root lock");
        releaseShifted.resolve();
        await withTimeout(batch, "batch finishing");
        await withTimeout(later, "later create finishing");
      } finally {
        releaseRoot.resolve();
        releaseShifted.resolve();
        await Promise.allSettled([first, batch, later].filter((item) => item !== undefined));
      }
    });

    assert.equal(await readFile(join(directory, "sentinel.txt"), "utf8"), "new\n");
    assert.equal(await readFile(join(root, "y/b.txt"), "utf8"), "B\n");
    assert.equal(await readFile(join(root, "y/c.txt"), "utf8"), "C\n");
  });
});

nodeTest(
  "whole-path folding dedupes a batch when an ancestor appears with different case",
  { skip: process.platform !== "darwin" },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      if (!(await caseInsensitiveDirectory(directory))) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }
      const root = join(directory, "R");
      const upperTarget = join(root, "b.txt");
      const lowerTarget = join(directory, "r/b.txt");
      const lowerResolved: PromiseWithResolvers<void> = Promise.withResolvers();
      const upperStarted: PromiseWithResolvers<void> = Promise.withResolvers();
      const rootReached: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseRoot: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseUpperDiscovery: PromiseWithResolvers<void> = Promise.withResolvers();
      let lowerCalls = 0;
      let heldRoot = false;
      let heldUpperDiscovery = false;
      const originalMkdir = nodeFs.promises.mkdir;
      const originalRealpath = nodeFs.promises.realpath;

      t.mock.method(
        nodeFs.promises,
        "mkdir",
        async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
          if (filePath(args[0]) === root && !heldRoot) {
            heldRoot = true;
            rootReached.resolve();
            await releaseRoot.promise;
          }
          return originalMkdir(...args);
        },
      );
      t.mock.method(
        nodeFs.promises,
        "realpath",
        async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
          const target = filePath(args[0]);
          if (target === upperTarget && !heldUpperDiscovery) {
            heldUpperDiscovery = true;
            upperStarted.resolve();
            await releaseUpperDiscovery.promise;
          }
          // The second lookup uses the canonical prospective parent.
          if (target === lowerTarget && ++lowerCalls === 2) {
            return originalRealpath(...args).finally(lowerResolved.resolve);
          }
          return originalRealpath(...args);
        },
      );
      await withFsMocks(t, async () => {
        let rootCreate: Promise<unknown> | undefined;
        let batchOutcome: Promise<string> | undefined;
        try {
          rootCreate = writeFiles(
            { files: [{ path: "R/x/a.txt", content: "A\n", mode: "create" }] },
            directory,
          );
          await withTimeout(rootReached.promise, "root reservation");

          // Lowercase discovery completes while R is absent. Uppercase discovery waits
          // until R exists and realpath returns that spelling. Suffix-only folding assigned
          // different target keys; whole-path folding rejects them as the same file.
          batchOutcome = writeFiles(
            {
              files: [
                { path: "r/b.txt", content: "one\n", mode: "create" },
                { path: "R/b.txt", content: "two\n", mode: "create" },
              ],
            },
            directory,
          ).then((result) =>
            result.details.error !== undefined ? `failed: ${result.details.error}` : "fulfilled",
          );
          await withTimeout(
            Promise.all([lowerResolved.promise, upperStarted.promise]),
            "both case variants discovered",
          );
          releaseRoot.resolve();
          await withTimeout(rootCreate, "root create finishing");

          releaseUpperDiscovery.resolve();
          const outcome = await withTimeout(batchOutcome, "batch duplicate rejection");
          assert.match(outcome, /^failed: .*refers to the same file/);
        } finally {
          releaseRoot.resolve();
          releaseUpperDiscovery.resolve();
          await Promise.allSettled([rootCreate, batchOutcome]);
        }
      });
    });
  },
);

nodeTest(
  "batch dedupe stays stable when a missing target appears between discoveries",
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      const root = join(directory, "R");
      const target = join(root, "B.txt");
      await mkdir(root);
      const originalRealpath = nodeFs.promises.realpath;
      const secondDiscoveryReached: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseSecondDiscovery: PromiseWithResolvers<void> = Promise.withResolvers();
      let targetCalls = 0;

      t.mock.method(
        nodeFs.promises,
        "realpath",
        async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
          if (filePath(args[0]) === target && ++targetCalls === 2) {
            secondDiscoveryReached.resolve();
            await releaseSecondDiscovery.promise;
          }
          return originalRealpath(...args);
        },
      );
      await withFsMocks(t, async () => {
        let batch: Promise<string> | undefined;
        try {
          batch = writeFiles(
            {
              files: [
                { path: "R/B.txt", content: "one\n", mode: "create" },
                { path: "R/B.txt", content: "two\n", mode: "create" },
              ],
            },
            directory,
          ).then((result) =>
            result.details.error !== undefined ? `failed: ${result.details.error}` : "fulfilled",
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
      });

      assert.equal(await readFile(target, "utf8"), "outside\n");
    });
  },
);

nodeTest(
  "whole-path folding keeps APFS-distinct i and dotless-i paths separate",
  { skip: process.platform !== "darwin" },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      await mkdir(join(directory, "i"));
      await mkdir(join(directory, "ı"));
      assert.deepEqual(new Set(await readdir(directory)), new Set(["i", "ı"]));
      const result = await writeFiles(
        {
          files: [
            { path: "i/new", content: "one\n", mode: "create" },
            { path: "ı/new/child", content: "two\n", mode: "create" },
          ],
        },
        directory,
      );
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(await readFile(join(directory, "i/new"), "utf8"), "one\n");
      assert.equal(await readFile(join(directory, "ı/new/child"), "utf8"), "two\n");
    });
  },
);

nodeTest(
  "a newly claimed directory owned by another user is never adopted for publication or cleanup",
  { skip: typeof process.geteuid !== "function" },
  async (t) => {
    await inCanonicalTemporaryDirectory(async (directory) => {
      const input = join(directory, "missing", "sub", "child.txt");
      const originalLstat = nodeFs.promises.lstat;
      let publishRoot = "";
      let armed = false;

      t.mock.method(
        nodeFs.promises,
        "lstat",
        async (...args: Readonly<Parameters<typeof originalLstat>>) => {
          const stats = await originalLstat(...args);
          if (!armed || filePath(args[0]) !== publishRoot) {
            return stats;
          }
          armed = false;
          // Stand in for a cross-user rename swap in the mkdir-to-lstat gap.
          return spoofStatField(stats, "uid");
        },
      );
      await withFsMocks(t, async () => {
        const plan = await planNewFile(input);
        await assert.rejects(
          () =>
            publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
              beforeRootReserve({ target }) {
                publishRoot = target;
                armed = true;
              },
            }),
          /owner changed.*left untouched/,
        );
      });

      assert.equal((await lstat(publishRoot)).isDirectory(), true);
      assert.deepEqual(await readdir(publishRoot), []);
    });
  },
);
