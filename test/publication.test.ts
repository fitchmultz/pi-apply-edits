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
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { writeFiles } from "../src/apply-edits.ts";
import {
  captureEntrySnapshot,
  captureSnapshot,
  planEntryMove,
  planNewFile,
  publishEntryMove,
  publishNewFile,
  publishReplacement,
  PublicationError,
} from "../src/file-system.ts";
import { withRacingFileSystem, withRacingEditing } from "./racing.ts";
import {
  execFile,
  filePath,
  singleDetails,
  assertFailure,
  inTemporaryDirectory,
} from "./editing-support.ts";
import { existingText, refuseLinkTo } from "./publication-support.ts";

nodeTest("replacement rejects a canonical parent alias swapped before rename", async () => {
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

nodeTest("replacement rejects a final target changed into a symbolic link", async () => {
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

nodeTest("replacement honors an abort from the final rename hook", async () => {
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

nodeTest("replacement cleanup leaves a swapped-in temporary file untouched", async () => {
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
    await rm(dirname(temporary), { recursive: true });
  });
});

nodeTest(
  "post-rename read failures report uncertain commit state and retain recovery",
  {
    skip: typeof process.getuid === "function" && process.getuid() === 0,
  },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      await writeFile(path, "before\n");
      const snapshot = await captureSnapshot(path);
      assert.ok(snapshot);
      let recovery = "";

      await assert.rejects(
        publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
          afterRename: async (paths) => {
            recovery = paths.recovery;
            await chmod(recovery, 0o000);
          },
        }),
        /Commit status is uncertain; inspect the target and recovery path/,
      );

      assert.equal(await readFile(path, "utf8"), "after\n");
      await chmod(recovery, 0o644);
      assert.equal(await readFile(recovery, "utf8"), "before\n");
      await unlink(recovery);
    });
  },
);

nodeTest("recovery-side writes retain both versions without automatic rollback", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    await writeFile(path, "before\n");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);
    let recovery = "";

    await assert.rejects(
      publishReplacement(snapshot, Buffer.from("agent\n"), undefined, {
        afterRename: async (paths) => {
          recovery = paths.recovery;
          await writeFile(recovery, "external\n");
        },
      }),
      /The edit was published to the target; no automatic rollback was attempted\. The earlier content, changed externally during commit, remains at /,
    );

    assert.equal(await readFile(path, "utf8"), "agent\n");
    assert.equal(await readFile(recovery, "utf8"), "external\n");
    await unlink(recovery);
  });
});

nodeTest("a target replaced at the former rollback boundary is never overwritten", async () => {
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
          await writeFile(recovery, "external-old-inode\n");
        },
        beforeConflictReturn: async () => {
          await writeFile(external, "external-new-inode\n");
          await rename(external, path);
        },
      }),
      /The edit was published to the target; no automatic rollback was attempted\. The earlier content, changed externally during commit, remains at /,
    );

    assert.equal(await readFile(path, "utf8"), "external-new-inode\n");
    assert.equal(await readFile(recovery, "utf8"), "external-old-inode\n");
    await unlink(recovery);
  });
});

nodeTest("simultaneous old-inode and new-inode writers are both retained", async () => {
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
          await writeFile(recovery, "external-old-inode\n");
          await writeFile(external, "external-new-inode\n");
          await rename(external, path);
        },
      }),
      /File versions changed.*no automatic rollback was attempted/,
    );

    assert.equal(await readFile(path, "utf8"), "external-new-inode\n");
    assert.equal(await readFile(recovery, "utf8"), "external-old-inode\n");
    await unlink(recovery);
  });
});

nodeTest(
  "post-commit cleanup and sync failures return explicit warnings",
  {
    skip: typeof process.getuid === "function" && process.getuid() === 0,
  },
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
      await unlink(recovery);
    });
  },
);

nodeTest("recovery cleanup leaves a swapped-in file untouched", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const victim = join(directory, "victim.txt");
    await writeFile(path, "before\n");
    await writeFile(victim, "KEEP\n");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);
    let recovery = "";
    let saved = "";

    const warnings = await publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
      beforeRecoveryCleanup: async (paths) => {
        recovery = paths.recovery;
        saved = `${recovery}.saved`;
        await rename(recovery, saved);
        await rename(victim, recovery);
      },
    });

    assert.equal(await readFile(path, "utf8"), "after\n");
    assert.equal(await readFile(recovery, "utf8"), "KEEP\n");
    assert.equal(await readFile(saved, "utf8"), "before\n");
    assert.match(warnings.join(" "), /changed identity and was left untouched/);
    await unlink(recovery);
    await unlink(saved);
  });
});

nodeTest("recovery cleanup preserves writes made after commit verification", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    await writeFile(path, "before\n");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);

    const warnings = await publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
      beforeRecoveryCleanup: async ({ recovery }) => writeFile(recovery, "EXTERNAL\n"),
    });

    const preserved = /preserved at (.+)$/.exec(warnings.join(" "))?.[1];
    assert.ok(preserved !== undefined && preserved.length > 0);
    assert.equal(await readFile(path, "utf8"), "after\n");
    assert.equal(await readFile(preserved, "utf8"), "EXTERNAL\n");
    await rm(dirname(preserved), { recursive: true });
  });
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
  async () => {
    await inTemporaryDirectory(async (directory) => {
      for (const name of ["first.txt", "second.txt", "third.txt"]) {
        await writeFile(join(directory, name), `old-${name}\n`);
      }
      const second = join(directory, "second.txt");
      let raced = false;
      const replaced = await writeFiles(
        {
          files: ["first.txt", "second.txt", "third.txt"].map((path) => ({
            path,
            content: `new-${path}\n`,
            mode: "replace",
          })),
        },
        directory,
        undefined,
        (progress) => {
          if (!raced && progress.startsWith("Completed 1/3")) {
            raced = true;
            nodeFs.writeFileSync(second, "external\n");
          }
        },
      );
      assert.equal(raced, true);
      assert(replaced.details.error !== undefined);
      assert.match(replaced.summary, /files\[1\] \(second\.txt\) after 1 verified path change/);
      assert.match(replaced.summary, /File (?:content )?changed before commit:/);
      assert.doesNotMatch(replaced.summary, /No changes were written/);
      assert.deepEqual(replaced.details.modifiedFiles, [
        await realpath(join(directory, "first.txt")),
      ]);
      assert.deepEqual(
        replaced.details.files.map((file) => file.status),
        ["applied", "failed", "unattempted"],
      );
      assert.equal(await readFile(join(directory, "first.txt"), "utf8"), "new-first.txt\n");
      assert.equal(await readFile(second, "utf8"), "external\n");
      assert.equal(await readFile(join(directory, "third.txt"), "utf8"), "old-third.txt\n");

      let createRaced = false;
      const created = await writeFiles(
        {
          files: ["c1.txt", "c2.txt", "c3.txt"].map((path) => ({
            path,
            content: `${path}\n`,
            mode: "create",
          })),
        },
        directory,
        undefined,
        (progress) => {
          if (!createRaced && progress.startsWith("Completed 1/3")) {
            createRaced = true;
            nodeFs.writeFileSync(join(directory, "c2.txt"), "appeared\n");
          }
        },
      );
      assert.equal(createRaced, true);
      assert.match(created.summary, /File appeared before create:/);
      assert.doesNotMatch(created.summary, /No changes were written/);
      assert.deepEqual(
        created.details.files.map((file) => file.status),
        ["applied", "failed", "unattempted"],
      );
    });
  },
);

nodeTest("aborted nested creates remove parent directories created by the call", async () => {
  await inTemporaryDirectory(async (directory) => {
    const firstParent = join(directory, "a");
    const path = join(firstParent, "b", "file.txt");
    const controller = new AbortController();
    let hookRan = false;

    await assert.rejects(
      publishNewFile(path, Buffer.from("content"), controller.signal, undefined, {
        async beforeFilePublish() {
          hookRan = true;
          assert.equal((await lstat(firstParent)).isDirectory(), true);
          controller.abort();
        },
      }),
      /aborted/,
    );
    assert.equal(hookRan, true);
    await assert.rejects(lstat(firstParent), (error: unknown) => {
      return (
        typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
      );
    });
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
      [],
    );
  });
});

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

nodeTest("direct create honors an abort from the final publish hook", async () => {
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

nodeTest("direct create cleanup leaves a swapped-in temporary file untouched", async () => {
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
    await unlink(temporary);
    await unlink(saved);
  });
});

nodeTest("direct create rejects a replaced parent immediately before publication", async () => {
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
              const [path] = args;
              if (armed && filePath(path) === target) {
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
  "exclusive create keeps an unidentified visible target uncertain and cleans its private source",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(await realpath(directory), "file");
      const originalLink = nodeFs.promises.link;
      const originalOpen = nodeFs.promises.open;
      const failure = new Error("first target descriptor stat failed");
      let fallbackStarted = false;
      let statFailed = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              if (filePath(args[1]) === target) {
                fallbackStarted = true;
                throw Object.assign(new Error("forced link refusal"), { code: "EPERM" });
              }
              return originalLink(...args);
            },
          );
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const handle = await originalOpen(...args);
              if (fallbackStarted && filePath(args[0]) === target && args[1] === "wx") {
                mock.method(handle, "stat", async () => {
                  statFailed = true;
                  throw failure;
                });
              }
              return handle;
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "created\n", mode: "create" }] },
            directory,
          );
          assert.match(result.details.error ?? "", /first target descriptor stat failed/);
          assert.deepEqual(result.details.modifiedFiles, []);
          assert.deepEqual(
            result.details.files.map((file) => ({
              path: file.path,
              status: file.status,
              editsApplied: file.editsApplied,
            })),
            [{ path: join(directory, "file"), status: "uncertain", editsApplied: 0 }],
          );
        },
      );

      assert(fallbackStarted);
      assert(statFailed);
      assert.equal((await readFile(target)).length, 0);
      assert.deepEqual(await readdir(directory), ["file"]);
    });
  },
);

nodeTest(
  "exclusive create preserves a target modified after its payload is written",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const root = await realpath(directory);
      const target = join(root, "file");
      const originalLink = nodeFs.promises.link;
      const originalOpen = nodeFs.promises.open;
      let fallbackStarted = false;
      let mutated = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              if (filePath(args[1]) === target) {
                fallbackStarted = true;
                throw Object.assign(new Error("forced link refusal"), { code: "EPERM" });
              }
              return originalLink(...args);
            },
          );
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const handle = await originalOpen(...args);
              if (fallbackStarted && args[1] !== "wx" && !mutated && filePath(args[0]) === target) {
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
          assert.deepEqual(
            result.details.files.map(({ path, status, editsApplied }) => ({
              path,
              status,
              editsApplied,
            })),
            [{ path: target, status: "uncertain", editsApplied: 0 }],
          );
        },
      );

      assert(fallbackStarted);
      assert(mutated);
      assert.equal(await readFile(target, "utf8"), "external\n");
      assert.deepEqual(await readdir(root), ["file"]);
    });
  },
);

nodeTest(
  "exclusive create removes an incomplete target when writing fails",
  { skip: process.platform === "android" },
  async (t) => {
    for (const content of ["cre", "external"]) {
      await t.test(content, async () =>
        inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const target = join(root, "file");
          const originalOpen = nodeFs.promises.open;
          const failure = new Error("forced payload write failure");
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
                      throw failure;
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
              assert.deepEqual(
                result.details.files.map(({ path, status, editsApplied }) => ({
                  path,
                  status,
                  editsApplied,
                })),
                [
                  {
                    path: target,
                    status: content === "cre" ? "failed" : "uncertain",
                    editsApplied: 0,
                  },
                ],
              );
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
              return;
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
  "create reports an uncertain commit when the parent moves after exclusive open",
  { skip: process.platform === "android" },
  async () => {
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
          mock.method(nodeFs.promises, "open", async (...args: Parameters<typeof originalOpen>) => {
            const handle = await originalOpen(...args);
            if (filePath(args[0]) === target && args[1] === "wx") {
              await rename(parent, moved);
              await mkdir(parent);
              movedAfterOpen = true;
            }
            return handle;
          });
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
              const [path] = args;
              if (armed && filePath(path) === actual) {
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
  "create reports an uncertain commit when the parent moves right after linking",
  { skip: process.platform === "android" },
  async () => {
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
              const [, to] = args;
              await originalLink(...args);
              if (armed && filePath(to) === target) {
                armed = false;
                await rename(parent, moved);
              }
              return;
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
            /Commit status is uncertain; nothing was rolled back/,
          );
        },
      );

      // Both hard links survive under the moved parent, and they are the same inode.
      assert.equal(await readFile(join(moved, "target.txt"), "utf8"), "created\n");
      const survivors = (await readdir(moved, { recursive: true, withFileTypes: true })).filter(
        (entry) => entry.isFile(),
      );
      assert.equal(survivors.length, 2);
      const inodes = new Set(
        await Promise.all(
          survivors.map(async (entry) =>
            (await stat(join(entry.parentPath, entry.name), { bigint: true })).ino.toString(),
          ),
        ),
      );
      assert.equal(inodes.size, 1);
    });
  },
);

nodeTest(
  "an unverifiable create claims nothing about what remains on disk",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const input = join(directory, "target.txt");
      const originalLink = nodeFs.promises.link;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [, to] = args;
              await originalLink(...args);
              // Remove the freshly published name, so only the temporary link survives.
              if (filePath(to).endsWith("target.txt")) {
                await unlink(to);
              }
              return;
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          let caught: unknown;
          try {
            await module.publishNewFile(input, Buffer.from("created\n"), undefined, plan);
          } catch (error) {
            caught = error;
          }
          // Assert outside assert.rejects, which would accept a failing assertion as a
          // rejection and pass regardless of the message.
          assert.ok(caught instanceof Error, "expected the create to report a failure");
          assert(caught instanceof Error);
          assert.match(caught.message, /Commit status is uncertain; nothing was rolled back/);
          assert.doesNotMatch(caught.message, /two hard links|were retained/);
        },
      );
    });
  },
);

nodeTest(
  "direct create warns when its temporary link escapes before unlink",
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
              if (
                !moved &&
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "entry"
              ) {
                await originalRename(source, escaped);
                moved = true;
              }
              return originalRename(source, target);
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
      const target = await stat(join(directory, "file"));
      assert.equal(target.nlink, 2);
      assert.equal(target.ino, (await stat(escaped)).ino);
    });
  },
);

nodeTest("replacement warns when the recovery link escapes before unlink", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "file");
    const escaped = join(directory, "escaped-recovery");
    await writeFile(target, "old\n");

    const snapshot = await captureSnapshot(target);
    assert(snapshot);
    const warnings = await publishReplacement(snapshot, Buffer.from("new\n"), undefined, {
      beforeRecoveryCleanup: async ({ recovery }) => {
        await rename(recovery, escaped);
      },
    });
    assert.match(
      warnings.join("\n"),
      /recovery link is no longer at.*previous content may remain elsewhere/s,
    );
    assert.equal(await readFile(target, "utf8"), "new\n");
    assert.equal(await readFile(escaped, "utf8"), "old\n");
  });
});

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

nodeTest(
  "uncertain single create keeps traversal directories used by the caller's path",
  {
    skip: process.platform === "android",
  },
  async () =>
    inTemporaryDirectory(async (directory) => {
      const root = await realpath(directory);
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
      assert.deepEqual(await readdir(root), ["file", "traverse"]);
    }),
);

nodeTest(
  "a failed content respelling hook keeps one deferred parent sync and one warning",
  { skip: process.platform === "win32" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const parent = await realpath(directory);
      const source = join(parent, "notes.txt");
      const target = join(parent, "NOTES.txt");
      await writeFile(source, "before");
      const entry = await captureEntrySnapshot(source);
      const snapshot = await captureSnapshot(source);
      assert(entry && snapshot);
      const plan = await planEntryMove(entry, target);
      const hookFailure = new Error("respelling observer refused");
      const synced: string[] = [];
      await assert.rejects(
        publishEntryMove(
          { ...plan, respelling: true },
          { snapshot, bytes: Buffer.from("after") },
          undefined,
          {
            afterCommit() {
              throw hookFailure;
            },
            async deferParentSync(path) {
              synced.push(path);
              throw new Error("respelling sync refused");
            },
          },
        ),
        (error: unknown) => {
          assert(error instanceof PublicationError);
          assert.equal(error.cause, hookFailure);
          assert.deepEqual(error.modifiedFiles, [source, target]);
          assert.deepEqual(error.uncertainFiles, []);
          assert.deepEqual("warnings" in error && error.warnings, [
            "The edit was committed, but the parent directory could not be synced: respelling sync refused",
          ]);
          return true;
        },
      );
      assert.deepEqual(synced, [parent]);
      assert.deepEqual(await readdir(parent), [basename(target)]);
      assert.equal(await readFile(target, "utf8"), "after");
    });
  },
);

nodeTest(
  "a failed source cleanup in a same-directory linked move syncs the common parent once",
  { skip: process.platform === "android" || process.platform === "win32" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const parent = await realpath(directory);
      const source = join(parent, "from.txt");
      const target = join(parent, "to.txt");
      await writeFile(source, "original");
      const originalRename = nodeFs.promises.rename;
      const originalUnlink = nodeFs.promises.unlink;
      let retained: string | undefined;
      let quarantined: string | undefined;
      const synced: string[] = [];
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Parameters<typeof originalRename>) => {
              await originalRename(...args);
              if (filePath(args[0]) === source) {
                retained = filePath(args[1]);
              } else if (filePath(args[0]) === retained) {
                quarantined = filePath(args[1]);
              }
            },
          );
          mock.method(
            nodeFs.promises,
            "unlink",
            async (...args: Parameters<typeof originalUnlink>) => {
              if (filePath(args[0]) === quarantined) {
                throw new Error("source unlink refused");
              }
              await originalUnlink(...args);
            },
          );
        },
        async (module) => {
          const entry = await module.captureEntrySnapshot(source);
          assert(entry);
          const plan = await module.planEntryMove(entry, target);
          await assert.rejects(
            module.publishEntryMove(plan, undefined, undefined, {
              async deferParentSync(path) {
                synced.push(path);
                throw new Error("move sync refused");
              },
            }),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /source unlink refused/);
              assert.equal(error.message.match(/move sync refused/g)?.length, 1);
              assert.deepEqual("modifiedFiles" in error && error.modifiedFiles, [target, source]);
              assert.deepEqual("uncertainFiles" in error && error.uncertainFiles, []);
              return true;
            },
          );
        },
      );
      assert(quarantined !== undefined);
      assert.deepEqual(synced, [parent]);
      await assert.rejects(lstat(source), /ENOENT/);
      assert.equal(await readFile(target, "utf8"), "original");
      assert.equal(await readFile(quarantined, "utf8"), "original");
    });
  },
);
