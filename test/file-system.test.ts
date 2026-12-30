import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import nodeFs, { constants } from "node:fs";
import {
  chmod,
  link as hardLink,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  captureEntrySnapshot,
  captureSnapshot,
  PartialCreatePublishError,
  planEntryMove,
  planNewFile,
  preparePlannedNestedFiles,
  PublicationError,
  publishEntryDelete,
  publishEntryMove,
  publishNewFile,
  publishPreparedNestedFiles,
  publishReplacement,
} from "../src/file-system.ts";
import { FILE_IO_CONCURRENCY } from "../src/fs/contracts.ts";
import { PrivateEntryChangedError } from "../src/fs/errors.ts";
import {
  assertPreparedFileCurrent,
  DirtyParentSyncTracker,
  readStableFile,
  readStableRegularEntry,
  sameIdentity,
} from "../src/fs/observation.ts";
import { assertNewFilePlanCurrent, assertNewFileTargetAbsent } from "../src/fs/planning.ts";
import { clonePrivateFile } from "../src/fs/platform.ts";
import { preparePrivateCopy } from "../src/fs/preparation.ts";
import {
  assertEntryParentCurrent,
  assertLinkedTargetCurrent,
  assertSafeToReplace,
  assertSnapshotCurrent,
} from "../src/fs/snapshot.ts";

type OpenArgs = Parameters<typeof open>;
type StatArgs = Parameters<typeof lstat>;

const execText = promisify(execFile);

async function withFsMocks(t: TestContext, run: () => Promise<void>): Promise<void> {
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

async function fixture(run: (directory: string) => Promise<void>): Promise<void> {
  const temporary = await mkdtemp(join(tmpdir(), "pi-entry-test-"));
  const directory = await realpath(temporary);
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function longParent(directory: string, length: number): Promise<string> {
  let parent = directory;
  let remaining = length - Buffer.byteLength(parent);
  while (remaining > 0) {
    let segmentLength = Math.min(200, remaining - 1);
    if (remaining - segmentLength - 1 === 1) {
      segmentLength--;
    }
    assert(segmentLength > 0);
    parent = join(parent, "p".repeat(segmentLength));
    remaining -= segmentLength + 1;
  }
  await mkdir(parent, { recursive: true });
  return parent;
}

function outcome(modifiedFiles: readonly string[], uncertainFiles: readonly string[]) {
  return (error: unknown): error is PublicationError => {
    assert.ok(error instanceof PublicationError);
    assert.deepEqual(error.modifiedFiles, modifiedFiles);
    assert.deepEqual(error.uncertainFiles, uncertainFiles);
    return true;
  };
}

function withErrorCode(message: RegExp, code: string) {
  return (error: unknown): boolean => {
    assert(error instanceof Error);
    assert.match(error.message, message);
    const cause = error.cause;
    assert(cause instanceof Error && "code" in cause);
    assert.equal(cause.code, code);
    return true;
  };
}

nodeTest(
  "replacement errors distinguish no commit, unverified publication and verified cleanup failure",
  async (t) => {
    for (const phase of ["beforeRename", "afterRename", "beforeRecoveryCleanup"] as const) {
      await t.test(phase, async () => {
        await fixture(async (directory) => {
          const path = join(directory, phase);
          const failure = new Error("fixture observer failed");
          await writeFile(path, "old");
          const snapshot = await captureSnapshot(path);
          assert.ok(snapshot);
          await assert.rejects(
            publishReplacement(snapshot, Buffer.from("new"), undefined, {
              [phase]: () => {
                throw failure;
              },
            }),
            (error: unknown) => {
              assert(
                outcome(
                  phase === "beforeRecoveryCleanup" ? [path] : [],
                  phase === "afterRename" ? [path] : [],
                )(error),
              );
              // Publication context may add Error wrappers; the original failure must remain reachable.
              let cause: unknown = error;
              while (cause instanceof Error && cause.cause !== undefined) {
                cause = cause.cause;
              }
              assert.equal(cause, failure);
              return true;
            },
          );
          assert.equal(await readFile(path, "utf8"), phase === "beforeRename" ? "old" : "new");
        });
      });
    }
  },
);

nodeTest(
  "replacement retains concurrent macOS resource-fork writes on the original inode",
  {
    skip: process.platform !== "darwin",
  },
  async () => {
    await fixture(async (directory) => {
      const path = join(directory, "file");
      await writeFile(path, "old");
      await execText("/usr/bin/xattr", ["-w", "com.apple.ResourceFork", "original metadata", path]);
      const writer = await open(`${path}/..namedfork/rsrc`, "r+");
      try {
        const snapshot = await captureSnapshot(path);
        assert.ok(snapshot);
        let retained = "";
        await assert.rejects(
          publishReplacement(snapshot, Buffer.from("new"), undefined, {
            afterRename: async ({ recovery }) => {
              retained = recovery;
              await writer.writeFile("NEW EXTERNAL DATA");
              await writer.sync();
            },
          }),
          (error: unknown) => {
            assert(outcome([path], [])(error));
            assert.match(
              error.message,
              /File versions changed during commit: .*The edit was published to the target; no automatic rollback/,
            );
            assert.ok(error.message.includes(retained));
            return true;
          },
        );
        assert.equal(await readFile(path, "utf8"), "new");
        assert.equal(await readFile(retained, "utf8"), "old");
        assert.equal(
          (
            await execText("/usr/bin/xattr", ["-p", "com.apple.ResourceFork", retained])
          ).stdout.trim(),
          "NEW EXTERNAL DATA",
        );
        assert.equal(
          (await execText("/usr/bin/xattr", ["-p", "com.apple.ResourceFork", path])).stdout.trim(),
          "original metadata",
        );
      } finally {
        await writer.close();
      }
    });
  },
);

for (const phase of ["afterRename", "beforeRecoveryCleanup"] as const) {
  nodeTest(
    `replacement retains descriptor xattr writes in ${phase}`,
    { skip: process.platform !== "darwin" },
    async () => {
      await fixture(async (directory) => {
        const path = join(directory, "file");
        const attribute = "com.pi-apply-edits.test";
        await writeFile(path, "old");
        await execText("/usr/bin/xattr", ["-w", attribute, "original", path]);
        const writer = await open(path, "r+");
        try {
          const snapshot = await captureSnapshot(path);
          assert.ok(snapshot);
          let retained = "";
          const publication = publishReplacement(snapshot, Buffer.from("new"), undefined, {
            [phase]: async ({ recovery }: { readonly recovery: string }) => {
              retained = recovery;
              const before = await writer.stat({ bigint: true });
              // An ordinary writer holds the original inode, without knowing the recovery path.
              const exited: readonly unknown[] = await once(
                spawn(
                  "python3",
                  [
                    "-c",
                    `
import ctypes
libc = ctypes.CDLL(None, use_errno=True)
value = b"external metadata"
assert libc.fsetxattr(3, b"${attribute}", value, len(value), 0, 0) == 0, ctypes.get_errno()
`,
                  ],
                  { stdio: ["ignore", "ignore", "inherit", writer.fd] },
                ),
                "exit",
              );
              assert.equal(exited[0], 0);
              const after = await writer.stat({ bigint: true });
              assert.equal(after.mtimeNs, before.mtimeNs);
              assert.notEqual(after.ctimeNs, before.ctimeNs);
            },
          });
          if (phase === "afterRename") {
            // Exhaustive replacement phases require a conflict receipt here or retained-metadata warnings below.
            // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
            await assert.rejects(publication, (error: unknown) => {
              assert(outcome([path], [])(error));
              assert.match(error.message, /File versions changed during commit/);
              assert.ok(error.message.includes(retained));
              return true;
            });
          } else {
            const warnings = await publication;
            const preserved = /preserved at (.+)$/.exec(warnings.join(" "))?.[1];
            // Exhaustive replacement phases require warnings to identify the retained recovery inode.
            // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
            assert.ok(
              preserved !== undefined && preserved.length > 0,
              "cleanup must report the retained metadata",
            );
            retained = preserved;
          }
          assert.equal(await readFile(path, "utf8"), "new");
          assert.equal(await readFile(retained, "utf8"), "old");
          assert.equal((await writer.stat()).nlink, 1);
          assert.equal(
            (await execText("/usr/bin/xattr", ["-p", attribute, retained])).stdout.trim(),
            "external metadata",
          );
          assert.equal(
            (await execText("/usr/bin/xattr", ["-p", attribute, path])).stdout.trim(),
            "original",
          );
        } finally {
          await writer.close();
        }
      });
    },
  );
}

nodeTest("post-commit cancellation keeps a verified replacement receipt", async () => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    await writeFile(path, "old");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);
    const abort = new AbortController();
    await publishReplacement(snapshot, Buffer.from("new"), abort.signal, {
      afterRename: () => abort.abort(),
    });
    assert.equal(await readFile(path, "utf8"), "new");
  });
});

nodeTest(
  "single create reports an unverified committed entry without inventing a verified path",
  async () => {
    await fixture(async (directory) => {
      const path = join(directory, "file");
      await assert.rejects(
        publishNewFile(path, Buffer.from("new"), undefined, await planNewFile(path), {
          afterFilePublish: () => {
            throw new Error("fixture observer failed");
          },
        }),
        outcome([], [path]),
      );
      assert.equal(await readFile(path, "utf8"), "new");
    });
  },
);

nodeTest(
  "grouped partial creation separates verified files from claimed but unverified entries",
  async () => {
    await fixture(async (directory) => {
      const first = join(directory, "new", "first");
      const second = join(directory, "new", "second");
      const prepared = await preparePlannedNestedFiles(
        [
          { plan: await planNewFile(first), bytes: Buffer.from("first") },
          { plan: await planNewFile(second), bytes: Buffer.from("second") },
        ],
        undefined,
        {
          afterFilePublish: ({ target }) => {
            if (target === second) {
              throw new Error("fixture observer failed");
            }
          },
        },
      );
      await assert.rejects(publishPreparedNestedFiles(prepared), (error: unknown) => {
        assert.ok(error instanceof PartialCreatePublishError);
        assert.equal(error.publishedFiles, 2);
        return outcome([first], [second])(error);
      });
      assert.equal(await readFile(first, "utf8"), "first");
      assert.equal(await readFile(second, "utf8"), "second");
    });
  },
);

nodeTest("delete removes only a regular entry and never accepts a directory", async () => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    await writeFile(path, "old");
    const entry = await captureEntrySnapshot(path);
    assert.ok(entry);
    await publishEntryDelete(entry);
    await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.deepEqual(await readdir(directory), []);
    await assert.rejects(captureEntrySnapshot(directory), /not a regular file or symbolic link/);
  });
});

nodeTest("delete of dangling and directory symlinks preserves their targets", async () => {
  await fixture(async (directory) => {
    const target = join(directory, "target");
    await mkdir(target);
    await writeFile(join(target, "kept"), "keep");
    await Promise.all(
      ["target", "missing"].map(async (name) => {
        const path = join(directory, `link-${name}`);
        await symlink(name, path);
        const entry = await captureEntrySnapshot(path);
        assert.ok(entry?.symbolicLink === true);
        await publishEntryDelete(entry);
        await assert.rejects(lstat(path), { code: "ENOENT" });
      }),
    );
    assert.equal(await readFile(join(target, "kept"), "utf8"), "keep");
  });
});

nodeTest(
  "delete cancellation before commit and failure after commit report different outcomes",
  async () => {
    await fixture(async (directory) => {
      const path = join(directory, "file");
      await writeFile(path, "old");
      const entry = await captureEntrySnapshot(path);
      assert.ok(entry);
      const abort = new AbortController();
      await assert.rejects(
        publishEntryDelete(entry, abort.signal, { beforeCommit: () => abort.abort() }),
        outcome([], []),
      );
      assert.equal(await readFile(path, "utf8"), "old");
      await assert.rejects(
        publishEntryDelete(entry, undefined, {
          afterCommit: () => {
            throw new Error("cleanup unavailable");
          },
        }),
        outcome([path], []),
      );
      await assert.rejects(lstat(path), { code: "ENOENT" });
      const retainedDirectory = (await readdir(directory))[0];
      assert(retainedDirectory !== undefined);
      assert.equal(await readFile(join(directory, retainedDirectory, "entry"), "utf8"), "old");
    });
  },
);

nodeTest(
  "delete keeps its committed receipt when retained-entry cleanup is already complete",
  async () => {
    await fixture(async (directory) => {
      const path = join(directory, "file");
      await writeFile(path, "old");
      const entry = await captureEntrySnapshot(path);
      assert.ok(entry);
      await assert.rejects(
        publishEntryDelete(entry, undefined, {
          afterCommit: async () => {
            const retainedDirectory = (await readdir(directory))[0];
            assert(retainedDirectory !== undefined);
            await rm(join(directory, retainedDirectory, "entry"));
          },
        }),
        (error: unknown) => {
          assert(outcome([path], [])(error));
          assert.match(error.message, /cleanup could not be verified/);
          return true;
        },
      );
      assert.deepEqual(await readdir(directory), []);
    });
  },
);

nodeTest("pure move preserves inode, exact bytes and source metadata", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "target");
    const bytes = Buffer.from("\ufeffone\r\ntwo");
    await writeFile(source, bytes, { mode: 0o751 });
    const before = await stat(source, { bigint: true });
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    await publishEntryMove(await planEntryMove(entry, target));
    await assert.rejects(lstat(source), { code: "ENOENT" });
    assert.deepEqual(await readFile(target), bytes);
    const after = await stat(target, { bigint: true });
    for (const key of ["ino", "dev", "mode", "uid", "gid", "mtimeNs", "nlink"] as const) {
      assert.equal(after[key], before[key]);
    }
    assert.deepEqual(await readdir(directory), ["target"]);
  });
});

nodeTest("entry paths canonicalize their parent without dereferencing a final link", async () => {
  await fixture(async (directory) => {
    const parent = join(directory, "parent");
    await mkdir(parent);
    await symlink("parent", join(directory, "alias"));
    await symlink("missing", join(parent, "source"));
    const entry = await captureEntrySnapshot(join(directory, "alias", "source"));
    assert.ok(entry);
    assert.equal(entry.actualPath, join(parent, "source"));
    assert.ok(entry.symbolicLink);
    await publishEntryMove(await planEntryMove(entry, join(directory, "target")));
    assert.equal(await readlink(join(directory, "target")), "missing");
    assert.equal((await lstat(join(directory, "target"), { bigint: true })).ino, entry.stats.ino);
    await assert.rejects(lstat(join(parent, "source")), { code: "ENOENT" });
  });
});

nodeTest("move never overwrites a destination present at planning or publication", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "target");
    await writeFile(source, "source");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const plan = await planEntryMove(entry, target);
    await writeFile(target, "keep");
    await assert.rejects(planEntryMove(entry, target), /already exists/);
    await assert.rejects(publishEntryMove(plan), outcome([], []));
    assert.equal(await readFile(target, "utf8"), "keep");
    assert.equal(await readFile(source, "utf8"), "source");
  });
});

nodeTest("move rejects cross-device plans before publication", async (t) => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    await writeFile(source, "source");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    if ((await stat("/dev", { bigint: true })).dev === entry.stats.dev) {
      t.skip("no second device available");
      return;
    }
    await assert.rejects(
      planEntryMove(entry, `/dev/pi-entry-test-${process.pid}`, undefined, true),
      /Cross-device moves are not supported/,
    );
    assert.equal(await readFile(source, "utf8"), "source");
  });
});

nodeTest("move cancellation before publication leaves the source untouched", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "target");
    await writeFile(source, "source");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const plan = await planEntryMove(entry, target);
    const abort = new AbortController();
    await assert.rejects(
      publishEntryMove(plan, undefined, abort.signal, { beforeCommit: () => abort.abort() }),
      outcome([], []),
    );
    assert.equal(await readFile(source, "utf8"), "source");
    await assert.rejects(lstat(target), { code: "ENOENT" });
  });
});

nodeTest("pure respelling honours cancellation in beforeCommit", async (t) => {
  await fixture(async (directory) => {
    const source = join(directory, "readme.md");
    const target = join(directory, "README.md");
    await writeFile(source, "source\n");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const plan = await planEntryMove(entry, target);
    if (plan.respelling !== true) {
      t.skip("requires a case-insensitive temporary directory");
      return;
    }
    const abort = new AbortController();
    await assert.rejects(
      publishEntryMove(plan, undefined, abort.signal, { beforeCommit: () => abort.abort() }),
      outcome([], []),
    );
    assert.deepEqual(await readdir(directory), ["readme.md"]);
    assert.equal(await readFile(source, "utf8"), "source\n");
  });
});

nodeTest("pure respelling preserves a symbolic-link entry", async (t) => {
  await fixture(async (directory) => {
    const source = join(directory, "link");
    const target = join(directory, "LINK");
    await symlink("missing", source);
    if (!(await lstat(target).catch(() => undefined))) {
      t.skip("requires a case-insensitive temporary directory");
      return;
    }
    const entry = await captureEntrySnapshot(target);
    assert.ok(entry);
    assert.equal(entry.actualPath, source);
    const plan = await planEntryMove(entry, target);
    assert.equal(plan.respelling, true);
    assert.deepEqual(await publishEntryMove(plan), []);
    assert.deepEqual(await readdir(directory), ["LINK"]);
    assert.equal(await readlink(target), "missing");
    assert.equal((await lstat(target, { bigint: true })).ino, entry.stats.ino);
  });
});

nodeTest(
  "link capture recovers the stored spelling when readdir reports an unknown type",
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "link");
      const alternate = join(directory, "LINK");
      await symlink("missing", source);
      if (!(await lstat(alternate).catch(() => undefined))) {
        t.skip("requires a case-insensitive temporary directory");
        return;
      }
      const dirents = await readdir(directory, { withFileTypes: true });
      const dirent = dirents.find((entry) => entry.name === "link");
      assert(dirent);
      t.mock.method(dirent, "isSymbolicLink", () => false);
      t.mock.method(nodeFs.promises, "readdir", async () => dirents);
      await withFsMocks(t, async () => {
        const entry = await captureEntrySnapshot(alternate);
        assert(entry);
        assert.equal(entry.actualPath, source);
        assert.equal(entry.linkTarget?.toString(), "missing");
      });
    });
  },
);

nodeTest(
  "content respelling rejects external writes in beforeCommit without renaming",
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "readme.md");
      const target = join(directory, "README.md");
      await writeFile(source, "old\n");
      const entry = await captureEntrySnapshot(source);
      const snapshot = await captureSnapshot(source);
      assert.ok(entry && snapshot);
      const plan = await planEntryMove(entry, target);
      if (plan.respelling !== true) {
        t.skip("requires a case-insensitive temporary directory");
        return;
      }
      await assert.rejects(
        publishEntryMove(plan, { snapshot, bytes: Buffer.from("requested\n") }, undefined, {
          beforeCommit: async () => {
            assert.equal(await readFile(source, "utf8"), "requested\n");
            await writeFile(source, "external\n");
          },
        }),
        (error: unknown) => {
          assert(outcome([source], [])(error));
          assert.match(error.message, /changed before.*respelling/i);
          assert.doesNotMatch(error.message, /No changes were written/);
          return true;
        },
      );
      assert.deepEqual(await readdir(directory), ["readme.md"]);
      assert.equal(await readFile(source, "utf8"), "external\n");
    });
  },
);

nodeTest("content respelling cancellation retains the earlier committed content", async (t) => {
  await fixture(async (directory) => {
    const source = join(directory, "readme.md");
    const target = join(directory, "README.md");
    await writeFile(source, "old\n");
    const entry = await captureEntrySnapshot(source);
    const snapshot = await captureSnapshot(source);
    assert.ok(entry && snapshot);
    const plan = await planEntryMove(entry, target);
    if (plan.respelling !== true) {
      t.skip("requires a case-insensitive temporary directory");
      return;
    }
    const abort = new AbortController();
    await assert.rejects(
      publishEntryMove(plan, { snapshot, bytes: Buffer.from("requested\n") }, abort.signal, {
        beforeCommit: () => abort.abort(),
      }),
      (error: unknown) => {
        assert(outcome([source], [])(error));
        assert.match(error.message, /aborted.*content change was already published/i);
        return true;
      },
    );
    assert.deepEqual(await readdir(directory), ["readme.md"]);
    assert.equal(await readFile(source, "utf8"), "requested\n");
  });
});

nodeTest("pure respelling applies APFS sharp-S case folding", async (t) => {
  await fixture(async (directory) => {
    const source = join(directory, "straße.md");
    const target = join(directory, "STRAẞE.md");
    await writeFile(source, "source\n");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const folded = await lstat(target, { bigint: true }).catch(() => undefined);
    if (!folded || folded.ino !== entry.stats.ino) {
      t.skip("requires a filesystem that folds sharp-S case like APFS");
      return;
    }
    const plan = await planEntryMove(entry, target);
    assert.equal(plan.respelling, true);
    assert.deepEqual(await publishEntryMove(plan), []);
    assert.deepEqual(await readdir(directory), ["STRAẞE.md"]);
    assert.equal(await readFile(target, "utf8"), "source\n");
    assert.equal((await lstat(target, { bigint: true })).ino, entry.stats.ino);
  });
});

nodeTest("edited move accepts a case variant of its source path", async (t) => {
  await fixture(async (directory) => {
    const canonical = join(directory, "File.txt");
    const input = join(directory, "file.txt");
    const target = join(directory, "moved.txt");
    await writeFile(canonical, "before\n");
    const canonicalStats = await lstat(canonical, { bigint: true });
    const folded = await lstat(input, { bigint: true }).catch(() => undefined);
    if (!folded || folded.dev !== canonicalStats.dev || folded.ino !== canonicalStats.ino) {
      t.skip("requires a case-insensitive temporary directory");
      return;
    }
    const entry = await captureEntrySnapshot(input);
    const snapshot = await captureSnapshot(input);
    assert.ok(entry && snapshot);
    assert.equal(entry.actualPath, canonical);
    assert.equal(snapshot.actualPath, canonical);
    const plan = await planEntryMove(entry, target);
    assert.deepEqual(await publishEntryMove(plan, { snapshot, bytes: Buffer.from("after\n") }), []);
    assert.equal(await readFile(target, "utf8"), "after\n");
    await assert.rejects(lstat(canonical), /ENOENT/);
  });
});

nodeTest("move finishes source removal after a post-publication abort", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "target");
    await writeFile(source, "source");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const abort = new AbortController();
    await publishEntryMove(await planEntryMove(entry, target), undefined, abort.signal, {
      afterCommit: () => abort.abort(),
    });
    await assert.rejects(lstat(source), { code: "ENOENT" });
    assert.equal(await readFile(target, "utf8"), "source");
  });
});

nodeTest("content move preserves source metadata and uses provided bytes", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "new", "deeper", "target");
    await writeFile(source, "old", { mode: 0o751 });
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const plan = await planEntryMove(entry, target);
    const snapshot = await captureSnapshot(source);
    assert.ok(snapshot);
    const bytes = Buffer.from("\ufeffnew\r\nlast");
    await publishEntryMove(plan, { snapshot, bytes });
    await assert.rejects(lstat(source), { code: "ENOENT" });
    assert.deepEqual(await readFile(target), bytes);
    const after = await stat(target, { bigint: true });
    for (const key of ["mode", "uid", "gid"] as const) {
      assert.equal(after[key], snapshot.stats[key]);
    }
    assert.equal(after.nlink, 1n);
    assert.deepEqual(await readdir(directory), ["new"]);
  });
});

nodeTest(
  "content move failures leave original content intact and report only a published destination",
  async () => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const target = join(directory, "target");
      await writeFile(source, "old");
      const entry = await captureEntrySnapshot(source);
      assert.ok(entry);
      const plan = await planEntryMove(entry, target);
      const snapshot = await captureSnapshot(source);
      assert.ok(snapshot);
      const replacement = { snapshot, bytes: Buffer.from("new") };
      await writeFile(target, "keep");
      await assert.rejects(publishEntryMove(plan, replacement), outcome([], []));
      assert.equal(await readFile(target, "utf8"), "keep");
      assert.equal(await readFile(source, "utf8"), "old");
      await rm(target);
      await assert.rejects(
        publishEntryMove(plan, replacement, undefined, {
          beforeSourceDelete: () => {
            throw new Error("source removal unavailable");
          },
        }),
        outcome([target], []),
      );
      assert.equal(await readFile(target, "utf8"), "new");
      assert.equal(await readFile(source, "utf8"), "old");
    });
  },
);

nodeTest(
  "content moves preserve macOS ACLs and extended attributes",
  { skip: process.platform !== "darwin" },
  async () => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const target = join(directory, "target");
      await writeFile(source, "old");
      await execText("/usr/bin/xattr", ["-w", "com.pi-apply-edits.test", "kept", source]);
      await execText("/bin/chmod", ["+a", "everyone allow readattr", source]);
      const entry = await captureEntrySnapshot(source);
      assert.ok(entry);
      const plan = await planEntryMove(entry, target);
      const snapshot = await captureSnapshot(source);
      assert.ok(snapshot);
      await publishEntryMove(plan, { snapshot, bytes: Buffer.from("new") });
      assert.equal(
        (await execText("/usr/bin/xattr", ["-p", "com.pi-apply-edits.test", target])).stdout.trim(),
        "kept",
      );
      assert.match((await execText("/bin/ls", ["-le", target])).stdout, /everyone allow readattr/);
      await execText("/bin/chmod", ["-N", target]);
    });
  },
);

nodeTest(
  "mixed grouped moves and creates share a prebuilt missing root and truthful partial receipt",
  async () => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const target = join(directory, "new", "moved");
      const created = join(directory, "new", "created");
      await writeFile(source, "source");
      const entry = await captureEntrySnapshot(source);
      assert.ok(entry);
      const move = await planEntryMove(entry, target);
      const prepared = await preparePlannedNestedFiles(
        [
          { plan: move.destination, bytes: Buffer.alloc(0), move: { entry } },
          { plan: await planNewFile(created), bytes: Buffer.from("created") },
        ],
        undefined,
        {
          beforeFilePublish: () => {
            throw new Error("second operation unavailable");
          },
        },
      );
      await assert.rejects(lstat(join(directory, "new")), { code: "ENOENT" });
      await assert.rejects(publishPreparedNestedFiles(prepared), outcome([target, source], []));
      assert.equal(await readFile(target, "utf8"), "source");
      await assert.rejects(lstat(source), { code: "ENOENT" });
      await assert.rejects(lstat(created), { code: "ENOENT" });
    });
  },
);

nodeTest("grouped link moves preserve the link entry and target", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "new", "link");
    await writeFile(join(directory, "kept"), "kept");
    await symlink("kept", source);
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    await publishEntryMove(await planEntryMove(entry, target));
    assert.equal(await readlink(target), "kept");
    assert.equal(await readFile(join(directory, "kept"), "utf8"), "kept");
  });
});

nodeTest("symlink-content moves reject without altering either entry or target", async () => {
  await fixture(async (directory) => {
    const file = join(directory, "file");
    const source = join(directory, "source");
    const target = join(directory, "target");
    await writeFile(file, "old");
    await symlink("file", source);
    const entry = await captureEntrySnapshot(source);
    const snapshot = await captureSnapshot(source);
    assert.ok(entry && snapshot);
    await assert.rejects(
      publishEntryMove(await planEntryMove(entry, target), {
        snapshot,
        bytes: Buffer.from("new"),
      }),
      /Cannot edit symbolic-link content/,
    );
    assert.equal(await readlink(source), "file");
    assert.equal(await readFile(file, "utf8"), "old");
  });
});

nodeTest(
  "entry source cleanup and content staging budgets fail before mutation",
  {
    skip: !["darwin", "linux", "android"].includes(process.platform),
  },
  async () => {
    await fixture(async (directory) => {
      const supported = (process.platform === "darwin" ? 1024 : 4096) - 33;
      const parent = await longParent(directory, supported - 90);
      const source = join(parent, "source");
      const target = join(directory, "target");
      await writeFile(source, "old");
      const entry = await captureEntrySnapshot(source, false);
      assert.ok(entry);
      const snapshot = await captureSnapshot(source, false);
      assert.ok(snapshot);
      const before = await stat(parent, { bigint: true });
      const rejected = /planned staging and cleanup.*No changes were written/s;
      await assert.rejects(captureEntrySnapshot(source), rejected);
      await assert.rejects(planEntryMove(entry, target), rejected);
      await assert.rejects(publishEntryDelete(entry), rejected);
      const preview = await planEntryMove(entry, target, undefined, true);
      await assert.rejects(
        publishEntryMove(preview, { snapshot, bytes: Buffer.from("new") }),
        rejected,
      );
      const nested = await planEntryMove(entry, join(directory, "new", "target"), undefined, true);
      await assert.rejects(
        preparePlannedNestedFiles([
          { plan: nested.destination, bytes: Buffer.from("new"), move: { entry, snapshot } },
        ]),
        rejected,
      );
      assert.equal(await readFile(source, "utf8"), "old");
      assert.deepEqual(await readdir(parent), ["source"]);
      await assert.rejects(lstat(target), { code: "ENOENT" });
      await assert.rejects(lstat(join(directory, "new")), { code: "ENOENT" });
      const after = await stat(parent, { bigint: true });
      assert.equal(after.mtimeNs, before.mtimeNs);
      assert.equal(after.ctimeNs, before.ctimeNs);
    });
  },
);

nodeTest(
  "move destination probe and missing-root budgets fail before private probes",
  {
    skip: !["darwin", "linux", "android"].includes(process.platform),
  },
  async () => {
    await fixture(async (directory) => {
      const supported = (process.platform === "darwin" ? 1024 : 4096) - 33;
      const source = join(directory, "source");
      await writeFile(source, "old");
      const entry = await captureEntrySnapshot(source);
      assert.ok(entry);
      const verifyDestinationBudget = async (nested: boolean): Promise<void> => {
        const parent = await longParent(directory, supported - (nested ? 90 : 45));
        const destination = nested ? join(parent, "new", "d".repeat(40), "f") : join(parent, "f");
        const before = await stat(directory, { bigint: true });
        const parentBefore = await stat(parent, { bigint: true });
        await assert.rejects(
          planEntryMove(entry, destination),
          /planned staging and cleanup.*No changes were written/s,
        );
        assert.deepEqual(await readdir(parent), []);
        const after = await stat(directory, { bigint: true });
        const parentAfter = await stat(parent, { bigint: true });
        assert.equal(after.mtimeNs, before.mtimeNs);
        assert.equal(after.ctimeNs, before.ctimeNs);
        assert.equal(parentAfter.mtimeNs, parentBefore.mtimeNs);
        assert.equal(parentAfter.ctimeNs, parentBefore.ctimeNs);
      };
      for (const nested of [false, true]) {
        await verifyDestinationBudget(nested);
      }
      assert.equal(await readFile(source, "utf8"), "old");
    });
  },
);

nodeTest(
  "direct moves budget their actual destination probes without create-only staging",
  {
    skip: !["darwin", "linux"].includes(process.platform),
  },
  async () => {
    await fixture(async (directory) => {
      const supported = (process.platform === "darwin" ? 1024 : 4096) - 33;
      const parent = await longParent(directory, supported - 90);
      const source = join(directory, "source");
      const target = join(parent, "target");
      await writeFile(source, "old");
      const entry = await captureEntrySnapshot(source);
      assert.ok(entry);
      await publishEntryMove(await planEntryMove(entry, target));
      assert.equal(await readFile(target, "utf8"), "old");
      await assert.rejects(lstat(source), { code: "ENOENT" });
      assert.deepEqual(await readdir(parent), ["target"]);
    });
  },
);

nodeTest(
  "preview entry planning reads non-writable directories without staging or probes",
  {
    skip: process.getuid?.() === 0,
  },
  async () => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      await writeFile(source, "old");
      await chmod(directory, 0o555);
      try {
        const entry = await captureEntrySnapshot(source, false);
        assert.ok(entry);
        const plan = await planEntryMove(entry, join(directory, "new", "target"), undefined, true);
        assert.equal(plan.destination.missingDirectories.length, 1);
        assert.deepEqual(await readdir(directory), ["source"]);
        await assert.rejects(planEntryMove(entry, join(directory, "target")), /writable/);
      } finally {
        await chmod(directory, 0o755);
      }
    });
  },
);

nodeTest(
  "a nested move preserves a symlink substituted before reopening its private copy",
  { skip: !["darwin", "linux"].includes(process.platform) },
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const dest = join(directory, "new", "target");
      const foreign = join(directory, "foreign");
      const saved = join(directory, "saved-copy");
      await writeFile(source, "original");
      await writeFile(foreign, "keep");
      const entry = await captureEntrySnapshot(source);
      const snapshot = await captureSnapshot(source);
      assert.ok(entry && snapshot);
      const { destination } = await planEntryMove(entry, dest);
      const originalOpen = open;
      let substituted = "";
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, mode]: OpenArgs) => {
        if (
          typeof path === "string" &&
          basename(path) === "target" &&
          basename(dirname(path)) === "publish" &&
          flags === (constants.O_RDWR | constants.O_NOFOLLOW)
        ) {
          substituted = path;
          await rename(path, saved);
          await symlink(foreign, path);
        }
        return originalOpen(path, flags, mode);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePlannedNestedFiles([
            { plan: destination, bytes: Buffer.from("new"), move: { entry, snapshot } },
          ]),
          /Prepared move file changed identity: .*Staging cleanup was skipped/s,
        );
      });
      assert.equal(await readlink(substituted), foreign);
      assert.equal(await readFile(foreign, "utf8"), "keep");
      assert.equal(await readFile(source, "utf8"), "original");
      await assert.rejects(lstat(dest), { code: "ENOENT" });
    });
  },
);

nodeTest(
  "native macOS copies never claim a substituted directory as their private file",
  { skip: process.platform !== "darwin" || process.arch !== "arm64" },
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const target = join(directory, "private");
      const saved = join(directory, "original-copy");
      await writeFile(source, "original");
      const nativeLstat = lstat;
      let swapped = false;
      t.mock.method(nodeFs.promises, "lstat", async (...[path, options]: StatArgs) => {
        if (path === target && !swapped) {
          swapped = true;
          await rename(target, saved);
          await mkdir(target);
          await writeFile(join(target, "foreign"), "keep");
        }
        return nativeLstat(path, options);
      });
      const own = t.mock.fn();
      await withFsMocks(t, async () => {
        await assert.rejects(
          clonePrivateFile(source, { path: target, own }),
          PrivateEntryChangedError,
        );
      });
      assert.equal(own.mock.callCount(), 0);
      assert.equal(await readFile(join(target, "foreign"), "utf8"), "keep");
      assert.equal(await readFile(saved, "utf8"), "original");
    });
  },
);

nodeTest(
  "a failed private-copy open checks identity even when errno does not identify a substitution",
  { skip: !["darwin", "linux"].includes(process.platform) },
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const target = join(directory, "private");
      const saved = join(directory, "saved");
      await writeFile(source, "original");
      const snapshot = await captureSnapshot(source);
      assert(snapshot);
      const originalOpen = open;
      const denied = Object.assign(new Error("open denied"), { code: "EACCES" });
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, mode]: OpenArgs) => {
        if (path === target && flags === (constants.O_RDWR | constants.O_NOFOLLOW)) {
          await rename(target, saved);
          await writeFile(target, "foreign");
          throw denied;
        }
        return originalOpen(path, flags, mode);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            undefined,
            {
              identity: "Private copy identity lost",
              preserve: "Metadata was not preserved",
              changed: "Metadata changed",
            },
          ),
          (error: unknown) => {
            assert(error instanceof PrivateEntryChangedError);
            assert.equal(error.message, "Private copy identity lost");
            assert.equal(error.cause, denied);
            return true;
          },
        );
      });
      assert.equal(await readFile(target, "utf8"), "foreign");
      assert.equal(await readFile(source, "utf8"), "original");
    });
  },
);

nodeTest(
  "directory sync and file verification reject a FIFO with no writer",
  { skip: process.platform === "win32" },
  async () => {
    await fixture(async (directory) => {
      const fifo = join(directory, "pipe");
      await execText("mkfifo", [fifo]);
      const source = `
        import {
          DirtyParentSyncTracker, readStableFile, syncDirectory,
        } from ${JSON.stringify(new URL("../src/fs/observation.ts", import.meta.url).href)};
        const path = process.argv[1];
        const tracker = new DirtyParentSyncTracker();
        process.stdout.write(JSON.stringify([
          await syncDirectory(path),
          await tracker.register(path, 0).catch((error) => error.code),
          await readStableFile(path).catch((error) => error.message),
        ]));
      `;
      const { stdout } = await execText(
        process.execPath,
        ["--input-type=module", "-e", source, fifo],
        { timeout: 5_000 },
      );
      assert.match(
        stdout,
        /could not be synced: ENOTDIR:.*","ENOTDIR","File changed while verifying .*pipe"\]$/u,
      );
    });
  },
);

nodeTest(
  "a failed dirty-parent sync warns once per registered edit and closes its descriptor",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const handle = await open(directory, "r");
      const sync = t.mock.method(handle, "sync", async () => {
        throw new Error("filesystem sync failed");
      });
      const originalOpen = open;
      t.mock.method(nodeFs.promises, "open", (...[path, flags, mode]: OpenArgs) =>
        path === directory ? Promise.resolve(handle) : originalOpen(path, flags, mode),
      );
      const tracker = new DirtyParentSyncTracker();
      const indices: number[] = [];
      const warnings: string[] = [];
      await withFsMocks(t, async () => {
        await tracker.register(directory, 3);
        await tracker.register(directory, 8);
        await tracker.register(directory, 3);
        await tracker.flush((index, warning) => {
          indices.push(index);
          warnings.push(warning);
        });
      });
      assert.equal(sync.mock.callCount(), 1);
      assert.deepEqual(indices, [3, 8]);
      const warning =
        "The edit was committed, but the parent directory could not be synced: filesystem sync failed";
      assert.deepEqual(warnings, [warning, warning]);
      assert.equal(handle.fd, -1);
    });
  },
);

nodeTest(
  "file verification does not open a substituted symbolic link",
  { skip: process.platform === "win32" },
  async () => {
    await fixture(async (directory) => {
      const original = join(directory, "original");
      const path = join(directory, "verify");
      await writeFile(original, "keep");
      await symlink(original, path);
      await assert.rejects(
        readStableFile(path),
        withErrorCode(/File changed while verifying .*verify$/u, "ELOOP"),
      );
      assert.equal(await readFile(original, "utf8"), "keep");
    });
  },
);

nodeTest("file verification catches a late write to the same inode", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "verify");
    await writeFile(path, "before");
    const nativeLstat = lstat;
    const before = await nativeLstat(path, { bigint: true });
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      if (entry === path) {
        await writeFile(path, "new content on the same inode");
      }
      return nativeLstat(entry, options);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(readStableFile(path), {
        message: `File changed while verifying ${path}`,
      });
    });
    assert.equal(await readFile(path, "utf8"), "new content on the same inode");
    assert.equal((await nativeLstat(path, { bigint: true })).ino, before.ino);
  });
});

nodeTest("file verification explains a missing or replaced parent after reading", async (t) => {
  for (const code of ["ENOENT", "ENOTDIR"] as const) {
    await t.test(code, async (subtest) => {
      await fixture(async (directory) => {
        const parent = join(directory, "parent");
        const saved = join(directory, "saved");
        const path = join(parent, "verify");
        await mkdir(parent);
        await writeFile(path, "keep");
        const originalLstat = lstat;
        subtest.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
          if (entry === path) {
            await rename(parent, saved);
            if (code === "ENOTDIR") {
              await writeFile(parent, "foreign");
            }
          }
          return originalLstat(entry, options);
        });
        await withFsMocks(subtest, async () => {
          await assert.rejects(
            readStableFile(path),
            withErrorCode(/File changed while verifying .*verify$/u, code),
          );
        });
        assert.equal(await readFile(join(saved, "verify"), "utf8"), "keep");
      });
    });
  }
});

nodeTest("publication rejects and preserves a replaced traversal directory", async (t) => {
  await fixture(async (directory) => {
    const traveled = join(directory, "walk");
    const retired = join(directory, "retired");
    const path = `${directory}/walk/../created`;
    const plan = await planNewFile(path);
    await mkdir(traveled);
    await writeFile(join(traveled, "old"), "original");
    const nativeLstat = lstat;
    let swapped = false;
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      const stats = await nativeLstat(entry, options);
      if (entry === traveled && !swapped) {
        swapped = true;
        await rename(traveled, retired);
        await mkdir(traveled);
        await writeFile(join(traveled, "foreign"), "keep");
      }
      return stats;
    });
    await withFsMocks(t, async () => {
      await assert.rejects(publishNewFile(path, Buffer.from("new"), undefined, plan), {
        message: /Published create directory changed identity/,
        modifiedFiles: [],
        uncertainFiles: [],
      });
    });
    assert.equal(await readFile(join(traveled, "foreign"), "utf8"), "keep");
    assert.equal(await readFile(join(retired, "old"), "utf8"), "original");
    assert.deepEqual((await readdir(directory)).sort(), ["retired", "walk"]);
  });
});

nodeTest("a failed traversal lstat names the new directory left behind", async (t) => {
  await fixture(async (directory) => {
    const traveled = join(directory, "walk");
    const path = `${directory}/walk/../created`;
    const plan = await planNewFile(path);
    const nativeLstat = lstat;
    const failure = Object.assign(new Error("lstat unavailable"), { code: "EIO" });
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      if (entry === traveled) {
        throw failure;
      }
      return nativeLstat(entry, options);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(
        publishNewFile(path, Buffer.from("new"), undefined, plan),
        (error: unknown) => {
          assert(outcome([], [])(error));
          assert.equal(
            error.message,
            `Could not verify the created traversal directory at ${traveled}; ` +
              "it was left untouched.",
          );
          assert(error.cause instanceof Error);
          assert.equal(error.cause.cause, failure);
          return true;
        },
      );
    });
    assert.deepEqual(await readdir(directory), ["walk"]);
    assert.deepEqual(await readdir(traveled), []);
  });
});

nodeTest("create plan checks explain parent changes and preserve the cause", async (t) => {
  await fixture(async (directory) => {
    const ancestor = join(directory, "ancestor");
    const missing = join(ancestor, "missing");
    const path = join(missing, "created");
    await mkdir(ancestor);
    const plan = await planNewFile(path);
    const message = /Create parent changed after planning .*created\. No changes were written\./u;
    const nativeLstat = lstat;
    const failure = Object.assign(new Error("permission denied"), { code: "EACCES" });
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      if (entry === missing) {
        throw failure;
      }
      return nativeLstat(entry, options);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(assertNewFilePlanCurrent(plan), { message, cause: failure });
    });
    await writeFile(missing, "keep");
    await assert.rejects(assertNewFileTargetAbsent(plan), withErrorCode(message, "ENOTDIR"));
    await rename(ancestor, join(directory, "retired"));
    await assert.rejects(assertNewFilePlanCurrent(plan), withErrorCode(message, "ENOENT"));
    assert.equal(await readFile(join(directory, "retired", "missing"), "utf8"), "keep");
  });
});
nodeTest("file capture refreshes both inode and bytes after an atomic replacement", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const replacement = join(directory, "replacement");
    await writeFile(path, "before");
    await writeFile(replacement, "new version");
    const replacementStats = await lstat(replacement, { bigint: true });
    const originalOpen = open;
    let swapped = false;
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, mode]: OpenArgs) => {
      if (entry === path && !swapped) {
        swapped = true;
        await rename(replacement, path);
      }
      return originalOpen(entry, flags, mode);
    });
    await withFsMocks(t, async () => {
      const snapshot = await captureSnapshot(path);
      assert(snapshot);
      assert.equal(snapshot.inputStats.ino, replacementStats.ino);
      assert.equal(snapshot.stats.ino, replacementStats.ino);
      assert.equal(snapshot.bytes.toString(), "new version");
      await assertSnapshotCurrent(snapshot);
    });
    assert.deepEqual(await readdir(directory), ["file"]);
  });
});

nodeTest("link capture refreshes a redirected target without an inode change", async (t) => {
  await fixture(async (directory) => {
    const input = join(directory, "input");
    const bridge = join(directory, "bridge");
    const nextBridge = join(directory, "next-bridge");
    const before = join(directory, "before");
    const after = join(directory, "after");
    await writeFile(before, "old");
    await writeFile(after, "new");
    await symlink("bridge", input);
    await symlink("before", bridge);
    await symlink("after", nextBridge);
    const inputStats = await lstat(input, { bigint: true });
    const originalOpen = open;
    let swapped = false;
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, mode]: OpenArgs) => {
      if (entry === before && !swapped) {
        swapped = true;
        await rename(nextBridge, bridge);
      }
      return originalOpen(entry, flags, mode);
    });
    await withFsMocks(t, async () => {
      const snapshot = await captureSnapshot(input);
      assert(snapshot);
      assert.equal(snapshot.actualPath, after);
      assert.equal(snapshot.inputStats.ino, inputStats.ino);
      assert.equal(snapshot.bytes.toString(), "new");
      await assertSnapshotCurrent(snapshot);
    });
    assert.equal(await readFile(before, "utf8"), "old");
  });
});

nodeTest("link capture refreshes a replaced link that still points to the same file", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const link = join(directory, "link");
    const replacement = join(directory, "replacement");
    await writeFile(path, "keep");
    await symlink("file", link);
    await symlink("file", replacement);
    const expected = await lstat(replacement, { bigint: true });
    const originalOpen = open;
    let swapped = false;
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, mode]: OpenArgs) => {
      if (entry === path && !swapped) {
        swapped = true;
        await rename(replacement, link);
      }
      return originalOpen(entry, flags, mode);
    });
    await withFsMocks(t, async () => {
      const snapshot = await captureSnapshot(link);
      assert(snapshot);
      assert.equal(snapshot.inputStats.ino, expected.ino);
      assert.equal(snapshot.actualPath, path);
      assert.equal(snapshot.bytes.toString(), "keep");
      await assertSnapshotCurrent(snapshot);
    });
  });
});

nodeTest(
  "capture reports a disappeared file after opening it, with the original errno",
  async (t) => {
    await fixture(async (directory) => {
      const path = join(directory, "file");
      const saved = join(directory, "saved");
      await writeFile(path, "keep");
      const access = nodeFs.promises.access;
      t.mock.method(
        nodeFs.promises,
        "access",
        async (...[entry, mode]: Parameters<typeof access>) => {
          if (entry === path) {
            await rename(path, saved);
          }
          return access(entry, mode);
        },
      );
      await withFsMocks(t, async () => {
        await assert.rejects(
          captureSnapshot(path),
          withErrorCode(
            /File changed while it was being read: .*file\. Re-read and retry/u,
            "ENOENT",
          ),
        );
      });
      assert.equal(await readFile(saved, "utf8"), "keep");
    });
  },
);

nodeTest("capture identifies a symlink loop substituted immediately before open", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const saved = join(directory, "saved");
    await writeFile(path, "keep");
    const originalOpen = open;
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, mode]: OpenArgs) => {
      if (entry === path) {
        await rename(path, saved);
        await symlink("file", path);
      }
      return originalOpen(entry, flags, mode);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(
        captureSnapshot(path),
        withErrorCode(/a symbolic-link loop was detected\. No changes were written/u, "ELOOP"),
      );
    });
    assert.equal(await readlink(path), "file");
    assert.equal(await readFile(saved, "utf8"), "keep");
  });
});

nodeTest("linked commit verification wraps a path race between lstat and open", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const recovery = join(directory, "recovery");
    await writeFile(path, "keep");
    const snapshot = await captureSnapshot(path);
    assert(snapshot);
    await hardLink(path, recovery);
    const originalOpen = open;
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, mode]: OpenArgs) => {
      if (entry === path) {
        await rename(path, join(directory, "saved"));
      }
      return originalOpen(entry, flags, mode);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(
        assertLinkedTargetCurrent(snapshot),
        withErrorCode(/File changed before commit: .*file\. No changes were written/u, "ENOENT"),
      );
    });
    assert.equal(await readFile(recovery, "utf8"), "keep");
    assert.equal(await readFile(join(directory, "saved"), "utf8"), "keep");
  });
});

nodeTest("capture and commit checks explain path errors and retain causes", async (t) => {
  await fixture(async (directory) => {
    const path = join(directory, "file");
    const via = join(directory, "link");
    const dir = join(directory, "parent");
    const priorDir = join(directory, "old-parent");
    await writeFile(path, "keep");
    await symlink("file", via);
    await mkdir(dir);
    await writeFile(join(dir, "entry"), "preserve");
    const snapshot = await captureSnapshot(path);
    const linked = await captureSnapshot(via);
    const entry = await captureEntrySnapshot(join(dir, "entry"));
    assert(snapshot && linked && entry);

    const originalOpen = open;
    const failure = Object.assign(new Error("read denied"), { code: "EACCES" });
    t.mock.method(nodeFs.promises, "open", async (...[name, flags, mode]: OpenArgs) => {
      if (name === path) {
        throw failure;
      }
      return originalOpen(name, flags, mode);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(captureSnapshot(path, false), {
        message: /File must be readable: .*file\. No changes were written/,
        cause: failure,
      });
      await assert.rejects(assertSnapshotCurrent(snapshot), {
        message: /File changed before commit: .*file\. No changes were written/,
        cause: failure,
      });
    });
    await assert.rejects(
      captureEntrySnapshot(join(path, "invalid")),
      withErrorCode(/a parent path is not a directory/u, "ENOTDIR"),
    );
    await rename(path, join(directory, "saved"));
    await assert.rejects(
      assertSnapshotCurrent(linked),
      withErrorCode(/Symbolic-link target changed before commit/u, "ENOENT"),
    );
    await rename(dir, priorDir);
    await assert.rejects(
      assertEntryParentCurrent(entry),
      withErrorCode(/Entry parent changed before commit/u, "ENOENT"),
    );
    assert.equal(await readFile(join(priorDir, "entry"), "utf8"), "preserve");
    assert.equal(await readFile(join(directory, "saved"), "utf8"), "keep");
  });
});

nodeTest(
  "moves budget traversal directories canceled by .. after a short parent alias",
  { skip: !["darwin", "linux", "android"].includes(process.platform) },
  async () => {
    await fixture(async (directory) => {
      const supported = (process.platform === "darwin" ? 1024 : 4096) - 33;
      const parent = await longParent(directory, supported - 100);
      const traversed = "d".repeat(120);
      const source = join(directory, "source");
      const destination = `${directory}/alias/${traversed}/../target`;
      await writeFile(source, "keep");
      await symlink(parent, join(directory, "alias"));
      const entry = await captureEntrySnapshot(source);
      assert(entry);
      const preview = await planEntryMove(entry, destination, undefined, true);
      assert.deepEqual(preview.destination.missingDirectories, []);
      assert.deepEqual(preview.destination.traversalDirectories, [join(parent, traversed)]);
      await assert.rejects(
        planEntryMove(entry, destination),
        /planned staging and cleanup.*No changes were written/s,
      );
      assert.deepEqual(await readdir(parent), []);
      assert.equal(await readFile(source, "utf8"), "keep");
    });
  },
);

nodeTest(
  "handle close failures do not mask primary errors and still propagate on success",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const file = join(directory, "file");
      const recovery = join(directory, "recovery");
      const privateTarget = join(directory, "private");
      const dirA = join(directory, "dir-a");
      await writeFile(file, "keep");
      await mkdir(dirA);
      const snapshot = await captureSnapshot(file);
      assert(snapshot);

      const closeFailure = Object.assign(new Error("injected close EIO"), { code: "EIO" });
      const originalOpen = open;
      let mode: "fail-read" | "fail-stat" | "fail-prepare" | "fail-dir-stat" | "succeed" =
        "fail-read";
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(path, flags, openMode);
        const realClose = handle.close.bind(handle);
        t.mock.method(handle, "close", async () => {
          await realClose();
          throw closeFailure;
        });
        if (mode === "fail-read" && path === file) {
          t.mock.method(handle, "readFile", async () => {
            throw new Error("primary read failure");
          });
        } else if (mode === "fail-stat" && path === file) {
          t.mock.method(handle, "stat", async () => {
            throw new Error("primary stat failure");
          });
        } else if (
          mode === "fail-prepare" &&
          path === privateTarget &&
          flags === (constants.O_RDWR | constants.O_NOFOLLOW)
        ) {
          t.mock.method(handle, "stat", async () => lstat(file, { bigint: true }));
        } else if (mode === "fail-dir-stat" && path === dirA) {
          t.mock.method(handle, "stat", async () => {
            throw new Error("primary dir stat failure");
          });
        }
        return handle;
      });

      await withFsMocks(t, async () => {
        mode = "fail-read";
        await assert.rejects(readStableRegularEntry(file), { message: "primary read failure" });
        await assert.rejects(readStableFile(file), { message: "primary read failure" });
        await assert.rejects(captureSnapshot(file), { message: "primary read failure" });
        await assert.rejects(assertSnapshotCurrent(snapshot), { message: "primary read failure" });

        mode = "fail-prepare";
        await assert.rejects(
          preparePrivateCopy(
            { path: privateTarget, ownsPrivateTree: true },
            snapshot,
            Buffer.from("next"),
            undefined,
            {
              identity: "Private copy identity lost",
              preserve: "Metadata was not preserved",
              changed: "Metadata changed",
            },
          ),
          (error: unknown) => {
            assert(error instanceof PrivateEntryChangedError);
            assert.equal(error.message, "Private copy identity lost");
            return true;
          },
        );

        mode = "fail-dir-stat";
        const tracker = new DirtyParentSyncTracker();
        await assert.rejects(tracker.register(dirA, 0), { message: "primary dir stat failure" });

        mode = "succeed";
        await assert.rejects(readStableFile(file), closeFailure);
        await assert.rejects(assertSnapshotCurrent(snapshot), closeFailure);

        await hardLink(file, recovery);
        mode = "fail-read";
        await assert.rejects(assertLinkedTargetCurrent(snapshot), {
          message: "primary read failure",
        });
      });
    });
  },
);

nodeTest(
  "snapshot capture and commit verification refuse a substituted symlink with O_NOFOLLOW",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const target = join(directory, "file");
      const other = join(directory, "other");
      const saved = join(directory, "saved");
      const recovery = join(directory, "recovery");
      await writeFile(target, "keep");
      await writeFile(other, "other");
      const snapshot = await captureSnapshot(target);
      assert(snapshot);

      const originalOpen = open;
      let swapOnOpen = false;
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, openMode]: OpenArgs) => {
        if (swapOnOpen && path === target) {
          swapOnOpen = false;
          await rename(target, saved);
          await symlink(other, target);
        }
        return originalOpen(path, flags, openMode);
      });

      await withFsMocks(t, async () => {
        swapOnOpen = true;
        await assert.rejects(
          captureSnapshot(target),
          withErrorCode(
            /File changed while it was being read: .*file\. Re-read and retry/u,
            "ELOOP",
          ),
        );
        await rm(target);
        await rename(saved, target);

        swapOnOpen = true;
        await assert.rejects(
          assertSnapshotCurrent(snapshot),
          withErrorCode(/File changed before commit: .*file\. No changes were written/u, "ELOOP"),
        );
        await rm(target);
        await rename(saved, target);

        await hardLink(target, recovery);
        swapOnOpen = true;
        await assert.rejects(
          assertLinkedTargetCurrent(snapshot),
          withErrorCode(/File changed before commit: .*file\. No changes were written/u, "ELOOP"),
        );
      });
      assert.equal(await readFile(other, "utf8"), "other");
    });
  },
);

nodeTest(
  "storedSymlinkPath skips non-matching symlink names via foldName before lstat",
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "link");
      const alternate = join(directory, "LINK");
      const unrelated = join(directory, "unrelated-link");
      await symlink("missing", source);
      await symlink("missing", unrelated);
      if (!(await lstat(alternate).catch(() => undefined))) {
        t.skip("requires a case-insensitive temporary directory");
        return;
      }
      const nativeLstat = lstat;
      const lstatPaths: string[] = [];
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        lstatPaths.push(String(entry));
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        const entry = await captureEntrySnapshot(alternate);
        assert(entry);
        assert.equal(entry.actualPath, source);
      });
      assert(!lstatPaths.includes(unrelated));
    });
  },
);

nodeTest(
  "DirtyParentSyncTracker deduplicates concurrent registers and closes the duplicate handle",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const opened: Awaited<ReturnType<typeof open>>[] = [];
      const gate: PromiseWithResolvers<void> = Promise.withResolvers();
      const originalOpen = open;
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(path, flags, openMode);
        if (path === directory) {
          opened.push(handle);
          if (opened.length === 2) {
            gate.resolve();
          }
          await gate.promise;
        }
        return handle;
      });

      const tracker = new DirtyParentSyncTracker();
      await withFsMocks(t, async () => {
        await Promise.all([tracker.register(directory, 1), tracker.register(directory, 2)]);
      });
      assert.equal(opened.length, 2);
      const openHandles = opened.filter((handle) => handle.fd >= 0);
      const closedHandles = opened.filter((handle) => handle.fd === -1);
      assert.equal(openHandles.length, 1);
      assert.equal(closedHandles.length, 1);
      const [retained] = openHandles;
      assert(retained);

      t.mock.method(retained, "sync", async () => {
        throw new Error("sync failed");
      });
      const warned: number[] = [];
      await tracker.flush((index) => {
        warned.push(index);
      });
      assert.deepEqual(
        [...warned].sort((left, right) => left - right),
        [1, 2],
      );
      assert.equal(retained.fd, -1);
    });
  },
);

nodeTest(
  "DirtyParentSyncTracker.flush syncs and closes all remaining handles even when warn throws",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const count = FILE_IO_CONCURRENCY + 2;
      const dirs: string[] = [];
      const handles = new Map<string, Awaited<ReturnType<typeof open>>>();
      const synced: string[] = [];
      for (let i = 0; i < count; i++) {
        const dir = join(directory, `dir-${i}`);
        await mkdir(dir);
        dirs.push(dir);
      }

      const originalOpen = open;
      t.mock.method(nodeFs.promises, "open", async (...[path, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(path, flags, openMode);
        if (typeof path === "string" && dirs.includes(path)) {
          handles.set(path, handle);
          t.mock.method(handle, "sync", async () => {
            synced.push(path);
            if (path === dirs[0] || path === dirs[count - 1]) {
              throw new Error(`sync failed for ${basename(path)}`);
            }
          });
        }
        return handle;
      });

      const tracker = new DirtyParentSyncTracker();
      const firstWarnError = new Error("first warn exploded");
      await withFsMocks(t, async () => {
        for (const [index, dir] of dirs.entries()) {
          await tracker.register(dir, index);
        }
        await assert.rejects(
          tracker.flush((index) => {
            if (index === 0) {
              throw firstWarnError;
            }
            throw new Error(`later warn ${index}`);
          }),
          firstWarnError,
        );
      });
      assert.equal(synced.length, count);
      for (const handle of handles.values()) {
        assert.equal(handle.fd, -1);
      }
    });
  },
);

nodeTest(
  "DirtyParentSyncTracker.register rejects a symbolic link to a directory without opening it",
  { skip: process.platform === "win32" },
  async (t) => {
    await fixture(async (directory) => {
      const realDir = join(directory, "real");
      const linkDir = join(directory, "link");
      await mkdir(realDir);
      await symlink(realDir, linkDir);
      const openSpy = t.mock.method(nodeFs.promises, "open", open);
      const tracker = new DirtyParentSyncTracker();
      await withFsMocks(t, async () => {
        await assert.rejects(tracker.register(linkDir, 0), { code: "ENOTDIR" });
      });
      assert.equal(openSpy.mock.callCount(), 0);
    });
  },
);

nodeTest(
  "assertPreparedFileCurrent checks expected stats before calling handle.readFile",
  async (t) => {
    await fixture(async (directory) => {
      const path = join(directory, "prepared");
      await writeFile(path, "initial");
      const expected = await lstat(path, { bigint: true });
      await writeFile(path, "mutated content with different size");

      let readCalls = 0;
      const originalOpen = open;
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === path) {
          const realReadFile = handle.readFile.bind(handle);
          t.mock.method(handle, "readFile", async () => {
            readCalls++;
            return realReadFile();
          });
        }
        return handle;
      });

      await withFsMocks(t, async () => {
        await assert.rejects(
          assertPreparedFileCurrent(path, expected, Buffer.from("initial"), "Prepared file"),
          /Prepared file changed before commit: .*prepared\. No changes were written\./u,
        );
      });
      assert.equal(readCalls, 0);
    });
  },
);

nodeTest("sameIdentity distinguishes file types sharing dev and ino via S_IFMT", async () => {
  await fixture(async (directory) => {
    const file = join(directory, "file");
    const dir = join(directory, "dir");
    await writeFile(file, "data");
    await mkdir(dir);
    const fileStats = await lstat(file, { bigint: true });
    const dirStats = await lstat(dir, { bigint: true });
    const reusedInodeDir = Object.assign(dirStats, {
      dev: fileStats.dev,
      ino: fileStats.ino,
    });
    assert.equal(sameIdentity(fileStats, fileStats), true);
    assert.equal(sameIdentity(fileStats, reusedInodeDir), false);
  });
});

nodeTest(
  "preparePrivateCopy checks aborts before open/truncate/sync and classifies nlink and size races",
  { skip: !["darwin", "linux"].includes(process.platform) },
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      await writeFile(source, "original");
      const snapshot = await captureSnapshot(source);
      assert(snapshot);
      const messages = {
        identity: "Private copy identity lost",
        preserve: "Metadata was not preserved",
        changed: "Metadata changed",
      };

      const rdwrNoFollow = constants.O_RDWR | constants.O_NOFOLLOW;
      const originalOpen = open;

      // 1a. Already-aborted signal rejects before clonePrivateFile opens anything
      const preAborted = new AbortController();
      preAborted.abort();
      const preAbortTarget = join(directory, "private-0");
      const preOpenSpy = t.mock.method(nodeFs.promises, "open", originalOpen);
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: preAbortTarget, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            preAborted.signal,
            messages,
          ),
          /aborted/,
        );
      });
      assert.equal(preOpenSpy.mock.callCount(), 0);

      // 1b. Abort triggered during clonePrivateFile's own callback skips O_RDWR reopen
      const abortBeforeOpen = new AbortController();
      const target1 = join(directory, "private-1");
      let rdwrOpenCalls = 0;
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        if (entry === target1 && flags === rdwrNoFollow) {
          rdwrOpenCalls++;
        }
        return originalOpen(entry, flags, openMode);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            {
              path: target1,
              own: () => {
                abortBeforeOpen.abort();
              },
            },
            snapshot,
            Buffer.from("new"),
            abortBeforeOpen.signal,
            messages,
          ),
          /aborted/,
        );
      });
      assert.equal(rdwrOpenCalls, 0);

      // 2. Abort before truncate and before sync
      const target2 = join(directory, "private-2");
      const abortBeforeTruncate = new AbortController();
      let truncateCalls = 0;
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === target2 && flags === rdwrNoFollow) {
          const realStat = handle.stat.bind(handle);
          t.mock.method(handle, "stat", async () => {
            const info = await realStat({ bigint: true });
            abortBeforeTruncate.abort();
            return info;
          });
          t.mock.method(handle, "truncate", async () => {
            truncateCalls++;
          });
        }
        return handle;
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target2, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            abortBeforeTruncate.signal,
            messages,
          ),
          /aborted/,
        );
      });
      assert.equal(truncateCalls, 0);

      const target3 = join(directory, "private-3");
      const abortBeforeSync = new AbortController();
      let syncCalls = 0;
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === target3 && flags === rdwrNoFollow) {
          const realWrite = handle.writeFile.bind(handle);
          t.mock.method(handle, "writeFile", async (...args: Parameters<typeof realWrite>) => {
            await realWrite(...args);
            abortBeforeSync.abort();
          });
          t.mock.method(handle, "sync", async () => {
            syncCalls++;
          });
        }
        return handle;
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target3, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            abortBeforeSync.signal,
            messages,
          ),
          /aborted/,
        );
      });
      assert.equal(syncCalls, 0);

      // 3. Hard link added before initial stat -> PrivateEntryChangedError
      const target4 = join(directory, "private-4");
      const hardlink4 = join(directory, "hardlink-4");
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        if (entry === target4 && flags === rdwrNoFollow) {
          await hardLink(target4, hardlink4);
        }
        return originalOpen(entry, flags, openMode);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target4, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            undefined,
            messages,
          ),
          (error: unknown) => {
            assert(error instanceof PrivateEntryChangedError);
            assert.equal(error.message, messages.identity);
            return true;
          },
        );
      });

      // 4. Hard link added after write/sync -> PrivateEntryChangedError
      const target5 = join(directory, "private-5");
      const hardlink5 = join(directory, "hardlink-5");
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === target5 && flags === rdwrNoFollow) {
          const realSync = handle.sync.bind(handle);
          t.mock.method(handle, "sync", async () => {
            await realSync();
            await hardLink(target5, hardlink5);
          });
        }
        return handle;
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target5, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            undefined,
            messages,
          ),
          (error: unknown) => {
            assert(error instanceof PrivateEntryChangedError);
            assert.equal(error.message, messages.identity);
            return true;
          },
        );
      });

      // 5. Concurrent size change after sync -> messages.changed
      const target6 = join(directory, "private-6");
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === target6 && flags === rdwrNoFollow) {
          const realSync = handle.sync.bind(handle);
          t.mock.method(handle, "sync", async () => {
            await realSync();
            await writeFile(target6, "different length payload");
          });
        }
        return handle;
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          preparePrivateCopy(
            { path: target6, ownsPrivateTree: true },
            snapshot,
            Buffer.from("new"),
            undefined,
            messages,
          ),
          { message: messages.changed },
        );
      });
    });
  },
);

nodeTest(
  "planNewFile detects redirected ancestors and unrecorded traversal parents between discovery and ancestor lookup",
  async (t) => {
    await fixture(async (directory) => {
      // 1. Missing ancestor becomes a symlink to elsewhere before findCreateAncestor
      const elsewhere = join(directory, "elsewhere");
      const missingA = join(directory, "a");
      const target1 = join(missingA, "b", "file");
      await mkdir(elsewhere);

      const nativeLstat = lstat;
      let calls1 = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === join(missingA, "b")) {
          calls1++;
          if (calls1 === 3) {
            await symlink(elsewhere, missingA);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(target1), /Create parent changed after planning/);
      });
      assert(calls1 >= 3);

      // 2. Missing staged root appears before findCreateAncestor, stranding a traversal dir
      const rootDir = join(directory, "new");
      const target2 = `${directory}/new/walk/../sub/file`;
      let calls2 = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === join(rootDir, "sub")) {
          calls2++;
          // Call 1 is candidate check in discoverProspectiveDirectory; call 2 is findCreateAncestor
          if (calls2 === 2) {
            await mkdir(rootDir);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(target2), /Create parent changed after planning/);
      });
      assert(calls2 >= 2);

      // 3. Discovered parent replaced with a new directory at the same pathname before findCreateAncestor
      const samePathParent = join(directory, "same-path");
      const movedParent = join(directory, "same-path-moved");
      await mkdir(samePathParent);
      const target3 = join(samePathParent, "file");
      let calls3 = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === samePathParent) {
          calls3++;
          // Call 1 is existingDirectory lstat in discoverProspectiveDirectory; call 2 is findCreateAncestor
          if (calls3 === 2) {
            await rename(samePathParent, movedParent);
            await mkdir(samePathParent);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(target3), /Create parent changed after planning/);
      });
      assert(calls3 >= 2);
    });
  },
);

nodeTest(
  "captureTraversalParents deduplicates parent checks and rejects symlinked traversal parents",
  async (t) => {
    await fixture(async (directory) => {
      const target = `${directory}/t1/../t2/../created`;
      const accessSpy = t.mock.method(nodeFs.promises, "access", nodeFs.promises.access);
      await withFsMocks(t, async () => {
        const plan = await planNewFile(target);
        assert.equal(plan.traversalDirectories.length, 2);
        assert.equal(plan.traversalParents.size, 1);
      });
      // Once in captureTraversalParents (deduped for t1 & t2) + once for ancestor in planNewFile
      assert.equal(accessSpy.mock.callCount(), 2);

      // Swapping a canonical traversal parent to a symlink before captureTraversalParents rejects
      const realParent = join(directory, "real-parent");
      const movedParent = join(directory, "moved-parent");
      await mkdir(realParent);
      const linkTarget = `${realParent}/walk/../created`;
      const nativeLstat = lstat;
      let realParentCalls = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === realParent) {
          realParentCalls++;
          // Calls 1 & 2 are inside discoverProspectiveDirectory; call 3 is captureTraversalParents
          if (realParentCalls === 3) {
            await rename(realParent, movedParent);
            await symlink(movedParent, realParent);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(linkTarget), /a parent path is not a directory/);
      });
    });
  },
);

nodeTest(
  "findCreateAncestor and assertNewFilePlanCurrent reject symlink-substituted ancestors and replaced traversal parents",
  async () => {
    await fixture(async (directory) => {
      const ancestor = join(directory, "ancestor");
      const moved = join(directory, "moved-ancestor");
      await mkdir(ancestor);
      const plan = await planNewFile(join(ancestor, "missing", "created"));

      // Replace canonical ancestor with a symlink pointing back to the SAME directory inode
      await rename(ancestor, moved);
      await symlink(moved, ancestor);
      await assert.rejects(assertNewFilePlanCurrent(plan), /Create parent changed after planning/);

      // assertNewFilePlanCurrent also validates plan.traversalParents even when ancestorPath is untouched
      const aux = join(directory, "aux");
      const auxMoved = join(directory, "aux-moved");
      const dest = join(directory, "dest");
      await mkdir(aux);
      await mkdir(dest);
      await symlink(dest, join(directory, "to-dest"));
      const auxPlan = await planNewFile(`${aux}/walk/../../to-dest/created`);
      assert.equal(auxPlan.ancestorPath, dest);
      assert(auxPlan.traversalParents.has(aux));
      await rename(aux, auxMoved);
      await mkdir(aux);
      await assert.rejects(
        assertNewFilePlanCurrent(auxPlan),
        /Published create directory changed identity/,
      );
    });
  },
);

nodeTest("tryCaptureSnapshot retries via lstat when actualPath becomes a symlink", async (t) => {
  await fixture(async (directory) => {
    const file = join(directory, "file");
    const saved = join(directory, "saved");
    const decoy = join(directory, "decoy");
    await writeFile(file, "real");
    await writeFile(decoy, "decoy");

    const originalRealpath = realpath;
    const nativeLstat = lstat;
    const originalOpen = open;
    let swapped = false;
    let openCalls = 0;
    let openedWhileSwapped = false;

    t.mock.method(
      nodeFs.promises,
      "realpath",
      async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
        const resolved = await originalRealpath(...args);
        if (args[0] === file && !swapped) {
          swapped = true;
          await rename(file, saved);
          await symlink(decoy, file);
        }
        return resolved;
      },
    );
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      const info = await nativeLstat(entry, options);
      if (entry === file && swapped && info.isSymbolicLink()) {
        await rm(file);
        await rename(saved, file);
      }
      return info;
    });
    t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
      if (entry === file) {
        openCalls++;
        if ((await nativeLstat(file)).isSymbolicLink()) {
          openedWhileSwapped = true;
        }
      }
      return originalOpen(entry, flags, openMode);
    });

    await withFsMocks(t, async () => {
      const snapshot = await captureSnapshot(file);
      assert(snapshot);
      assert.equal(snapshot.bytes.toString(), "real");
    });
    assert.equal(swapped, true);
    assert.equal(openedWhileSwapped, false);
    assert.equal(openCalls, 1);
  });
});

nodeTest(
  "assertEntryParentCurrent rejects a parent replaced by a symlink to the moved directory",
  async () => {
    await fixture(async (directory) => {
      const parent = join(directory, "parent");
      const moved = join(directory, "moved-parent");
      await mkdir(parent);
      await writeFile(join(parent, "entry"), "keep");
      const entry = await captureEntrySnapshot(join(parent, "entry"));
      assert(entry);

      await rename(parent, moved);
      await symlink(moved, parent);
      await assert.rejects(assertEntryParentCurrent(entry), /Entry parent changed before commit/);
    });
  },
);

nodeTest(
  "assertSnapshotCurrent verifies intermediate-symlink paths and re-verifies after pathAfter",
  async (t) => {
    await fixture(async (directory) => {
      const dir1 = join(directory, "dir1");
      const dir2 = join(directory, "dir2");
      const alias = join(directory, "alias");
      await mkdir(dir1);
      await mkdir(dir2);
      await writeFile(join(dir1, "file"), "same");
      await hardLink(join(dir1, "file"), join(dir2, "file"));
      await symlink("dir1", alias);

      const snapshot = await captureSnapshot(join(alias, "file"));
      assert(snapshot);
      assert.equal(snapshot.symbolicLink, false);
      assert.notEqual(snapshot.inputPath, snapshot.actualPath);

      // Redirecting the intermediate symlink to a hard link with the same inode must fail!
      await rm(alias);
      await symlink("dir2", alias);
      await assert.rejects(
        assertSnapshotCurrent(snapshot),
        /File path changed before commit: .*alias\/file\. No changes were written\./u,
      );

      // Restore alias and test retargeting mid-read (caught by post-pathAfter check)
      await rm(alias);
      await symlink("dir1", alias);
      const originalOpen = open;
      t.mock.method(nodeFs.promises, "open", async (...[entry, flags, openMode]: OpenArgs) => {
        const handle = await originalOpen(entry, flags, openMode);
        if (entry === snapshot.actualPath) {
          const realReadFile = handle.readFile.bind(handle);
          t.mock.method(handle, "readFile", async () => {
            const bytes = await realReadFile();
            await rm(alias);
            await symlink("dir2", alias);
            return bytes;
          });
        }
        return handle;
      });
      await withFsMocks(t, async () => {
        await assert.rejects(
          assertSnapshotCurrent(snapshot),
          /File path changed before commit: .*alias\/file\. No changes were written\./u,
        );
      });
    });
  },
);

nodeTest("assertLinkedTargetCurrent preserves non-snapshot-path errors such as EIO", async (t) => {
  await fixture(async (directory) => {
    const file = join(directory, "file");
    const recovery = join(directory, "recovery");
    await writeFile(file, "keep");
    const snapshot = await captureSnapshot(file);
    assert(snapshot);
    await hardLink(file, recovery);

    const eio = Object.assign(new Error("disk I/O error"), { code: "EIO" });
    const nativeLstat = lstat;
    for (const failOnCall of [1, 2, 3]) {
      let calls = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === file) {
          calls++;
          if (calls === failOnCall) {
            throw eio;
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(assertLinkedTargetCurrent(snapshot), eio);
      });
    }
  });
});

nodeTest(
  "assertSafeToReplace honors abort signals before async support and filesystem probes",
  async (t) => {
    await fixture(async (directory) => {
      const file = join(directory, "file");
      await writeFile(file, "keep");
      const snapshot = await captureSnapshot(file);
      assert(snapshot);

      // Aborted before entry: should reject immediately without touching access()
      const aborted = new AbortController();
      aborted.abort();
      const accessSpy = t.mock.method(nodeFs.promises, "access", nodeFs.promises.access);
      await withFsMocks(t, async () => {
        await assert.rejects(assertSafeToReplace(snapshot, aborted.signal), /aborted/);
      });
      assert.equal(accessSpy.mock.callCount(), 0);

      // Aborted during assertDirectoryWritableForPublish: should reject before assertPublicationFilesystem
      const abortMid = new AbortController();
      const originalAccess = nodeFs.promises.access;
      t.mock.method(
        nodeFs.promises,
        "access",
        async (...args: Parameters<typeof originalAccess>) => {
          await originalAccess(...args);
          abortMid.abort();
        },
      );
      await withFsMocks(t, async () => {
        await assert.rejects(assertSafeToReplace(snapshot, abortMid.signal), /aborted/);
      });
    });
  },
);
