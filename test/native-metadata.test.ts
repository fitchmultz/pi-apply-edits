import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import nodeChildProcess, { spawnSync } from "node:child_process";
import nodeFs from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { cCompiler, cFlags } from "../scripts/native.mjs";
import { writeFiles, replaceTextInFiles } from "../src/apply-edits.ts";

import { withRacingEditing } from "./racing.ts";
import { execFile, filePath, assertFailure, inTemporaryDirectory } from "./editing-support.ts";

async function firstExistingFile(paths: readonly string[]): Promise<string | undefined> {
  for (const path of paths) {
    try {
      // Conventional locations are tried in priority order; a successful earlier candidate wins.
      if ((await stat(path)).isFile()) {
        return path;
      }
    } catch {
      // Try the next conventional location.
    }
  }
  return undefined;
}

nodeTest("non-regular and dangling-link targets are refused", async () => {
  await inTemporaryDirectory(async (directory) => {
    const childDirectory = join(directory, "child");
    const dangling = join(directory, "dangling.txt");
    await mkdir(childDirectory);
    await symlink("missing.txt", dangling);

    await assertFailure(
      replaceTextInFiles(
        { files: [{ path: childDirectory, edits: [{ oldText: "before", newText: "after" }] }] },
        directory,
      ),
      /not a regular file/,
    );
    await assertFailure(
      replaceTextInFiles(
        { files: [{ path: dangling, edits: [{ oldText: "before", newText: "after" }] }] },
        directory,
      ),
      /dangling symbolic link/,
    );
  });
});

nodeTest("editing through a symbolic link preserves the link", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "target.txt");
    const alias = join(directory, "alias.txt");
    await writeFile(target, "before\n");
    await symlink("target.txt", alias);

    await replaceTextInFiles(
      { files: [{ path: alias, edits: [{ oldText: "before", newText: "after" }] }] },
      directory,
    );

    assert.equal((await lstat(alias)).isSymbolicLink(), true);
    assert.equal(await readFile(target, "utf8"), "after\n");
  });
});

nodeTest("existing file mode is preserved", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "script.sh");
    await writeFile(path, "echo before\n");
    await chmod(path, 0o751);

    const result = await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
      directory,
    );

    assert.equal(result.details.error, undefined, result.summary);
    assert.equal(result.details.files[0]?.status, "applied");
    assert.equal((await stat(path)).mode & 0o777, 0o751);
    assert.equal(await readFile(path, "utf8"), "echo after\n");
  });
});

nodeTest("setuid and setgid files are rejected without metadata loss", async () => {
  await inTemporaryDirectory(async (directory) => {
    await Promise.all(
      [0o4755, 0o2755, 0o6755].map(async (mode) => {
        const path = join(directory, mode.toString(8));
        await writeFile(path, "before\n");
        await chmod(path, mode);

        await assertFailure(
          replaceTextInFiles(
            { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
            directory,
          ),
          /setuid or setgid/,
        );
        assert.equal((await stat(path)).mode & 0o7777, mode);
        assert.equal(await readFile(path, "utf8"), "before\n");
      }),
    );
  });
});

nodeTest(
  "capability-bearing Linux files are rejected unchanged",
  { skip: process.platform !== "linux" },
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const setcap = await firstExistingFile([
        "/usr/sbin/setcap",
        "/sbin/setcap",
        "/usr/bin/setcap",
      ]);
      const getcap = await firstExistingFile([
        "/usr/sbin/getcap",
        "/sbin/getcap",
        "/usr/bin/getcap",
      ]);
      if (setcap === undefined || getcap === undefined) {
        t.skip("setcap/getcap are unavailable");
        return;
      }
      const path = join(directory, "capability.txt");
      await writeFile(path, "before\n");
      try {
        await execFile(setcap, ["cap_net_bind_service=ep", path]);
      } catch {
        try {
          // An unprivileged user namespace can set a namespaced v3 capability.
          await execFile("unshare", ["-Ur", setcap, "cap_net_bind_service=ep", path]);
        } catch {
          t.skip("the test user cannot set file capabilities");
          return;
        }
      }

      await assertFailure(
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /capability-bearing Linux file/,
      );
      assert.equal(await readFile(path, "utf8"), "before\n");
      const { stdout } = await execFile(getcap, ["-n", path]);
      assert.notEqual(stdout.trim(), "");
    });
  },
);

nodeTest(
  "atomic replacement preserves macOS extended attributes and ACLs",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "metadata.txt");
      const attribute = "com.pi-apply-edits.test";
      const acl = `user:${userInfo().username} allow read`;
      await writeFile(path, "before\n");
      await execFile("/usr/bin/xattr", ["-w", attribute, "retained", path]);
      await execFile("/bin/chmod", ["+a", acl, path]);

      const result = await replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
        directory,
      );

      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(result.details.files[0]?.status, "applied");
      assert.deepEqual(result.details.modifiedFiles, [await realpath(path)]);
      assert.equal(await readFile(path, "utf8"), "after\n");
      const { stdout } = await execFile("/usr/bin/xattr", ["-p", attribute, path]);
      const { stdout: listing } = await execFile("/bin/ls", ["-le", path]);
      assert.equal(stdout.trim(), "retained");
      assert.match(listing, new RegExp(`user:${userInfo().username} allow read`));
    });
  },
);

nodeTest(
  "macOS replacement uses native copyfile without requiring or spawning /bin/cp",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "native-copy.txt");
      const attribute = "user.pi-apply-edits.no-cp";
      const aclEntry = `user:${userInfo().username} allow read`;
      await writeFile(path, "before\n");
      await chmod(path, 0o751);
      await execFile("/usr/bin/xattr", ["-w", attribute, "retained", path]);
      await execFile("/bin/chmod", ["+a", aclEntry, path]);
      const spawned: string[] = [];

      await withRacingEditing(
        (mock) => {
          const originalAccess = nodeFs.promises.access;
          const originalExecFile = nodeChildProcess.execFile;
          mock.method(
            nodeFs.promises,
            "access",
            async (...args: Readonly<Parameters<typeof originalAccess>>) => {
              const [target] = args;
              if (target === "/bin/cp") {
                throw Object.assign(new Error("missing"), { code: "ENOENT" });
              }
              return originalAccess(...args);
            },
          );
          mock.method(
            nodeChildProcess,
            "execFile",
            (...args: Readonly<Parameters<typeof originalExecFile>>) => {
              spawned.push(args[0]);
              return originalExecFile(...args);
            },
          );
        },
        async (module) => {
          const result = await module.replaceTextInFiles(
            { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
            directory,
          );
          assert.equal(result.details.error, undefined, result.summary);
          assert.deepEqual(
            result.details.files.map(({ status }) => status),
            ["applied"],
          );
        },
      );

      assert.deepEqual(spawned, []);
      assert.equal(await readFile(path, "utf8"), "after\n");
      assert.equal((await stat(path)).mode & 0o777, 0o751);
      assert.equal(
        (await execFile("/usr/bin/xattr", ["-p", attribute, path])).stdout.trim(),
        "retained",
      );
      const { stdout: listing } = await execFile("/bin/ls", ["-le", path]);
      assert.match(listing, new RegExp(`user:${userInfo().username} allow read`));
    });
  },
);

nodeTest(
  "macOS creates inherit the final parent's ACL at the native depth",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const acl = async (path: string) =>
        (await execFile("/bin/ls", ["-ldben", path])).stdout.split("\n").slice(1).join("\n");
      await Promise.all(
        [
          "user:_www allow read,file_inherit",
          "user:_www allow read,file_inherit,limit_inherit",
          "group:staff deny writeattr,file_inherit,directory_inherit,limit_inherit,only_inherit",
          "group:staff deny writeattr,file_inherit,directory_inherit,only_inherit",
        ].map(async (entry, index) => {
          const parent = join(directory, String(index));
          await mkdir(parent);
          await execFile("/bin/chmod", ["+a", entry, parent]);
          await writeFile(join(parent, "native.txt"), "native\n");
          await mkdir(join(parent, "native", "child"), { recursive: true });
          await writeFile(join(parent, "native", "child", "file.txt"), "native\n");
          const result = await writeFiles(
            {
              files: [
                { path: join(parent, "tool.txt"), content: "tool\n", mode: "create" },
                {
                  path: join(parent, "tool", "child", "file.txt"),
                  content: "tool\n",
                  mode: "create",
                },
              ],
            },
            directory,
          );
          const canonicalParent = await realpath(parent);
          assert.equal(result.details.error, undefined, result.summary);
          assert.deepEqual(
            result.details.files.map(({ status }) => status),
            ["applied", "applied"],
          );
          assert.deepEqual(result.details.modifiedFiles, [
            join(canonicalParent, "tool.txt"),
            join(canonicalParent, "tool", "child", "file.txt"),
          ]);
          assert.equal(await readFile(join(parent, "tool.txt"), "utf8"), "tool\n");
          assert.equal(await readFile(join(parent, "tool", "child", "file.txt"), "utf8"), "tool\n");
          await Promise.all(
            [".txt", "", "/child", "/child/file.txt"].map(async (suffix) => {
              const native = join(parent, `native${suffix}`);
              const actual = join(parent, `tool${suffix}`);
              assert.equal(await acl(actual), await acl(native), `${entry}: ${suffix}`);
              assert.equal((await stat(actual)).mode, (await stat(native)).mode);
            }),
          );
        }),
      );
    });
  },
);

nodeTest(
  "macOS replacements preserve source ACLs instead of inheriting current parent rules",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const acl = async (path: string) =>
        (await execFile("/bin/ls", ["-ldben", path])).stdout.split("\n").slice(1).join("\n");
      const plain = join(directory, "plain.txt");
      const inherited = join(directory, "inherited.txt");
      await writeFile(plain, "before\n");
      await execFile("/bin/chmod", [
        "+a",
        "user:_www deny read,file_inherit,directory_inherit,only_inherit",
        directory,
      ]);
      await writeFile(inherited, "before\n");
      const inheritedAcl = await acl(inherited);
      assert.match(inheritedAcl, /inherited deny read/);
      // Staging copies inherit this different current rule; one call must still restore each
      // source ACL exactly, including clearing it for the plain file after an inherited one.
      await execFile("/bin/chmod", ["-N", directory]);
      await execFile("/bin/chmod", [
        "+a",
        "user:_www deny write,file_inherit,directory_inherit,only_inherit",
        directory,
      ]);
      const result = await writeFiles(
        {
          files: [
            { path: inherited, content: "after\n", mode: "replace" },
            { path: plain, content: "after\n", mode: "replace" },
          ],
        },
        directory,
      );
      assert.equal(result.details.error, undefined, result.summary);
      assert.deepEqual(
        result.details.files.map(({ status }) => status),
        ["applied", "applied"],
      );
      assert.deepEqual(result.details.modifiedFiles, [
        await realpath(inherited),
        await realpath(plain),
      ]);
      assert.equal(await readFile(inherited, "utf8"), "after\n");
      assert.equal(await readFile(plain, "utf8"), "after\n");
      assert.equal(await acl(inherited), inheritedAcl);
      assert.equal(await acl(plain), "");
    });
  },
);

nodeTest(
  "macOS creates refuse inherited ACLs that prevent content verification",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await execFile("/bin/chmod", [
        "+a",
        `user:${userInfo().username} deny read,file_inherit,limit_inherit,only_inherit`,
        directory,
      ]);
      await writeFile(join(directory, "native.txt"), "private");
      await assert.rejects(readFile(join(directory, "native.txt")), { code: "EACCES" });
      await assertFailure(
        writeFiles(
          { files: [{ path: "tool.txt", content: "private", mode: "create" }] },
          directory,
        ),
        /EACCES/,
      );
      assert.deepEqual(await readdir(directory), ["native.txt"]);
    });
  },
);

nodeTest(
  "macOS cancellation after private create preparation leaves no targets or private files",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLstat = nodeFs.promises.lstat;
      const controller = new AbortController();
      let armed = true;
      await execFile("/bin/chmod", ["+a", "user:_www allow read,file_inherit", directory]);

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const stats = await originalLstat(...args);
              const name = basename(filePath(args[0]));
              // Abort on the next event-loop turn after the first private directory is checked.
              if (armed && name.startsWith(".pi-apply-edits-") && name.endsWith(".tmpdir")) {
                armed = false;
                setImmediate(() => {
                  controller.abort();
                });
              }
              return stats;
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            {
              files: [
                { path: "first.txt", content: "first\n", mode: "create" },
                { path: "second.txt", content: "second\n", mode: "create" },
              ],
            },
            directory,
            controller.signal,
          );
          assert.match(
            result.details.error ?? "",
            /files\[0\] \(first\.txt\).*Operation aborted before file content was committed/s,
          );
          assert.deepEqual(
            result.details.files.map(({ status }) => status),
            ["failed", "unattempted"],
          );
          assert.deepEqual(result.details.modifiedFiles, []);
        },
      );
      assert.equal(armed, false);
      assert.deepEqual(await readdir(directory), []);
    });
  },
);

nodeTest(
  "macOS cancellation waits for native ACL completion before private cleanup",
  { skip: process.platform !== "darwin" },
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const originalRmdir = nodeFs.promises.rmdir;
      const originalUnlink = nodeFs.promises.unlink;
      const controller = new AbortController();
      const events: string[] = [];
      const recordCleanup = (operation: string, path: unknown): void => {
        if (filePath(path).includes(".pi-apply-edits-")) {
          events.push(`cleanup ${operation}`);
        }
      };
      await execFile("/bin/chmod", ["+a", "user:_www allow read,file_inherit", directory]);

      await withRacingEditing(
        (mock) => {
          let transferId: number | undefined;
          const hook = createHook({
            init(id, type) {
              if (type === "pi-apply-edits:macos-fs" && transferId === undefined) {
                transferId = id;
                // Abort after dispatch, before native completion can reach JS.
                queueMicrotask(() => {
                  events.push("abort");
                  controller.abort();
                });
              }
            },
            before(id) {
              if (id === transferId) {
                events.push("native completion");
              }
            },
          }).enable();
          t.after(() => {
            hook.disable();
          });
          mock.method(
            nodeFs.promises,
            "rmdir",
            async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
              recordCleanup("rmdir", args[0]);
              await originalRmdir(...args);
            },
          );
          mock.method(
            nodeFs.promises,
            "unlink",
            async (...args: Readonly<Parameters<typeof originalUnlink>>) => {
              recordCleanup("unlink", args[0]);
              await originalUnlink(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            {
              files: [
                { path: "first.txt", content: "first\n", mode: "create" },
                { path: "second.txt", content: "second\n", mode: "create" },
              ],
            },
            directory,
            controller.signal,
          );
          assert.match(
            result.details.error ?? "",
            /files\[0\] \(first\.txt\).*Operation aborted before file content was committed/s,
          );
          assert.deepEqual(
            result.details.files.map(({ status }) => status),
            ["failed", "unattempted"],
          );
          assert.deepEqual(result.details.modifiedFiles, []);
        },
      );
      assert.deepEqual(events.slice(0, 2), ["abort", "native completion"], events.join(", "));
      assert.ok(events.length > 2, events.join(", "));
      assert.ok(
        events.slice(2).every((event) => event.startsWith("cleanup ")),
        events.join(", "),
      );
      assert.deepEqual(await readdir(directory), []);
    });
  },
);

type PrivateCopyFlow = "replacement" | "content-move" | "nested-staging" | "nested-publication";
type PrivateCopyScenario = "cancel-during-copy" | "cancel-after-copy";
// Each flow's native copy target: the private replacement, the direct move candidate, the staged
// nested move, and Android's publication copy beside private staging.
const privateCopyTargets: Readonly<Record<PrivateCopyFlow, string>> = {
  replacement: "/replacement",
  "content-move": "/move",
  "nested-staging": "/publish/moved.txt",
  "nested-publication": "/move",
};
// No scenario publishes the moved file. Nested staging fails before publication creates the new
// parent directory.
const unpublishedPaths: Readonly<Record<PrivateCopyFlow, readonly string[]>> = {
  replacement: [],
  "content-move": ["moved.txt"],
  "nested-staging": ["missing"],
  "nested-publication": ["missing/moved.txt"],
};
// Events each cancellation records before cleanup may start.
const privateCopyEventPrefixes: Readonly<Record<PrivateCopyScenario, readonly string[]>> = {
  "cancel-during-copy": ["abort", "close"],
  "cancel-after-copy": ["close"],
};

async function verifyPrivateCopy(
  flow: PrivateCopyFlow,
  scenario: PrivateCopyScenario,
): Promise<void> {
  await inTemporaryDirectory(async (directory) => {
    const originalExecFile = nodeChildProcess.execFile;
    const originalUnlink = nodeFs.promises.unlink;
    const originalRmdir = nodeFs.promises.rmdir;
    const originalRm = nodeFs.promises.rm;
    const controller = new AbortController();
    const destination = flow === "content-move" ? "moved.txt" : "missing/moved.txt";
    const prefix = privateCopyEventPrefixes[scenario];
    const events: string[] = [];
    let copyTarget = "";
    const recordCleanup = (operation: string, path: unknown): void => {
      if (events.length > 0 && filePath(path).includes(".pi-apply-edits-")) {
        events.push(`cleanup ${operation}`);
      }
    };
    await writeFile(join(directory, "f.txt"), "old\n");

    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeChildProcess,
          "execFile",
          (
            file: string,
            args: readonly string[],
            options: Readonly<{ encoding: "utf8"; signal?: AbortSignal }>,
            callback: (...result: readonly unknown[]) => void,
          ) => {
            const target = args.at(-1) ?? "";
            if (
              copyTarget.length > 0 ||
              basename(file) !== "cp" ||
              !target.endsWith(privateCopyTargets[flow])
            ) {
              return originalExecFile(file, args, options, callback);
            }
            copyTarget = target;
            if (scenario === "cancel-during-copy") {
              // The real copy ignores the abort's SIGTERM and finishes, so cleanup that does not
              // wait for the copy process to exit overlaps a live copy. Abort once the handler is set.
              const child = originalExecFile(
                "sh",
                ["-c", 'trap "" TERM; printf ready; sleep 0.05; exec "$0" "$@"', file, ...args],
                options,
                callback,
              );
              child.stdout?.once("data", () => {
                events.push("abort");
                controller.abort();
              });
              child.once("close", () => {
                events.push("close");
              });
              return child;
            }
            const child = originalExecFile(file, args, options, callback);
            child.once("close", () => {
              events.push("close");
              controller.abort();
            });
            return child;
          },
        );
        mock.method(
          nodeFs.promises,
          "unlink",
          async (...args: Readonly<Parameters<typeof originalUnlink>>) => {
            recordCleanup("unlink", args[0]);
            await originalUnlink(...args);
          },
        );
        mock.method(
          nodeFs.promises,
          "rmdir",
          async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
            recordCleanup("rmdir", args[0]);
            await originalRmdir(...args);
          },
        );
        // Nested staging discards its quarantined tree recursively.
        mock.method(
          nodeFs.promises,
          "rm",
          async (...args: Readonly<Parameters<typeof originalRm>>) => {
            recordCleanup("rm", args[0]);
            await originalRm(...args);
          },
        );
      },
      async (module) => {
        const result =
          flow === "replacement"
            ? await module.replaceTextInFiles(
                { files: [{ path: "f.txt", edits: [{ oldText: "old", newText: "new" }] }] },
                directory,
                controller.signal,
              )
            : await module.applyPatchToFiles(
                `*** Begin Patch\n*** Update File: f.txt\n*** Move to: ${destination}\n@@\n-old\n+new\n*** End Patch\n`,
                directory,
                false,
                controller.signal,
              );
        const error = result.details.error ?? "";
        assert.match(error, /aborted/);
        assert.equal(/\nUncertain paths: (.*)\n/u.exec(error)?.[1] ?? "none", "none");
        // Receipt outcome: no verified paths, the request failed, nothing unattempted.
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map(({ path, moveTo, status }) => ({ path, moveTo, status })),
          [
            {
              path: join(directory, "f.txt"),
              moveTo: flow === "replacement" ? undefined : join(directory, destination),
              status: "failed",
            },
          ],
        );
      },
    );

    assert.notEqual(copyTarget, "", "the native copy was not observed");
    assert.equal(await readFile(join(directory, "f.txt"), "utf8"), "old\n");
    assert.deepEqual(events.slice(0, prefix.length), prefix, events.join());
    assert.ok(
      events.slice(prefix.length).every((event) => event.startsWith("cleanup ")),
      events.join(),
    );
    // Cancellation cleanup must run, and only after the copy process closed.
    assert.ok(events.length > prefix.length, events.join());
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
      [],
    );
    await assert.rejects(lstat(copyTarget), { code: "ENOENT" });
    await Promise.all(
      unpublishedPaths[flow].map(async (path) => {
        await assert.rejects(lstat(join(directory, path)), { code: "ENOENT" });
      }),
    );
  });
}

nodeTest(
  "native copy cleanup removes cancelled private copies after the copy process exits",
  { skip: !new Set(["linux", "android"]).has(process.platform) },
  async (t) => {
    for (const [flow, scenario] of [
      ["replacement", "cancel-during-copy"],
      ["replacement", "cancel-after-copy"],
      ["content-move", "cancel-during-copy"],
      ["content-move", "cancel-after-copy"],
      ["nested-staging", "cancel-during-copy"],
      ["nested-staging", "cancel-after-copy"],
    ] as const) {
      await t.test(`${flow}: ${scenario}`, async () => {
        await verifyPrivateCopy(flow, scenario);
      });
    }
  },
);

nodeTest(
  "macOS native copyFile cancellation waits for native completion before private cleanup",
  { skip: process.platform !== "darwin" },
  async (t) => {
    for (const flow of ["replacement", "content-move", "nested-staging"] as const) {
      await t.test(flow, async () => {
        await inTemporaryDirectory(async (directory) => {
          const originalUnlink = nodeFs.promises.unlink;
          const originalRmdir = nodeFs.promises.rmdir;
          const originalRm = nodeFs.promises.rm;
          const controller = new AbortController();
          const destination = flow === "content-move" ? "moved.txt" : "missing/moved.txt";
          const events: string[] = [];
          const recordCleanup = (operation: string, path: unknown): void => {
            if (events.length > 0 && filePath(path).includes(".pi-apply-edits-")) {
              events.push(`cleanup ${operation}`);
            }
          };
          await writeFile(join(directory, "f.txt"), "old\n");

          let nativeCopyId: number | undefined;
          const hook = createHook({
            init(id, type) {
              if (type === "pi-apply-edits:macos-fs" && nativeCopyId === undefined) {
                nativeCopyId = id;
                queueMicrotask(() => {
                  events.push("abort");
                  controller.abort();
                });
              }
            },
            before(id) {
              if (id === nativeCopyId) {
                events.push("native completion");
              }
            },
          }).enable();
          try {
            await withRacingEditing(
              (mock) => {
                mock.method(
                  nodeFs.promises,
                  "unlink",
                  async (...args: Readonly<Parameters<typeof originalUnlink>>) => {
                    recordCleanup("unlink", args[0]);
                    await originalUnlink(...args);
                  },
                );
                mock.method(
                  nodeFs.promises,
                  "rmdir",
                  async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
                    recordCleanup("rmdir", args[0]);
                    await originalRmdir(...args);
                  },
                );
                mock.method(
                  nodeFs.promises,
                  "rm",
                  async (...args: Readonly<Parameters<typeof originalRm>>) => {
                    recordCleanup("rm", args[0]);
                    await originalRm(...args);
                  },
                );
              },
              async (module) => {
                const result =
                  flow === "replacement"
                    ? await module.replaceTextInFiles(
                        { files: [{ path: "f.txt", edits: [{ oldText: "old", newText: "new" }] }] },
                        directory,
                        controller.signal,
                      )
                    : await module.applyPatchToFiles(
                        `*** Begin Patch\n*** Update File: f.txt\n*** Move to: ${destination}\n@@\n-old\n+new\n*** End Patch\n`,
                        directory,
                        false,
                        controller.signal,
                      );
                assert.match(result.details.error ?? "", /aborted/);
                assert.deepEqual(result.details.modifiedFiles, []);
                assert.deepEqual(
                  result.details.files.map(({ status }) => status),
                  ["failed"],
                );
              },
            );
          } finally {
            hook.disable();
          }

          assert.deepEqual(events.slice(0, 2), ["abort", "native completion"], events.join(", "));
          assert.ok(events.length > 2, events.join(", "));
          assert.ok(
            events.slice(2).every((event) => event.startsWith("cleanup ")),
            events.join(", "),
          );
          assert.equal(await readFile(join(directory, "f.txt"), "utf8"), "old\n");
          assert.deepEqual(
            (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
            [],
          );
        });
      });
    }
  },
);

nodeTest(
  "Android nested move publication removes cancelled private copies after the copy process exits",
  { skip: process.platform !== "android" },
  async (t) => {
    for (const scenario of ["cancel-during-copy", "cancel-after-copy"] as const) {
      await t.test(scenario, async () => {
        await verifyPrivateCopy("nested-publication", scenario);
      });
    }
  },
);

nodeTest(
  "Linux native copy preserves ACLs/xattrs and rejects xattr failures before publishing",
  { skip: process.platform !== "linux" },
  async (t) => {
    const setfattr = await firstExistingFile(["/usr/bin/setfattr", "/bin/setfattr"]);
    const getfattr = await firstExistingFile(["/usr/bin/getfattr", "/bin/getfattr"]);
    const setfacl = await firstExistingFile(["/usr/bin/setfacl", "/bin/setfacl"]);
    const getfacl = await firstExistingFile(["/usr/bin/getfacl", "/bin/getfacl"]);
    if (
      setfattr === undefined ||
      getfattr === undefined ||
      setfacl === undefined ||
      getfacl === undefined
    ) {
      t.skip("native metadata test requires attr and acl");
      return;
    }
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file");
      const attribute = "user.pi-apply-edits-test";
      await writeFile(path, "before\n");
      await execFile(setfattr, ["-n", attribute, "-v", "retained", path]);
      await execFile(setfacl, ["-m", "u:65534:r--", path]);
      const before = await stat(path);
      const acl = (await execFile(getfacl, ["--omit-header", path])).stdout;
      await writeFiles({ files: [{ path, content: "after\n", mode: "replace" }] }, directory);
      const after = await stat(path);
      assert.deepEqual([after.uid, after.gid, after.mode], [before.uid, before.gid, before.mode]);
      assert.equal((await execFile(getfacl, ["--omit-header", path])).stdout, acl);
      assert.equal(
        (await execFile(getfattr, ["--only-values", "-n", attribute, path])).stdout,
        "retained",
      );

      const library = join(directory, "reject-xattr.so");
      await execFile(cCompiler(), [
        ...cFlags,
        "-shared",
        "-fPIC",
        "-o",
        library,
        fileURLToPath(new URL("./fixtures/reject-xattr.c", import.meta.url)),
        "-ldl",
      ]);
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
      import { writeFiles } from ${JSON.stringify(new URL("../src/apply-edits.ts", import.meta.url).href)};
      try {
        const result = await writeFiles({ files: [{ path: ${JSON.stringify(path)}, content: "MUST NOT PUBLISH\\n", mode: "replace" }] }, ${JSON.stringify(directory)});
        if (result.details.error) throw new Error(result.details.error);
        process.exitCode = 1;
      } catch (error) { console.log(error.message); }
    `,
        ],
        { encoding: "utf8", timeout: 10_000, env: { ...process.env, LD_PRELOAD: library } },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /metadata-preserving replacement.*Operation not supported/s);
      assert.equal(await readFile(path, "utf8"), "after\n");
      // The rejected copy leaves no private files behind.
      assert.deepEqual(
        (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
      assert.equal((await execFile(getfacl, ["--omit-header", path])).stdout, acl);
      assert.equal(
        (await execFile(getfattr, ["--only-values", "-n", attribute, path])).stdout,
        "retained",
      );
    });
  },
);

for (const withoutPrefix of [false, true]) {
  nodeTest(
    `Android atomic replacement finds Termux tools ${withoutPrefix ? "without" : "with"} PREFIX`,
    { skip: process.platform !== "android" },
    async () => {
      await inTemporaryDirectory(async (directory) => {
        const paths = ["replace.txt", "write.txt", "patch.txt"].map((name) =>
          join(directory, name),
        );
        await Promise.all(
          paths.map(async (path) => {
            await writeFile(path, "before\n");
            await chmod(path, 0o640);
          }),
        );
        const metadata = async (path: string) => ({
          stats: await stat(path),
          acl: (await execFile("getfacl", ["--absolute-names", "--omit-header", "--", path]))
            .stdout,
          xattrs: (
            await execFile("getfattr", [
              "--absolute-names",
              "--dump",
              "--encoding=hex",
              "-m",
              ".",
              "--",
              path,
            ])
          ).stdout,
        });
        const before = await Promise.all(paths.map(metadata));
        const env = { ...process.env };
        if (withoutPrefix) {
          delete env["PREFIX"];
        }
        const child = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `
              import assert from "node:assert/strict";
              import { join } from "node:path";
              import { replaceTextInFiles, writeFiles, applyPatchToFiles } from ${JSON.stringify(new URL("../src/apply-edits.ts", import.meta.url).href)};
              const directory = process.argv[1];
              const paths = ["replace.txt", "write.txt", "patch.txt"].map((name) => join(directory, name));
              const results = [
                await replaceTextInFiles({ files: [{ path: paths[0], edits: [{ oldText: "before", newText: "after" }] }] }, directory),
                await writeFiles({ files: [{ path: paths[1], content: "after\\n", mode: "replace" }] }, directory),
                await applyPatchToFiles("*** Begin Patch\\n*** Update File: " + paths[2] + "\\n@@\\n-before\\n+after\\n*** End Patch", directory),
              ];
              assert.deepEqual(results.map(({ details }) => details.error), [undefined, undefined, undefined]);
              for (const [index, result] of results.entries()) {
                const path = paths[index];
                assert.deepEqual(result.details.modifiedFiles, [path]);
                assert.deepEqual(result.details.files.map(({ path, status }) => ({ path, status })), [{ path, status: "applied" }]);
              }
            `,
            directory,
          ],
          { encoding: "utf8", env },
        );
        assert.equal(child.error, undefined);
        assert.equal(child.status, 0, child.stderr);
        await Promise.all(
          paths.map(async (path, index) => {
            assert.equal(await readFile(path, "utf8"), "after\n");
            const after = await metadata(path);
            const original = before[index];
            assert(original !== undefined);
            assert.deepEqual(
              [after.stats.uid, after.stats.gid, after.stats.mode],
              [original.stats.uid, original.stats.gid, original.stats.mode],
            );
            assert.equal(after.acl, original.acl);
            assert.equal(after.xattrs, original.xattrs);
          }),
        );
      });
    },
  );
}

nodeTest(
  "Android reports a missing tool without requiring one particular path",
  { skip: process.platform !== "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      await writeFile(path, "before\n");
      const prefix = process.env["PREFIX"];
      delete process.env["PREFIX"];
      try {
        await withRacingEditing(
          (mock) => {
            const access = nodeFs.promises.access;
            mock.method(
              nodeFs.promises,
              "access",
              async (...args: Readonly<Parameters<typeof access>>) => {
                if (basename(filePath(args[0])) === "getfattr") {
                  throw Object.assign(new Error("getfattr unavailable"), { code: "ENOENT" });
                }
                return access(...args);
              },
            );
          },
          async (module) => {
            const result = await module.replaceTextInFiles(
              { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
              directory,
            );
            assert.match(result.details.error ?? "", /requires executable getfattr\./);
            assert.deepEqual(result.details.modifiedFiles, []);
            assert.deepEqual(
              result.details.files.map((file) => ({ path: file.path, status: file.status })),
              [{ path, status: "failed" }],
            );
            assert.equal(await readFile(path, "utf8"), "before\n");
          },
          { native: false, coldStart: true },
        );
      } finally {
        if (prefix !== undefined) {
          process.env["PREFIX"] = prefix;
        }
      }
    });
  },
);

nodeTest(
  "Android refuses extended metadata that Termux cp cannot preserve",
  { skip: process.platform !== "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "metadata.txt");
      await writeFile(path, "before\n");
      await execFile("setfattr", ["-n", "user.pi-apply-edits-test", "-v", "retained", path]);

      await assertFailure(
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /cannot preserve extended attribute user\.pi-apply-edits-test/,
      );
      assert.equal(await readFile(path, "utf8"), "before\n");

      await execFile("setfattr", ["-x", "user.pi-apply-edits-test", path]);
      await execFile("setfacl", ["-m", `u:${userInfo().username}:rw`, path]);
      await assertFailure(
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /cannot preserve (?:its extended ACL|extended attribute system\.posix_acl_access)/,
      );
      assert.equal(await readFile(path, "utf8"), "before\n");
    });
  },
);

nodeTest(
  "read-only files are refused even when their directory permits replacement",
  {
    skip: typeof process.getuid === "function" && process.getuid() === 0,
  },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "protected.txt");
      await writeFile(path, "before\n");
      await chmod(path, 0o444);

      await assertFailure(
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /must be readable and writable/,
      );
      assert.equal(await readFile(path, "utf8"), "before\n");
    });
  },
);

nodeTest(
  "hard-linked files are refused without changing either name",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const first = join(directory, "first.txt");
      const second = join(directory, "second.txt");
      await writeFile(first, "before\n");
      await link(first, second);

      await assertFailure(
        replaceTextInFiles(
          { files: [{ path: first, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /hard-linked file/,
      );
      assert.equal(await readFile(first, "utf8"), "before\n");
      assert.equal(await readFile(second, "utf8"), "before\n");
    });
  },
);

nodeTest("non-UTF-8 and NUL-containing files are refused unchanged", async () => {
  await inTemporaryDirectory(async (directory) => {
    const invalid = join(directory, "invalid.txt");
    const nul = join(directory, "nul.txt");
    await writeFile(invalid, Buffer.from([0xff, 0xfe, 0xfd]));
    await writeFile(nul, Buffer.from("a\0b"));

    await assertFailure(
      replaceTextInFiles(
        { files: [{ path: invalid, edits: [{ oldText: "a", newText: "b" }] }] },
        directory,
      ),
      /non-UTF-8/,
    );
    await assertFailure(
      replaceTextInFiles(
        { files: [{ path: nul, edits: [{ oldText: "a", newText: "b" }] }] },
        directory,
      ),
      /NUL bytes/,
    );
    assert.deepEqual(await readFile(invalid), Buffer.from([0xff, 0xfe, 0xfd]));
    assert.deepEqual(await readFile(nul), Buffer.from("a\0b"));
  });
});
