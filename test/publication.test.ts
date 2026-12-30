import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test as nodeTest, type MockTracker } from "node:test";
import { writeFiles } from "../src/apply-edits.ts";

import {
  captureEntrySnapshot,
  captureSnapshot,
  discardPreparedNestedFiles,
  planEntryMove,
  planNewFile,
  preparePlannedNestedFiles,
  publishEntryMove,
  publishNewFile,
  publishPreparedNestedFiles,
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

async function withFakeAndroidEnvironment(run: (bin: string) => Promise<void>): Promise<void> {
  const bin = await mkdtemp(join(tmpdir(), "pi-fake-android-"));
  const originalPath = process.env.PATH;
  const originalPrefix = process.env.PREFIX;
  const originalPlatform = process.platform;
  const versionScript = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "GNU coreutils 9.4"
  exit 0
fi
exit 0
`;
  const cpScript = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("cp (GNU coreutils) 9.4\\n");
  process.exit(0);
}
const [source, target] = args.slice(-2);
if (!args.includes("--attributes-only")) fs.copyFileSync(source, target);
fs.chmodSync(target, fs.statSync(source).mode & 0o7777);
`;
  const aclScript = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("getfacl 2.3.2\\n");
  process.exit(0);
}
const path = args.at(-1);
fs.appendFileSync(${JSON.stringify(join(bin, "acl-log"))}, path + "\\n");
const mode = fs.statSync(path).mode;
for (const [name, shift] of [["user", 6], ["group", 3], ["other", 0]]) {
  const bits = mode >> shift;
  const permissions = [4, 2, 1].map((bit, index) => bits & bit ? "rwx"[index] : "-").join("");
  process.stdout.write(name + "::" + permissions + "\\n");
}
`;
  const mvScript = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("mv (GNU coreutils) 9.4\\n");
  process.exit(0);
}
const operation = args[0];
const source = args[2];
const target = args[3];
if (process.env.FAKE_MV_LOG) fs.appendFileSync(process.env.FAKE_MV_LOG, operation + "\\n");
if (operation === "--exchange") {
  const swap = source + ".swap-" + process.pid;
  fs.renameSync(source, swap);
  fs.renameSync(target, source);
  fs.renameSync(swap, target);
} else if (operation === "--no-clobber") {
  if (!fs.existsSync(target)) fs.renameSync(source, target);
}
if (
  process.env.FAKE_MV_MARKER &&
  (!process.env.FAKE_MV_TARGET || target === process.env.FAKE_MV_TARGET)
) {
  fs.writeFileSync(process.env.FAKE_MV_MARKER, "moved");
}
`;
  const scripts: readonly [string, string][] = [
    ["cp", cpScript],
    ["getfacl", aclScript],
    ["getfattr", versionScript],
    ["mv", mvScript],
  ];
  try {
    await Promise.all(
      scripts.map(async ([name, body]) => {
        const path = join(bin, name);
        await writeFile(path, body);
        await chmod(path, 0o755);
      }),
    );
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    delete process.env.PREFIX;
    Object.defineProperty(process, "platform", { value: "android", configurable: true });
    await run(bin);
  } finally {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
    if (originalPrefix === undefined) {
      delete process.env.PREFIX;
    } else {
      process.env.PREFIX = originalPrefix;
    }
    delete process.env.FAKE_MV_LOG;
    delete process.env.FAKE_MV_MARKER;
    delete process.env.FAKE_MV_TARGET;
    await rm(bin, { recursive: true, force: true });
  }
}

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

nodeTest(
  "planned nested create never replaces a directory appearing at final reservation",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "missing", "child.txt");
      const plan = await planNewFile(target);
      let appearedStats: Awaited<ReturnType<typeof lstat>> | undefined;

      await assert.rejects(
        publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
          beforeRootReserve: async ({ target: publishRoot }) => {
            await mkdir(publishRoot);
            appearedStats = await lstat(publishRoot);
          },
        }),
        /Create parent changed after planning/,
      );

      const current = await lstat(join(directory, "missing"));
      assert.equal(current.ino, appearedStats?.ino);
      assert.deepEqual(await readdir(join(directory, "missing")), []);
      assert.equal(
        (await readdir(directory)).some((name) => name.startsWith(".pi-apply-edits-")),
        false,
      );
    });
  },
);

nodeTest(
  "planned nested create preserves an entry appearing inside its reserved root",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const firstPlan = await planNewFile(join(directory, "shared", "a.txt"));
      const secondPlan = await planNewFile(join(directory, "shared", "b.txt"));
      const prepared = await preparePlannedNestedFiles(
        [
          { plan: firstPlan, bytes: Buffer.from("A\n") },
          { plan: secondPlan, bytes: Buffer.from("B\n") },
        ],
        undefined,
        {
          afterRootReserve: async ({ target: publishRoot }) => {
            await writeFile(join(publishRoot, "b.txt"), "EXTERNAL\n");
          },
        },
      );

      await assert.rejects(
        publishPreparedNestedFiles(prepared),
        /File appeared before create.*Partial create publication retained 1 file.*private staging remains/s,
      );

      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/b.txt"), "utf8"), "EXTERNAL\n");
      assert.equal(await readFile(join(prepared.staging, "a.txt"), "utf8"), "A\n");
      assert.equal(prepared.discardAttempted, true);
      await discardPreparedNestedFiles(prepared);
      await discardPreparedNestedFiles(prepared);
      assert.equal(await readFile(join(prepared.staging, "a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      await rm(join(directory, "shared"), { recursive: true });
      await rm(prepared.container, { recursive: true });
    });
  },
);

nodeTest("planned nested create rejects staged content tampering", async () => {
  await inTemporaryDirectory(async (directory) => {
    const inputPath = join(directory, "missing", "nested", "child.txt");
    const plan = await planNewFile(inputPath);
    let staging = "";

    await assert.rejects(
      publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
        beforeDirectoryCommit: async (paths) => {
          staging = paths.staging;
          await writeFile(join(staging, "nested", "child.txt"), "tampered\n");
        },
      }),
      /Staged create file changed before publish/,
    );
    await assert.rejects(readFile(inputPath, "utf8"), /ENOENT/);
    await rm(staging, { recursive: true });
  });
});

nodeTest(
  "initial nested inspection preserves foreign entries",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const change of [
      "unexpected entry",
      "same-content substitution",
      "new hard link",
      "change during stable read",
      "symlink before open",
    ]) {
      await t.test(change, async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const originalLstat = nodeFs.promises.lstat;
          const originalOpen = nodeFs.promises.open;
          let stagedFile = "";
          let evidence = "";
          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "lstat",
                async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                  const stats = await originalLstat(...args);
                  if (filePath(args[0]) === stagedFile && evidence === "") {
                    if (change === "same-content substitution") {
                      evidence = stagedFile;
                      await rename(stagedFile, join(root, "original"));
                      await writeFile(stagedFile, "payload");
                    } else if (change === "new hard link") {
                      evidence = stagedFile;
                      await link(stagedFile, join(root, "alias"));
                    }
                  }
                  return stats;
                },
              );
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                  const inspecting = filePath(args[0]) === stagedFile && evidence === "";
                  if (inspecting && change === "symlink before open") {
                    evidence = stagedFile;
                    const original = join(root, "original");
                    await rename(stagedFile, original);
                    await symlink(original, stagedFile);
                  }
                  const handle = await originalOpen(...args);
                  if (inspecting && change === "change during stable read") {
                    evidence = stagedFile;
                    const originalRead = handle.readFile.bind(handle);
                    mock.method(handle, "readFile", async () => {
                      const bytes = await originalRead();
                      await chmod(stagedFile, 0o700);
                      return bytes;
                    });
                  }
                  return handle;
                },
              );
            },
            async (module) => {
              const target = join(root, "missing", "file");
              const plan = await module.planNewFile(target);
              await assert.rejects(
                module.preparePlannedNestedFiles(
                  [{ plan, bytes: Buffer.from("payload") }],
                  undefined,
                  {
                    async deferParentSync(path) {
                      if (basename(path) === "publish") {
                        stagedFile = join(path, "file");
                        if (change === "unexpected entry") {
                          evidence = join(path, "foreign");
                          await writeFile(evidence, "payload");
                        }
                      }
                    },
                  },
                ),
                /Staged create (?:tree contains an unexpected entry|file changed before publish).*staging container was left untouched/s,
              );
              await assert.rejects(lstat(target), /ENOENT/);
            },
          );
          assert.equal(await readFile(evidence, "utf8"), "payload");
        });
      });
    }
  },
);

nodeTest(
  "transient staging I/O failure allows cleanup unless the private directory changed",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const changed of [false, true]) {
      await t.test(changed ? "changed staging directory" : "unchanged staging", async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const originalOpen = nodeFs.promises.open;
          const transient = Object.assign(new Error("transient staging I/O failure"), {
            code: "EIO",
          });
          let stagedFile = "";
          let failed = false;
          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                  if (!failed && filePath(args[0]) === stagedFile) {
                    failed = true;
                    if (changed) {
                      const staging = dirname(stagedFile);
                      await chmod(staging, ((await stat(staging)).mode & 0o777) ^ 0o020);
                    }
                    throw transient;
                  }
                  return originalOpen(...args);
                },
              );
            },
            async (module) => {
              const plan = await module.planNewFile(join(root, "missing", "file"));
              await assert.rejects(
                module.preparePlannedNestedFiles(
                  [{ plan, bytes: Buffer.from("payload") }],
                  undefined,
                  {
                    deferParentSync(path) {
                      if (basename(path) === "publish") {
                        stagedFile = join(path, "file");
                      }
                      return Promise.resolve();
                    },
                  },
                ),
                changed
                  ? /transient staging I\/O failure.*directory changed after validation and was preserved/s
                  : (error: unknown) => error === transient,
              );
            },
          );
          assert.equal(failed, true);
          assert.equal((await readdir(root)).length, changed ? 1 : 0);
          const quarantinedFile = join(dirname(dirname(stagedFile)), "q", "file");
          assert.equal(
            changed ? await readFile(quarantinedFile, "utf8") : null,
            changed ? "payload" : null,
          );
        });
      });
    }
  },
);

nodeTest("planned nested cleanup leaves a swapped-in directory untouched", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "missing", "child.txt");
    const victim = join(directory, "victim");
    await mkdir(victim);
    await writeFile(join(victim, "important.txt"), "KEEP\n");
    const plan = await planNewFile(target);
    let staging = "";
    let displaced = "";

    await assert.rejects(
      publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
        beforeDirectoryPublish: async (paths) => {
          staging = paths.staging;
          displaced = `${staging}.saved`;
          await rename(staging, displaced);
          await rename(victim, staging);
        },
      }),
      /Staged create entry changed.*Cleanup was incomplete/s,
    );

    assert.equal(await readFile(join(staging, "important.txt"), "utf8"), "KEEP\n");
    assert.equal(await readFile(join(displaced, "child.txt"), "utf8"), "created\n");
    await assert.rejects(readFile(target), /ENOENT/);
    await rm(staging, { recursive: true });
    await rm(displaced, { recursive: true });
  });
});

nodeTest("planned nested create revalidates its ancestor at final root reservation", async () => {
  await inTemporaryDirectory(async (directory) => {
    const ancestor = join(directory, "ancestor");
    const moved = join(directory, "moved");
    const target = join(ancestor, "missing", "child.txt");
    await mkdir(ancestor);
    const plan = await planNewFile(target);

    await assert.rejects(
      publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
        beforeRootReserve: async () => {
          await rename(ancestor, moved);
          await mkdir(ancestor);
        },
      }),
      /Create parent changed after planning.*Cleanup was incomplete/s,
    );

    await assert.rejects(readFile(target), /ENOENT/);
    await assert.rejects(readFile(join(moved, "missing", "child.txt")), /ENOENT/);
    await rm(moved, { recursive: true });
  });
});

nodeTest(
  "nested finalization does not inherit setgid from a substituted ancestor",
  { skip: process.platform === "win32" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const root = await realpath(directory);
      const ancestor = join(root, "ancestor");
      const displaced = join(root, "displaced");
      const publishRoot = join(ancestor, "missing");
      const target = join(publishRoot, "file");
      await mkdir(ancestor);
      const originalStat = nodeFs.promises.stat;
      let published = false;
      let swapped = false;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "stat",
            async (...args: Readonly<Parameters<typeof originalStat>>) => {
              if (published && !swapped && filePath(args[0]) === ancestor) {
                swapped = true;
                await rename(ancestor, displaced);
                await mkdir(ancestor, { mode: 0o700 });
                await chmod(ancestor, 0o2700);
                await rename(join(displaced, "missing"), publishRoot);
              }
              return originalStat(...args);
            },
          );
        },
        async (module) => {
          await assert.rejects(
            module.publishNewFile(target, Buffer.from("payload"), undefined, undefined, {
              afterFilePublish() {
                published = true;
              },
            }),
            { message: /Create parent changed during publication/, modifiedFiles: [target] },
          );
        },
      );
      assert.equal(swapped, true);
      assert.equal(await readFile(target, "utf8"), "payload");
      assert.equal((await stat(publishRoot)).mode & 0o2000, 0);
      assert.equal((await stat(ancestor)).mode & 0o2000, 0o2000);
    });
  },
);

nodeTest("planned nested create preserves inherited setgid directory mode", async () => {
  await inTemporaryDirectory(async (directory) => {
    const parent = join(directory, "setgid-parent");
    const target = join(parent, "missing", "child.txt");
    await mkdir(parent);
    await chmod(parent, 0o2775);
    const plan = await planNewFile(target);

    await publishNewFile(target, Buffer.from("created\n"), undefined, plan);

    assert.equal((await stat(join(parent, "missing"))).mode & 0o2000, 0o2000);
  });
});

nodeTest(
  "planned nested create rejects a replaced ancestor immediately before commit",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const parent = join(directory, "parent");
      const moved = join(directory, "moved");
      const target = join(parent, "missing", "child.txt");
      await mkdir(parent);
      const plan = await planNewFile(target);

      await assert.rejects(
        publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
          beforeDirectoryCommit: async () => {
            await rename(parent, moved);
            await mkdir(parent);
          },
        }),
        /Create parent changed after planning/,
      );

      await assert.rejects(readFile(target), /ENOENT/);
      await assert.rejects(readFile(join(moved, "missing", "child.txt")), /ENOENT/);
    });
  },
);

nodeTest("planned nested create honors an abort from the final commit hook", async () => {
  await inTemporaryDirectory(async (directory) => {
    const inputPath = join(directory, "missing", "child.txt");
    const plan = await planNewFile(inputPath);
    const controller = new AbortController();

    await assert.rejects(
      publishNewFile(inputPath, Buffer.from("created\n"), controller.signal, plan, {
        beforeDirectoryCommit: () => controller.abort(),
      }),
      /Operation aborted before file content was committed/,
    );
    await assert.rejects(readFile(inputPath), /ENOENT/);
  });
});

nodeTest(
  "nested discard is idempotent and later prepared groups can still be cleaned",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const firstPlan = await planNewFile(join(directory, "first", "child.txt"));
      const secondPlan = await planNewFile(join(directory, "second", "child.txt"));
      const controller = new AbortController();
      const first = await preparePlannedNestedFiles(
        [{ plan: firstPlan, bytes: Buffer.from("first\n") }],
        undefined,
        { beforeDirectoryCommit: () => controller.abort() },
      );
      const second = await preparePlannedNestedFiles([
        { plan: secondPlan, bytes: Buffer.from("second\n") },
      ]);

      await assert.rejects(
        publishPreparedNestedFiles(first, controller.signal),
        /Operation aborted before file content was committed/,
      );
      await discardPreparedNestedFiles(first);
      await discardPreparedNestedFiles(second);

      assert.equal(first.discardAttempted, true);
      assert.equal(second.discardAttempted, true);
      await assert.rejects(lstat(first.container), /ENOENT/);
      await assert.rejects(lstat(second.container), /ENOENT/);
    });
  },
);

nodeTest(
  "nested discard leaves the container untouched when cleanupBlocked names a path",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const plan = await planNewFile(join(directory, "missing", "child.txt"));
      const prepared = await preparePlannedNestedFiles([{ plan, bytes: Buffer.from("staged\n") }]);
      // As in v1.1.0, the public field holds the path whose ownership blocks cleanup.
      prepared.cleanupBlocked = prepared.staging;

      await assert.rejects(discardPreparedNestedFiles(prepared), {
        message: `Staging cleanup was skipped because ${prepared.staging} is not owned by this user; the staging container was left untouched at ${prepared.container}`,
      });
      assert.equal(prepared.discardAttempted, true);
      // Clearing the block does not turn a previous failed attempt into cleanup authority.
      prepared.cleanupBlocked = undefined;
      await discardPreparedNestedFiles(prepared);
      await discardPreparedNestedFiles(prepared);
      assert.equal(await readFile(join(prepared.staging, "child.txt"), "utf8"), "staged\n");
    });
  },
);

nodeTest(
  "nested owner honors explicit resets of writable cleanup compatibility flags",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const plan = await planNewFile(join(directory, "missing", "child.txt"));
      const entries = [{ plan, bytes: Buffer.from("staged\n") }];
      const hooks = {};
      const prepared = await preparePlannedNestedFiles(entries, undefined, hooks);
      assert.equal(prepared.entries, entries);
      assert.equal(prepared.firstPlan, plan);
      assert.equal(prepared.hooks, hooks);
      prepared.published = true;
      await discardPreparedNestedFiles(prepared);
      assert.equal(prepared.discardAttempted, false);
      assert.equal(await readFile(join(prepared.staging, "child.txt"), "utf8"), "staged\n");
      prepared.published = false;
      prepared.discardAttempted = true;
      await discardPreparedNestedFiles(prepared);
      assert.equal(prepared.discardAttempted, true);
      assert.equal(await readFile(join(prepared.staging, "child.txt"), "utf8"), "staged\n");
      prepared.discardAttempted = false;
      await discardPreparedNestedFiles(prepared);
      assert.equal(prepared.discardAttempted, true);
      await assert.rejects(lstat(prepared.container), /ENOENT/);
    });
  },
);

nodeTest("planned nested create rejects staged symbolic links", async () => {
  await inTemporaryDirectory(async (directory) => {
    const inputPath = join(directory, "missing", "nested", "child.txt");
    const outside = join(directory, "outside.txt");
    await writeFile(outside, "outside\n");
    const plan = await planNewFile(inputPath);
    let staging = "";

    await assert.rejects(
      publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
        beforeDirectoryPublish: async (paths) => {
          staging = paths.staging;
          const staged = join(staging, "nested", "child.txt");
          await unlink(staged);
          await symlink(outside, staged);
        },
      }),
      /(?:contains a symbolic link|Staged create entry changed)/,
    );
    assert.equal(await readFile(outside, "utf8"), "outside\n");
    await assert.rejects(readFile(inputPath, "utf8"), /ENOENT/);
    await rm(staging, { recursive: true });
  });
});

nodeTest(
  "planned nested create never follows a parent symlink appearing after validation",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const outside = join(directory, "outside");
      const gate = join(directory, "gate");
      const inputPath = join(gate, "sub", "child.txt");
      await mkdir(outside);
      const plan = await planNewFile(inputPath);

      await assert.rejects(
        () =>
          publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
            beforeDirectoryPublish: async () => symlink(outside, gate),
          }),
        /Create parent changed after planning/,
      );

      await assert.rejects(() => readFile(join(outside, "sub", "child.txt"), "utf8"), /ENOENT/);
      assert.equal((await lstat(gate)).isSymbolicLink(), true);
      assert.equal(
        (await readdir(directory)).some((name) => name.startsWith(".pi-apply-edits-")),
        false,
      );
    });
  },
);

nodeTest("ancestor replacement leaves displaced private staging for inspection", async () => {
  await inTemporaryDirectory(async (directory) => {
    const ancestor = join(directory, "ancestor");
    const movedAncestor = join(directory, "moved-ancestor");
    const inputPath = join(ancestor, "missing", "child.txt");
    await mkdir(ancestor);
    const plan = await planNewFile(inputPath);
    let staging = "";

    await assert.rejects(
      () =>
        publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
          beforeDirectoryPublish: async (paths) => {
            staging = paths.staging;
            await rename(ancestor, movedAncestor);
            await mkdir(ancestor);
          },
        }),
      /Create parent changed after planning.*Cleanup was incomplete/s,
    );

    const movedContainer = join(movedAncestor, basename(dirname(staging)));
    const movedStaging = join(movedContainer, basename(staging));
    assert.equal(await readFile(join(movedStaging, "child.txt"), "utf8"), "created\n");
    await assert.rejects(readFile(inputPath), /ENOENT/);
    await rm(movedContainer, { recursive: true });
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

function refuseLinkTo(mock: MockTracker, target: string): void {
  const originalLink = nodeFs.promises.link;
  mock.method(
    nodeFs.promises,
    "link",
    async (...args: Readonly<Parameters<typeof originalLink>>) => {
      if (filePath(args[1]) === target) {
        throw Object.assign(new Error("forced link refusal"), { code: "EPERM" });
      }
      return originalLink(...args);
    },
  );
}

async function existingText(path: string): Promise<string | null> {
  return nodeFs.existsSync(path) ? readFile(path, "utf8") : null;
}

nodeTest(
  "nested copy fallback removes only an incomplete target it still owns",
  { skip: process.platform === "android" },
  async (t) => {
    for (const { step, content, entries } of [
      { step: "write", content: null, entries: 0 },
      { step: "edited write", content: "external", entries: 2 },
      { step: "displaced write", content: "external", entries: 3 },
      { step: "chmod write", content: "comp", entries: 2 },
      { step: "linked write", content: "comp", entries: 3 },
      { step: "sync", content: "complete", entries: 2 },
      { step: "close", content: "complete", entries: 2 },
    ] as const) {
      const skip = process.platform === "win32" && step === "chmod write";
      await t.test(step, { skip }, async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const target = join(root, "missing", "file");
          const displaced = join(root, "displaced");
          const originalOpen = nodeFs.promises.open;
          let failed = false;
          await withRacingEditing(
            (mock) => {
              refuseLinkTo(mock, target);
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                  const handle = await originalOpen(...args);
                  if (filePath(args[0]) === target && args[1] === "wx") {
                    if (step === "sync" || step === "close") {
                      const original = handle[step].bind(handle);
                      mock.method(handle, step, async () => {
                        await original();
                        failed = true;
                        throw new Error(`forced ${step} failure`);
                      });
                    } else {
                      mock.method(handle, "writeFile", async () => {
                        await handle.write("comp");
                        if (step === "edited write") {
                          await writeFile(target, "external");
                        } else if (step === "displaced write") {
                          await rename(target, displaced);
                          await writeFile(target, "external");
                        } else if (step === "chmod write") {
                          await chmod(target, 0o700);
                        } else if (step === "linked write") {
                          await link(target, displaced);
                        }
                        failed = true;
                        throw new Error(`forced ${step} failure`);
                      });
                    }
                  }
                  return handle;
                },
              );
            },
            async (module) => {
              const result = await module.writeFiles(
                { files: [{ path: "missing/file", content: "complete", mode: "create" }] },
                root,
              );
              assert.match(result.details.error ?? "", new RegExp(`forced ${step} failure`));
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
                    status: step === "write" ? "failed" : "uncertain",
                    editsApplied: 0,
                  },
                ],
              );
            },
          );
          assert.equal(failed, true);
          assert.equal(
            await readFile(target, "utf8").catch((error: unknown) => {
              if (error instanceof Error && "code" in error && error.code === "ENOENT") {
                return null;
              }
              throw error;
            }),
            content,
          );
          const otherPath = step === "displaced write" || step === "linked write";
          assert.equal(
            otherPath ? await readFile(displaced, "utf8") : null,
            otherPath ? "comp" : null,
          );
          assert.equal(
            step === "chmod write" ? (await stat(target)).mode & 0o777 : null,
            step === "chmod write" ? 0o700 : null,
          );
          assert.equal((await readdir(root)).length, entries);
        });
      });
    }
  },
);

nodeTest(
  "nested create rejects metadata changed after link, copy, or atomic move",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const strategy of ["link", "copy", "atomic move"]) {
      await t.test(
        strategy,
        { skip: process.platform === "android" && strategy !== "atomic move" },
        async () => {
          await inTemporaryDirectory(async (directory) => {
            const root = await realpath(directory);
            const target = join(root, "missing", "file");
            const environment =
              strategy === "atomic move"
                ? withFakeAndroidEnvironment
                : (run: () => Promise<void>) => run();
            await environment(() =>
              withRacingFileSystem(
                (mock) => {
                  if (strategy === "copy") {
                    refuseLinkTo(mock, target);
                  }
                },
                async (module) => {
                  await assert.rejects(
                    module.publishNewFile(target, Buffer.from("payload"), undefined, undefined, {
                      async afterFilePublish({ target: published }) {
                        await chmod(published, 0o700);
                      },
                    }),
                    {
                      message: /(?:Staged create file|Created file) changed during publication/,
                      modifiedFiles: [],
                      uncertainFiles: [target],
                    },
                  );
                },
                { native: strategy !== "atomic move" },
              ),
            );
            assert.equal(await readFile(target, "utf8"), "payload");
            assert.equal((await stat(target)).mode & 0o777, 0o700);
          });
        },
      );
    }
  },
);

nodeTest(
  "nested link rollback preserves changes to the target and staging",
  { skip: process.platform === "android" || process.platform === "win32" },
  async (t) => {
    for (const side of ["changed target", "changed staging"]) {
      await t.test(side, async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const publishRoot = join(root, "missing");
          const target = join(publishRoot, "file");
          const originalLstat = nodeFs.promises.lstat;
          const originalRename = nodeFs.promises.rename;
          const originalUnlink = nodeFs.promises.unlink;
          let armed = false;
          let stagedPath = "";
          let quarantined = "";
          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "lstat",
                async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                  if (armed && filePath(args[0]) === publishRoot) {
                    armed = false;
                    if (side === "changed target") {
                      await writeFile(target, "external payload");
                    }
                    throw new Error("forced published directory recheck failure");
                  }
                  return originalLstat(...args);
                },
              );
              mock.method(
                nodeFs.promises,
                "rename",
                async (...args: Readonly<Parameters<typeof originalRename>>) => {
                  await originalRename(...args);
                  if (filePath(args[0]) === target) {
                    quarantined = filePath(args[1]);
                  }
                },
              );
              mock.method(
                nodeFs.promises,
                "unlink",
                async (...args: Readonly<Parameters<typeof originalUnlink>>) => {
                  await originalUnlink(...args);
                  if (side === "changed staging" && filePath(args[0]) === quarantined) {
                    await chmod(stagedPath, 0o700);
                  }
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
                    armed = true;
                  },
                }),
                {
                  message:
                    side === "changed target"
                      ? /forced published directory recheck failure.*was preserved/s
                      : /forced published directory recheck failure.*Staged create file changed during rollback/s,
                  modifiedFiles: [],
                  uncertainFiles: [target],
                },
              );
            },
          );
          await assert.rejects(lstat(target), /ENOENT/);
          const preserved = side === "changed target" ? quarantined : stagedPath;
          assert.equal(
            await readFile(preserved, "utf8"),
            side === "changed target" ? "external payload" : "payload",
          );
          assert.equal((await stat(preserved)).mode & 0o100, side === "changed target" ? 0 : 0o100);
        });
      });
    }
  },
);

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
            process.env.FAKE_MV_MARKER = marker;
            process.env.FAKE_MV_LOG = log;
            process.env.FAKE_MV_TARGET = target;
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
  "nested create cleanup never follows a swapped directory entry to an unrelated path",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await mkdir(join(directory, "victim"));
      const victim = await realpath(join(directory, "victim"));
      const input = join(directory, "missing", "sub", "child.txt");
      const originalMkdir = nodeFs.promises.mkdir;
      const originalLstat = nodeFs.promises.lstat;
      let publishRoot = "";
      let subdirectory = "";
      let phase = "idle";

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              const [path] = args;
              const mkdirResult = await originalMkdir(...args);
              if (phase === "armed" && filePath(path) === subdirectory) {
                // Replace the just-claimed entry with a link to an unrelated directory.
                await rename(subdirectory, `${subdirectory}.saved`);
                await symlink(victim, subdirectory);
                phase = "move-root";
              }
              return mkdirResult;
            },
          );
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              // Then invalidate the reserved root, so the revalidation guarding it fails and
              // the cleanup branch for the new directory runs.
              if (phase === "move-root" && filePath(path) === publishRoot) {
                phase = "done";
                await rename(publishRoot, `${publishRoot}.moved`);
                await mkdir(publishRoot);
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          await assert.rejects(
            () =>
              module.publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
                afterRootReserve({ target }) {
                  publishRoot = target;
                  subdirectory = join(target, "sub");
                  phase = "armed";
                },
              }),
            /changed identity/,
          );
        },
      );

      // Following the swapped entry would have published into the unrelated directory, or
      // deleted it during cleanup.
      assert.equal((await lstat(victim)).isDirectory(), true);
      assert.deepEqual(await readdir(victim), []);
    });
  },
);

nodeTest(
  "nested publication recheck failure discards owned staging and preserves unrelated entries",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const keep = join(directory, "keep.txt");
      await writeFile(keep, "keep\n");
      const target = join(directory, "missing", "sub", "child.txt");
      let armed = false;

      await withRacingFileSystem(
        (mock) => {
          const access = nodeFs.promises.access;
          mock.method(
            nodeFs.promises,
            "access",
            async (...args: Readonly<Parameters<typeof access>>) => {
              if (armed) {
                throw Object.assign(new Error("forced directory access refusal"), {
                  code: "EACCES",
                });
              }
              return access(...args);
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(target);
          const prepared = await module.preparePlannedNestedFiles([
            { plan, bytes: Buffer.from("created\n") },
          ]);
          assert.equal((await lstat(prepared.container)).isDirectory(), true);
          armed = true;
          await assert.rejects(module.publishPreparedNestedFiles(prepared), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /Directory must be writable/);
            assert.doesNotMatch(error.message, /Cleanup was incomplete/);
            return true;
          });
          armed = false;
          await assert.rejects(lstat(plan.targetPath), /ENOENT/);
        },
      );

      assert.deepEqual(await readdir(directory), ["keep.txt"]);
      assert.equal(await readFile(keep, "utf8"), "keep\n");
    });
  },
);

nodeTest(
  "nested replacement move rollback refreshes staged identity before cleanup",
  { skip: process.platform === "win32" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const source = join(directory, "source.txt");
      const target = join(directory, "missing", "sub", "target.txt");
      let publishRoot = "";
      await writeFile(source, "before\n");
      const originalLstat = nodeFs.promises.lstat;
      let armed = false;
      let publishRootChecks = 0;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const stats = await originalLstat(...args);
              if (armed && filePath(args[0]) === publishRoot) {
                publishRootChecks += 1;
                if (publishRootChecks === 4) {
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
          const snapshot = await module.captureSnapshot(source);
          assert.ok(entry && snapshot);
          const plan = await module.planEntryMove(entry, target);
          publishRoot = dirname(dirname(plan.destination.targetPath));
          await assert.rejects(
            module.publishEntryMove(plan, { snapshot, bytes: Buffer.from("after\n") }, undefined, {
              beforeCommit() {
                armed = true;
              },
            }),
            (error: unknown) => {
              assert.ok(error instanceof Error);
              assert.match(error.message, /Published create directory changed identity/);
              assert.doesNotMatch(error.message, /Cleanup was incomplete/);
              return true;
            },
          );
        },
      );

      assert.equal(publishRootChecks, 4);
      assert.equal(await readFile(source, "utf8"), "before\n");
      assert.deepEqual(await readdir(directory), ["source.txt"]);
    });
  },
);

nodeTest(
  "nested replacement refresh does not adopt changed staged metadata",
  { skip: process.platform === "win32" || process.platform === "android" },
  async (t) => {
    for (const phase of ["successful move", "failed move", "failed with external staged link"]) {
      await t.test(phase, async () => {
        await inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const source = join(root, "source");
          const target = join(root, "missing", "file");
          const externalLink = join(root, "external-link");
          await writeFile(source, "original", { mode: 0o600 });
          let stagedPath = "";
          await withRacingFileSystem(
            () => {},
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
                      async beforeCommit() {
                        if (phase !== "successful move") {
                          if (phase === "failed move") {
                            await chmod(stagedPath, 0o700);
                          } else {
                            await link(stagedPath, externalLink);
                          }
                          throw new Error("forced move failure");
                        }
                      },
                      async beforeSourceDelete() {
                        await chmod(stagedPath, 0o700);
                      },
                    },
                  },
                },
              ]);
              stagedPath = join(prepared.staging, "file");
              await assert.rejects(
                module.publishPreparedNestedFiles(prepared),
                phase !== "successful move"
                  ? /forced move failure.*Cleanup was incomplete.*Staged create (?:entry|file) changed/s
                  : {
                      message: /Staged create file changed during publication/,
                      modifiedFiles: [target, source],
                    },
              );
              const remaining = phase !== "successful move" ? source : target;
              const removed = phase !== "successful move" ? target : source;
              await assert.rejects(lstat(removed), /ENOENT/);
              assert.equal(
                await readFile(remaining, "utf8"),
                phase !== "successful move" ? "original" : "edited",
              );
            },
          );
          assert.equal(await readFile(stagedPath, "utf8"), "edited");
          const linked = phase === "failed with external staged link";
          assert.equal(await existingText(externalLink), linked ? "edited" : null);
          const stagedStats = await lstat(stagedPath);
          assert.equal(stagedStats.mode & 0o777, linked ? 0o600 : 0o700);
          assert.equal(stagedStats.nlink, phase === "failed move" ? 1 : 2);
        });
      });
    }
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
                process.env.FAKE_MV_MARKER = marker;
                process.env.FAKE_MV_TARGET = target;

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
                  process.env.FAKE_MV_LOG = log;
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

for (const linkCode of ["EIO", "EACCES"]) {
  nodeTest(
    `${linkCode === "EIO" ? "create failure" : "exclusive-create fallback success"} discloses an unverifiable temporary file`,
    { skip: process.platform === "android" },
    async () => {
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
            if (linkCode === "EIO") {
              // Exhaustive link-error variants reject EIO without publishing, or verify the EACCES fallback below.
              // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
              await assertFailure(
                operation,
                /the temporary create file's cleanup failed and its final state is unknown; it may remain at .* or elsewhere, or only leftover temporary directories may remain/s,
              );
              // Exhaustive link-error variants must leave no target when EIO prevents publication.
              // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
              await assert.rejects(lstat(join(directory, "file")), /ENOENT/);
            } else {
              // Exhaustive link-error variants verify the exclusive-write fallback's published bytes.
              // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
              assert.equal(await readFile(join(directory, "file"), "utf8"), "secret\n");
              // Exhaustive link-error variants must disclose the fallback publication mechanism.
              // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
              assert.match(result.summary, /used exclusive write publication/);
              // Exhaustive link-error variants must disclose uncertain temporary-link cleanup.
              // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
              assert.match(
                result.summary,
                /temporary link's cleanup failed and its final state is unknown/,
              );
            }
          },
        );
        assert(failed);
      });
    },
  );
}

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
  "nested fallback verifies the copy across hooks and retains pre-write edits or the primary abort",
  {
    skip: process.platform === "android",
  },
  async (t) => {
    for (const race of [
      "no hook",
      "after hook",
      "initial edit",
      "quarantine edit",
      "abort and bad close",
    ] as const) {
      await t.test(race, async () =>
        inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const target = join(root, "missing", "file");
          const controller = new AbortController();
          const originalOpen = nodeFs.promises.open;
          const originalRename = nodeFs.promises.rename;
          let reads = 0;
          await withRacingFileSystem(
            (mock) => {
              refuseLinkTo(mock, target);
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Parameters<typeof originalOpen>) => {
                  const handle = await originalOpen(...args);
                  if (filePath(args[0]) !== target) {
                    return handle;
                  }
                  if (typeof args[1] === "number") {
                    reads++;
                  }
                  if (args[1] !== "wx" || race === "no hook" || race === "after hook") {
                    return handle;
                  }
                  const originalStat = handle.stat.bind(handle);
                  const close = handle.close.bind(handle);
                  mock.method(
                    handle,
                    "stat",
                    async (...statArgs: Parameters<typeof originalStat>) => {
                      const stats = await originalStat(...statArgs);
                      if (race === "initial edit") {
                        await writeFile(target, "outside");
                      }
                      controller.abort();
                      return stats;
                    },
                  );
                  mock.method(handle, "close", async () => {
                    await close();
                    throw new Error("secondary close failure");
                  });
                  return handle;
                },
              );
              mock.method(
                nodeFs.promises,
                "rename",
                async (...args: Parameters<typeof originalRename>) => {
                  if (filePath(args[0]) === target && race === "quarantine edit") {
                    await writeFile(target, "outside");
                  }
                  await originalRename(...args);
                },
              );
            },
            async (module) => {
              const plan = await module.planNewFile(target);
              const prepared = await module.preparePlannedNestedFiles(
                [{ plan, bytes: Buffer.from("payload") }],
                undefined,
                race === "after hook"
                  ? { afterFilePublish: () => writeFile(target, "outside") }
                  : undefined,
              );
              const result = await module
                .publishPreparedNestedFiles(prepared, controller.signal)
                .then(
                  (warnings) => ({ message: warnings.join(" "), uncertain: [] }),
                  (error: unknown) => {
                    assert(error instanceof Error);
                    return {
                      message: error.message,
                      uncertain: "uncertainFiles" in error ? error.uncertainFiles : [],
                    };
                  },
                );
              const expected = {
                "no hook": {
                  pattern: /exclusive create fallback/,
                  target: "payload",
                  reads: 1,
                  uncertain: [],
                },
                "after hook": {
                  pattern: /Created file changed/,
                  target: "outside",
                  reads: 2,
                  uncertain: [target],
                },
                "initial edit": {
                  pattern: /Created file path changed/,
                  target: "outside",
                  reads: 0,
                  uncertain: [target],
                },
                "quarantine edit": {
                  pattern: /Operation aborted.*Cleanup was incomplete/s,
                  target: null,
                  reads: 0,
                  uncertain: [target],
                },
                "abort and bad close": {
                  pattern: /Operation aborted before file content was committed/,
                  target: null,
                  reads: 0,
                  uncertain: [],
                },
              }[race];
              assert.doesNotMatch(result.message, /secondary close failure/);
              assert.match(result.message, expected.pattern);
              assert.deepEqual(result.uncertain, expected.uncertain);
              assert.equal(await existingText(target), expected.target);
              const siblings = nodeFs.existsSync(dirname(target))
                ? await readdir(dirname(target))
                : [];
              const quarantine = siblings.find((name) => name.endsWith(".tmpdir"));
              assert.equal(
                quarantine === undefined
                  ? null
                  : await existingText(join(dirname(target), quarantine, "entry")),
                race === "quarantine edit" ? "outside" : null,
              );
              assert.equal(reads, expected.reads);
            },
          );
        }),
      );
    }
  },
);

nodeTest(
  "nested publication refuses missing ownership before reservation and reports vanished reserved directories",
  async (t) => {
    for (const race of ["missing identities", "reserved directory moved"] as const) {
      await t.test(race, async () =>
        inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const target = join(root, "new", "file");
          const escaped = join(root, "escaped");
          const plan = await planNewFile(target);
          let reserved = false;
          const prepared = await preparePlannedNestedFiles(
            [{ plan, bytes: Buffer.from("payload") }],
            undefined,
            {
              async afterRootReserve({ target: reservedRoot }) {
                reserved = true;
                if (race === "reserved directory moved") {
                  await rename(reservedRoot, escaped);
                  throw new Error("injected reservation failure");
                }
              },
            },
          );
          if (race === "missing identities") {
            prepared.stagedIdentities = undefined;
          }
          await assert.rejects(
            publishPreparedNestedFiles(prepared),
            race === "missing identities"
              ? /Staged create identities were not recorded/
              : /injected reservation failure.*Cleanup was incomplete.*location is uncertain/s,
          );
          assert.equal(reserved, race === "reserved directory moved");
          await assert.rejects(lstat(target), /ENOENT/);
          assert.deepEqual(
            await readdir(root),
            race === "reserved directory moved" ? ["escaped"] : [],
          );
        }),
      );
    }
  },
);

nodeTest(
  "discard compatibility resets cannot start a second in-flight staging cleanup",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const arrived = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      let staging = "";
      let attempts = 0;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Parameters<typeof originalRename>) => {
              if (filePath(args[0]) === staging && ++attempts === 1) {
                arrived.resolve(undefined);
                await release.promise;
              }
              await originalRename(...args);
            },
          );
        },
        async () => {
          const plan = await planNewFile(join(directory, "new", "file"));
          const prepared = await preparePlannedNestedFiles([
            { plan, bytes: Buffer.from("payload") },
          ]);
          staging = prepared.staging;
          const first = discardPreparedNestedFiles(prepared);
          await arrived.promise;
          prepared.discardAttempted = false;
          try {
            assert.equal(prepared.discardAttempted, true);
            await discardPreparedNestedFiles(prepared);
          } finally {
            release.resolve(undefined);
            await first;
          }
          assert.equal(attempts, 1);
          await assert.rejects(lstat(prepared.container), /ENOENT/);
        },
      );
    });
  },
);
nodeTest(
  "staging rejects missing expected empty directories and avoids opening substituted files",
  async (t) => {
    for (const race of ["empty directory escaped", "same-byte file substituted"] as const) {
      await t.test(race, async () =>
        inTemporaryDirectory(async (directory) => {
          const root = await realpath(directory);
          const escaped = join(root, "escaped");
          const destination = `${root}/missing/walk/../file`;
          const bytes = Buffer.from("payload");
          const originalOpen = nodeFs.promises.open;
          const originalLstat = nodeFs.promises.lstat;
          let newPath = "";
          let reads = 0;
          let moved = false;
          await withRacingFileSystem(
            (mock) => {
              mock.method(
                nodeFs.promises,
                "lstat",
                async (...args: Parameters<typeof originalLstat>) => {
                  if (!moved && filePath(args[0]) === newPath) {
                    await rename(newPath, escaped);
                    await writeFile(newPath, bytes);
                    moved = true;
                  }
                  return originalLstat(...args);
                },
              );
              mock.method(
                nodeFs.promises,
                "open",
                async (...args: Parameters<typeof originalOpen>) => {
                  if (moved && filePath(args[0]) === newPath) {
                    reads++;
                  }
                  return originalOpen(...args);
                },
              );
            },
            async (module) => {
              const plan = await module.planNewFile(destination);
              const preparing = module.preparePlannedNestedFiles([{ plan, bytes }], undefined, {
                async deferParentSync(path) {
                  if (race === "empty directory escaped" && basename(path) === "walk") {
                    await rename(path, escaped);
                    moved = true;
                  }
                },
                beforeDirectoryPublish({ staging }) {
                  if (race === "same-byte file substituted") {
                    newPath = join(staging, "file");
                  }
                },
              });
              const emptyDirectory = race === "empty directory escaped";
              await assert.rejects(
                preparing.then((prepared) => module.publishPreparedNestedFiles(prepared)),
                emptyDirectory
                  ? /Staged create tree is incomplete/
                  : /Staged create file changed before publish/,
              );
              assert.equal((await lstat(escaped)).isDirectory(), emptyDirectory);
              assert.equal(await existingText(newPath), emptyDirectory ? null : "payload");
              assert.equal(
                emptyDirectory ? null : await readFile(escaped, "utf8"),
                emptyDirectory ? null : "payload",
              );
              assert.equal(reads, 0);
              assert.equal(moved, true);
              await assert.rejects(lstat(join(root, "missing")), /ENOENT/);
            },
          );
        }),
      );
    }
  },
);

nodeTest(
  "nested move uses the reserved traversal directory without trying to create it again",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const root = await realpath(directory);
      const source = join(root, "source");
      const walk = join(root, "new", "walk");
      const target = join(root, "new", "file");
      const originalMkdir = nodeFs.promises.mkdir;
      const originalOpen = nodeFs.promises.open;
      await writeFile(source, "original");
      let reservations = 0;
      let bodyReads = 0;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Parameters<typeof originalMkdir>) => {
              if (filePath(args[0]) === walk) {
                reservations++;
              }
              return originalMkdir(...args);
            },
          );
          mock.method(nodeFs.promises, "open", (...args: Parameters<typeof originalOpen>) => {
            if ([source, target].includes(filePath(args[0]))) {
              bodyReads++;
              return Promise.reject(
                Object.assign(new Error("pure move cannot read the file"), { code: "EACCES" }),
              );
            }
            return originalOpen(...args);
          });
        },
        async (module) => {
          const entry = await module.captureEntrySnapshot(source);
          assert(entry);
          const plan = await module.planEntryMove(entry, `${walk}/../file`);
          assert.deepEqual(await module.publishEntryMove(plan), []);
          assert.equal(reservations, 1);
          assert.equal(bodyReads, 0);
          assert.equal(await readFile(`${walk}/../file`, "utf8"), "original");
          await assert.rejects(lstat(source), /ENOENT/);
        },
      );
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
