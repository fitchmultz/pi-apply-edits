import assert from "node:assert/strict";
import { mkdir, readFile, readdir, realpath, stat, writeFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  writeFiles,
  applyPatchToFiles,
  replaceTextInFiles,
  type TargetedEdit,
} from "../src/apply-edits.ts";
import { singleDetails, assertFailure, inTemporaryDirectory } from "./editing-support.ts";

nodeTest("edited moves report both paths in the diff header", async () => {
  await inTemporaryDirectory(async (directory) => {
    const source = join(directory, "old.txt");
    const destination = join(directory, "new.txt");
    await writeFile(source, "before\n");

    const result = await applyPatchToFiles(
      "*** Begin Patch\n*** Update File: old.txt\n*** Move to: new.txt\n@@\n-before\n+after\n*** End Patch",
      directory,
    );
    assert.equal(result.details.error, undefined, result.summary);
    assert.equal(result.details.files[0]?.status, "applied");
    const receipt = singleDetails(result.details);
    assert.ok(receipt.diff.startsWith("--- old.txt\n+++ new.txt\n"), receipt.diff);
    await assert.rejects(lstat(source), /ENOENT/);
    assert.equal(await readFile(destination, "utf8"), "after\n");
  });
});

nodeTest("rewrite creation is explicit and creates parent directories", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "nested", "file.txt");
    await assertFailure(
      writeFiles({ files: [{ path, content: "hello\n", mode: "replace" }] }, directory),
      /mode: "create"/,
    );
    await assert.rejects(readFile(path), /ENOENT/);

    const result = await writeFiles(
      { files: [{ path, content: "hello\n", mode: "create" }] },
      directory,
    );
    assert.equal(await readFile(path, "utf8"), "hello\n");
    assert.equal(singleDetails(result.details).operation, "create");
    assert.match(result.summary, /^Created 1 file.*nested\/file\.txt/);
  });
});

nodeTest("create mode commits valid files while leaving an existing target untouched", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "appeared.txt"), "external\n");

    const result = await writeFiles(
      {
        files: [
          { path: "still-missing.txt", content: "new\n", mode: "create" },
          { path: "appeared.txt", content: "agent\n", mode: "create" },
        ],
      },
      directory,
    );
    assert(result.details.error !== undefined);
    assert.match(result.details.error, /Applied 1\/2 files.*Retry only the failed file/s);
    assert.match(result.details.error, /files\[1\]: File now exists/);
    assert.deepEqual(result.details.modifiedFiles, [
      await realpath(join(directory, "still-missing.txt")),
    ]);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["applied", "failed"],
    );
    assert.equal(await readFile(join(directory, "still-missing.txt"), "utf8"), "new\n");
    assert.equal(await readFile(join(directory, "appeared.txt"), "utf8"), "external\n");
  });
});

nodeTest(
  "exact rewrite controls BOM and line endings per file while default and create behavior stay intact",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const original = "\uFEFFbefore\r\n";
      await writeFile(join(directory, "default.txt"), original);
      await writeFile(join(directory, "exact.txt"), original);
      const created = "\uFEFFcreated\r\nmixed\nend\r";
      const result = await writeFiles(
        {
          files: [
            { path: "default.txt", content: "after\n", mode: "replace" },
            { path: "exact.txt", content: "after\n", mode: "replace", preserveFormatting: false },
            { path: "created.txt", content: created, mode: "create", preserveFormatting: true },
          ],
        },
        directory,
      );
      assert.equal(result.details.error, undefined, result.summary);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "applied", "applied"],
      );
      assert.deepEqual(
        await readFile(join(directory, "default.txt")),
        Buffer.from("\uFEFFafter\r\n"),
      );
      assert.deepEqual(await readFile(join(directory, "exact.txt")), Buffer.from("after\n"));
      assert.deepEqual(await readFile(join(directory, "created.txt")), Buffer.from(created));
      const exact = await writeFiles(
        {
          files: [
            { path: "exact.txt", content: created, mode: "replace", preserveFormatting: false },
          ],
        },
        directory,
      );
      assert.equal(exact.details.error, undefined, exact.summary);
      assert.equal(singleDetails(exact.details).status, "applied");
      assert.deepEqual(await readFile(join(directory, "exact.txt")), Buffer.from(created));
    });
  },
);

nodeTest("targeted edits preserve CRLF and BOM", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "windows.txt");
    await writeFile(path, "\uFEFFone\r\ntwo\r\n");

    const result = await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "one\ntwo", newText: "one\nthree" }] }] },
      directory,
    );

    assert.equal(singleDetails(result.details).status, "applied");
    assert.equal(await readFile(path, "utf8"), "\uFEFFone\r\nthree\r\n");
  });
});

nodeTest("CRLF anchors preserve supplied newlines and literal deletion boundaries", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "windows.txt");
    async function verifyCrlfReplacement(
      edits: readonly Readonly<TargetedEdit>[],
      expected: string,
    ): Promise<void> {
      const original = "first\r\nsecond\r\n";
      await writeFile(path, original);
      await replaceTextInFiles({ files: [{ path, edits: [...edits] }] }, directory);
      assert.equal(await readFile(path, "utf8"), expected);
    }
    for (const [edits, expected] of [
      [[{ oldText: "\nsecond", newText: "\ninserted\nSECOND" }], "first\r\ninserted\r\nSECOND\r\n"],
      [
        [{ oldText: "\n", newText: "inserted\n", insert: "after", all: true }],
        "first\r\ninserted\r\nsecond\r\ninserted\r\n",
      ],
      [
        [{ oldText: "\nsecond", newText: "\ninserted", insert: "before" }],
        "first\r\ninserted\r\nsecond\r\n",
      ],
      [[{ oldText: "\r\nsecond", newText: "" }], "first\r\n"],
      [[{ oldText: "\r", newText: "", all: true }], "first\nsecond\n"],
      [[{ oldText: "second\r", newText: "second" }], "first\r\nsecond\n"],
      [[{ oldText: "\nsecond", newText: "" }], "first\r\r\n"],
      [[{ oldText: "second\r", newText: "SECOND\n" }], "first\r\nSECOND\r\n"],
      [
        [{ oldText: "second\r", newText: "inserted\n", insert: "after" }],
        "first\r\nsecond\r\ninserted\r\n",
      ],
    ] satisfies Array<[TargetedEdit[], string]>) {
      await verifyCrlfReplacement(edits, expected);
    }
    await writeFile(path, "first\r\nsecond\r\nEND\r\n");
    await replaceTextInFiles(
      {
        files: [{ path, edits: [{ oldText: "\nsecond", endText: "END\r", newText: "\nDONE\n" }] }],
      },
      directory,
    );
    assert.equal(await readFile(path, "utf8"), "first\r\nDONE\r\n");
    await writeFile(path, "a\r\nb\r\nc\r\nd\r\n");
    await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "\nb", endText: "c\r", newText: "X" }] }] },
      directory,
    );
    assert.equal(await readFile(path, "utf8"), "a\rX\nd\r\n");
  });
});

nodeTest("multi-file batch publishes sibling creates under one missing root together", async () => {
  await inTemporaryDirectory(async (directory) => {
    const result = await writeFiles(
      {
        files: [
          { path: "shared/a.txt", content: "A\n", mode: "create" },
          { path: "shared/b.txt", content: "B\n", mode: "create" },
          { path: "shared/nested/c.txt", content: "C\n", mode: "create" },
        ],
      },
      directory,
    );

    assert.equal(result.details.error, undefined, result.summary);
    assert.match(result.summary, /Created 3 files/);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["applied", "applied", "applied"],
    );
    for (const [file, bytes] of [
      ["shared/a.txt", "A\n"],
      ["shared/b.txt", "B\n"],
      ["shared/nested/c.txt", "C\n"],
    ] as const) {
      const path = join(directory, file);
      assert.equal(await readFile(path, "utf8"), bytes);
      assert.equal((await stat(path)).nlink, 1);
    }
    assert.deepEqual(await readdir(directory), ["shared"]);
    await mkdir(join(directory, "native-parent"));
    assert.equal(
      (await stat(join(directory, "shared"))).mode & 0o777,
      (await stat(join(directory, "native-parent"))).mode & 0o777,
    );
  });
});
