import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyTargetedEdits, replaceTextInFiles, type TargetedEdit } from "../src/apply-edits.ts";
import { inTemporaryDirectory } from "./editing-support.ts";
import { errorMessageOf, retryText } from "./diagnostic-support.ts";

for (const [first, second] of [
  ["  “old”", "        “old”"],
  ["        “old”", "  “old”"],
] as const) {
  const brokenLine = first.length < second.length ? 2 : 4;
  nodeTest(
    `ambiguous correction reports both locations when line ${brokenLine} cannot be reindented`,
    () => {
      const edits = [{ oldText: '      "old"', newText: "\tnew" }];
      const original = `first marker\n${first}\nsecond marker\n${second}\n`;
      const message = errorMessageOf(() => applyTargetedEdits(original, edits, "ambiguous.txt"));
      assert.match(message, /matched 2 locations.*\(lines 2, 4\)/);
      assert.match(message, new RegExp(`Line ${brokenLine}: cannot reindent newText`));
      assert.doesNotMatch(message, new RegExp(`newText for line ${brokenLine}:`));
      assert.throws(
        () => applyTargetedEdits("marker\n  “old”\n", edits, "unique.txt"),
        /Cannot preserve tab indentation/,
      );
    },
  );
}

for (const fixture of [
  {
    name: "oldText shows the minimum context above each match",
    original: "first block\nsame heading\ntarget\nsecond block\nsame heading\ntarget\n",
    edits: [{ oldText: "target", newText: "changed" }],
    expected: [
      /oldText matched 2 locations.*\(lines 3, 6\)\. Add enough surrounding text/,
      /Above line 3 \(lines 1-2\):\nfirst block\nsame heading\n/,
      /Above line 6 \(lines 4-5\):\nsecond block\nsame heading/,
    ],
    forbidden: [],
  },
  {
    name: "endText excerpts exclude the oldText end line and everything above it",
    original: "before range\nend\nstart\nend of start\nend\nsecond end heading\nend\n",
    edits: [{ oldText: "start\nend of start", endText: "end\n", newText: "changed" }],
    expected: [
      /endText matched 2 locations.*\(lines 5, 7\)\./,
      /Line 5: nothing unique above it inside the search scope/,
      /Above line 7 \(line 6\):\nsecond end heading/,
    ],
    forbidden: [/before range/, /end of start/],
  },
  {
    name: "shows four excerpts and counts the rest",
    original: Array.from({ length: 6 }, (_, i) => `heading ${i + 1}\ntarget\n`).join(""),
    edits: [{ oldText: "target", newText: "changed" }],
    expected: [
      /oldText matched 6 locations.*\(lines 2, 4, 6, 8, 10, 12\)\./,
      /Above line 2[\s\S]*heading 1[\s\S]*Above line 4[\s\S]*heading 2/,
      /Above line 6[\s\S]*heading 3[\s\S]*Above line 8[\s\S]*heading 4/,
      /2 more matches/,
    ],
    forbidden: [/heading [56]/],
  },
  {
    name: "normalized matches compare the preceding lines under normalization",
    original: "parent A\n‘shared’  \n‘target’\nparent B\n’shared’\n’target’\n",
    edits: [{ oldText: "'target'", newText: "changed" }],
    expected: [
      /Above line 3 \(lines 1-2\):\nparent A\n‘shared’  /,
      /Above line 6 \(lines 4-5\):\nparent B\n’shared’/,
    ],
    forbidden: [],
  },
  {
    name: "indent-normalized matches compare context relative to each match",
    original:
      "parent A\n  shared\n    target\n      value\nparent B\n    shared\n      target\n        value\n",
    edits: [{ oldText: "target\n  value\n", newText: "changed\n" }],
    expected: [/Above line 3 \(lines 1-2\)/, /Above line 7 \(lines 5-6\)/],
    forbidden: [],
  },
  {
    name: "reports when all eight lines above are shared or there are no lines above",
    original: `target\n${`${"same\n".repeat(8)}target\n`.repeat(2)}`,
    edits: [{ oldText: "target", newText: "changed" }],
    expected: [
      /Line 1: nothing unique above it inside the search scope/,
      /Line 10: nothing unique within 8 lines above it/,
      /Line 19: nothing unique within 8 lines above it/,
    ],
    forbidden: [/Above line/i],
  },
  {
    name: "many exact matches still refuse the edit but show unique context within budget",
    original: Array.from({ length: 10_000 }, (_, i) => `heading ${i + 1}\ntarget\n`).join(""),
    edits: [{ oldText: "target", newText: "changed" }],
    expected: [
      /oldText matched 10000 locations/,
      /Retry for line 2: "heading 1\\ntarget"/,
      /9996 more matches/,
    ],
    forbidden: [/Retry for line 10:/],
  },
  {
    name: "insert before shows distinguishing context and labels usable suffix retries",
    original: "first\ntarget\r\nbody\nsecond\ntarget\r\nbody\n",
    edits: [{ oldText: "target\r\nbody", newText: "!", insert: "before" } satisfies TargetedEdit],
    expected: [
      /oldText matched 2 locations.*\(lines 2, 5\)\./,
      /Prepending context to insert: "before" would move the insertion point before the added prefix; add trailing context after oldText instead, or use a plain replacement or apply_patch:/,
      /Use each suffix Retry for line N directly as oldText with insert: "before" without changing newText:/,
      /Above line 2 \(line 1\):\nfirst/,
      /Retry for line 2: "target\\r\\nbody\\nsecond"/,
      /Above line 5 \(line 4\):\nsecond/,
    ],
    forbidden: [/Retry for line 5:/, /Unique snippet for line/],
  },
  {
    name: "an ordered edit shows unpublished context and line numbers",
    original: "original heading\ntarget\nsecond heading\ntarget\n",
    edits: [
      { oldText: "original heading", newText: "new line\nnew heading" },
      { oldText: "target", endText: "unused", newText: "changed" },
    ],
    expected: [
      /edits\[1\]\.oldText matched 2 locations.*\(lines 3, 5\)\./,
      /Excerpts and line numbers below describe the in-memory state after preceding edits; this state has not been written to disk/,
      /Above line 3 \(line 2\):\nnew heading/,
    ],
    forbidden: [/original heading/],
  },
]) {
  nodeTest(`ambiguous text recovery: ${fixture.name}`, async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.ts");
      await writeFile(path, fixture.original);
      const result = await replaceTextInFiles(
        { files: [{ path, edits: fixture.edits }] },
        directory,
      );
      const message = result.details.error ?? "";
      for (const expected of fixture.expected) {
        assert.match(message, expected);
      }
      for (const forbidden of fixture.forbidden) {
        assert.doesNotMatch(message, forbidden);
      }
      assert.match(message, /No changes were written/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => [file.path, file.status]),
        [[path, "failed"]],
      );
      assert.equal(await readFile(path, "utf8"), fixture.original);
    });
  });
}

for (const fixture of [
  {
    name: "expands past a heading that is a suffix of another heading",
    original: "long heading\ntarget\nheading\ntarget\n",
    initial: { oldText: "target", newText: "changed" } satisfies TargetedEdit,
    guidance: /Use a retry string as oldText and keep the added prefix in newText/,
    label: "Retry for line 4: ",
    anchor: "target\nheading\ntarget",
    retry: (anchor: string): TargetedEdit => ({
      oldText: anchor,
      newText: "target\nheading\nchanged",
    }),
    expected: "long heading\ntarget\nheading\nchanged\n",
  },
  {
    name: "includes the same-line prefix for a mid-line match",
    original: "first = target\nsecond = target\n",
    initial: { oldText: "target", newText: "changed" } satisfies TargetedEdit,
    guidance: /Use a retry string as oldText and keep the added prefix in newText/,
    label: "Retry for line 1: ",
    anchor: "first = target",
    retry: (anchor: string): TargetedEdit => ({ oldText: anchor, newText: "first = changed" }),
    expected: "first = changed\nsecond = target\n",
  },
  {
    name: "keeps insert after anchored at matchEnd without changing newText",
    original: "first = target\nsecond = target\n",
    initial: { oldText: "target", newText: "!", insert: "after" } satisfies TargetedEdit,
    guidance: /Use a retry string as oldText with insert: "after" without changing newText/,
    label: "Retry for line 1: ",
    anchor: "first = target",
    retry: (anchor: string): TargetedEdit => ({
      oldText: anchor,
      newText: "!",
      insert: "after",
    }),
    expected: "first = target!\nsecond = target\n",
  },
  {
    name: "keeps mixed-EOL insert-after retries byte-faithful",
    original: "one\r\nfirst\r\nlast\ntwo\r\nfirst\r\nlast\n",
    initial: {
      oldText: "first\r\nlast\n",
      newText: "added\n",
      insert: "after",
    } satisfies TargetedEdit,
    guidance: /Use a retry string as oldText with insert: "after" without changing newText/,
    label: "Retry for line 2: ",
    anchor: "one\r\nfirst\r\nlast\n",
    retry: (anchor: string): TargetedEdit => ({
      oldText: anchor,
      newText: "added\n",
      insert: "after",
    }),
    expected: "one\r\nfirst\r\nlast\nadded\ntwo\r\nfirst\r\nlast\n",
  },
  {
    name: "keeps the CRLF when an unterminated insert-after match starts on its LF",
    original: "one\nlast\ntwo\r\nlast",
    initial: {
      oldText: "\nlast",
      newText: "\nadded\n",
      insert: "after",
    } satisfies TargetedEdit,
    guidance: /Use a retry string as oldText with insert: "after" without changing newText/,
    label: "Retry for line 3: ",
    anchor: "two\r\nlast",
    retry: (anchor: string): TargetedEdit => ({
      oldText: anchor,
      newText: "\nadded\n",
      insert: "after",
    }),
    expected: "one\nlast\ntwo\r\nlast\r\nadded\r\n",
  },
]) {
  nodeTest(`ambiguous text retry: ${fixture.name}`, async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.ts");
      await writeFile(path, fixture.original);
      const refused = await replaceTextInFiles(
        { files: [{ path, edits: [fixture.initial] }] },
        directory,
      );
      const error = refused.details.error ?? "";
      assert.match(error, /(?:oldText|endText) matched 2 locations/);
      assert.match(error, fixture.guidance);
      assert.deepEqual(refused.details.modifiedFiles, []);
      assert.deepEqual(
        refused.details.files.map((file) => file.status),
        ["failed"],
      );
      assert.equal(await readFile(path, "utf8"), fixture.original);

      const anchor = retryText(error, fixture.label);
      assert.equal(anchor, fixture.anchor);
      const retry = await replaceTextInFiles(
        { files: [{ path, edits: [fixture.retry(anchor)] }] },
        directory,
      );
      assert.equal(retry.details.error, undefined);
      assert.deepEqual(retry.details.modifiedFiles, [await realpath(path)]);
      assert.equal(await readFile(path, "utf8"), fixture.expected);
    });
  });
}

nodeTest(
  "a new corrected duplicate makes a later lookup ambiguous without publishing",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "ambiguous.txt");
      const original = "before\n“marker”\n";
      await writeFile(path, original);
      const result = await replaceTextInFiles(
        {
          files: [
            {
              path,
              edits: [
                { oldText: '"marker"', newText: '"marker"' },
                { oldText: "before", newText: "“marker”" },
                { oldText: '"marker"', newText: "wrong" },
              ],
            },
          ],
        },
        directory,
      );
      assert.match(result.details.error ?? "", /matched 2 locations.*lines 1, 2/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.equal(result.details.files[0]?.status, "failed");
      assert.equal(await readFile(path, "utf8"), original);
    });
  },
);

nodeTest("a prefix retry starting on the LF of a CRLF replaces the whole line ending", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.ts");
    const original = "header\r\nx\r\nmid\r\nx\r\ntail";
    await writeFile(path, original);
    const replace = (edit: TargetedEdit) =>
      replaceTextInFiles({ files: [{ path, edits: [edit] }] }, directory);
    const refused = await replace({ oldText: "\nx", newText: "\ny" });
    const error = refused.details.error ?? "";
    assert.match(error, /oldText matched 2 locations/);
    assert.deepEqual(refused.details.modifiedFiles, []);
    assert.equal(await readFile(path, "utf8"), original);
    const retry = await replace({
      oldText: retryText(error, "Retry for line 1: "),
      newText: retryText(error, "newText for line 1: "),
    });
    assert.equal(retry.details.error, undefined, retry.summary);
    assert.deepEqual(retry.details.modifiedFiles, [await realpath(path)]);
    assert.deepEqual(await readFile(path), Buffer.from("header\r\ny\r\nmid\r\nx\r\ntail"));
  });
});

nodeTest("indent-normalized replace retries include the reindented newText", () => {
  const original =
    "block A\n  if (ok) {\n    run();\n  }\nblock B\n    if (ok) {\n      run();\n    }\n";
  const edits = [{ oldText: "if (ok) {\n  run();\n}", newText: "if (ok) {\n  stop();\n}" }];
  const error = errorMessageOf(() => applyTargetedEdits(original, edits, "file.ts"));
  assert.match(error, /oldText matched 2 locations/);
  const anchor = retryText(error, "Retry for line 2: ");
  const newText = retryText(error, "newText for line 2: ");
  assert.equal(anchor, "block A\n  if (ok) {\n    run();\n  }");
  assert.equal(newText, "block A\n  if (ok) {\n    stop();\n  }");
  const result = applyTargetedEdits(original, [{ oldText: anchor, newText }], "file.ts");
  assert.equal(
    result.text,
    "block A\n  if (ok) {\n    stop();\n  }\nblock B\n    if (ok) {\n      run();\n    }\n",
  );
});

nodeTest("plain replace suffix retries keep their suffix in the emitted newText", () => {
  const original = "same\ntarget\nkeep one\nsame\ntarget\nkeep two\n";
  const error = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "target", newText: "changed" }], "file.txt"),
  );
  assert.doesNotMatch(error, /preserve suffix in plain replacements/);
  const anchor = retryText(error, "Suffix retry for line 2: ");
  const newText = retryText(error, "newText for line 2: ");
  assert.equal(anchor, "target\nkeep one");
  assert.equal(newText, "changed\nkeep one");
  assert.equal(
    applyTargetedEdits(original, [{ oldText: anchor, newText }], "file.txt").text,
    "same\nchanged\nkeep one\nsame\ntarget\nkeep two\n",
  );
});

nodeTest("oversized retry newText is omitted with preservation guidance", () => {
  const huge = "X".repeat(2_000);
  const original = "same\ntarget\nkeep one\nsame\ntarget\nkeep two\n";
  const error = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "target", newText: huge }], "file.txt"),
  );
  assert.match(error, /Suffix retry for line 2:/);
  assert.match(error, /Preserve the suffix in newText\./);
  assert.doesNotMatch(error, /newText for line 2:/);
  assert.equal(error.includes(huge), false);
});

nodeTest("mixed-EOL suffix retries are rejected unless byte-faithful", () => {
  const match = "ALPHA\nBETA";
  const original = `${match}\r\nGAMMA\r\n${match}\r\nDELTA\r\n`;
  const error = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: match, newText: "DONE" }], "mixed.txt"),
  );
  const anchor = retryText(error, "Suffix retry for line 1: ");
  const newText = retryText(error, "newText for line 1: ");
  assert.equal(
    applyTargetedEdits(original, [{ oldText: anchor, newText }], "mixed.txt").text,
    original.replace(match, "DONE"),
  );
});

nodeTest("same-line endText ambiguity finds scoped prefix anchors and deduplicates lines", () => {
  const original = "start xEND y END\n";
  const error = errorMessageOf(() =>
    applyTargetedEdits(
      original,
      [{ oldText: "start", endText: "END", newText: "done" }],
      "file.txt",
    ),
  );
  assert.match(error, /endText matched 2 locations in file\.txt \(lines 1\)\./);
  assert.doesNotMatch(error, /\(lines 1, 1\)/);
  assert.match(error, /Retry for line 1: " xEND"/);
  assert.equal(
    applyTargetedEdits(
      original,
      [{ oldText: "start", endText: " xEND", newText: "done" }],
      "file.txt",
    ).text,
    "done y END\n",
  );
});

nodeTest("minified lines produce code-point-safe partial prefix and suffix retries", () => {
  const leftA = `${"a".repeat(650)}🙂${"a".repeat(650)}`;
  const leftB = `${"b".repeat(650)}🙂${"b".repeat(650)}`;
  const prefixSource = `${leftA}TARGET gap ${leftB}TARGET end\n`;
  const prefixError = errorMessageOf(() =>
    applyTargetedEdits(prefixSource, [{ oldText: "TARGET", newText: "X" }], "min.txt"),
  );
  assert.equal(prefixError.isWellFormed(), true);
  const prefixAnchor = retryText(prefixError, "Retry for line 1: ");
  const prefixNewText = retryText(prefixError, "newText for line 1: ");
  assert(prefixAnchor.isWellFormed());
  assert(prefixNewText.isWellFormed());
  assert(prefixAnchor.includes("🙂"));
  assert.equal(
    applyTargetedEdits(prefixSource, [{ oldText: prefixAnchor, newText: prefixNewText }], "min.txt")
      .text,
    prefixSource.replace("TARGET", "X"),
  );

  const shared = `${"a".repeat(700)}${"🙂".repeat(130)}`;
  const suffixSource = `${shared}TARGET ONE${shared}TARGET TWO${"z".repeat(1300)}\n`;
  const suffixError = errorMessageOf(() =>
    applyTargetedEdits(suffixSource, [{ oldText: "TARGET", newText: "X" }], "min.txt"),
  );
  assert.equal(suffixError.isWellFormed(), true);
  const suffixAnchor = retryText(suffixError, "Suffix retry for line 1: ");
  const suffixNewText = retryText(suffixError, "newText for line 1: ");
  assert(suffixAnchor.isWellFormed());
  assert(suffixNewText.isWellFormed());
  assert.equal(
    applyTargetedEdits(suffixSource, [{ oldText: suffixAnchor, newText: suffixNewText }], "min.txt")
      .text,
    suffixSource.replace("TARGET", "X"),
  );
});

nodeTest("insert-before suffix retries keep newText literal without reindentation", () => {
  const original = [
    "function a() {",
    "    if (ready) {",
    "      run();",
    "    }",
    "    tail one",
    "}",
    "function b() {",
    "      if (ready) {",
    "        run();",
    "      }",
    "      tail two",
    "}",
  ].join("\n");
  const edit = {
    oldText: "if (ready) {\n  run();\n}",
    newText: "// inserted\n",
    insert: "before" as const,
  };
  const error = errorMessageOf(() => applyTargetedEdits(original, [edit], "file.ts"));
  assert.match(error, /oldText matched 2 locations/);
  assert.match(
    error,
    /Use a suffix retry string as oldText with insert: "before" without changing newText:/,
  );
  assert.doesNotMatch(error, /newText for line|Match the candidate's indentation in newText/);
  const anchor = retryText(error, "Retry for line 2: ");
  const retried = applyTargetedEdits(
    original,
    [{ oldText: anchor, newText: edit.newText, insert: "before" }],
    "file.ts",
  );
  assert.equal(
    retried.text,
    original.replace(
      "    if (ready) {\n      run();\n    }",
      "// inserted\n    if (ready) {\n      run();\n    }",
    ),
  );
});

nodeTest("range start ambiguity never emits suffix retries", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const original = "START\none\nEND\nSTART\ntwo\nEND\n";
    await writeFile(path, original);
    const refused = await replaceTextInFiles(
      {
        files: [{ path, edits: [{ oldText: "START\n", endText: "END\n", newText: "DONE\n" }] }],
      },
      directory,
    );
    const error = refused.details.error ?? "";
    assert.match(error, /range start unique/);
    assert.match(error, /Use a retry string as oldText and keep the added prefix in newText:/);
    assert.doesNotMatch(error, /Suffix retry/);
    const anchor = retryText(error, "Retry for line 4: ");
    const newText = retryText(error, "newText for line 4: ");
    const applied = await replaceTextInFiles(
      {
        files: [{ path, edits: [{ oldText: anchor, endText: "END\n", newText }] }],
      },
      directory,
    );
    assert.equal(applied.details.error, undefined, applied.summary);
    assert.equal(await readFile(path, "utf8"), "START\none\nEND\nDONE\n");
  });
});

nodeTest("mixed-EOL range endText retries apply through replaceTextInFiles", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "mixed.txt");
    const original = "heading\ntarget\r\nrange start\r\ntarget\nheading\r\ntarget\r\n";
    await writeFile(path, original);
    const refused = await replaceTextInFiles(
      {
        files: [
          {
            path,
            edits: [{ oldText: "range start\r\n", endText: "target", newText: "changed" }],
          },
        ],
      },
      directory,
    );
    const error = refused.details.error ?? "";
    assert.match(error, /Use a retry string as endText without changing newText/);
    const anchor = retryText(error, "Retry for line 6: ");
    assert.equal(anchor, "heading\r\ntarget");
    const applied = await replaceTextInFiles(
      {
        files: [
          {
            path,
            edits: [{ oldText: "range start\r\n", endText: anchor, newText: "changed" }],
          },
        ],
      },
      directory,
    );
    assert.equal(applied.details.error, undefined, applied.summary);
    assert.equal(await readFile(path, "utf8"), "heading\ntarget\r\nchanged\r\n");
  });
});
