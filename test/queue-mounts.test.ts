import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { FILE_IO_CONCURRENCY } from "../src/fs/contracts.ts";
import {
  withTimeout,
  spoofStatField,
  assertFailure,
  caseInsensitiveDirectory,
  filePath,
  inCanonicalTemporaryDirectory,
} from "./editing-support.ts";
import { withRacingEditing } from "./racing.ts";

nodeTest(
  "transient ENOENT during case-insensitivity probes does not poison mount cache",
  { skip: process.platform !== "darwin" },
  async (t) => {
    await inCanonicalTemporaryDirectory(async (canonical) => {
      if (!(await caseInsensitiveDirectory(canonical))) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }

      const originalLstat = nodeFs.promises.lstat;

      // 1. probeCaseInsensitivity: vanish the probed child right before flipped-name lstat.
      const subDir = join(canonical, "probe-ancestor");
      await mkdir(subDir);
      const transientFile = join(subDir, "Transient.txt");
      const flippedFile = join(subDir, "transient.txt");
      await writeFile(transientFile, "temp\n");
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
          await module.writeFiles(
            { files: [{ path: transientFile, content: "x\n", mode: "create" }] },
            canonical,
          );
          assert.equal(ancestorVanished, true);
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
              // Report a different device for the parent so mountRoot is probed as a mount root.
              return target === canonical ? spoofStatField(stats, "dev") : stats;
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

nodeTest(
  "mountIsCaseInsensitive coalesces concurrent in-flight probes per device",
  { skip: process.platform !== "darwin" },
  async (t) => {
    await inCanonicalTemporaryDirectory(async (canonical) => {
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
                probeCalls += 1;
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
    await inCanonicalTemporaryDirectory(async (canonical) => {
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
              return target === canonical ? spoofStatField(stats, "dev") : stats;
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
    await inCanonicalTemporaryDirectory(async (canonical) => {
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

            // While the aborted batch's mount probe is still pending, a sibling write on the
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
