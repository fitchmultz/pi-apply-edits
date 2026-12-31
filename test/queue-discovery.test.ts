import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import nodeFs from "node:fs";
import { lstat, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative as relativePath, sep } from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { writeFiles } from "../src/apply-edits.ts";
import {
  assertDistinctTargets,
  entryMutationQueueKeys,
  registerMutation,
  type QueueTarget,
} from "../src/editing/queue.ts";
import { FILE_IO_CONCURRENCY } from "../src/fs/contracts.ts";
import {
  withTimeout,
  assertFailure,
  filePath,
  inCanonicalTemporaryDirectory,
  singleDetails,
} from "./editing-support.ts";
import { withFsMocks } from "./file-system-support.ts";
import { useQueueAdapter } from "./queue-support.ts";
import { withRacingEditing } from "./racing.ts";

async function withRootRealpathLoss(
  rootMissLimit: number,
  run: (module: Parameters<Parameters<typeof withRacingEditing>[1]>[0]) => Promise<void>,
): Promise<number> {
  const originalRealpath = nodeFs.promises.realpath;
  let rootMisses = 0;
  await withRacingEditing(
    (mock) => {
      mock.method(
        nodeFs.promises,
        "realpath",
        async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
          const [path] = args;
          // Fail every ancestor during key discovery so the walk reaches the root terminator;
          // later callers (planning, Pi's queue) see the real filesystem again.
          if (rootMisses < rootMissLimit) {
            const value = filePath(path);
            if (dirname(value) === value) {
              rootMisses += 1;
            }
            throw Object.assign(new Error("forced missing"), { code: "ENOENT" });
          }
          return originalRealpath(...args);
        },
      );
    },
    async (module) => {
      await run(module);
    },
  );
  return rootMisses;
}

nodeTest("create succeeds when realpath is unavailable for every ancestor", async () => {
  await inCanonicalTemporaryDirectory(async (directory) => {
    const rootMisses = await withRootRealpathLoss(1, async (module) => {
      const result = await module.writeFiles(
        { files: [{ path: "sub/file.txt", content: "rooted\n", mode: "create" }] },
        directory,
      );
      assert.equal(singleDetails(result.details).operation, "create");
    });
    assert.equal(rootMisses, 1);
    assert.equal(await readFile(join(directory, "sub", "file.txt"), "utf8"), "rooted\n");
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
      [],
    );
  });
});

nodeTest("batch ancestor rejection survives realpath loss on every ancestor", async () => {
  await inCanonicalTemporaryDirectory(async (directory) => {
    const rootMisses = await withRootRealpathLoss(2, async (module) => {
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
    });
    assert.equal(rootMisses, 2);
    await assert.rejects(lstat(join(directory, "a")), /ENOENT/);
  });
});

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

nodeTest("an already-aborted batch does no filesystem key discovery", async (t) => {
  useQueueAdapter(t);
  let filesystemCalls = 0;
  const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
  for (const name of ["realpath", "lstat"] as const) {
    t.mock.method(nodeFs.promises, name, async () => {
      filesystemCalls += 1;
      throw missing();
    });
  }
  await withFsMocks(t, async () => {
    const files = Array.from({ length: 64 }, (_, file) => ({
      path: [`u${file}`, ...Array.from({ length: 256 }, () => "x"), "f"].join("/"),
      content: "x",
      mode: "create" as const,
    }));
    const controller = new AbortController();
    controller.abort();
    await assertFailure(writeFiles({ files }, "/e", controller.signal), /Operation aborted/);
  });
  assert.equal(filesystemCalls, 0);
});

nodeTest("resolveFiles bounds concurrency and aborts promptly between windows", async (t) => {
  useQueueAdapter(t);
  await inCanonicalTemporaryDirectory(async (directory) => {
    const names = Array.from({ length: 10 }, (_, index) => `file-${index}.txt`);
    await Promise.all(names.map((name) => writeFile(join(directory, name), "old\n")));
    const originalRealpath = nodeFs.promises.realpath;
    const firstResolution = new Set<string>();
    let inFlight = 0;
    let maxInFlight = 0;

    t.mock.method(
      nodeFs.promises,
      "realpath",
      async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
        const name = basename(filePath(args[0]));
        // Count only the first realpath per target (resolveFiles); host queue adapters such
        // as withFileMutationQueues may later resolve all queued keys in parallel.
        if (name.startsWith("file-") && !firstResolution.has(name)) {
          firstResolution.add(name);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await delay(10);
            return await originalRealpath(...args);
          } finally {
            inFlight -= 1;
          }
        }
        return originalRealpath(...args);
      },
    );
    await withFsMocks(t, async () => {
      const result = await writeFiles(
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
    });

    const seen = new Set<string>();
    const controller = new AbortController();
    t.mock.method(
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
    await withFsMocks(t, async () => {
      const aborted = await writeFiles(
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
    });
  });
});

nodeTest(
  "aborting a batch stalled in discovery realpath releases the global registration queue immediately",
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      const stalled = join(directory, "stalled.txt");
      const other = join(directory, "other.txt");
      await Promise.all([writeFile(stalled, "old\n"), writeFile(other, "before\n")]);
      const originalRealpath = nodeFs.promises.realpath;
      const enteredStalled: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseStalled: PromiseWithResolvers<void> = Promise.withResolvers();
      let held = false;

      t.mock.method(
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
      await withFsMocks(t, async () => {
        const controller = new AbortController();
        const first = writeFiles(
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

          // While the aborted batch's realpath is still pending, an unrelated write must complete.
          const unrelated = await withTimeout(
            writeFiles(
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
      });
    });
  },
);

for (const { label, aliasRelative, targetRelative, nested } of [
  { label: "alias", aliasRelative: "a", targetRelative: "b", nested: false },
  {
    label: "ancestor",
    aliasRelative: "a/child.txt",
    targetRelative: "b/child.txt",
    nested: true,
  },
] as const) {
  nodeTest(
    `a batch rejects a dangling ${label} before its lock can collapse onto the target`,
    async (t) => {
      useQueueAdapter(t);
      await inCanonicalTemporaryDirectory(async (directory) => {
        const aliasLink = join(directory, "a");
        const targetEntry = join(directory, "b");
        const alias = join(directory, aliasRelative);
        const target = join(directory, targetRelative);
        await symlink("b", aliasLink);

        const originalRealpath = nodeFs.promises.realpath;
        let aliasFailed = false;
        let targetFailed = false;
        let injected = false;

        t.mock.method(
          nodeFs.promises,
          "realpath",
          async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
            const value = filePath(args[0]);
            // Both entries must first be classified as distinct missing targets. When Pi later
            // resolves the first queue key, make the dangling alias resolve onto the second.
            if (!injected && aliasFailed && targetFailed && value === alias) {
              if (nested) {
                await mkdir(targetEntry);
              }
              await writeFile(target, "external\n");
              injected = true;
            }
            try {
              return await originalRealpath(...args);
            } catch (error) {
              if (value === alias) {
                aliasFailed = true;
              }
              if (value === target) {
                targetFailed = true;
              }
              throw error;
            }
          },
        );
        await withFsMocks(t, async () => {
          const operation = writeFiles(
            {
              files: [
                { path: aliasRelative, content: "one\n", mode: "replace" },
                { path: targetRelative, content: "two\n", mode: "replace" },
              ],
            },
            directory,
          );
          const outcome = await Promise.race([
            operation.then((result) =>
              result.details.error !== undefined ? `failed: ${result.details.error}` : "settled",
            ),
            delay(5000, "timeout", { ref: false }),
          ]);
          assert.match(outcome, /^failed: .*Cannot mutate dangling symbolic link/);
          assert.equal(injected, false, "the operation must reject before Pi acquires a queue key");
        });

        await assert.rejects(lstat(targetEntry), /ENOENT/);
      });
    },
  );
}

nodeTest("entryMutationQueueKeys normalizes relative and file URL symlink paths", async () => {
  await inCanonicalTemporaryDirectory(async (directory) => {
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

nodeTest("assertDistinctTargets handles interlopers, roots, and respellings", () => {
  const root = process.platform === "win32" ? "C:\\" : sep;
  const key = (...parts: string[]) => join(root, ...parts);
  const target = (targetKey: string, index: number): QueueTarget => ({
    inputPath: targetKey,
    targetKey,
    queueKeys: [targetKey],
    needsCreateLock: false,
    index,
  });

  const rejectedCases: readonly {
    readonly targets: readonly QueueTarget[];
    readonly expected: string;
  }[] = [
    {
      // Multiple interlopers whose char codes sort before sep.
      targets: [
        target(key("d", "a"), 0),
        target(key("d", "a-"), 1),
        target(key("d", "a--"), 2),
        target(key("d", "a-0"), 3),
        target(key("d", "a."), 4),
        target(key("d", "a", "x"), 5),
      ],
      expected: `files[5] (${key("d", "a", "x")}) is nested under files[0] (${key("d", "a")})`,
    },
    {
      // Child listed before parent.
      targets: [target(key("d", "a", "x"), 0), target(key("d", "a"), 1)],
      expected: `files[0] (${key("d", "a", "x")}) is nested under files[1] (${key("d", "a")})`,
    },
    {
      // Root ancestor conflict.
      targets: [target(root, 0), target(key("file"), 1)],
      expected: `files[1] (${key("file")}) is nested under files[0] (${root})`,
    },
    {
      // Same-index respelling still catches nested children.
      targets: [
        target(key("d", "a"), 0),
        target(key("d", "a"), 0),
        target(key("d", "a", "child"), 1),
      ],
      expected: `files[1] (${key("d", "a", "child")}) is nested under files[0] (${key("d", "a")})`,
    },
  ];

  for (const { targets, expected } of rejectedCases) {
    assert.throws(
      () => assertDistinctTargets(targets),
      (error: unknown) => {
        assert(error instanceof Error);
        assert(error.message.includes(expected), error.message);
        return true;
      },
    );
  }

  // Same-index respelling is allowed alongside disjoint siblings.
  assertDistinctTargets([
    target(key("d", "a"), 0),
    target(key("d", "a"), 0),
    target(key("d", "a-"), 1),
    target(key("d", "b"), 2),
  ]);

  // Disjoint sibling prefixes pass without false positives.
  assertDistinctTargets(
    Array.from({ length: 128 }, (_, index) => target(key("d", `a-${index}`), index)).concat([
      target(key("d", "a"), 128),
      target(key("d", "a0"), 129),
      target(key("d", "ab"), 130),
    ]),
  );
});
