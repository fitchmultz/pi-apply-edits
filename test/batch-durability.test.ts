import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { chmod, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest, type MockTracker } from "node:test";
import { writeFiles } from "../src/apply-edits.ts";
import { withRacingEditing } from "./racing.ts";
import { execFile } from "./editing-support.ts";
import { replacementFixture as fixture } from "./batch-test-support.ts";
const originalOpen = nodeFs.promises.open;
const originalRename = nodeFs.promises.rename;

function observeSyncs(
  mock: MockTracker,
  parents: readonly string[],
  syncs: string[],
  fail = false,
): void {
  mock.method(
    nodeFs.promises,
    "open",
    async (...args: Readonly<Parameters<typeof originalOpen>>) => {
      const handle = await originalOpen(...args);
      const [path] = args;
      if (typeof path === "string" && parents.includes(path)) {
        const sync = handle.sync.bind(handle);
        mock.method(handle, "sync", async () => {
          syncs.push(path);
          if (fail) {
            throw new Error("injected parent sync failure");
          }
          await sync();
        });
      }
      return handle;
    },
  );
}

for (const [count, parentCount] of [
  [4, 1],
  [64, 7],
] as const) {
  nodeTest(`${count} ordered replacements sync each of ${parentCount} parents once`, async (t) => {
    const { cwd, files, paths, parents } = await fixture(t, count, parentCount);
    const syncs: string[] = [];
    const planned: string[] = [];
    const completed: string[] = [];
    await withRacingEditing(
      (mock) => observeSyncs(mock, parents, syncs),
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd, undefined, (message) => {
          if (message.startsWith("Planned ")) {
            planned.push(message);
          } else if (message.startsWith("Completed ")) {
            completed.push(message);
          }
        });
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(result.details.modifiedFiles, paths);
        assert.deepEqual(
          result.details.files.map(({ path, status }) => [path, status]),
          paths.map((path) => [path, "applied"]),
        );
        assert.deepEqual(syncs.toSorted(), parents.toSorted());
      },
    );
    assert.deepEqual(
      await Promise.all(paths.map((path) => readFile(path, "utf8"))),
      files.map((file) => file.content),
    );
    const names = paths.map((path) => path.slice(cwd.length + 1));
    assert.deepEqual(
      planned,
      names.map((name, index) => `Planned ${index + 1}/${count}: ${name}. No targets published.`),
    );
    assert.deepEqual(
      completed,
      names.map((name, index) => `Completed ${index + 1}/${count}: ${name}.`),
    );
    for (const parent of parents) {
      assert.deepEqual(
        (await readdir(parent)).sort(),
        paths
          .filter((path) => dirname(path) === parent)
          .map((path) => basename(path))
          .sort(),
      );
    }
  });
}

function failRename(mock: MockTracker, target: string): void {
  mock.method(
    nodeFs.promises,
    "rename",
    async (...args: Readonly<Parameters<typeof originalRename>>) => {
      const [source, destination] = args;
      if (
        destination === target &&
        typeof source === "string" &&
        basename(source) === "replacement"
      ) {
        throw new Error("injected rename failure");
      }
      return originalRename(...args);
    },
  );
}

nodeTest(
  "an earlier rename failure still reports incomplete speculative cleanup",
  { skip: process.platform === "android" },
  async (t) => {
    const { cwd, files, paths, parents } = await fixture(t, 3, 3);
    const [first] = paths;
    const [, leaking, clean] = parents;
    assert(first !== undefined && leaking !== undefined && clean !== undefined);
    const originalRmdir = nodeFs.promises.rmdir;
    const failedOpens: string[] = [];
    const retained: string[] = [];
    await withRacingEditing(
      (mock) => {
        failRename(mock, first);
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const [path, flags] = args;
            if (
              typeof path === "string" &&
              basename(path) === "replacement" &&
              flags === (nodeFs.constants.O_RDWR | nodeFs.constants.O_NOFOLLOW)
            ) {
              const parent = dirname(dirname(path));
              if (parent === leaking || parent === clean) {
                failedOpens.push(parent);
                throw new Error(`injected speculative open failure in ${parent}`);
              }
            }
            return originalOpen(...args);
          },
        );
        mock.method(
          nodeFs.promises,
          "rmdir",
          async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
            const [path] = args;
            if (typeof path === "string" && dirname(path) === leaking) {
              retained.push(path);
              throw new Error("injected speculative rmdir failure");
            }
            return originalRmdir(...args);
          },
        );
      },
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd);
        assert.deepEqual(failedOpens.toSorted(), [leaking, clean].sort());
        assert.equal(retained.length, 1);
        const [directory] = retained;
        assert(directory !== undefined);
        assert.deepEqual(await readdir(directory), []);
        assert.deepEqual(await readdir(clean), ["file-2"]);
        assert.match(result.details.error ?? "", /publishing files\[0\].*injected rename failure/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["failed", "unattempted", "unattempted"],
        );
        assert.match(
          result.summary,
          /Staged replacement cleanup was incomplete:.*injected speculative rmdir failure/,
        );
        assert(result.summary.includes(directory));
        assert(!result.summary.includes(`injected speculative open failure in ${clean}`));
      },
    );
  },
);

for (const count of [1, 2]) {
  nodeTest(
    `verified recovery conflict preserves parent sync warnings in a ${count}-file batch`,
    { skip: process.platform === "android" },
    async (t) => {
      const { cwd, files, paths, parents } = await fixture(t, count);
      const [first] = paths;
      const [parent] = parents;
      assert(first !== undefined && parent !== undefined);
      let syncAttempts = 0;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              await originalRename(...args);
              if (args[1] === first) {
                const recovery = (await readdir(parent)).find((name) => name.endsWith(".tmp"));
                assert(recovery !== undefined);
                await writeFile(join(parent, recovery), "external change in recovery\n");
              }
            },
          );
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const directoryOpenFlags =
                nodeFs.constants.O_RDONLY |
                nodeFs.constants.O_DIRECTORY |
                nodeFs.constants.O_NONBLOCK;
              if (args[0] === parent && (args[1] === "r" || args[1] === directoryOpenFlags)) {
                syncAttempts++;
                throw new Error("injected directory open failure");
              }
              return originalOpen(...args);
            },
          );
        },
        async (editing) => {
          const result = await editing.writeFiles({ files }, cwd);
          assert.match(
            result.details.error ?? "",
            /File versions changed during commit: .*The edit was published to the target/,
          );
          assert.deepEqual(result.details.modifiedFiles, [first]);
          assert.deepEqual(
            result.details.files.map((file) => file.status),
            ["applied", "unattempted"].slice(0, count),
          );
          assert.equal(await readFile(first, "utf8"), "after 0\n");
          assert.equal(syncAttempts, 1);
          const warning =
            "The edit was committed, but the parent directory could not be synced: injected directory open failure";
          assert.deepEqual(
            result.details.files.map((file) => file.warnings),
            [[warning], []].slice(0, count),
          );
          assert.equal(result.summary.split(warning).length, 2);
        },
      );
    },
  );
}

const interruptions = [
  { kind: "rename", commits: 3, error: /injected rename failure/ },
  { kind: "abort", commits: 1, error: /aborted/ },
  { kind: "external write", commits: 1, error: /changed before commit/ },
] as const;
for (const interruption of interruptions) {
  const { kind, commits, error } = interruption;
  nodeTest(
    `replacement ${kind} commits only its prefix, drains staging and syncs before return`,
    {
      skip: kind === "rename" && process.platform === "android",
    },
    async (t) => {
      const { cwd, parents, paths, files } = await fixture(t, 8);
      const target = paths[commits];
      assert(target !== undefined);
      const controller = new AbortController();
      const syncs: string[] = [];
      await withRacingEditing(
        (mock) => {
          observeSyncs(mock, parents, syncs, true);
          if (kind === "rename") {
            failRename(mock, target);
          }
        },
        async (editing) => {
          const result = await editing.writeFiles({ files }, cwd, controller.signal, (message) => {
            if (!message.startsWith("Completed 1/")) {
              return;
            }
            switch (kind) {
              case "abort":
                controller.abort();
                break;
              case "external write":
                nodeFs.writeFileSync(target, "external\n");
                break;
              case "rename":
                break;
            }
          });
          assert.match(result.details.error ?? "", error);
          assert.match(
            result.summary,
            /Earlier warnings from completed files:.*injected parent sync failure/,
          );
          assert.deepEqual(result.details.modifiedFiles, paths.slice(0, commits));
          assert.deepEqual(
            result.details.files.map((file) => file.path),
            paths,
          );
          const statuses = paths.map(() => "unattempted");
          statuses.fill("applied", 0, commits);
          statuses[commits] = "failed";
          assert.deepEqual(
            result.details.files.map((file) => file.status),
            statuses,
          );
          assert.deepEqual(
            result.details.files.map((file) => file.warnings.length),
            paths.map((_, index) => Number(index < commits)),
          );
          assert.deepEqual(syncs, parents);
          assert.deepEqual(
            (await readdir(dirname(target))).sort(),
            paths.map((path) => basename(path)).sort(),
          );
        },
      );
      const expected = files.map((file, index) =>
        index < commits ? file.content : `before ${index}\n`,
      );
      if (kind === "external write") {
        expected[commits] = "external\n";
      }
      assert.deepEqual(await Promise.all(paths.map((path) => readFile(path, "utf8"))), expected);
    },
  );
}

nodeTest(
  "a deferred sync failure reaches every replacement and direct create in that parent only",
  async (t) => {
    const { cwd, files, parents } = await fixture(t, 8, 2);
    const parent = parents[0];
    assert(parent !== undefined);
    const syncs: string[] = [];
    await withRacingEditing(
      (mock) => observeSyncs(mock, [parent], syncs, true),
      async (editing) => {
        const created = { path: join(parent, "created"), mode: "create" as const, content: "new" };
        const result = await editing.writeFiles({ files: [...files, created] }, cwd);
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(syncs, [parent]);
        assert.equal(result.summary.split("injected parent sync failure").length, 2);
        const warning =
          "The edit was committed, but the parent directory could not be synced: injected parent sync failure";
        for (const file of result.details.files) {
          assert.deepEqual(file.warnings, dirname(file.path) === parent ? [warning] : []);
        }
        assert.equal(await readFile(created.path, "utf8"), created.content);
      },
    );
  },
);

nodeTest(
  "a pending sync follows its pinned directory even when the original name is reused",
  async (t) => {
    const { cwd, files, parents } = await fixture(t, 2, 2);
    const first = parents[0];
    assert(first !== undefined);
    const original = await stat(first, { bigint: true });
    const synced: bigint[] = [];
    let syncedBeforeRename: bigint[] | undefined;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const handle = await originalOpen(...args);
            if (args[0] === first) {
              const sync = handle.sync.bind(handle);
              mock.method(handle, "sync", async () => {
                synced.push((await handle.stat({ bigint: true })).ino);
                await sync();
              });
            }
            return handle;
          },
        );
      },
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd, undefined, (message) => {
          if (message.startsWith("Completed 1/")) {
            syncedBeforeRename = [...synced];
            nodeFs.renameSync(first, join(cwd, "moved"));
            nodeFs.mkdirSync(first);
          }
        });
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(syncedBeforeRename, []);
        assert.deepEqual(synced, [original.ino]);
        assert.equal(await readFile(join(cwd, "moved", "file-0"), "utf8"), "after 0\n");
        assert.deepEqual(await readdir(first), []);
      },
    );
  },
);

for (const lifecycle of ["delete", "move", "nested"] as const) {
  nodeTest(`dirty parents flush before ${lifecycle} publication`, async (t) => {
    const { cwd, parents } = await fixture(t, 2);
    const operations = {
      delete: "*** Delete File: dir-0/file-1",
      move: "*** Update File: dir-0/file-1\n*** Move to: dir-0/moved",
      nested: "*** Add File: nested/file-2\n+created",
    };
    const patch = `*** Begin Patch\n*** Update File: dir-0/file-0\n@@\n-before 0\n+after 0\n${operations[lifecycle]}\n*** End Patch`;
    const syncs: string[] = [];
    const before: string[][] = [];
    await withRacingEditing(
      (mock) => observeSyncs(mock, parents, syncs),
      async (editing) => {
        const result = await editing.applyPatchToFiles(patch, cwd, false, undefined, (message) => {
          if (message.startsWith("Publishing ")) {
            before.push([...syncs]);
          }
        });
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(before, [[], parents]);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["applied", "applied"],
        );
      },
    );
  });
}

for (const first of ["delete", "move"] as const) {
  nodeTest(`multi-file ${first} coalesces parent sync with a sibling`, async (t) => {
    const { cwd, parents } = await fixture(t, 2);
    const [parent] = parents;
    assert(parent !== undefined);
    const operation =
      first === "delete"
        ? "*** Delete File: dir-0/file-0"
        : "*** Update File: dir-0/file-0\n*** Move to: dir-0/moved";
    const patch = `*** Begin Patch\n${operation}\n*** Update File: dir-0/file-1\n@@\n-before 1\n+after 1\n*** End Patch`;
    const syncs: string[] = [];
    await withRacingEditing(
      (mock) => observeSyncs(mock, parents, syncs),
      async (editing) => {
        const result = await editing.applyPatchToFiles(patch, cwd);
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["applied", "applied"],
        );
        assert.deepEqual(syncs, [parent]);
      },
    );
  });
}

async function acl(path: string): Promise<string> {
  const result = await execFile("/bin/ls", ["-lde", path]);
  return result.stdout.split("\n").slice(1).join("\n");
}

nodeTest(
  "two-stage macOS replacements preserve each mode, ACL and xattr",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
  },
  async (t) => {
    const { cwd, files, paths } = await fixture(t, 4);
    const attribute = "user.pi-apply-edits.batch";
    const acls = await Promise.all(
      paths.map(async (path, index) => {
        await chmod(path, 0o740 + index);
        await execFile("/usr/bin/xattr", ["-w", attribute, `value-${index}`, path]);
        await execFile("/bin/chmod", ["+a", "user:_www allow read", path]);
        return acl(path);
      }),
    );
    const result = await writeFiles({ files }, cwd);
    assert.equal(result.details.error, undefined, result.summary);
    assert.deepEqual(result.details.modifiedFiles, paths);
    for (const [index, path] of paths.entries()) {
      assert.equal((await stat(path)).mode & 0o777, 0o740 + index);
      assert.equal(await acl(path), acls[index]);
      assert.equal(
        (await execFile("/usr/bin/xattr", ["-p", attribute, path])).stdout.trim(),
        `value-${index}`,
      );
      assert.equal(await readFile(path, "utf8"), `after ${index}\n`);
    }
  },
);
