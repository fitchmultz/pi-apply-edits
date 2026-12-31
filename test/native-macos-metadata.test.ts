import assert from "node:assert/strict";
import { join } from "node:path";
import { test as nodeTest } from "node:test";

import { createHook } from "node:async_hooks";
import nodeChildProcess from "node:child_process";
import nodeFs from "node:fs";
import { chmod, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { writeFiles } from "../src/apply-edits.ts";
import { assertFailure, execFile, filePath, inTemporaryDirectory } from "./editing-support.ts";
import { withRacingEditing } from "./racing.ts";

async function acl(path: string): Promise<string> {
  return (await execFile("/bin/ls", ["-ldben", path])).stdout.split("\n").slice(1).join("\n");
}

nodeTest(
  "macOS replacement preserves metadata without /bin/cp",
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
      const originalAcl = await acl(path);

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
              assert.notEqual(args[0], "/bin/cp", "replacement cannot use /bin/cp");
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
          assert.deepEqual(result.details.modifiedFiles, [await realpath(path)]);
        },
        { coldStart: true },
      );
      assert.equal(await readFile(path, "utf8"), "after\n");
      assert.equal((await stat(path)).mode & 0o777, 0o751);
      assert.equal(
        (await execFile("/usr/bin/xattr", ["-p", attribute, path])).stdout.trim(),
        "retained",
      );
      assert.equal(await acl(path), originalAcl);
    });
  },
);

nodeTest(
  "macOS creates inherit the final parent's ACL at the native depth",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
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
  "macOS cancellation waits for native ACL completion before private cleanup",
  { skip: process.platform !== "darwin" },
  async () => {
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
          try {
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
          } finally {
            hook.disable();
          }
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
