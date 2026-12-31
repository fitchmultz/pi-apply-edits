import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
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
import { captureSnapshot, publishReplacement } from "../src/file-system.ts";
import {
  assertFailure,
  execFile,
  filePath,
  inTemporaryDirectory,
  singleDetails,
} from "./editing-support.ts";
import { withRacingEditing, withRacingFileSystem } from "./racing.ts";

nodeTest("replacement rejects pre-commit path, symlink, abort, and temporary races", async (t) => {
  await t.test("canonical parent alias swapped before rename", async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalParent = join(directory, "original");
      const otherParent = join(directory, "other");
      const alias = join(directory, "alias");
      await mkdir(originalParent);
      await mkdir(otherParent);
      await writeFile(join(originalParent, "file.txt"), "before\n");
      await writeFile(join(otherParent, "file.txt"), "outside\n");
      await symlink(originalParent, alias);
      const snapshot = await captureSnapshot(join(alias, "file.txt"));
      assert.ok(snapshot);

      await assert.rejects(
        publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
          beforeRename: async ({ temporary }) => {
            assert.equal((await lstat(dirname(temporary))).mode & 0o777, 0o700);
            await unlink(alias);
            await symlink(otherParent, alias);
          },
        }),
        /File path changed before commit/,
      );

      assert.equal(await readFile(join(originalParent, "file.txt"), "utf8"), "before\n");
      assert.equal(await readFile(join(otherParent, "file.txt"), "utf8"), "outside\n");
    });
  });

  await t.test("final target changed into a symbolic link", async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "target.txt");
      const saved = join(directory, "saved.txt");
      await writeFile(target, "before\n");
      const snapshot = await captureSnapshot(target);
      assert.ok(snapshot);

      await assert.rejects(
        publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
          beforeRename: async () => {
            await rename(target, saved);
            await symlink(saved, target);
          },
        }),
        /File path changed before commit/,
      );

      assert.equal((await lstat(target)).isSymbolicLink(), true);
      assert.equal(await readFile(target, "utf8"), "before\n");
      assert.equal(await readFile(saved, "utf8"), "before\n");
    });
  });

  await t.test("abort from final rename hook", async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      await writeFile(path, "before\n");
      const snapshot = await captureSnapshot(path);
      assert.ok(snapshot);
      const controller = new AbortController();

      await assert.rejects(
        publishReplacement(snapshot, Buffer.from("after\n"), controller.signal, {
          beforeRename: () => controller.abort(),
        }),
        /Operation aborted before file content was committed/,
      );
      assert.equal(await readFile(path, "utf8"), "before\n");
    });
  });

  await t.test("swapped-in temporary file left untouched during cleanup", async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      const victim = join(directory, "victim.txt");
      await writeFile(path, "before\n");
      await writeFile(victim, "KEEP\n");
      const snapshot = await captureSnapshot(path);
      assert.ok(snapshot);
      let temporary = "";
      let saved = "";

      await assert.rejects(
        publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
          beforeRename: async (paths) => {
            temporary = paths.temporary;
            saved = `${temporary}.saved`;
            await rename(temporary, saved);
            await rename(victim, temporary);
          },
        }),
        /Temporary replacement changed before commit.*Cleanup was incomplete.*changed identity/s,
      );

      assert.equal(await readFile(path, "utf8"), "before\n");
      assert.equal(await readFile(temporary, "utf8"), "KEEP\n");
      assert.equal(await readFile(saved, "utf8"), "after\n");
    });
  });
});

nodeTest(
  "replacement rejects an extended-attribute change after the recovery link",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "target.txt");
      await writeFile(target, "before\n");
      const snapshot = await captureSnapshot(target);
      assert.ok(snapshot);

      await assert.rejects(
        publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
          beforeRename: async () => {
            await execFile("/usr/bin/xattr", [
              "-w",
              "com.pi-apply-edits.concurrent",
              "kept",
              target,
            ]);
          },
        }),
        /changed before commit/,
      );

      assert.equal(await readFile(target, "utf8"), "before\n");
      const { stdout } = await execFile("/usr/bin/xattr", [
        "-p",
        "com.pi-apply-edits.concurrent",
        target,
      ]);
      assert.equal(stdout.trim(), "kept");
    });
  },
);

nodeTest(
  "replacement rejects a parent alias swapped during target validation",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const original = join(directory, "original");
      const other = join(directory, "other");
      const alias = join(directory, "alias");
      await mkdir(original);
      await mkdir(other);
      await writeFile(join(original, "file.txt"), "before\n");
      await writeFile(join(other, "file.txt"), "outside\n");
      await symlink(original, alias);

      const originalOpen = nodeFs.promises.open;
      let actual = "";
      let armed = false;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              if (armed && filePath(args[0]) === actual) {
                armed = false;
                await unlink(alias);
                await symlink(other, alias);
              }
              return originalOpen(...args);
            },
          );
        },
        async (module) => {
          const snapshot = await module.captureSnapshot(join(alias, "file.txt"));
          assert.ok(snapshot);
          actual = snapshot.actualPath;
          await assert.rejects(
            () =>
              module.publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
                beforeRename() {
                  armed = true;
                },
              }),
            /File path changed before commit/,
          );
        },
      );

      assert.equal(await readFile(join(original, "file.txt"), "utf8"), "before\n");
      assert.equal(await readFile(join(other, "file.txt"), "utf8"), "outside\n");
    });
  },
);

nodeTest(
  "replacement preserves an externally replaced recovery link",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(await realpath(directory), "file.txt");
      await writeFile(path, "before\n");
      const originalLink = nodeFs.promises.link;
      let foreignRecovery = "";
      const escaped = join(dirname(path), "escaped");

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              await originalLink(...args);
              if (foreignRecovery === "" && filePath(args[0]) === path) {
                foreignRecovery = filePath(args[1]);
                await rename(foreignRecovery, escaped);
                await writeFile(foreignRecovery, "foreign\n");
              }
            },
          );
        },
        async (module) => {
          const snapshot = await module.captureSnapshot(path);
          assert.ok(snapshot);
          await assert.rejects(
            module.publishReplacement(snapshot, Buffer.from("after\n")),
            /Recovery path changed after linking:.*No changes were written.*target/s,
          );
        },
      );

      assert.notEqual(foreignRecovery, "");
      assert.equal(await readFile(path, "utf8"), "before\n");
      assert.equal(await readFile(foreignRecovery, "utf8"), "foreign\n");
      assert.equal(await readFile(escaped, "utf8"), "before\n");
      assert.equal((await lstat(path)).nlink, 2);
      assert.deepEqual(
        (await readdir(directory)).filter(
          (name) => name.startsWith(".pi-apply-edits-") && name !== basename(foreignRecovery),
        ),
        [],
      );
    });
  },
);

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
  "post-rename read failures report uncertain commit state and retain recovery",
  { skip: typeof process.getuid === "function" && process.getuid() === 0 },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      await writeFile(path, "before\n");
      const snapshot = await captureSnapshot(path);
      assert.ok(snapshot);
      let recovery = "";

      try {
        await assert.rejects(
          publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
            afterRename: async (paths) => {
              recovery = paths.recovery;
              await chmod(recovery, 0o000);
            },
          }),
          /Commit status is uncertain; inspect the target and recovery path/,
        );
      } finally {
        if (recovery.length > 0) {
          await chmod(recovery, 0o644);
        }
      }

      assert.equal(await readFile(path, "utf8"), "after\n");
      assert.equal(await readFile(recovery, "utf8"), "before\n");
    });
  },
);

nodeTest(
  "recovery-side and target-side conflicts retain both versions without rollback",
  async (t) => {
    for (const scenario of [
      {
        name: "recovery-side write only",
        replaceInAfterRename: false,
        replaceBeforeReturn: false,
        pattern:
          /The edit was published to the target; no automatic rollback was attempted\. The earlier content, changed externally during commit, remains at /,
        expectedTarget: "agent\n",
        expectedRecovery: "external\n",
      },
      {
        name: "target replaced at conflict boundary",
        replaceInAfterRename: false,
        replaceBeforeReturn: true,
        pattern:
          /The edit was published to the target; no automatic rollback was attempted\. The earlier content, changed externally during commit, remains at /,
        expectedTarget: "external-new-inode\n",
        expectedRecovery: "external-old-inode\n",
      },
      {
        name: "simultaneous old-inode and new-inode writers",
        replaceInAfterRename: true,
        replaceBeforeReturn: false,
        pattern: /File versions changed.*no automatic rollback was attempted/,
        expectedTarget: "external-new-inode\n",
        expectedRecovery: "external-old-inode\n",
      },
    ] as const) {
      await t.test(scenario.name, async () => {
        await inTemporaryDirectory(async (directory) => {
          const path = join(directory, "file.txt");
          const external = join(directory, "external.txt");
          await writeFile(path, "before\n");
          const snapshot = await captureSnapshot(path);
          assert.ok(snapshot);
          let recovery = "";

          await assert.rejects(
            publishReplacement(snapshot, Buffer.from("agent\n"), undefined, {
              afterRename: async (paths) => {
                recovery = paths.recovery;
                await writeFile(recovery, scenario.expectedRecovery);
                if (scenario.replaceInAfterRename) {
                  await writeFile(external, scenario.expectedTarget);
                  await rename(external, path);
                }
              },
              beforeConflictReturn: scenario.replaceBeforeReturn
                ? async () => {
                    await writeFile(external, scenario.expectedTarget);
                    await rename(external, path);
                  }
                : undefined,
            }),
            scenario.pattern,
          );

          assert.equal(await readFile(path, "utf8"), scenario.expectedTarget);
          assert.equal(await readFile(recovery, "utf8"), scenario.expectedRecovery);
        });
      });
    }
  },
);

nodeTest(
  "post-commit cleanup and sync failures return explicit warnings",
  { skip: typeof process.getuid === "function" && process.getuid() === 0 },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      await writeFile(path, "before\n");
      const snapshot = await captureSnapshot(path);
      assert.ok(snapshot);
      let recovery = "";
      let warnings: string[] = [];

      try {
        warnings = await publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
          beforeRecoveryCleanup: async (paths) => {
            recovery = paths.recovery;
            await chmod(directory, 0o000);
          },
        });
      } finally {
        await chmod(directory, 0o755);
      }

      assert.equal(await readFile(path, "utf8"), "after\n");
      assert.equal(await readFile(recovery, "utf8"), "before\n");
      assert.match(
        warnings.join(" "),
        /recovery cleanup failed and its final state is unknown; the previous content may remain at .* or elsewhere, or only leftover temporary directories may remain/,
      );
      assert.match(warnings.join(" "), /parent directory could not be synced/);
    });
  },
);

nodeTest("recovery cleanup preserves swapped files, late writes, and escaped links", async (t) => {
  for (const race of ["swapped file", "late write", "escaped link"] as const) {
    await t.test(race, async () => {
      await inTemporaryDirectory(async (directory) => {
        const path = join(directory, "file.txt");
        const victim = join(directory, "victim.txt");
        const escaped = join(directory, "escaped-recovery");
        await writeFile(path, "before\n");
        if (race === "swapped file") {
          await writeFile(victim, "KEEP\n");
        }
        const snapshot = await captureSnapshot(path);
        assert.ok(snapshot);
        let recovery = "";
        let saved = "";

        const warnings = await publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
          beforeRecoveryCleanup: async (paths) => {
            recovery = paths.recovery;
            if (race === "swapped file") {
              saved = `${recovery}.saved`;
              await rename(recovery, saved);
              await rename(victim, recovery);
            } else if (race === "late write") {
              await writeFile(recovery, "EXTERNAL\n");
            } else {
              await rename(recovery, escaped);
            }
          },
        });

        assert.equal(await readFile(path, "utf8"), "after\n");
        const joined = warnings.join("\n");
        if (race === "swapped file") {
          assert.match(joined, /changed identity and was left untouched/);
          assert.equal(await readFile(recovery, "utf8"), "KEEP\n");
          assert.equal(await readFile(saved, "utf8"), "before\n");
        } else if (race === "late write") {
          const preserved = /preserved at (.+)$/.exec(joined)?.[1];
          assert.ok(preserved !== undefined && preserved.length > 0);
          assert.equal(await readFile(preserved, "utf8"), "EXTERNAL\n");
        } else {
          assert.match(
            joined,
            /recovery link is no longer at.*previous content may remain elsewhere/s,
          );
          assert.equal(await readFile(escaped, "utf8"), "before\n");
        }
      });
    });
  }
});

nodeTest("snapshot validation detects stale no-change plans", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const latePath = join(directory, "late.txt");
    await writeFile(path, "same\n");
    await writeFile(latePath, "steady\n");
    const result = await writeFiles(
      {
        files: [
          { path: "file.txt", content: "same\n", mode: "replace" },
          { path: "last.txt", content: "new\n", mode: "create" },
          // Reached only if the first file publishes; its own freshness check never runs here.
          { path: "late.txt", content: "steady\n", mode: "replace" },
        ],
      },
      directory,
      undefined,
      (progress) => {
        if (progress.startsWith("Publishing file.txt")) {
          nodeFs.writeFileSync(path, "changed\n");
        }
      },
    );
    assert.match(result.details.error ?? "", /changed before commit.*No changes were written\./);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(
      result.details.files.map((file) => [file.status, file.editsApplied]),
      [
        ["failed", 0],
        ["unattempted", 0],
        ["unattempted", 0],
      ],
    );
    assert.match(result.summary, /Completed: none\n/);
    assert.match(result.summary, /Failed or uncertain: file\.txt\n/);
    assert.match(result.summary, /Unattempted: last\.txt, late\.txt(?:\n|$)/);
    assert.equal(await readFile(path, "utf8"), "changed\n");
    assert.equal(await readFile(latePath, "utf8"), "steady\n");
    await assert.rejects(lstat(join(directory, "last.txt")), /ENOENT/);
  });
});

nodeTest(
  "partial multi-file publication failure strips misleading no-writes text after verified commit",
  async (t) => {
    for (const mode of ["replace", "create"] as const) {
      await t.test(mode, async () => {
        await inTemporaryDirectory(async (directory) => {
          const names = ["first.txt", "second.txt", "third.txt"];
          if (mode === "replace") {
            for (const name of names) {
              await writeFile(join(directory, name), `old-${name}\n`);
            }
          }
          const second = join(directory, "second.txt");
          let raced = false;
          const result = await writeFiles(
            {
              files: names.map((path) => ({ path, content: `new-${path}\n`, mode })),
            },
            directory,
            undefined,
            (progress) => {
              if (!raced && progress.startsWith("Completed 1/3")) {
                raced = true;
                nodeFs.writeFileSync(second, mode === "replace" ? "external\n" : "appeared\n");
              }
            },
          );
          assert.equal(raced, true);
          assert(result.details.error !== undefined);
          assert.match(
            result.summary,
            mode === "replace"
              ? /File (?:content )?changed before commit:/
              : /File appeared before create:/,
          );
          assert.doesNotMatch(result.summary, /No changes were written/);
          assert.deepEqual(result.details.modifiedFiles, [
            await realpath(join(directory, "first.txt")),
          ]);
          assert.deepEqual(
            result.details.files.map((file) => file.status),
            ["applied", "failed", "unattempted"],
          );
          assert.equal(await readFile(join(directory, "first.txt"), "utf8"), "new-first.txt\n");
          assert.equal(
            await readFile(second, "utf8"),
            mode === "replace" ? "external\n" : "appeared\n",
          );
          if (mode === "replace") {
            assert.equal(await readFile(join(directory, "third.txt"), "utf8"), "old-third.txt\n");
          } else {
            await assert.rejects(lstat(join(directory, "third.txt")), /ENOENT/);
          }
        });
      });
    }
  },
);

nodeTest("aborted calls and identical rewrites have explicit non-mutating outcomes", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    await writeFile(path, "same\n");
    const controller = new AbortController();
    controller.abort();

    await assertFailure(
      writeFiles(
        { files: [{ path, content: "different\n", mode: "replace" }] },
        directory,
        controller.signal,
      ),
      /aborted before file content/,
    );
    assert.equal(await readFile(path, "utf8"), "same\n");

    const result = await writeFiles(
      { files: [{ path, content: "same\n", mode: "replace" }] },
      directory,
    );
    assert.equal(singleDetails(result.details).operation, "no_change");
    assert.equal(await readFile(path, "utf8"), "same\n");
  });
});

nodeTest("long valid basenames do not overflow temporary names", async () => {
  await inTemporaryDirectory(async (directory) => {
    const existing = "x".repeat(240);
    const created = "y".repeat(240);
    await writeFile(join(directory, existing), "before\n");

    await writeFiles(
      { files: [{ path: existing, content: "after\n", mode: "replace" }] },
      directory,
    );
    await writeFiles(
      { files: [{ path: created, content: "created\n", mode: "create" }] },
      directory,
    );

    assert.equal(await readFile(join(directory, existing), "utf8"), "after\n");
    assert.equal(await readFile(join(directory, created), "utf8"), "created\n");
  });
});

nodeTest(
  "multi-file batch rejects unwritable target directories during plan",
  { skip: typeof process.geteuid === "function" && process.geteuid() === 0 },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const first = join(directory, "first.txt");
      const lockedDir = join(directory, "locked");
      const second = join(lockedDir, "second.txt");
      await writeFile(first, "old\n");
      await mkdir(lockedDir);
      await writeFile(second, "second\n");
      await chmod(lockedDir, 0o555);

      try {
        await assertFailure(
          () =>
            writeFiles(
              {
                files: [
                  { path: "first.txt", content: "new\n", mode: "replace" },
                  { path: "locked/second.txt", content: "changed\n", mode: "replace" },
                ],
              },
              directory,
            ),
          /Directory must be writable/,
        );
        assert.equal(await readFile(first, "utf8"), "old\n");
        assert.equal(await readFile(second, "utf8"), "second\n");
      } finally {
        await chmod(lockedDir, 0o755);
      }
    });
  },
);

nodeTest(
  "batch failure preserves warnings from completed files",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-temporary-link");
      const controller = new AbortController();
      let moved = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                !moved &&
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "entry"
              ) {
                await originalRename(source, escaped);
                moved = true;
                controller.abort();
              }
              return originalRename(source, target);
            },
          );
        },
        async (module) => {
          await assertFailure(
            module.writeFiles(
              {
                files: [
                  { path: "first", content: "secret\n", mode: "create" },
                  { path: "second", content: "second\n", mode: "create" },
                ],
              },
              directory,
              controller.signal,
            ),
            /Earlier warnings from completed files:.*may remain hard-linked/s,
          );
        },
      );
      assert(moved);
      assert.equal((await stat(join(directory, "first"))).ino, (await stat(escaped)).ino);
    });
  },
);
