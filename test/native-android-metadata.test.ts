import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";

import nodeFs from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { replaceTextInFiles } from "../src/apply-edits.ts";
import { assertFailure, execFile, filePath, inTemporaryDirectory } from "./editing-support.ts";
import { withRacingEditing } from "./racing.ts";

const skip = process.platform !== "android";

async function metadata(path: string) {
  const { uid, gid, mode } = await stat(path);
  const { stdout: acl } = await execFile("getfacl", [
    "--absolute-names",
    "--omit-header",
    "--",
    path,
  ]);
  const { stdout: xattrs } = await execFile("getfattr", [
    "--absolute-names",
    "--dump",
    "--encoding=hex",
    "-m",
    ".",
    "--",
    path,
  ]);
  return { uid, gid, mode, acl, xattrs };
}

for (const withoutPrefix of [false, true]) {
  nodeTest(
    `Android atomic replacement finds Termux tools ${withoutPrefix ? "without" : "with"} PREFIX`,
    { skip },
    async () => {
      await inTemporaryDirectory(async (directory) => {
        const env = { ...process.env };
        if (withoutPrefix) {
          delete env["PREFIX"];
        }
        await withRacingEditing(
          (mock) => {
            if (withoutPrefix) {
              mock.property(process, "env", env);
            }
          },
          async (module) => {
            const calls = [
              [
                "write",
                (path: string) =>
                  module.writeFiles(
                    { files: [{ path, content: "after\nunchanged\n", mode: "replace" }] },
                    directory,
                  ),
              ],
              [
                "replace",
                (path: string) =>
                  module.replaceTextInFiles(
                    { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
                    directory,
                  ),
              ],
              [
                "patch",
                (path: string) =>
                  module.applyPatchToFiles(
                    `*** Begin Patch\n*** Update File: ${path}\n@@\n-before\n+after\n*** End Patch`,
                    directory,
                  ),
              ],
            ] as const;
            // All entrypoints share tool discovery; one caller suffices for the no-PREFIX fallback.
            for (const [kind, edit] of withoutPrefix ? calls.slice(0, 1) : calls) {
              const path = join(directory, `${kind}.txt`);
              await writeFile(path, "before\nunchanged\n", { mode: 0o640 });
              const before = await metadata(path);
              const result = await edit(path);
              assert.equal(result.details.error, undefined, result.summary);
              assert.deepEqual(result.details.modifiedFiles, [path]);
              assert.equal(result.details.files[0]?.status, "applied");
              assert.equal(await readFile(path, "utf8"), "after\nunchanged\n");
              assert.deepEqual(await metadata(path), before);
            }
          },
          { coldStart: true },
        );
      });
    },
  );
}

nodeTest("Android fallback reports a missing metadata tool by name", { skip }, async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    await writeFile(path, "before\n");
    const access = nodeFs.promises.access;
    await withRacingEditing(
      (mock) => {
        const env = { ...process.env };
        delete env["PREFIX"];
        mock.property(process, "env", env);
        mock.method(
          nodeFs.promises,
          "access",
          async (...args: Readonly<Parameters<typeof access>>) => {
            if (basename(filePath(args[0])) === "getfattr") {
              throw Object.assign(new Error("getfattr unavailable"), { code: "ENOENT" });
            }
            await access(...args);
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
  });
});

nodeTest("Android refuses extended metadata that Termux cp cannot preserve", { skip }, async () => {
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
});
