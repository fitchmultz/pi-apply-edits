import assert from "node:assert/strict";
import { link, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  applyPatchToFiles,
  applyTargetedEdits,
  replaceTextInFiles,
  writeFiles,
  type TargetedEdit,
} from "../src/apply-edits.ts";
import { assertFailure, inTemporaryDirectory } from "./editing-support.ts";

nodeTest("range edits reject ambiguous, missing, reversed, and incompatible anchors", () => {
  const standard = { oldText: "START\n", endText: "END\n", newText: "" };
  for (const [original, edit, expected] of [
    ["START\none\nSTART\ntwo\nEND\n", standard, /range start unique/],
    ["START\none\nEND\ntwo\nEND\n", standard, /range end unique/],
    ["START\none\n", standard, /Could not find edits\[0\]\.endText/],
    [
      "END\none\nSTART\n",
      standard,
      /endText must match after oldText in file\.txt \(oldText line 3, endText line 1\)/,
    ],
    [
      "START\nbody\nEND\nafter\n",
      { oldText: "START\nbody\nEND", endText: "END", newText: "DONE" },
      /endText already matches the end of oldText.*\(oldText line 1, endText line 3\).*Omit endText to replace oldText alone/,
    ],
    ["START\nEND\n", { ...standard, all: true }, /all cannot be combined with endText/],
    [
      "START\nEND\n",
      { ...standard, newText: "x", insert: "after" },
      /insert cannot be combined with endText/,
    ],
    [
      `START${"x".repeat(10_001)}`,
      { oldText: "START", endText: "x", newText: "" },
      /endText matched more than 10,000 locations/,
    ],
  ] satisfies readonly (readonly [string, TargetedEdit, RegExp])[]) {
    assert.throws(() => applyTargetedEdits(original, [edit], "file.txt"), expected);
  }
});

nodeTest("all must be a boolean even through the core API", () => {
  assert.throws(() => {
    Reflect.apply(applyTargetedEdits, undefined, [
      "x\nx\n",
      [{ oldText: "x", newText: "y", all: 1 }],
      "file.txt",
    ]);
  }, /all must be a boolean/);
});

nodeTest("empty, NUL, and no-op targeted edits fail", () => {
  assert.throws(
    () => applyTargetedEdits("x", [{ oldText: "", newText: "y" }], "f"),
    /must not be empty/,
  );
  assert.throws(() => applyTargetedEdits("x", [{ oldText: "x", newText: "x" }], "f"), /no change/);
  assert.throws(
    () => applyTargetedEdits("xy", [{ oldText: "x", endText: "", newText: "" }], "f"),
    /endText must not be empty/,
  );
  assert.throws(
    () => applyTargetedEdits("xy", [{ oldText: "x", endText: "\0", newText: "" }], "f"),
    /NUL/,
  );
  assert.throws(() => applyTargetedEdits("x", [{ oldText: "x", newText: "\0" }], "f"), /NUL/);
  assert.throws(
    () => applyTargetedEdits("x", [{ oldText: "x", newText: "\ud800" }], "f"),
    /valid Unicode/,
  );
  assert.throws(
    () => applyTargetedEdits("xy", [{ oldText: "x", endText: "\ud800", newText: "" }], "f"),
    /valid Unicode/,
  );
});

nodeTest(
  "a batch with invalid edit options rejects upfront before matching and leaves the file unchanged",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      const original = Buffer.from("one\ntwo\n");
      await writeFile(path, original);

      const result = await replaceTextInFiles(
        {
          files: [
            {
              path,
              edits: [
                { oldText: "one", newText: "changed" },
                { oldText: "missing", newText: "never" },
                { oldText: "two", endText: "two", newText: "", all: true },
              ],
            },
          ],
        },
        directory,
      );
      assert.match(result.details.error ?? "", /edits\[2\]\.all cannot be combined with endText/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => [file.path, file.status]),
        [[path, "unattempted"]],
      );
      assert.deepEqual(await readFile(path), original);
      assert.deepEqual((await readdir(directory)).sort(), ["file.txt"]);
    });
  },
);

nodeTest(
  "batch safety and structural errors still reject the whole call even when content also fails",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const sibling = join(directory, "sibling.txt");
      const hardlinked = join(directory, "linked.txt");
      const alias = join(directory, "linked-alias.txt");
      await writeFile(sibling, "before\n");
      await writeFile(hardlinked, "actual\n");
      await link(hardlinked, alias);
      const hardlinkResult = await replaceTextInFiles(
        {
          files: [
            { path: sibling, edits: [{ oldText: "before", newText: "after" }] },
            { path: hardlinked, edits: [{ oldText: "missing", newText: "after" }] },
          ],
        },
        directory,
      );
      assert.match(hardlinkResult.summary, /hard-linked file/);
      assert.match(hardlinkResult.details.error ?? "", /hard-linked file/);
      assert.deepEqual(
        hardlinkResult.details.files.map((file) => file.status),
        ["unattempted", "failed"],
      );
      assert.deepEqual(hardlinkResult.details.modifiedFiles, []);
      assert.equal(await readFile(sibling, "utf8"), "before\n");

      const invalidOptionsResult = await replaceTextInFiles(
        {
          files: [
            { path: sibling, edits: [{ oldText: "before", newText: "after" }] },
            {
              path: hardlinked,
              edits: [{ oldText: "actual", endText: "actual", newText: "after", all: true }],
            },
          ],
        },
        directory,
      );
      assert.match(invalidOptionsResult.summary, /all cannot be combined with endText/);
      assert.match(invalidOptionsResult.details.error ?? "", /all cannot be combined with endText/);
      assert.deepEqual(
        invalidOptionsResult.details.files.map((file) => [
          file.status,
          file.editsRequested,
          file.editsApplied,
          file.bytesBefore,
          file.bytesAfter,
        ]),
        [
          ["unattempted", 1, 0, undefined, undefined],
          ["unattempted", 1, 0, undefined, undefined],
        ],
      );
      assert.deepEqual(invalidOptionsResult.details.modifiedFiles, []);
      assert.equal(await readFile(sibling, "utf8"), "before\n");

      const occupied = join(directory, "occupied.txt");
      await writeFile(occupied, "keep\n");
      const missingMoveConflict = await applyPatchToFiles(
        `*** Begin Patch\n*** Update File: ${sibling}\n@@\n-before\n+after\n` +
          `*** Update File: ${join(directory, "missing-src.txt")}\n*** Move to: ${occupied}\n*** End Patch`,
        directory,
      );
      assert.match(missingMoveConflict.summary, /Move destination already exists/);
      assert.match(missingMoveConflict.details.error ?? "", /Move destination already exists/);
      assert.deepEqual(
        missingMoveConflict.details.files.map((file) => file.status),
        ["unattempted", "failed"],
      );
      assert.deepEqual(missingMoveConflict.details.modifiedFiles, []);
      assert.equal(await readFile(sibling, "utf8"), "before\n");
      assert.equal(await readFile(occupied, "utf8"), "keep\n");
    });
  },
);

nodeTest(
  "preview receipts stay order-independent and partial summaries separate applied from unchanged",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const changed = join(directory, "changed.txt");
      const same = join(directory, "same.txt");
      const bad = join(directory, "bad.txt");
      await writeFile(changed, "before\n");
      await writeFile(same, "steady\n");
      await writeFile(bad, "alpha\nbeta\n");

      const previewA = await writeFiles(
        {
          files: [
            { path: same, content: "steady\n", mode: "replace" },
            { path: join(directory, "missing.txt"), content: "x\n", mode: "replace" },
          ],
          preview: true,
        },
        directory,
      );
      const previewB = await writeFiles(
        {
          files: [
            { path: join(directory, "missing.txt"), content: "x\n", mode: "replace" },
            { path: same, content: "steady\n", mode: "replace" },
          ],
          preview: true,
        },
        directory,
      );
      const firstPreview = previewA.details.files[0];
      const secondPreview = previewB.details.files[1];
      assert(firstPreview !== undefined && secondPreview !== undefined);
      assert.equal(firstPreview.status, "unchanged");
      assert.equal(firstPreview.operation, "no_change");
      assert.deepEqual(firstPreview, secondPreview);

      const partial = await replaceTextInFiles(
        {
          files: [
            { path: changed, edits: [{ oldText: "before", newText: "after" }] },
            { path: same, edits: [{ oldText: "steady", newText: "steady" }] },
            {
              path: bad,
              edits: [
                { oldText: "missing_one", newText: "1" },
                { oldText: "missing_two", newText: "2" },
              ],
            },
          ],
        },
        directory,
      );
      assert.match(
        partial.summary,
        /^Applied 1\/3 files \(changed\.txt\), 1 unchanged; 1 file failed/,
      );
      assert.match(
        partial.details.error ?? "",
        /^Applied 1\/3 files \(changed\.txt\), 1 unchanged; 1 file failed/,
      );
      assert.doesNotMatch(partial.summary, /No changes were written/);
      assert.deepEqual(
        partial.details.files.map((file) => file.status),
        ["applied", "unchanged", "failed"],
      );
      assert.deepEqual(partial.details.modifiedFiles, [await realpath(changed)]);
      assert.equal(await readFile(changed, "utf8"), "after\n");
    });
  },
);

nodeTest("targeted edits reject newly leading U+FEFF without changing bytes", async () => {
  await inTemporaryDirectory(async (directory) => {
    const withBom = join(directory, "with-bom.txt");
    const withoutBom = join(directory, "without-bom.txt");
    const originalWithBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("one\n")]);
    await writeFile(withBom, originalWithBom);
    await writeFile(withoutBom, "one\n");

    await assertFailure(
      () =>
        replaceTextInFiles(
          { files: [{ path: withBom, edits: [{ oldText: "one", newText: "\uFEFFtwo" }] }] },
          directory,
        ),
      /would move or add U\+FEFF/,
    );
    await assertFailure(
      () =>
        replaceTextInFiles(
          { files: [{ path: withoutBom, edits: [{ oldText: "one", newText: "\uFEFFtwo" }] }] },
          directory,
        ),
      /would move or add U\+FEFF/,
    );

    assert.deepEqual(await readFile(withBom), originalWithBom);
    assert.equal(await readFile(withoutBom, "utf8"), "one\n");
  });
});

nodeTest("targeted edits reject deletion that would silently remove relocated U+FEFF", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "relocated-feff.txt");
    const original = Buffer.from("x\uFEFFy");
    await writeFile(path, original);

    await assertFailure(
      () =>
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "x", newText: "" }] }] },
          directory,
        ),
      /would move or add U\+FEFF/,
    );
    assert.deepEqual(await readFile(path), original);
  });
});

nodeTest("targeted edits preserve a second leading U+FEFF content character", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "double-bom.txt");
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    await writeFile(path, Buffer.concat([bom, bom, Buffer.from("keep\nold\n")]));

    await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "old", newText: "new" }] }] },
      directory,
    );

    assert.deepEqual(await readFile(path), Buffer.concat([bom, bom, Buffer.from("keep\nnew\n")]));
  });
});
