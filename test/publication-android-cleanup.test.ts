import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  link,
  lstat,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { writeFiles } from "../src/apply-edits.ts";
import { captureSnapshot, publishNewFile, publishReplacement } from "../src/file-system.ts";
import { withRacingFileSystem, withRacingEditing } from "./racing.ts";
import { filePath, singleDetails, assertFailure, inTemporaryDirectory } from "./editing-support.ts";
import { existingText, openFakeAndroidEnvironment } from "./publication-support.ts";

async function withFakeAndroidEnvironment(run: (bin: string) => Promise<void>): Promise<void> {
  const env = await openFakeAndroidEnvironment();
  try {
    await run(env.bin);
  } finally {
    await env.close();
  }
}

nodeTest(
  "Android nested rollback does not adopt changed metadata on either side of the move",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const side of ["target", "restored staging"]) {
      await t.test(side, async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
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
  "Android nested create does not adopt modified staging directories after moving a file",
  { skip: process.platform === "win32" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const root = await realpath(directory);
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
                async afterFilePublish() {
                  changedMode = ((await stat(stagedParent)).mode & 0o777) ^ 0o020;
                  await chmod(stagedParent, changedMode);
                },
              }),
              {
                message: /Staged create directory changed during publication/,
                modifiedFiles: [],
                uncertainFiles: [target],
              },
            );
          },
          { native: false },
        );
      });
      assert.equal(await readFile(target, "utf8"), "payload");
      assert.equal((await stat(stagedParent)).mode & 0o777, changedMode);
    });
  },
);

nodeTest(
  "Android create reports uncertain when post-move observation fails",
  { skip: process.platform === "win32" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const root = await realpath(directory);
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
            assert.deepEqual(
              result.details.files.map(({ path, status, editsApplied }) => ({
                path,
                status,
                editsApplied,
              })),
              [{ path: target, status: "uncertain", editsApplied: 0 }],
            );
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
    ]) {
      await t.test(scenario.name, async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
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

nodeTest(
  "Android nested move rollback preserves an externally replaced destination",
  { skip: process.platform === "win32" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const root = await realpath(directory);
      const source = join(root, "source.txt");
      const target = join(root, "missing", "sub", "target.txt");
      await writeFile(source, "source\n");
      await withFakeAndroidEnvironment(async (bin) => {
        const log = join(bin, "log");
        let publishRoot = "";
        let armed = false;
        let rootChecks = 0;
        let targetChecks = 0;
        await withRacingFileSystem(
          (mock) => {
            const originalLstat = nodeFs.promises.lstat;
            mock.method(
              nodeFs.promises,
              "lstat",
              async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                const stats = await originalLstat(...args);
                const path = filePath(args[0]);
                if (!armed) {
                  return stats;
                }
                if (path === publishRoot) {
                  rootChecks += 1;
                  if (rootChecks === 4) {
                    return new Proxy(stats, {
                      get(value, property, receiver) {
                        if (property === "ino") {
                          return typeof value.ino === "bigint" ? value.ino + 1n : value.ino + 1;
                        }
                        const entry: unknown = Reflect.get(value, property, receiver);
                        return entry;
                      },
                    });
                  }
                }
                if (path === target) {
                  targetChecks += 1;
                  if (targetChecks === 3) {
                    armed = false;
                    return new Proxy(stats, {
                      get(value, property, receiver) {
                        if (property === "ino") {
                          return typeof value.ino === "bigint" ? value.ino + 1n : value.ino + 1;
                        }
                        const entry: unknown = Reflect.get(value, property, receiver);
                        return entry;
                      },
                    });
                  }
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
                  armed = true;
                },
              }),
              (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.match(error.message, /Move destination changed before rollback/);
                return true;
              },
            );
          },
          { native: false },
        );

        assert.equal(rootChecks, 4);
        assert.equal(targetChecks, 3);
        assert.equal((await readFile(log, "utf8")).trim(), "--no-clobber");
        assert.equal(await readFile(target, "utf8"), "source\n");
        await assert.rejects(lstat(source), /ENOENT/);
      });
    });
  },
);

nodeTest("nested create reports staging disappearance during cleanup quarantine", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalRename = nodeFs.promises.rename;
    const originalRm = nodeFs.promises.rm;
    let retainedContainer = "";
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            const [source, target] = args;
            if (basename(filePath(source)) === "publish" && basename(filePath(target)) === "q") {
              retainedContainer = dirname(filePath(source));
              await originalRm(source, { recursive: true });
            }
            return originalRename(source, target);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/child.txt", content: "created\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /private staging cleanup was incomplete: Staged create cleanup changed during quarantine/,
        );
      },
    );

    assert.equal(await readFile(join(directory, "missing/child.txt"), "utf8"), "created\n");
    assert(retainedContainer.length > 0);
    assert.deepEqual(await readdir(retainedContainer), ["q"]);
    await rm(retainedContainer, { recursive: true });
  });
});

nodeTest("non-empty staged container fails cleanup at its original path", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalRename = nodeFs.promises.rename;
    const originalRmdir = nodeFs.promises.rmdir;
    let container = "";
    const inject = async (path: string) => {
      if (container.length > 0) {
        return;
      }
      container = path;
      await writeFile(join(path, "concurrent"), "keep\n");
    };
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            const [source, target] = args;
            if (
              basename(filePath(source)).endsWith(".tmpdir") &&
              basename(filePath(target)).endsWith(".tmpdir")
            ) {
              await inject(filePath(source));
            }
            return originalRename(source, target);
          },
        );
        mock.method(
          nodeFs.promises,
          "rmdir",
          async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
            const [path] = args;
            if (
              !basename(dirname(filePath(path))).endsWith(".tmpdir") &&
              basename(filePath(path)).endsWith(".tmpdir")
            ) {
              await inject(filePath(path));
            }
            return originalRmdir(...args);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/file", content: "ok\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(warnings.join("\n"), /container remains at.*(?:ENOTEMPTY|not empty)/is);
      },
    );
    assert(container.length > 0);
    assert.equal(await readFile(join(container, "concurrent"), "utf8"), "keep\n");
    assert.equal(await readFile(join(directory, "missing", "file"), "utf8"), "ok\n");
  });
});

nodeTest("staging quarantine ENOENT reports an uncertain location", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalRename = nodeFs.promises.rename;
    const escaped = join(directory, "escaped-staging");
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            const [source, target] = args;
            if (basename(filePath(source)) === "publish" && basename(filePath(target)) === "q") {
              await originalRename(source, escaped);
            }
            return originalRename(source, target);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /location is uncertain.*published target may remain linked to private staging/,
        );
        assert.doesNotMatch(warnings.join("\n"), /private state was preserved at/);
      },
    );

    assert.equal((await stat(join(escaped, "file"))).isFile(), true);
    assert.equal(
      (await stat(join(directory, "missing/file"))).nlink,
      process.platform === "android" ? 1 : 2,
    );
  });
});

nodeTest(
  "owner-rejected initial private directories never enter cleanup state",
  { skip: typeof process.geteuid !== "function" },
  async (t) => {
    async function verifyRejectedOwner(
      flow: "nested" | "replacement" | "direct-create" | "entry-delete" | "content-move",
    ): Promise<void> {
      await inTemporaryDirectory(async (directory) => {
        const originalMkdir = nodeFs.promises.mkdir;
        const originalLstat = nodeFs.promises.lstat;
        const patchFlow = flow === "entry-delete" || flow === "content-move";
        const usesSource = flow === "replacement" || patchFlow;
        let privateDirectory = "";
        let spoofed = false;
        let publishing = false;
        if (usesSource) {
          await writeFile(join(directory, "f.txt"), "old\n");
        }
        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "mkdir",
              async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
                const [path] = args;
                const mkdirResult = await originalMkdir(...args);
                const name = basename(filePath(path));
                if (
                  privateDirectory.length === 0 &&
                  (!patchFlow || publishing) &&
                  name.startsWith(".pi-apply-edits-") &&
                  name.endsWith(".tmpdir")
                ) {
                  privateDirectory = filePath(path);
                }
                return mkdirResult;
              },
            );
            mock.method(
              nodeFs.promises,
              "lstat",
              async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                const [path] = args;
                const stats = await originalLstat(...args);
                if (
                  !spoofed &&
                  privateDirectory.length > 0 &&
                  filePath(path) === privateDirectory
                ) {
                  spoofed = true;
                  return new Proxy(stats, {
                    get(target, property, receiver) {
                      if (property === "uid") {
                        return typeof target.uid === "bigint" ? target.uid + 1n : target.uid + 1;
                      }
                      const value: unknown = Reflect.get(target, property, receiver);
                      return value;
                    },
                  });
                }
                return stats;
              },
            );
          },
          async (module) => {
            const pathByFlow = {
              nested: "missing/file",
              replacement: "f.txt",
              "direct-create": "new.txt",
              "entry-delete": "f.txt",
              "content-move": "f.txt",
            };
            const path = pathByFlow[flow];
            const patchBody =
              flow === "entry-delete"
                ? "*** Delete File: f.txt\n"
                : "*** Update File: f.txt\n*** Move to: moved.txt\n-old\n+new\n";
            const result = patchFlow
              ? await module.applyPatchToFiles(
                  `*** Begin Patch\n${patchBody}*** End Patch\n`,
                  directory,
                  false,
                  undefined,
                  (summary) => {
                    // Move planning has its own private probes; reject only publication staging.
                    if (summary.startsWith("Publishing ")) {
                      publishing = true;
                    }
                  },
                )
              : await module.writeFiles(
                  {
                    files: [
                      {
                        path,
                        content: "new\n",
                        mode: flow === "replacement" ? "replace" : "create",
                      },
                    ],
                  },
                  directory,
                );
            assert.match(result.details.error ?? "", /owner changed.*left untouched/, flow);
            assert.deepEqual(result.details.modifiedFiles, [], flow);
            assert.deepEqual(
              result.details.files.map((file) => file.status),
              ["failed"],
              flow,
            );
          },
        );

        assert(spoofed, flow);
        assert.equal((await lstat(privateDirectory)).isDirectory(), true, flow);
        const sourceContents = await Promise.all(
          usesSource ? [readFile(join(directory, "f.txt"), "utf8")] : [],
        );
        assert.deepEqual(sourceContents, usesSource ? ["old\n"] : [], flow);
        const expectedEntries = usesSource
          ? [basename(privateDirectory), "f.txt"]
          : [basename(privateDirectory)];
        assert.deepEqual((await readdir(directory)).sort(), expectedEntries.sort(), flow);
      });
    }
    for (const flow of [
      "nested",
      "replacement",
      "direct-create",
      "entry-delete",
      "content-move",
    ] as const) {
      await t.test(flow, async () => {
        await verifyRejectedOwner(flow);
      });
    }
  },
);

nodeTest("nested create warns when staging disappears before quarantine precheck", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalLstat = nodeFs.promises.lstat;
    const originalRename = nodeFs.promises.rename;
    const escaped = join(directory, "escaped-staging");
    let stagingChecks = 0;
    let moved = false;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            const [path] = args;
            if (basename(filePath(path)) === "publish" && ++stagingChecks === 6) {
              await originalRename(path, escaped);
              moved = true;
            }
            return originalLstat(...args);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /private staging cleanup was incomplete.*location is uncertain.*may remain linked/s,
        );
      },
    );

    assert(moved);
    const expectedLinks = process.platform === "android" ? 1 : 2;
    assert.equal((await stat(join(directory, "missing/file"))).nlink, expectedLinks);
    assert.equal((await stat(join(escaped, "file"))).nlink, expectedLinks);
  });
});

nodeTest(
  "owner-rejected entries inside the container block container cleanup entirely",
  { skip: typeof process.geteuid !== "function" },
  async () => {
    async function verifyRejectedEntry(rejectedName: string): Promise<void> {
      await inTemporaryDirectory(async (directory) => {
        const originalLstat = nodeFs.promises.lstat;
        let rejectedPath = "";
        let rejectedIdentity: { dev: bigint; ino: bigint } | undefined;
        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "lstat",
              async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                const [path] = args;
                const stats = await originalLstat(...args);
                if (rejectedPath.length === 0 && basename(filePath(path)) === rejectedName) {
                  rejectedPath = filePath(path);
                  if (typeof stats.dev !== "bigint" || typeof stats.ino !== "bigint") {
                    throw new Error(
                      "Owner-rejection fixture requires bigint filesystem identities",
                    );
                  }
                  rejectedIdentity = { dev: stats.dev, ino: stats.ino };
                  return new Proxy(stats, {
                    get(target, property, receiver) {
                      if (property === "uid") {
                        return typeof target.uid === "bigint" ? target.uid + 1n : target.uid + 1;
                      }
                      const value: unknown = Reflect.get(target, property, receiver);
                      return value;
                    },
                  });
                }
                return stats;
              },
            );
          },
          async (module) => {
            await assertFailure(
              module.writeFiles(
                { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
                directory,
              ),
              /owner changed.*left untouched.*container was left untouched/s,
              rejectedName,
            );
          },
        );

        const current = await lstat(rejectedPath, { bigint: true });
        assert(rejectedIdentity);
        assert.equal(current.dev, rejectedIdentity.dev, rejectedName);
        assert.equal(current.ino, rejectedIdentity.ino, rejectedName);
      });
    }
    for (const rejectedName of ["q", "publish"]) {
      await verifyRejectedEntry(rejectedName);
    }
  },
);

nodeTest(
  "unplanned create leaves a rejected temporary directory in place without moving parents",
  { skip: typeof process.geteuid !== "function" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLstat = nodeFs.promises.lstat;
      let rejectedPath = "";
      let rejectedIdentity: { dev: bigint; ino: bigint } | undefined;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              const stats = await originalLstat(...args);
              const name = basename(filePath(path));
              if (
                rejectedPath.length === 0 &&
                name.startsWith(".pi-apply-edits-") &&
                name.endsWith(".tmpdir")
              ) {
                rejectedPath = filePath(path);
                if (typeof stats.dev !== "bigint" || typeof stats.ino !== "bigint") {
                  throw new Error("Owner-rejection fixture requires bigint filesystem identities");
                }
                rejectedIdentity = { dev: stats.dev, ino: stats.ino };
                return new Proxy(stats, {
                  get(target, property, receiver) {
                    if (property === "uid") {
                      return typeof target.uid === "bigint" ? target.uid + 1n : target.uid + 1;
                    }
                    const value: unknown = Reflect.get(target, property, receiver);
                    return value;
                  },
                });
              }
              return stats;
            },
          );
        },
        async (module) => {
          await assert.rejects(
            module.publishNewFile(join(directory, "new-parent", "file"), Buffer.from("x\n")),
            /owner changed.*left untouched/,
          );
        },
      );

      const current = await lstat(rejectedPath, { bigint: true });
      assert(rejectedIdentity);
      assert.equal(current.dev, rejectedIdentity.dev);
      assert.equal(current.ino, rejectedIdentity.ino);
    });
  },
);

nodeTest(
  "partial publication reports a moved staging tree as uncertain",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-staging");
      let movedStaging = "";
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              await originalLink(source, target);
              if (movedStaging.length === 0 && filePath(source).includes(".tmpdir/publish/")) {
                movedStaging = dirname(filePath(source));
                await originalRename(movedStaging, escaped);
              }
              return;
            },
          );
        },
        async (module) => {
          await assertFailure(
            module.writeFiles(
              { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
              directory,
            ),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /location is uncertain.*may remain linked/s);
              assert.doesNotMatch(error.message, /private staging remains at/);
              return true;
            },
          );
        },
      );

      assert(movedStaging.length > 0);
      assert.equal((await stat(join(escaped, "file"))).nlink, 2);
    });
  },
);

nodeTest("staged container disappearance before cleanup returns a warning", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalLstat = nodeFs.promises.lstat;
    const originalRename = nodeFs.promises.rename;
    const escaped = join(directory, "escaped-container");
    const checks = new Map<string, number>();
    let moved = false;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            const [path] = args;
            const name = basename(filePath(path));
            if (name.startsWith(".pi-apply-edits-") && name.endsWith(".tmpdir")) {
              const count = (checks.get(filePath(path)) ?? 0) + 1;
              checks.set(filePath(path), count);
              if (!moved && count === 3) {
                await originalRename(path, escaped);
                moved = true;
              }
            }
            return originalLstat(...args);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/file", content: "ok\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /container disappeared before cleanup.*location is uncertain.*may remain outside.*may not be empty/s,
        );
      },
    );
    assert(moved);
    assert.equal((await stat(escaped)).isDirectory(), true);
  });
});

nodeTest(
  "partial publication does not claim absence when staging cannot be inspected",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalLstat = nodeFs.promises.lstat;
      let linkCalls = 0;
      let publicationFailed = false;
      let staging = "";
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              linkCalls += 1;
              staging ||= dirname(filePath(source));
              if (linkCalls === 2) {
                publicationFailed = true;
                throw Object.assign(new Error("injected publication failure"), { code: "EIO" });
              }
              return originalLink(source, target);
            },
          );
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              if (publicationFailed && basename(filePath(path)) === "publish") {
                throw Object.assign(new Error("injected staging inspection failure"), {
                  code: "EACCES",
                });
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          await assertFailure(
            module.writeFiles(
              {
                files: [
                  { path: "missing/a", content: "a\n", mode: "create" },
                  { path: "missing/b", content: "b\n", mode: "create" },
                ],
              },
              directory,
            ),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /could not be verified at.*may remain linked/s);
              assert.doesNotMatch(error.message, /no longer at its recorded path/);
              return true;
            },
          );
        },
      );
      assert((await lstat(staging)).isDirectory());
    });
  },
);

nodeTest("staged container disappearance during rmdir returns a warning", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalRename = nodeFs.promises.rename;
    const originalRmdir = nodeFs.promises.rmdir;
    const escaped = join(directory, "escaped-container");
    let moved = false;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "rmdir",
          async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
            const [path] = args;
            if (
              !moved &&
              !basename(dirname(filePath(path))).endsWith(".tmpdir") &&
              basename(filePath(path)).endsWith(".tmpdir")
            ) {
              await originalRename(path, escaped);
              moved = true;
            }
            return originalRmdir(...args);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/file", content: "ok\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /container disappeared during cleanup.*location is uncertain.*may remain outside.*may not be empty/s,
        );
      },
    );
    assert(moved);
    assert.equal((await stat(escaped)).isDirectory(), true);
  });
});

nodeTest(
  "direct create warns when its temporary link escapes after quarantine",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-temporary-link");
      let moved = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              await originalRename(source, target);
              if (
                !moved &&
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "entry"
              ) {
                moved = true;
                await originalRename(target, escaped);
              }
              return;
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
            /temporary link is no longer at.*may remain hard-linked/s,
          );
        },
      );
      assert(moved);
      assert.equal((await stat(join(directory, "file"))).ino, (await stat(escaped)).ino);
    });
  },
);

nodeTest(
  "staged create cleanup reports an escape after its quarantine rename",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-staging");
      let moved = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              await originalRename(source, target);
              if (
                !moved &&
                basename(filePath(source)) === "publish" &&
                basename(filePath(target)) === "q"
              ) {
                moved = true;
                await originalRename(target, escaped);
              }
              return;
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
            directory,
          );
          const warnings = singleDetails(result.details).warnings;
          assert.match(
            warnings.join("\n"),
            /changed during quarantine.*location is uncertain.*may remain linked/s,
          );
        },
      );
      assert(moved);
      assert.equal(
        (await stat(join(directory, "missing", "file"))).ino,
        (await stat(join(escaped, "file"))).ino,
      );
    });
  },
);

nodeTest(
  "staging cleanup preserves a directory changed after the first tree inspection",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const change of ["mode before rename", "mtime before rename", "mode after rename"]) {
      await t.test(change, async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const target = join(root, "missing", "file");
          const originalLstat = nodeFs.promises.lstat;
          const originalRename = nodeFs.promises.rename;
          let container = "";
          let staging = "";
          let quarantine = "";
          let changedMode = 0;
          let changed = false;
          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "lstat",
                async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                  if (
                    !changed &&
                    filePath(args[0]) === container &&
                    change !== "mode after rename"
                  ) {
                    changed = true;
                    if (change === "mode before rename") {
                      changedMode = ((await stat(staging)).mode & 0o777) ^ 0o020;
                      await chmod(staging, changedMode);
                    } else {
                      await utimes(staging, 0, 0);
                    }
                  }
                  return originalLstat(...args);
                },
              );
              mock.method(
                nodeFs.promises,
                "rename",
                async (...args: Readonly<Parameters<typeof originalRename>>) => {
                  await originalRename(...args);
                  if (
                    change === "mode after rename" &&
                    filePath(args[0]) === staging &&
                    filePath(args[1]) === quarantine
                  ) {
                    changed = true;
                    changedMode = ((await stat(quarantine)).mode & 0o777) ^ 0o020;
                    await chmod(quarantine, changedMode);
                  }
                },
              );
            },
            async (module) => {
              const plan = await module.planNewFile(target);
              const prepared = await module.preparePlannedNestedFiles([
                { plan, bytes: Buffer.from("payload") },
              ]);
              container = prepared.container;
              staging = prepared.staging;
              quarantine = prepared.quarantine;
              const warnings = await module.publishPreparedNestedFiles(prepared);
              assert.match(
                warnings.join("\n"),
                /Staged create directory changed after validation and was preserved/,
              );
            },
          );
          assert.equal(changed, true);
          assert.equal(await readFile(target, "utf8"), "payload");
          const stats = await stat(quarantine);
          assert.equal(
            change === "mtime before rename" ? stats.mtimeMs : stats.mode & 0o777,
            change === "mtime before rename" ? 0 : changedMode,
          );
          await assert.rejects(lstat(staging), /ENOENT/);
        });
      });
    }
  },
);

nodeTest(
  "non-empty temporary directory fails cleanup in place instead of being moved",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const originalRmdir = nodeFs.promises.rmdir;
      let injectedDirectory = "";
      const inject = async (path: string) => {
        if (injectedDirectory.length > 0) {
          return;
        }
        injectedDirectory = path;
        await writeFile(join(path, "concurrent"), "keep\n");
      };
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                !basename(dirname(filePath(source))).endsWith(".tmpdir") &&
                basename(filePath(source)).endsWith(".tmpdir") &&
                basename(filePath(target)) === "entry"
              ) {
                await inject(filePath(source));
              }
              return originalRename(source, target);
            },
          );
          mock.method(
            nodeFs.promises,
            "rmdir",
            async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
              const [path] = args;
              if (
                !basename(dirname(filePath(path))).endsWith(".tmpdir") &&
                basename(filePath(path)).endsWith(".tmpdir")
              ) {
                await inject(filePath(path));
              }
              return originalRmdir(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "ok\n", mode: "create" }] },
            directory,
          );
          const warnings = singleDetails(result.details).warnings;
          assert.match(
            warnings.join("\n"),
            /temporary directory remains.*(?:ENOTEMPTY|not empty)/is,
          );
        },
      );
      assert(injectedDirectory.length > 0);
      assert.equal(await readFile(join(injectedDirectory, "concurrent"), "utf8"), "keep\n");
      assert.equal(await readFile(join(directory, "file"), "utf8"), "ok\n");
    });
  },
);

nodeTest(
  "exclusive-create fallback attempts private directory cleanup only once",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalRmdir = nodeFs.promises.rmdir;
      let privateDirectory = "";
      let attempts = 0;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const source = filePath(args[0]);
              if (basename(source) === "create") {
                privateDirectory = dirname(source);
                throw Object.assign(new Error("forced link failure"), { code: "EACCES" });
              }
              return originalLink(...args);
            },
          );
          mock.method(
            nodeFs.promises,
            "rmdir",
            async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
              if (filePath(args[0]) === privateDirectory) {
                attempts++;
                throw Object.assign(new Error("forced directory cleanup failure"), {
                  code: "EACCES",
                });
              }
              return originalRmdir(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "ok\n", mode: "create" }] },
            directory,
          );
          assert.equal(result.details.error, undefined, result.summary);
          const file = singleDetails(result.details);
          assert.equal(result.details.files[0]?.status, "applied");
          assert.equal(attempts, 1);
          assert.equal(
            file.warnings.filter((warning) => warning.includes("forced directory cleanup failure"))
              .length,
            1,
          );
          assert.doesNotMatch(result.summary, /The file was created|hard-linked/);
          assert.deepEqual(await readdir(privateDirectory), []);
          assert.equal(await readFile(join(directory, "file"), "utf8"), "ok\n");
        },
      );
    });
  },
);

async function runUnverifiableTemporaryFileCreate(
  linkCode: "EIO" | "EACCES",
  verify: (
    directory: string,
    operation: ReturnType<typeof writeFiles>,
    result: Awaited<ReturnType<typeof writeFiles>>,
  ) => Promise<void>,
): Promise<void> {
  await inTemporaryDirectory(async (directory) => {
    const originalLink = nodeFs.promises.link;
    const originalLstat = nodeFs.promises.lstat;
    let failed = false;
    await withRacingFileSystem(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "link",
          async (...args: Readonly<Parameters<typeof originalLink>>) => {
            const [source] = args;
            if (basename(filePath(source)) === "create") {
              failed = true;
              throw Object.assign(new Error("forced link failure"), { code: linkCode });
            }
            return originalLink(...args);
          },
        );
        mock.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            const [path] = args;
            if (failed && basename(filePath(path)) === "create") {
              throw Object.assign(new Error("forced verification failure"), { code: "EACCES" });
            }
            return originalLstat(...args);
          },
        );
      },
      async () => {
        const operation = writeFiles(
          { files: [{ path: "file", content: "secret\n", mode: "create" }] },
          directory,
        );
        const result = await operation;
        assert.doesNotMatch(result.summary, /The file was created|hard-linked/);
        await verify(directory, operation, result);
      },
    );
    assert(failed);
  });
}

nodeTest(
  "create failure discloses an unverifiable temporary file",
  { skip: process.platform === "android" },
  async () => {
    await runUnverifiableTemporaryFileCreate("EIO", async (directory, operation) => {
      await assertFailure(
        operation,
        /the temporary create file's cleanup failed and its final state is unknown; it may remain at .* or elsewhere, or only leftover temporary directories may remain/s,
      );
      await assert.rejects(lstat(join(directory, "file")), /ENOENT/);
    });
  },
);

nodeTest(
  "exclusive-create fallback success discloses an unverifiable temporary file",
  { skip: process.platform === "android" },
  async () => {
    await runUnverifiableTemporaryFileCreate("EACCES", async (directory, _operation, result) => {
      assert.equal(await readFile(join(directory, "file"), "utf8"), "secret\n");
      assert.match(result.summary, /used exclusive write publication/);
      assert.match(
        result.summary,
        /temporary link's cleanup failed and its final state is unknown/,
      );
    });
  },
);

nodeTest("create failure discloses an escaped temporary file", async () => {
  await inTemporaryDirectory(async (directory) => {
    const escaped = join(directory, "escaped-temporary");

    await assert.rejects(
      publishNewFile(join(directory, "file"), Buffer.from("secret\n"), undefined, undefined, {
        beforeFilePublish: async ({ temporary }) => {
          await rename(temporary, escaped);
        },
      }),
      /temporary create file is no longer at.*content may remain elsewhere/s,
    );
    assert.equal(await readFile(escaped, "utf8"), "secret\n");
    await assert.rejects(lstat(join(directory, "file")), /ENOENT/);
  });
});

nodeTest(
  "replacement failure discloses an escaped recovery link",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "file");
      const escaped = join(directory, "escaped-recovery");
      await writeFile(target, "old\n");

      const snapshot = await captureSnapshot(target);
      assert(snapshot);
      const controller = new AbortController();
      await assert.rejects(
        publishReplacement(snapshot, Buffer.from("new\n"), controller.signal, {
          beforeRename: async () => {
            const recoveryName = (await readdir(directory)).find((name) => name.endsWith(".tmp"));
            assert(recoveryName !== undefined && recoveryName.length > 0);
            await rename(join(directory, recoveryName), escaped);
            controller.abort();
          },
        }),
        /recovery link is no longer at.*target may remain hard-linked/s,
      );
      assert.equal(await readFile(target, "utf8"), "old\n");
      assert.equal((await stat(target)).nlink, 2);
      assert.equal((await stat(target)).ino, (await stat(escaped)).ino);
    });
  },
);

nodeTest(
  "staging reports a quarantine slot that escapes before preparation can finish",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const root = await realpath(directory);
      const originalMkdir = nodeFs.promises.mkdir;
      const escaped = join(root, "escaped-slot");
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Parameters<typeof originalMkdir>) => {
              const path = filePath(args[0]);
              if (basename(path) === "publish" && path.startsWith(root)) {
                await rename(join(dirname(path), "q"), escaped);
                throw new Error("staging mkdir refused");
              }
              return originalMkdir(...args);
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(join(root, "new", "file"));
          await assert.rejects(
            module.preparePlannedNestedFiles([{ plan, bytes: Buffer.from("payload") }]),
            /staging mkdir refused.*Cleanup was incomplete.*quarantine slot.*location is uncertain/is,
          );
          assert.deepEqual(await readdir(escaped), []);
          await assert.rejects(lstat(plan.targetPath), /ENOENT/);
        },
      );
    });
  },
);
