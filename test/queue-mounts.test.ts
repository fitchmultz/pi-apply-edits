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
import { basename, dirname, join, relative as relativePath, sep } from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import * as pi from "@earendil-works/pi-coding-agent";
import { writeFiles } from "../src/apply-edits.ts";
import { FILE_IO_CONCURRENCY } from "../src/fs/contracts.ts";
import {
  assertDistinctTargets,
  entryMutationQueueKeys,
  registerMutation,
  setDefaultMutationQueueAdapter,
} from "../src/editing/queue.ts";

import { withRacingEditing } from "./racing.ts";
import { filePath, singleDetails, assertFailure, inTemporaryDirectory } from "./editing-support.ts";

setDefaultMutationQueueAdapter(pi);
const { withFileMutationQueue } = pi;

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
