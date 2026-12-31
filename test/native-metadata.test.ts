import assert from "node:assert/strict";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  readlink,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { replaceTextInFiles } from "../src/apply-edits.ts";
import { inTemporaryDirectory } from "./editing-support.ts";

const edit = { oldText: "before", newText: "after" };

async function assertEditRefused(cwd: string, path: string, expected: RegExp): Promise<void> {
  const { details } = await replaceTextInFiles({ files: [{ path, edits: [edit] }] }, cwd);
  assert.match(details.error ?? "", expected);
  assert.equal(details.files[0]?.status, "failed");
  assert.deepEqual(details.modifiedFiles, []);
}

nodeTest(
  "text edits refuse directories and dangling links without touching either entry",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const child = join(directory, "child");
      const dangling = join(directory, "dangling");
      await mkdir(child);
      await symlink("missing", dangling);

      await assertEditRefused(directory, child, /not a regular file/);
      await assertEditRefused(directory, dangling, /dangling symbolic link/);
      assert((await lstat(child)).isDirectory());
      assert.equal(await readlink(dangling), "missing");
      await assert.rejects(lstat(join(directory, "missing")), { code: "ENOENT" });
    });
  },
);

nodeTest("editing an executable through a symlink preserves the link and target mode", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "target.sh");
    const alias = join(directory, "alias.sh");
    await writeFile(target, "echo before\n# unchanged\n");
    await chmod(target, 0o751);
    await symlink("target.sh", alias);

    const result = await replaceTextInFiles({ files: [{ path: alias, edits: [edit] }] }, directory);
    assert.equal(result.details.error, undefined, result.summary);
    assert.equal(result.details.files[0]?.status, "applied");
    assert.equal(await readlink(alias), "target.sh");
    assert.equal((await stat(target)).mode & 0o777, 0o751);
    assert.equal(await readFile(target, "utf8"), "echo after\n# unchanged\n");
  });
});

nodeTest("setuid and setgid files are rejected without metadata loss", async () => {
  await inTemporaryDirectory(async (directory) => {
    for (const mode of [0o4755, 0o2755]) {
      const path = join(directory, mode.toString(8));
      await writeFile(path, "before\n");
      await chmod(path, mode);
      await assertEditRefused(directory, path, /setuid or setgid/);
      assert.equal((await stat(path)).mode & 0o7777, mode);
      assert.equal(await readFile(path, "utf8"), "before\n");
    }
  });
});

nodeTest(
  "hard-linked files are refused without changing either name",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const first = join(directory, "first.txt");
      const second = join(directory, "second.txt");
      await writeFile(first, "before\n");
      await link(first, second);
      await assertEditRefused(directory, first, /hard-linked file/);
      assert.equal(await readFile(first, "utf8"), "before\n");
      assert.equal(await readFile(second, "utf8"), "before\n");
      assert.equal((await stat(first)).nlink, 2);
    });
  },
);

nodeTest("non-UTF-8 and NUL-containing files are refused unchanged", async () => {
  await inTemporaryDirectory(async (directory) => {
    for (const [name, body, error] of [
      ["invalid.txt", Buffer.from([0xff, 0xfe, 0xfd]), /non-UTF-8/],
      ["nul.txt", Buffer.from("before\0after"), /NUL bytes/],
    ] as const) {
      const path = join(directory, name);
      await writeFile(path, body);
      await assertEditRefused(directory, path, error);
      assert.deepEqual(await readFile(path), body);
    }
  });
});
