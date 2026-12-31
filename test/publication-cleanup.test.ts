import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { chmod, lstat, readFile, readdir, rename, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  spoofStatField,
  assertFailure,
  filePath,
  inCanonicalTemporaryDirectory,
  inTemporaryDirectory,
  singleDetails,
} from "./editing-support.ts";
import { withRacingEditing, withRacingFileSystem } from "./racing.ts";

nodeTest(
  "nested create reports staging disappearance before, during, and after cleanup quarantine",
  async (t) => {
    for (const timing of ["before quarantine", "during rename", "after rename"] as const) {
      await t.test(
        timing,
        { skip: timing === "after rename" && process.platform === "android" },
        async () => {
          await inCanonicalTemporaryDirectory(async (root) => {
            const escaped = join(root, "escaped-staging");
            const originalLstat = nodeFs.promises.lstat;
            const originalRename = nodeFs.promises.rename;
            let container = "";
            let staging = "";
            let publishing = false;
            let moved = false;

            if (timing === "before quarantine") {
              await withRacingFileSystem(
                (mock) => {
                  mock.method(
                    nodeFs.promises,
                    "lstat",
                    async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                      const stats = await originalLstat(...args);
                      if (publishing && !moved && filePath(args[0]) === container) {
                        moved = true;
                        await originalRename(staging, escaped);
                      }
                      return stats;
                    },
                  );
                },
                async (module) => {
                  const plan = await module.planNewFile(join(root, "missing", "file"));
                  const prepared = await module.preparePlannedNestedFiles([
                    { plan, bytes: Buffer.from("secret\n") },
                  ]);
                  container = prepared.container;
                  staging = prepared.staging;
                  publishing = true;
                  const warnings = await module.publishPreparedNestedFiles(prepared);
                  assert.match(
                    warnings.join("\n"),
                    /private staging cleanup was incomplete.*disappeared before cleanup quarantine.*location is uncertain.*may remain linked/s,
                  );
                },
              );
            } else {
              await withRacingEditing(
                (mock) => {
                  mock.method(
                    nodeFs.promises,
                    "rename",
                    async (...args: Readonly<Parameters<typeof originalRename>>) => {
                      const [source, target] = args;
                      const quarantineRename =
                        !moved &&
                        basename(filePath(source)) === "publish" &&
                        basename(filePath(target)) === "q";
                      if (quarantineRename && timing === "during rename") {
                        container = dirname(filePath(source));
                        moved = true;
                        await originalRename(source, escaped);
                      }
                      await originalRename(source, target);
                      if (quarantineRename && timing === "after rename") {
                        moved = true;
                        await originalRename(target, escaped);
                      }
                    },
                  );
                },
                async (module) => {
                  const result = await module.writeFiles(
                    { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
                    root,
                  );
                  const warnings = singleDetails(result.details).warnings.join("\n");
                  assert.match(
                    warnings,
                    /private staging cleanup was incomplete: Staged create cleanup changed during quarantine.*location is uncertain.*published target may remain linked to private staging/s,
                  );
                  assert.doesNotMatch(warnings, /private state was preserved at/);
                },
              );
            }

            assert.equal(moved, true);
            const expectedLinks = process.platform === "android" ? 1 : 2;
            assert.equal((await stat(join(root, "missing", "file"))).nlink, expectedLinks);
            assert.equal((await stat(join(escaped, "file"))).nlink, expectedLinks);
            if (timing === "during rename") {
              assert.deepEqual(await readdir(container), ["q"]);
            }
          });
        },
      );
    }
  },
);

nodeTest(
  "staging cleanup preserves a directory changed after the first tree inspection",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const change of [
      "mode before rename",
      "mtime before rename",
      "mode after rename",
    ] as const) {
      await t.test(change, async () => {
        await inCanonicalTemporaryDirectory(async (root) => {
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
  "staging reports a quarantine slot that escapes before preparation can finish",
  async () => {
    await inCanonicalTemporaryDirectory(async (root) => {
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

nodeTest("non-empty private directories fail cleanup at their original path", async (t) => {
  for (const scenario of [
    {
      name: "nested container",
      file: "missing/file",
      pattern: /container remains at.*(?:ENOTEMPTY|not empty)/is,
    },
    {
      name: "direct create temporary directory",
      file: "file",
      pattern: /temporary directory remains.*(?:ENOTEMPTY|not empty)/is,
    },
  ] as const) {
    await t.test(scenario.name, async () => {
      await inTemporaryDirectory(async (directory) => {
        const originalRename = nodeFs.promises.rename;
        const originalRmdir = nodeFs.promises.rmdir;
        let injected = "";
        const inject = async (path: string) => {
          if (injected.length > 0) {
            return;
          }
          injected = path;
          await writeFile(join(path, "concurrent"), "keep\n");
        };
        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "rename",
              async (...args: Readonly<Parameters<typeof originalRename>>) => {
                const [source, target] = args;
                const sourceBase = basename(filePath(source));
                const targetBase = basename(filePath(target));
                if (
                  sourceBase.endsWith(".tmpdir") &&
                  ((scenario.name === "nested container" && targetBase.endsWith(".tmpdir")) ||
                    (scenario.name === "direct create temporary directory" &&
                      !basename(dirname(filePath(source))).endsWith(".tmpdir") &&
                      targetBase === "entry"))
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
              { files: [{ path: scenario.file, content: "ok\n", mode: "create" }] },
              directory,
            );
            assert.match(singleDetails(result.details).warnings.join("\n"), scenario.pattern);
          },
        );
        assert(injected.length > 0);
        assert.equal(await readFile(join(injected, "concurrent"), "utf8"), "keep\n");
        assert.equal(await readFile(join(directory, scenario.file), "utf8"), "ok\n");
      });
    });
  }
});

nodeTest("staged container disappearance before or during rmdir returns a warning", async (t) => {
  for (const timing of ["before cleanup", "during cleanup"] as const) {
    await t.test(timing, async () => {
      await inTemporaryDirectory(async (directory) => {
        const originalLstat = nodeFs.promises.lstat;
        const originalRename = nodeFs.promises.rename;
        const originalRmdir = nodeFs.promises.rmdir;
        const escaped = join(directory, "escaped-container");
        let quarantined = false;
        let moved = false;
        await withRacingEditing(
          (mock) => {
            if (timing === "before cleanup") {
              mock.method(
                nodeFs.promises,
                "rename",
                async (...args: Readonly<Parameters<typeof originalRename>>) => {
                  await originalRename(...args);
                  if (
                    basename(filePath(args[0])) === "publish" &&
                    basename(filePath(args[1])) === "q"
                  ) {
                    quarantined = true;
                  }
                },
              );
              mock.method(
                nodeFs.promises,
                "lstat",
                async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                  const path = filePath(args[0]);
                  if (
                    quarantined &&
                    !moved &&
                    basename(path).startsWith(".pi-apply-edits-") &&
                    basename(path).endsWith(".tmpdir")
                  ) {
                    moved = true;
                    await originalRename(path, escaped);
                  }
                  return originalLstat(...args);
                },
              );
            } else {
              mock.method(
                nodeFs.promises,
                "rmdir",
                async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
                  const path = filePath(args[0]);
                  if (
                    !moved &&
                    !basename(dirname(path)).endsWith(".tmpdir") &&
                    basename(path).endsWith(".tmpdir")
                  ) {
                    moved = true;
                    await originalRename(path, escaped);
                  }
                  return originalRmdir(...args);
                },
              );
            }
          },
          async (module) => {
            const result = await module.writeFiles(
              { files: [{ path: "missing/file", content: "ok\n", mode: "create" }] },
              directory,
            );
            assert.match(
              singleDetails(result.details).warnings.join("\n"),
              new RegExp(
                `container disappeared ${timing}.*location is uncertain.*may remain outside.*may not be empty`,
                "s",
              ),
            );
          },
        );
        assert.equal(moved, true);
        assert.equal((await stat(escaped)).isDirectory(), true);
      });
    });
  }
});

nodeTest(
  "partial publication reports an escaped or unverifiable staging tree accurately",
  { skip: process.platform === "android" },
  async (t) => {
    await t.test("moved staging tree reported as uncertain", async () => {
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
    });

    await t.test("unverifiable staging does not claim absence", async () => {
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
                if (publicationFailed && basename(filePath(args[0])) === "publish") {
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
    });
  },
);

nodeTest(
  "owner-rejected private directories and container entries never enter cleanup state",
  { skip: typeof process.geteuid !== "function" },
  async (t) => {
    for (const flow of [
      "nested",
      "replacement",
      "direct-create",
      "entry-delete",
      "content-move",
    ] as const) {
      await t.test(`initial directory: ${flow}`, async () => {
        await inTemporaryDirectory(async (directory) => {
          const originalMkdir = nodeFs.promises.mkdir;
          const originalLstat = nodeFs.promises.lstat;
          const patchFlow = flow === "entry-delete" || flow === "content-move";
          const usesSource = flow === "replacement" || patchFlow;
          let privateDirectory = "";
          let rejectedIdentity: { dev: bigint; ino: bigint } | undefined;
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
                  const mkdirResult = await originalMkdir(...args);
                  const path = filePath(args[0]);
                  const name = basename(path);
                  if (
                    privateDirectory.length === 0 &&
                    (!patchFlow || publishing) &&
                    name.startsWith(".pi-apply-edits-") &&
                    name.endsWith(".tmpdir")
                  ) {
                    privateDirectory = path;
                  }
                  return mkdirResult;
                },
              );
              mock.method(
                nodeFs.promises,
                "lstat",
                async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                  const stats = await originalLstat(...args);
                  if (
                    rejectedIdentity === undefined &&
                    privateDirectory.length > 0 &&
                    filePath(args[0]) === privateDirectory
                  ) {
                    if (typeof stats.dev !== "bigint" || typeof stats.ino !== "bigint") {
                      throw new Error(
                        "Owner-rejection fixture requires bigint filesystem identities",
                      );
                    }
                    rejectedIdentity = { dev: stats.dev, ino: stats.ino };
                    return spoofStatField(stats, "uid");
                  }
                  return stats;
                },
              );
            },
            async (module) => {
              const path = {
                nested: "missing/file",
                replacement: "f.txt",
                "direct-create": "new.txt",
                "entry-delete": "f.txt",
                "content-move": "f.txt",
              }[flow];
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

          assert(rejectedIdentity !== undefined, flow);
          const current = await lstat(privateDirectory, { bigint: true });
          assert.equal(current.isDirectory(), true, flow);
          assert.equal(current.dev, rejectedIdentity.dev, flow);
          assert.equal(current.ino, rejectedIdentity.ino, flow);
          if (usesSource) {
            assert.equal(await readFile(join(directory, "f.txt"), "utf8"), "old\n", flow);
          }
          const expectedEntries = usesSource
            ? [basename(privateDirectory), "f.txt"]
            : [basename(privateDirectory)];
          assert.deepEqual((await readdir(directory)).sort(), expectedEntries.sort(), flow);
        });
      });
    }

    for (const rejectedName of ["q", "publish"] as const) {
      await t.test(`container entry: ${rejectedName}`, async () => {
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
                  const stats = await originalLstat(...args);
                  if (rejectedPath.length === 0 && basename(filePath(args[0])) === rejectedName) {
                    rejectedPath = filePath(args[0]);
                    if (typeof stats.dev !== "bigint" || typeof stats.ino !== "bigint") {
                      throw new Error(
                        "Owner-rejection fixture requires bigint filesystem identities",
                      );
                    }
                    rejectedIdentity = { dev: stats.dev, ino: stats.ino };
                    return spoofStatField(stats, "uid");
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
      });
    }
  },
);
