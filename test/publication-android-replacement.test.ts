import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { chmod, link, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { filePath, inCanonicalTemporaryDirectory } from "./editing-support.ts";
import { existingText, withFakeAndroidEnvironment } from "./publication-support.ts";
import { withRacingFileSystem } from "./racing.ts";

nodeTest(
  "Android nested replacement verifies copied metadata and preserves uncertain candidates",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const scenario of [
      {
        name: "recorded ACL",
        error: undefined,
        source: false,
        target: true,
        candidate: false,
      },
      {
        name: "candidate chmod",
        error: /Atomic move candidate changed/,
        source: true,
        target: false,
        candidate: false,
      },
      {
        name: "candidate hard link",
        error: /Atomic move candidate changed/,
        source: true,
        target: false,
        candidate: false,
      },
      {
        name: "uncertain move",
        error: /Atomic no-clobber publication could not be observed.*Commit status is uncertain/s,
        source: true,
        target: true,
        candidate: true,
      },
      {
        name: "verified move fails before source deletion",
        error: /post-move hook refused/,
        source: true,
        target: true,
        candidate: true,
      },
      {
        name: "unpublished candidate escaped",
        error: /Cleanup was incomplete.*Atomic move candidate is no longer at/s,
        source: true,
        target: false,
        candidate: false,
      },
    ] as const) {
      await t.test(scenario.name, async () => {
        await inCanonicalTemporaryDirectory(async (root) => {
          const source = join(root, "source");
          const target = join(root, "missing", "file");
          const extraLink = join(root, "candidate-alias");
          await writeFile(source, "original", { mode: 0o600 });
          await withFakeAndroidEnvironment(async (bin) => {
            const marker = join(bin, "marker");
            const aclLog = join(bin, "acl-log");
            const originalLstat = nodeFs.promises.lstat;
            const originalOpen = nodeFs.promises.open;
            let stagedPath = "";
            let candidate = "";
            let faulted = false;
            await withRacingFileSystem(
              (mock) => {
                mock.method(
                  nodeFs.promises,
                  "lstat",
                  async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                    if (
                      scenario.name === "uncertain move" &&
                      filePath(args[0]) === target &&
                      nodeFs.existsSync(marker) &&
                      !faulted
                    ) {
                      faulted = true;
                      await link(target, candidate);
                      throw Object.assign(new Error("forced post-move observation failure"), {
                        code: "EIO",
                      });
                    }
                    return originalLstat(...args);
                  },
                );
                mock.method(
                  nodeFs.promises,
                  "open",
                  async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                    const handle = await originalOpen(...args);
                    if (filePath(args[0]) === candidate && !faulted) {
                      const close = handle.close.bind(handle);
                      mock.method(handle, "close", async () => {
                        await close();
                        if (scenario.name === "candidate chmod") {
                          faulted = true;
                          await chmod(candidate, 0o700);
                        } else if (scenario.name === "candidate hard link") {
                          faulted = true;
                          await link(candidate, extraLink);
                        } else if (scenario.name === "unpublished candidate escaped") {
                          faulted = true;
                          await rename(candidate, extraLink);
                        }
                      });
                    }
                    return handle;
                  },
                );
              },
              async (module) => {
                const entry = await module.captureEntrySnapshot(source);
                const snapshot = await module.captureSnapshot(source);
                assert.ok(entry && snapshot);
                const { destination: plan } = await module.planEntryMove(entry, target);
                const prepared = await module.preparePlannedNestedFiles([
                  {
                    plan,
                    bytes: Buffer.from("edited"),
                    move: {
                      entry,
                      snapshot,
                      hooks: {
                        async afterCommit() {
                          if (scenario.name === "verified move fails before source deletion") {
                            faulted = true;
                            await link(target, candidate);
                            throw new Error("post-move hook refused");
                          }
                        },
                      },
                    },
                  },
                ]);
                stagedPath = join(prepared.staging, "file");
                candidate = join(prepared.container, "move");
                await writeFile(aclLog, "");
                process.env["FAKE_MV_MARKER"] = marker;
                process.env["FAKE_MV_TARGET"] = target;

                const receipt = await module.publishPreparedNestedFiles(prepared).then(
                  (warnings) => ({ warnings, error: undefined }),
                  (error: unknown) => ({ warnings: undefined, error }),
                );
                const { error, warnings } = receipt;
                assert.deepEqual(warnings, scenario.error ? undefined : []);
                assert.match(error instanceof Error ? error.message : "", scenario.error ?? /^$/);
                assert.equal(
                  error instanceof Error && error.constructor === Error,
                  scenario.name === "candidate chmod" || scenario.name === "candidate hard link",
                );
                const targetVerified =
                  scenario.name === "verified move fails before source deletion";
                const escaped = scenario.name === "unpublished candidate escaped";
                const uncertain = scenario.name === "uncertain move";
                const hasReceipt = targetVerified || escaped || uncertain;
                assert.deepEqual(
                  error instanceof Error && "uncertainFiles" in error && error.uncertainFiles,
                  hasReceipt && (uncertain ? [target] : []),
                );
                assert.deepEqual(
                  error instanceof Error && "modifiedFiles" in error && error.modifiedFiles,
                  hasReceipt && (targetVerified ? [target] : []),
                );
                assert.equal(
                  await existingText(extraLink),
                  escaped || scenario.name === "candidate hard link" ? "edited" : null,
                );
              },
              { native: false },
            );
            assert.equal(faulted, scenario.error !== undefined);
            assert.equal(nodeFs.existsSync(source), scenario.source);
            assert.equal(nodeFs.existsSync(target), scenario.target);
            assert.equal(nodeFs.existsSync(candidate), scenario.candidate);
            assert.equal(
              scenario.candidate ? await readFile(candidate, "utf8") : undefined,
              scenario.candidate ? "edited" : undefined,
            );
            const payloadPath = scenario.target ? target : source;
            assert.equal(
              await readFile(payloadPath, "utf8"),
              scenario.target ? "edited" : "original",
            );
            assert.equal((await stat(payloadPath)).mode & 0o777, 0o600);
            assert.equal((await readFile(aclLog, "utf8")).split("\n").includes(stagedPath), false);
          });
        });
      });
    }
  },
);
