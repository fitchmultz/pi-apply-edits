import assert from "node:assert/strict";
import { join } from "node:path";
import { test as nodeTest } from "node:test";

import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { cCompiler, cFlags } from "../scripts/native.mjs";
import { writeFiles, replaceTextInFiles } from "../src/apply-edits.ts";
import { assertFailure, execFile, inTemporaryDirectory } from "./editing-support.ts";

async function firstExistingFile(paths: readonly string[]): Promise<string | undefined> {
  for (const path of paths) {
    try {
      if ((await stat(path)).isFile()) {
        return path;
      }
    } catch {
      // Try the next conventional location.
    }
  }
  return undefined;
}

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

      const capabilities = (await execFile(getcap, ["-n", path])).stdout.trim();
      assert.match(capabilities, /cap_net_bind_service=ep/);
      await assertFailure(
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /capability-bearing Linux file/,
      );
      assert.equal(await readFile(path, "utf8"), "before\n");
      assert.equal((await execFile(getcap, ["-n", path])).stdout.trim(), capabilities);
    });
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
      const written = await writeFiles(
        { files: [{ path, content: "after\n", mode: "replace" }] },
        directory,
      );
      assert.equal(written.details.error, undefined, written.summary);
      assert.equal(written.details.files[0]?.status, "applied");
      assert.equal(await readFile(path, "utf8"), "after\n");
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
      await execFile(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
          import assert from "node:assert/strict";
          import { writeFiles } from ${JSON.stringify(new URL("../src/apply-edits.ts", import.meta.url).href)};
          const [path, directory] = process.argv.slice(1);
          const { details } = await writeFiles({ files: [{ path, content: "MUST NOT PUBLISH\\n", mode: "replace" }] }, directory);
          assert.match(details.error ?? "", /metadata-preserving replacement.*Operation not supported/s);
          assert.equal(details.files[0]?.status, "failed");
          assert.deepEqual(details.modifiedFiles, []);
        `,
          path,
          directory,
        ],
        { timeout: 10_000, env: { ...process.env, LD_PRELOAD: library } },
      );
      assert.equal(await readFile(path, "utf8"), "after\n");
      assert.deepEqual((await readdir(directory)).sort(), ["file", "reject-xattr.so"]);
      assert.equal((await execFile(getfacl, ["--omit-header", path])).stdout, acl);
      assert.equal(
        (await execFile(getfattr, ["--only-values", "-n", attribute, path])).stdout,
        "retained",
      );
    });
  },
);
