import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { chmod, lstat, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { spoofStatField, filePath, inCanonicalTemporaryDirectory } from "./editing-support.ts";
import { fileOutcomes, withFakeAndroidEnvironment } from "./publication-support.ts";
import { withRacingEditing, withRacingFileSystem } from "./racing.ts";

nodeTest(
  "Android nested create rejects modified target or staging directory metadata after move",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const mutated of ["target", "staging directory"] as const) {
      await t.test(mutated, async () => {
        await inCanonicalTemporaryDirectory(async (root) => {
          const target = join(root, "missing", "sub", "file");
          let stagedParent = "";
          let changedMode = 0;
          await withFakeAndroidEnvironment(async () => {
            await withRacingFileSystem(
              () => {},
              async (module) => {
                await assert.rejects(
                  module.publishNewFile(target, Buffer.from("payload"), undefined, undefined, {
                    beforeFilePublish({ temporary }) {
                      stagedParent = dirname(temporary);
                    },
                    async afterFilePublish({ target: published }) {
                      if (mutated === "target") {
                        changedMode = 0o700;
                        await chmod(published, changedMode);
                      } else {
                        changedMode = ((await stat(stagedParent)).mode & 0o777) ^ 0o020;
                        await chmod(stagedParent, changedMode);
                      }
                    },
                  }),
                  {
                    message:
                      mutated === "target"
                        ? /(?:Staged create file|Created file) changed during publication/
                        : /Staged create directory changed during publication/,
                    modifiedFiles: [],
                    uncertainFiles: [target],
                  },
                );
              },
              { native: false },
            );
          });
          assert.equal(await readFile(target, "utf8"), "payload");
          assert.equal(
            (await stat(mutated === "target" ? target : stagedParent)).mode & 0o777,
            changedMode,
          );
        });
      });
    }
  },
);

nodeTest(
  "Android nested rollback does not adopt changed metadata on either side of the move",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const side of ["target", "restored staging"] as const) {
      await t.test(side, async () => {
        await inCanonicalTemporaryDirectory(async (root) => {
          const publishRoot = join(root, "missing");
          const target = join(publishRoot, "file");
          const originalLstat = nodeFs.promises.lstat;
          const originalOpen = nodeFs.promises.open;
          let stagedPath = "";
          let published = false;
          let rollingBack = false;
          await withFakeAndroidEnvironment(async () => {
            await withRacingFileSystem(
              (mock) => {
                mock.method(
                  nodeFs.promises,
                  "lstat",
                  async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                    if (published && !rollingBack && filePath(args[0]) === publishRoot) {
                      rollingBack = true;
                      if (side === "target") {
                        await chmod(target, 0o700);
                      }
                      throw new Error("forced published directory recheck failure");
                    }
                    return originalLstat(...args);
                  },
                );
                mock.method(
                  nodeFs.promises,
                  "open",
                  async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                    if (
                      rollingBack &&
                      side === "restored staging" &&
                      filePath(args[0]) === stagedPath
                    ) {
                      await chmod(stagedPath, 0o700);
                    }
                    return originalOpen(...args);
                  },
                );
              },
              async (module) => {
                await assert.rejects(
                  module.publishNewFile(target, Buffer.from("payload"), undefined, undefined, {
                    beforeFilePublish({ temporary }) {
                      stagedPath = temporary;
                    },
                    afterFilePublish() {
                      published = true;
                    },
                  }),
                  {
                    message:
                      /forced published directory recheck failure.*changed (?:before|during) rollback/s,
                    modifiedFiles: [],
                    uncertainFiles: [target],
                  },
                );
              },
              { native: false },
            );
          });
          assert.equal(rollingBack, true);
          const preserved = side === "target" ? target : stagedPath;
          assert.equal(await readFile(preserved, "utf8"), "payload");
          assert.equal((await stat(preserved)).mode & 0o777, 0o700);
          await assert.rejects(lstat(side === "target" ? stagedPath : target), /ENOENT/);
        });
      });
    }
  },
);

nodeTest(
  "Android create reports uncertain when post-move observation fails",
  { skip: process.platform === "win32" },
  async () => {
    await inCanonicalTemporaryDirectory(async (root) => {
      await withFakeAndroidEnvironment(async (bin) => {
        const target = join(root, "file");
        const marker = join(bin, "marker");
        const log = join(bin, "log");
        await withRacingEditing(
          (mock) => {
            process.env["FAKE_MV_MARKER"] = marker;
            process.env["FAKE_MV_LOG"] = log;
            process.env["FAKE_MV_TARGET"] = target;
            const originalLstat = nodeFs.promises.lstat;
            mock.method(
              nodeFs.promises,
              "lstat",
              async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                if (filePath(args[0]) === target && nodeFs.existsSync(marker)) {
                  throw Object.assign(new Error("forced post-move observation failure"), {
                    code: "EIO",
                  });
                }
                return originalLstat(...args);
              },
            );
          },
          async (module) => {
            await rm(marker, { force: true });
            const result = await module.writeFiles(
              { files: [{ path: "file", content: "created\n", mode: "create" }] },
              root,
            );
            assert.match(
              result.details.error ?? "",
              /Atomic no-clobber publication could not be observed after the move\. Commit status is uncertain/,
            );
            assert.deepEqual(result.details.modifiedFiles, []);
            assert.deepEqual(fileOutcomes(result.details), [
              { path: target, status: "uncertain", editsApplied: 0 },
            ]);
          },
          { native: false },
        );

        assert.equal(await readFile(target, "utf8"), "created\n");
        assert.equal((await readdir(root)).includes("file"), true);
      });
    });
  },
);

nodeTest(
  "Android nested move rollback preserves an externally replaced destination",
  { skip: process.platform === "win32" },
  async () => {
    await inCanonicalTemporaryDirectory(async (root) => {
      const source = join(root, "source.txt");
      const target = join(root, "missing", "sub", "target.txt");
      await writeFile(source, "source\n");
      await withFakeAndroidEnvironment(async (bin) => {
        const log = join(bin, "log");
        const marker = join(bin, "marker");
        let publishRoot = "";
        let spoofTarget = false;
        let targetSpoofed = false;
        await withRacingFileSystem(
          (mock) => {
            const originalLstat = nodeFs.promises.lstat;
            mock.method(
              nodeFs.promises,
              "lstat",
              async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                const stats = await originalLstat(...args);
                const path = filePath(args[0]);
                if (!nodeFs.existsSync(marker)) {
                  return stats;
                }
                // Once mv publishes target, spoof publishRoot so verifyReservedDirectories enters rollback.
                if (path === publishRoot && !targetSpoofed) {
                  spoofTarget = true;
                  return spoofStatField(stats, "ino");
                }
                if (path === target && spoofTarget && !targetSpoofed) {
                  targetSpoofed = true;
                  return spoofStatField(stats, "ino");
                }
                return stats;
              },
            );
          },
          async (module) => {
            const entry = await module.captureEntrySnapshot(source);
            assert.ok(entry);
            const plan = await module.planEntryMove(entry, target);
            publishRoot = dirname(dirname(plan.destination.targetPath));
            await assert.rejects(
              module.publishEntryMove(plan, undefined, undefined, {
                beforeCommit() {
                  process.env["FAKE_MV_LOG"] = log;
                  process.env["FAKE_MV_MARKER"] = marker;
                  process.env["FAKE_MV_TARGET"] = target;
                },
              }),
              /Move destination changed before rollback/,
            );
          },
          { native: false },
        );

        assert.equal(targetSpoofed, true);
        assert.equal((await readFile(log, "utf8")).trim(), "--no-clobber");
        assert.equal(await readFile(target, "utf8"), "source\n");
        await assert.rejects(lstat(source), /ENOENT/);
      });
    });
  },
);
