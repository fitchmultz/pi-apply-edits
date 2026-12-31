import assert from "node:assert/strict";
import { join } from "node:path";
import { test as nodeTest } from "node:test";

import { lstat, mkdir, readFile, symlink } from "node:fs/promises";
import { applyPatchToFiles, replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import { assertFileAddress, operationPath } from "../src/native-path.ts";
import { createEditingTools } from "../src/tools.ts";
import { nativePathFixture } from "./native-paths-support.ts";

nodeTest(
  "leading ~ and ~/ expand to the home directory across apply_patch, replace_text, and write_files",
  async (t) => {
    const cwd = await nativePathFixture(t);
    const home = join(cwd, "home");
    const previousHome = process.env["HOME"];
    process.env["HOME"] = home;
    t.after(() => {
      if (previousHome === undefined) {
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = previousHome;
      }
    });

    await mkdir(join(home, "actual", "inner"), { recursive: true });
    await symlink("actual/inner", join(home, "link"));

    const [patchTool, replaceTool, writeTool] = createEditingTools(() => cwd);
    assert(
      patchTool.prepareArguments && replaceTool.prepareArguments && writeTool.prepareArguments,
    );

    const preparedWrite = writeTool.prepareArguments({
      files: [{ path: "~/link/../probe.txt", content: "v1\n", mode: "create" }],
    });
    const created = await writeFiles(preparedWrite, cwd);
    assert.equal(created.details.error, undefined, created.summary);
    assert.equal(await readFile(join(home, "actual", "probe.txt"), "utf8"), "v1\n");

    const preparedReplace = replaceTool.prepareArguments({
      files: [{ path: "~/actual/probe.txt", edits: [{ oldText: "v1", newText: "v2" }] }],
    });
    const replaced = await replaceTextInFiles(preparedReplace, cwd);
    assert.equal(replaced.details.error, undefined, replaced.summary);
    assert.equal(await readFile(join(home, "actual", "probe.txt"), "utf8"), "v2\n");

    const preparedPatch = patchTool.prepareArguments({
      input:
        "*** Begin Patch\n" +
        "*** Update File: ~/actual/probe.txt\n" +
        "*** Move to: ~/moved.txt\n" +
        "@@\n" +
        "-v2\n" +
        "+v3\n" +
        "*** Add File: ~/added.txt\n" +
        "+added\n" +
        "*** End Patch",
    });
    const patched = await applyPatchToFiles(preparedPatch.input, cwd);
    assert.equal(patched.details.error, undefined, patched.summary);
    assert.equal(await readFile(join(home, "moved.txt"), "utf8"), "v3\n");
    assert.equal(await readFile(join(home, "added.txt"), "utf8"), "added\n");

    const deleted = await applyPatchToFiles(
      "*** Begin Patch\n*** Delete File: ~/added.txt\n*** End Patch",
      cwd,
    );
    assert.equal(deleted.details.error, undefined, deleted.summary);
    await assert.rejects(lstat(join(home, "added.txt")), /ENOENT/);

    const bareHome = await writeFiles(
      { files: [{ path: "~", content: "directory", mode: "create" }] },
      cwd,
    );
    assert(bareHome.details.error !== undefined && bareHome.details.error.length > 0);
    await assert.rejects(lstat(join(cwd, "~")), /ENOENT/);

    const literalLocal = await writeFiles(
      { files: [{ path: "./~/local.txt", content: "local\n", mode: "create" }] },
      cwd,
    );
    assert.equal(literalLocal.details.error, undefined, literalLocal.summary);
    assert.equal(await readFile(join(cwd, "~", "local.txt"), "utf8"), "local\n");

    await symlink("~/local.txt", join(cwd, "tilde-target-link"));
    const linkBatch = await writeFiles(
      {
        files: [
          { path: "tilde-target-link", content: "via-link\n", mode: "replace" },
          { path: "./~/other.txt", content: "other\n", mode: "create" },
        ],
      },
      cwd,
    );
    assert.equal(linkBatch.details.error, undefined, linkBatch.summary);
    assert.equal(await readFile(join(cwd, "~", "local.txt"), "utf8"), "via-link\n");
  },
);

nodeTest(
  "file:// URLs decode segment-wise without collapsing .. and strip raw query/fragment",
  async (t) => {
    const cwd = await nativePathFixture(t);
    for (const [url, path] of [
      [`file://${cwd}/link/../target`, `${cwd}/link/../target`],
      [`file://localhost${cwd}/link/%2e%2e/target?q=1#/../b`, `${cwd}/link/../target`],
      [`file://${cwd}/a%20b%23c%3Fd`, `${cwd}/a b#c?d`],
      ["file://LOCALHOST?q=1#frag", "/"],
      [`file://${cwd}/a%2Fb`, `${cwd}/file://${cwd}/a%2Fb`],
      [`file://remote${cwd}/a`, `${cwd}/file://remote${cwd}/a`],
    ] as const) {
      assert.equal(operationPath(url, cwd), path, url);
    }

    const nulResult = await writeFiles(
      { files: [{ path: `file://${cwd}/a%00b`, content: "bad", mode: "create" }] },
      cwd,
    );
    assert.match(nulResult.details.error ?? "", /path cannot contain NUL bytes/);
    assert.deepEqual(nulResult.details.modifiedFiles, []);

    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    assert(originalPlatform);
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      assert.equal(operationPath("file://C:/dir/file", "C:\\work"), "C:\\dir\\file");
      assert.equal(operationPath("file:///C|/dir/file", "C:\\work"), "C:\\dir\\file");
      assert.equal(operationPath("file://localhost/C|/dir/file", "C:\\work"), "C:\\dir\\file");
      assert.equal(
        operationPath("file://C:/dir/link/%2e%2e/file", "C:\\work"),
        "C:\\dir\\link\\..\\file",
      );
    } finally {
      Object.defineProperty(process, "platform", originalPlatform);
    }

    const result = await writeFiles(
      {
        files: [
          { path: `file://${cwd}/link/%2e%2e/target`, content: "via-url\n", mode: "replace" },
        ],
      },
      cwd,
    );
    assert.equal(result.details.error, undefined, result.summary);
    assert.equal(await readFile(join(cwd, "actual", "target"), "utf8"), "via-url\n");
    assert.equal(await readFile(join(cwd, "target"), "utf8"), "lexical\n");
  },
);

nodeTest(
  "file addresses reject roots and directory spellings while allowing files beneath them",
  () => {
    for (const invalid of [
      "/",
      "C:",
      "\\\\?\\C:",
      "\\\\?\\C:\\",
      "\\\\server\\share",
      "\\\\?\\UNC\\server\\share",
      "/tmp/dir/",
      "/tmp/.",
      "/tmp/..",
    ]) {
      assert.throws(
        () => assertFileAddress(invalid),
        /Target is a directory path, not a regular file/,
      );
    }
    for (const valid of [
      "/tmp/file.txt",
      "/tmp/dir/C:",
      "C:\\work\\file.txt",
      "\\\\?\\C:\\file.txt",
      "\\\\server\\share\\file.txt",
      "\\\\?\\UNC\\server\\share\\file.txt",
    ]) {
      assert.doesNotThrow(() => assertFileAddress(valid));
    }
  },
);
