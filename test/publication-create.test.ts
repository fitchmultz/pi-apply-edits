import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { writeFiles } from "../src/apply-edits.ts";
import { planNewFile, publishNewFile } from "../src/file-system.ts";
import {
  assertFailure,
  filePath,
  inCanonicalTemporaryDirectory,
  inTemporaryDirectory,
  singleDetails,
} from "./editing-support.ts";
import { existingText, fileOutcomes, refuseLinkTo } from "./publication-support.ts";
import { withRacingEditing, withRacingFileSystem } from "./racing.ts";

nodeTest("planned create stays bound to its canonical parent if an alias changes", async () => {
  await inTemporaryDirectory(async (directory) => {
    const dir1 = join(directory, "dir1");
    const dir2 = join(directory, "dir2");
    const alias = join(directory, "alias");
    await mkdir(dir1);
    await mkdir(dir2);
    await symlink(dir1, alias);

    const inputPath = join(alias, "child.txt");
    const plan = await planNewFile(inputPath);
    await unlink(alias);
    await symlink(dir2, alias);
    await publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan);

    assert.equal(await readFile(join(dir1, "child.txt"), "utf8"), "created\n");
    await assert.rejects(() => readFile(join(dir2, "child.txt"), "utf8"), /ENOENT/);
  });
});

nodeTest(
  "direct create guards abort, temporary file tampering, escape, and parent swap",
  async (t) => {
    await t.test("abort from final publish hook", async () => {
      await inTemporaryDirectory(async (directory) => {
        const target = join(directory, "target.txt");
        const plan = await planNewFile(target);
        const controller = new AbortController();

        await assert.rejects(
          publishNewFile(target, Buffer.from("created\n"), controller.signal, plan, {
            beforeFilePublish: () => controller.abort(),
          }),
          /Operation aborted before file content was committed/,
        );
        await assert.rejects(readFile(target), /ENOENT/);
      });
    });

    await t.test("swapped-in temporary file left untouched during cleanup", async () => {
      await inTemporaryDirectory(async (directory) => {
        const target = join(directory, "target.txt");
        const victim = join(directory, "victim.txt");
        const plan = await planNewFile(target);
        await writeFile(victim, "KEEP\n");
        let temporary = "";
        let saved = "";

        await assert.rejects(
          publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
            beforeFilePublish: async (paths) => {
              temporary = paths.temporary;
              assert.equal((await stat(dirname(temporary))).mode & 0o077, 0);
              saved = `${temporary}.saved`;
              await rename(temporary, saved);
              await rename(victim, temporary);
            },
          }),
          /Temporary create file changed before commit.*Cleanup was incomplete.*changed identity/s,
        );

        await assert.rejects(readFile(target), /ENOENT/);
        assert.equal(await readFile(temporary, "utf8"), "KEEP\n");
        assert.equal(await readFile(saved, "utf8"), "created\n");
      });
    });

    await t.test("escaped temporary file disclosed on failure", async () => {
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

    await t.test("replaced parent rejected immediately before publication", async () => {
      await inTemporaryDirectory(async (directory) => {
        const parent = join(directory, "parent");
        const moved = join(directory, "moved");
        const target = join(parent, "target.txt");
        await mkdir(parent);
        const plan = await planNewFile(target);

        await assert.rejects(
          publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
            beforeFilePublish: async ({ temporary }) => {
              const temporaryDirectoryName = basename(dirname(temporary));
              await rename(parent, moved);
              await mkdir(parent);
              await mkdir(dirname(temporary), { mode: 0o700 });
              await rename(join(moved, temporaryDirectoryName, basename(temporary)), temporary);
            },
          }),
          /(?:Create parent changed after planning|Temporary create file changed before commit)/,
        );

        await assert.rejects(readFile(target), /ENOENT/);
        await assert.rejects(readFile(join(moved, "target.txt")), /ENOENT/);
      });
    });
  },
);

nodeTest("concurrent single creates through symlink-parent aliases serialize", async () => {
  await inTemporaryDirectory(async (directory) => {
    const real = join(directory, "real");
    const alias = join(directory, "alias");
    await mkdir(real);
    await symlink(real, alias);

    const results = await Promise.all([
      writeFiles(
        { files: [{ path: join(real, "child.txt"), content: "first\n", mode: "create" }] },
        directory,
      ),
      writeFiles(
        { files: [{ path: join(alias, "child.txt"), content: "second\n", mode: "replace" }] },
        directory,
      ),
    ]);
    assert.equal(results.length, 2);
    assert.equal(await readFile(join(real, "child.txt"), "utf8"), "second\n");
  });
});

nodeTest(
  "create rejects a target entry swapped for a symbolic link after publication",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const input = join(directory, "target.txt");
      const saved = join(directory, "saved.txt");
      const originalLstat = nodeFs.promises.lstat;
      let target = "";
      let armed = false;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              if (armed && filePath(args[0]) === target) {
                armed = false;
                await rename(target, saved);
                await symlink(saved, target);
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          target = plan.targetPath;
          await assert.rejects(
            () =>
              module.publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
                beforeFilePublish() {
                  armed = true;
                },
              }),
            /changed during publication/,
          );
        },
      );

      assert.equal((await lstat(input)).isSymbolicLink(), true);
      assert.equal(await readFile(saved, "utf8"), "created\n");
    });
  },
);

nodeTest(
  "post-link parent move or target removal reports uncertain commit without false claims",
  { skip: process.platform === "android" },
  async (t) => {
    for (const race of ["parent moved", "target unlinked"] as const) {
      await t.test(race, async () => {
        await inTemporaryDirectory(async (directory) => {
          const parent = join(directory, "parent");
          await mkdir(parent);
          const input = join(parent, "target.txt");
          const moved = join(directory, "moved");
          const originalLink = nodeFs.promises.link;
          let target = "";
          let armed = false;

          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "link",
                async (...args: Readonly<Parameters<typeof originalLink>>) => {
                  await originalLink(...args);
                  if (armed && filePath(args[1]) === target) {
                    armed = false;
                    if (race === "parent moved") {
                      await rename(parent, moved);
                    } else {
                      await unlink(target);
                    }
                  }
                },
              );
            },
            async (module) => {
              const plan = await module.planNewFile(input);
              target = plan.targetPath;
              let caught: unknown;
              try {
                await module.publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
                  beforeFilePublish() {
                    armed = true;
                  },
                });
              } catch (error) {
                caught = error;
              }
              assert(caught instanceof Error, "expected uncertain create failure");
              assert.match(caught.message, /Commit status is uncertain; nothing was rolled back/);
              if (race === "target unlinked") {
                assert.doesNotMatch(caught.message, /two hard links|were retained/);
              }
            },
          );

          if (race === "parent moved") {
            assert.equal(await readFile(join(moved, "target.txt"), "utf8"), "created\n");
            const survivors = (
              await readdir(moved, { recursive: true, withFileTypes: true })
            ).filter((entry) => entry.isFile());
            assert.equal(survivors.length, 2);
            const inodes = new Set(
              await Promise.all(
                survivors.map(async (entry) =>
                  (await stat(join(entry.parentPath, entry.name), { bigint: true })).ino.toString(),
                ),
              ),
            );
            assert.equal(inodes.size, 1);
          }
        });
      });
    }
  },
);

nodeTest(
  "direct create warns when its temporary link escapes before or after quarantine",
  { skip: process.platform === "android" },
  async (t) => {
    for (const timing of ["before quarantine", "after quarantine"] as const) {
      await t.test(timing, async () => {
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
                  const quarantineRename =
                    !moved &&
                    basename(filePath(source)) === "create" &&
                    basename(filePath(target)) === "entry";
                  if (quarantineRename && timing === "before quarantine") {
                    moved = true;
                    await originalRename(source, escaped);
                  }
                  await originalRename(source, target);
                  if (quarantineRename && timing === "after quarantine") {
                    moved = true;
                    await originalRename(target, escaped);
                  }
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
          const targetStats = await stat(join(directory, "file"));
          assert.equal(targetStats.nlink, 2);
          assert.equal(targetStats.ino, (await stat(escaped)).ino);
        });
      });
    }
  },
);

nodeTest(
  "exclusive create keeps unidentified, mutated, or moved targets uncertain",
  { skip: process.platform === "android" },
  async (t) => {
    await t.test(
      "descriptor stat failure leaves visible target uncertain and cleans source",
      async () => {
        await inCanonicalTemporaryDirectory(async (root) => {
          const target = join(root, "file");
          const originalOpen = nodeFs.promises.open;
          let statFailed = false;

          await withRacingEditing(
            (mock) => {
              refuseLinkTo(mock, target);
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                  const handle = await originalOpen(...args);
                  if (filePath(args[0]) === target && args[1] === "wx") {
                    mock.method(handle, "stat", async () => {
                      statFailed = true;
                      throw new Error("first target descriptor stat failed");
                    });
                  }
                  return handle;
                },
              );
            },
            async (module) => {
              const result = await module.writeFiles(
                { files: [{ path: "file", content: "created\n", mode: "create" }] },
                root,
              );
              assert.match(result.details.error ?? "", /first target descriptor stat failed/);
              assert.deepEqual(result.details.modifiedFiles, []);
              assert.deepEqual(fileOutcomes(result.details), [
                { path: target, status: "uncertain", editsApplied: 0 },
              ]);
            },
          );

          assert(statFailed);
          assert.equal((await readFile(target)).length, 0);
          assert.deepEqual(await readdir(root), ["file"]);
        });
      },
    );

    await t.test("target modified after payload write is preserved as uncertain", async () => {
      await inCanonicalTemporaryDirectory(async (root) => {
        const target = join(root, "file");
        const originalOpen = nodeFs.promises.open;
        let mutated = false;

        await withRacingEditing(
          (mock) => {
            refuseLinkTo(mock, target);
            mock.method(
              nodeFs.promises,
              "open",
              async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                const handle = await originalOpen(...args);
                if (args[1] !== "wx" && !mutated && filePath(args[0]) === target) {
                  mutated = true;
                  await writeFile(target, "external\n");
                }
                return handle;
              },
            );
          },
          async (module) => {
            const result = await module.writeFiles(
              { files: [{ path: "file", content: "created\n", mode: "create" }] },
              root,
            );
            assert.match(
              result.details.error ?? "",
              /Created file (?:path changed|changed) during publication/,
            );
            assert.deepEqual(result.details.modifiedFiles, []);
            assert.deepEqual(fileOutcomes(result.details), [
              { path: target, status: "uncertain", editsApplied: 0 },
            ]);
          },
        );

        assert(mutated);
        assert.equal(await readFile(target, "utf8"), "external\n");
        assert.deepEqual(await readdir(root), ["file"]);
      });
    });

    await t.test("parent moved after exclusive open reports uncertain commit", async () => {
      await inTemporaryDirectory(async (directory) => {
        const parent = join(directory, "parent");
        await mkdir(parent);
        const input = join(parent, "target.txt");
        const moved = join(directory, "moved");
        const originalOpen = nodeFs.promises.open;
        const target = join(await realpath(parent), "target.txt");
        let movedAfterOpen = false;

        await withRacingFileSystem(
          (mock) => {
            refuseLinkTo(mock, target);
            mock.method(
              nodeFs.promises,
              "open",
              async (...args: Parameters<typeof originalOpen>) => {
                const handle = await originalOpen(...args);
                if (filePath(args[0]) === target && args[1] === "wx") {
                  await rename(parent, moved);
                  await mkdir(parent);
                  movedAfterOpen = true;
                }
                return handle;
              },
            );
          },
          async (module) => {
            const plan = await module.planNewFile(input);
            await assert.rejects(
              module.publishNewFile(input, Buffer.from("created\n"), undefined, plan),
              /Commit status is uncertain/,
            );
          },
        );

        assert.equal(movedAfterOpen, true);
        assert.equal((await readFile(join(moved, "target.txt"))).length, 0);
      });
    });
  },
);

nodeTest(
  "exclusive create removes an incomplete target only when bytes match the payload",
  { skip: process.platform === "android" },
  async (t) => {
    for (const content of ["cre", "external"] as const) {
      await t.test(content, async () =>
        inCanonicalTemporaryDirectory(async (root) => {
          const target = join(root, "file");
          const originalOpen = nodeFs.promises.open;
          let writeStarted = false;

          await withRacingEditing(
            (mock) => {
              refuseLinkTo(mock, target);
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                  const handle = await originalOpen(...args);
                  if (args[1] === "wx" && filePath(args[0]) === target) {
                    mock.method(handle, "writeFile", async () => {
                      writeStarted = true;
                      await handle.write(content);
                      throw new Error("forced payload write failure");
                    });
                  }
                  return handle;
                },
              );
            },
            async (module) => {
              const result = await module.writeFiles(
                { files: [{ path: "file", content: "created\n", mode: "create" }] },
                root,
              );
              assert.match(result.details.error ?? "", /forced payload write failure/);
              assert.deepEqual(result.details.modifiedFiles, []);
              assert.deepEqual(fileOutcomes(result.details), [
                {
                  path: target,
                  status: content === "cre" ? "failed" : "uncertain",
                  editsApplied: 0,
                },
              ]);
            },
          );

          assert(writeStarted);
          assert.equal(await existingText(target), content === "cre" ? null : content);
          assert.deepEqual(await readdir(root), content === "cre" ? [] : ["file"]);
        }),
      );
    }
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

nodeTest(
  "unverifiable temporary create file is disclosed on failure and fallback success",
  { skip: process.platform === "android" },
  async (t) => {
    for (const linkCode of ["EIO", "EACCES"] as const) {
      await t.test(linkCode === "EIO" ? "create failure" : "fallback success", async () => {
        await inTemporaryDirectory(async (directory) => {
          const originalLink = nodeFs.promises.link;
          const originalLstat = nodeFs.promises.lstat;
          let failed = false;
          await withRacingEditing(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "link",
                async (...args: Readonly<Parameters<typeof originalLink>>) => {
                  if (basename(filePath(args[0])) === "create") {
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
                  if (failed && basename(filePath(args[0])) === "create") {
                    throw Object.assign(new Error("forced verification failure"), {
                      code: "EACCES",
                    });
                  }
                  return originalLstat(...args);
                },
              );
            },
            async (module) => {
              const operation = module.writeFiles(
                { files: [{ path: "file", content: "secret\n", mode: "create" }] },
                directory,
              );
              const result = await operation;
              assert.doesNotMatch(result.summary, /The file was created|hard-linked/);
              if (linkCode === "EIO") {
                await assertFailure(
                  operation,
                  /the temporary create file's cleanup failed and its final state is unknown; it may remain at .* or elsewhere, or only leftover temporary directories may remain/s,
                );
                await assert.rejects(lstat(join(directory, "file")), /ENOENT/);
              } else {
                assert.equal(await readFile(join(directory, "file"), "utf8"), "secret\n");
                assert.match(result.summary, /used exclusive write publication/);
                assert.match(
                  result.summary,
                  /temporary link's cleanup failed and its final state is unknown/,
                );
              }
            },
          );
          assert(failed);
        });
      });
    }
  },
);

nodeTest(
  "uncertain single create keeps traversal directories used by the caller's path",
  { skip: process.platform === "android" },
  async () =>
    inCanonicalTemporaryDirectory(async (root) => {
      const target = join(root, "file");
      const input = `${root}/traverse/../file`;
      const originalOpen = nodeFs.promises.open;
      await withRacingEditing(
        (mock) => {
          refuseLinkTo(mock, target);
          mock.method(nodeFs.promises, "open", async (...args: Parameters<typeof originalOpen>) => {
            const handle = await originalOpen(...args);
            if (filePath(args[0]) === target && args[1] === "wx") {
              mock.method(handle, "sync", () =>
                Promise.reject(new Error("visible file sync refused")),
              );
            }
            return handle;
          });
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: input, content: "published", mode: "create" }] },
            root,
          );
          assert.match(result.details.error ?? "", /visible file sync refused/);
          assert.deepEqual(result.details.modifiedFiles, []);
          assert.deepEqual(
            result.details.files.map(({ status }) => status),
            ["uncertain"],
          );
        },
      );
      assert.equal(await readFile(input, "utf8"), "published");
      assert.deepEqual((await readdir(root)).sort(), ["file", "traverse"]);
    }),
);
