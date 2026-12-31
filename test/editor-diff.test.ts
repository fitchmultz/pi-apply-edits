import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyPatch } from "diff";
import { replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import { inTemporaryDirectory, singleDetails } from "./editing-support.ts";

nodeTest("diff statistics count content that resembles patch headers", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "patch-like.txt");
    await writeFile(path, "--before\n");

    const result = await writeFiles(
      { files: [{ path, content: "++after\n", mode: "replace" }] },
      directory,
    );

    assert.equal(singleDetails(result.details).addedLines, 1);
    assert.equal(singleDetails(result.details).deletedLines, 1);
  });
});

nodeTest("sparse edits in a 2200-line file retain a useful diff", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "large.txt");
    const original = Array.from({ length: 2_200 }, (_, index) => `line ${index}\n`).join("");
    await writeFile(path, original);
    const result = await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "line 1200\n", newText: "changed\n" }] }] },
      directory,
    );
    const details = singleDetails(result.details);
    assert.equal(details.diffTruncated, false);
    assert.equal(details.addedLines, 1);
    assert.equal(details.deletedLines, 1);
    assert.equal(applyPatch(original, details.diff), await readFile(path, "utf8"));
  });
});

nodeTest("generated patches larger than 32 KiB remain complete and applicable", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "large.txt");
    const before = Array.from({ length: 120 }, (_, index) => `${index}:${"a".repeat(300)}\n`).join(
      "",
    );
    const after = before.replaceAll("a", "b");
    await writeFile(path, before);
    const largePatch = singleDetails(
      (await writeFiles({ files: [{ path, content: after, mode: "replace" }] }, directory)).details,
    );
    assert(Buffer.byteLength(largePatch.diff) > 32 * 1024);
    assert.equal(largePatch.diffTruncated, false);
    assert.equal(applyPatch(before, largePatch.diff), after);
  });
});

nodeTest("many-line rewrites skip quadratic diff work even when byte size is small", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "many-lines.txt");
    await writeFile(path, "a\n".repeat(5_000));

    const result = await writeFiles(
      { files: [{ path, content: "b\n".repeat(5_000), mode: "replace" }] },
      directory,
    );

    assert.equal(singleDetails(result.details).diffTruncated, true);
    assert.match(singleDetails(result.details).diff, /Diff omitted/);
    assert.equal(singleDetails(result.details).addedLines, undefined);
    assert.equal(singleDetails(result.details).deletedLines, undefined);
  });
});

nodeTest("adversarial diff work finishes within a bounded subprocess", async () => {
  await inTemporaryDirectory(async (directory) => {
    const result = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=128",
        "--input-type=module",
        "--eval",
        `
      import { writeFile } from "node:fs/promises";
      import { join } from "node:path";
      import { writeFiles } from ${JSON.stringify(new URL("../src/apply-edits.ts", import.meta.url).href)};
      const directory = process.argv[1];
      const text = Array.from({ length: 8000 }, (_, i) => "before-" + i + "\\n").join("");
      await writeFile(join(directory, "file"), text);
      const result = await writeFiles({ files: [{ path: "file", content: text.replaceAll("before", "after"), mode: "replace" }], preview: true }, directory);
      if (result.details.error) throw new Error(result.details.error);
      console.log(result.details.files[0]?.diffTruncated ? "bounded" : "unbounded");
    `,
        directory,
      ],
      { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "bounded");
  });
});

nodeTest(
  "batch summary omits aggregate counts when one changed diff count is unavailable",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "small.txt"), "a\n");
      await writeFile(join(directory, "large.txt"), "a\n".repeat(5_000));

      const result = await writeFiles(
        {
          files: [
            { path: "small.txt", content: "b\n", mode: "replace" },
            { path: "large.txt", content: "b\n".repeat(5_000), mode: "replace" },
          ],
        },
        directory,
      );

      assert.doesNotMatch(result.summary, /\(\+\d+\/-\d+\)/);
      assert.ok("files" in result.details);
      assert.equal(result.details.files[1]?.addedLines, undefined);
    });
  },
);

nodeTest("large rewrites skip expensive diff computation", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "large.txt");
    const original = `${"a".repeat(2_100_000)}\n`;
    const replacement = `b${original.slice(1)}`;
    await writeFile(path, original);

    const result = await writeFiles(
      { files: [{ path, content: replacement, mode: "replace" }] },
      directory,
    );

    assert.match(singleDetails(result.details).diff, /Diff omitted/);
    assert.equal(singleDetails(result.details).diffTruncated, true);
    assert.equal(await readFile(path, "utf8"), replacement);
  });
});
