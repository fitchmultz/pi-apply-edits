import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyTargetedEdits, replaceTextInFiles } from "../src/apply-edits.ts";
import { FUZZY_CONTENT_CHARS } from "../src/editing/contracts.ts";
import { isBlankLine } from "../src/editing/text.ts";
import { assertFailure, execFile, inTemporaryDirectory, singleDetails } from "./editing-support.ts";
import { errorMessageOf } from "./diagnostic-support.ts";

nodeTest("Ogham space matches ordinary spaces and counts as a blank line", () => {
  assert.equal(isBlankLine("\t\u1680 \u1680"), true);
  assert.equal(isBlankLine("\t\u1680x"), false);
  const result = applyTargetedEdits(
    "keep\nleft\u1680right\n\u1680\t\nkeep\n",
    [{ oldText: "left right\n \n", newText: "both\n" }],
    "ogham.txt",
  );
  assert.equal(result.matches[0]?.strategy, "normalized");
  assert.equal(result.text, "keep\nboth\nkeep\n");
});

nodeTest("ordered edits see prior replacements", () => {
  const result = applyTargetedEdits(
    "const state = 'old';\nconsole.log(state);\n",
    [
      { oldText: "const state = 'old';", newText: "const state = 'new';" },
      { oldText: "const state = 'new';\nconsole.log(state);", newText: "const state = 'done';" },
    ],
    "example.ts",
  );

  assert.equal(result.text, "const state = 'done';\n");
  assert.deepEqual(
    result.matches.map((match) => match.strategy),
    ["exact", "exact"],
  );
});

nodeTest("exact insert-after uses the last ending inside an unterminated match", () => {
  const tail = "start\r\nmiddle\rlast";
  const original = "head\n".repeat(8) + tail;
  const result = applyTargetedEdits(
    original,
    [{ oldText: tail, newText: "\nadded\n", insert: "after" }],
    "file",
  );
  assert.equal(result.matches[0]?.strategy, "exact");
  assert.equal(result.text, original + "\radded\r");
});

nodeTest("exact insert-after recognizes a CRLF whose LF starts the match", () => {
  const original = "header\nbefore\r\nlast";
  const result = applyTargetedEdits(
    original,
    [{ oldText: "\nlast", newText: "\nadded\n", insert: "after" }],
    "file",
  );
  assert.equal(result.matches[0]?.strategy, "exact");
  assert.equal(result.text, original + "\r\nadded\r\n");
});

nodeTest("replace-all inserts at distinct points even when CRLF widens adjacent anchors", () => {
  const original = "\r\nvalue\r\nvalue\r\n";
  for (const [insert, expected] of [
    ["before", "!\r\nvalue!\r\nvalue\r\n"],
    ["after", "\r\nvalue\r\n!value\r\n!"],
  ] as const) {
    const result = applyTargetedEdits(
      original,
      [{ oldText: "\nvalue\r", newText: "!", insert, all: true }],
      "file",
    );
    assert.equal(result.text, expected);
    assert.equal(result.matches[0]?.replacements, 2);
  }
});

nodeTest("tab evidence survives a conflicting depth without allowing edits at that depth", () => {
  const original = "keep\n\tfirst\n    second\nkeep\n";
  const oldText = "first\nsecond";
  assert.equal(
    applyTargetedEdits(original, [{ oldText, newText: "        deeper" }], "file").text,
    "keep\n\t\t\tdeeper\nkeep\n",
  );
  assert.throws(
    () => applyTargetedEdits(original, [{ oldText, newText: "same depth" }], "file"),
    /mix tabs and spaces/,
  );
});

nodeTest("over-budget mixed-EOL anchors match verbatim bodies and retain physical offsets", () => {
  const prefix = "x".repeat(FUZZY_CONTENT_CHARS) + "\n";
  const original = prefix + "pre start\r\nmiddle\rlast!";
  const edits = [{ oldText: "start\nmiddle\nlast", newText: "done" }];
  const large = applyTargetedEdits(original, edits, "file");
  assert.equal(large.text, prefix + "pre done!");
  assert.deepEqual(large.matches, [{ index: 0, strategy: "exact", replacements: 1, lines: [2] }]);
  const literal = applyTargetedEdits(original + "\nstart\nmiddle\nlast", edits, "file");
  assert.equal(literal.text, original + "\ndone");
});

nodeTest(
  "mixed-EOL exact matches beat whole-line correction on both sides of the size budget",
  () => {
    const suffix = "pre start\r\nmiddle\rlast!\nstart  \r\nmiddle\rlast";
    const expected = "pre done!\nstart  \r\nmiddle\rlast";
    const edits = [{ oldText: "start\nmiddle\nlast", newText: "done" }];
    for (const [prefix, line] of [
      ["", 1],
      ["x".repeat(FUZZY_CONTENT_CHARS - suffix.length - 1) + "\n", 2],
      ["x".repeat(FUZZY_CONTENT_CHARS - suffix.length) + "\n", 2],
    ] as const) {
      const result = applyTargetedEdits(prefix + suffix, edits, "file");
      assert.equal(result.text, prefix + expected);
      assert.deepEqual(result.matches, [
        { index: 0, strategy: "exact", replacements: 1, lines: [line] },
      ]);
    }
  },
);

nodeTest("range edits replace both anchors inclusively and stay ordered", () => {
  const result = applyTargetedEdits(
    "before\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> origin/main\nafter\n",
    [
      {
        oldText: "<<<<<<< HEAD\n",
        endText: ">>>>>>> origin/main\n",
        newText: "resolved\n",
        all: false,
      },
      { oldText: "after", newText: "done" },
    ],
    "conflicted.txt",
  );

  assert.equal(result.text, "before\nresolved\ndone\n");
  assert.deepEqual(
    result.matches.map((match) => match.strategy),
    ["exact", "exact"],
  );
});

nodeTest("range anchors use existing line-ending and indentation correction", () => {
  const result = applyTargetedEdits(
    "before\r\n  START\r\n    old\r\n  END\r\nafter\r\n",
    [{ oldText: "START\n  old\n", endText: "END\n", newText: "DONE\n" }],
    "windows.txt",
  );

  assert.equal(result.text, "before\r\n  DONE\r\nafter\r\n");
  assert.equal(result.matches[0]?.strategy, "indent-normalized");
});

nodeTest("range ends are searched and made unique only after oldText", () => {
  const html =
    '<section id="intro">\n  <p>hi</p>\n</section>\n<section id="old">\n  <p>legacy</p>\n</section>\n';
  assert.equal(
    applyTargetedEdits(
      html,
      [{ oldText: '<section id="old">\n', endText: "</section>\n", newText: "" }],
      "page.html",
    ).text,
    '<section id="intro">\n  <p>hi</p>\n</section>\n',
  );
  assert.throws(
    () =>
      applyTargetedEdits(
        "END\nSTART\none\nEND\ntwo\nEND\n",
        [{ oldText: "START\n", endText: "END\n", newText: "" }],
        "file.txt",
      ),
    /endText matched 2 locations in file\.txt \(lines 4, 6\)/,
  );
  assert.equal(
    applyTargetedEdits(
      "START\nEND\nmore\nEND\nafter\n",
      [{ oldText: "START\nEND", endText: "END", newText: "DONE" }],
      "file.txt",
    ).text,
    "DONE\nafter\n",
  );
});

nodeTest("range end correction ignores the partial line after an inline start", async () => {
  assert.throws(
    () =>
      applyTargetedEdits(
        "START\n  “STOP”\n",
        [{ oldText: "START\n  ", endText: '"STOP"', newText: "" }],
        "file.txt",
      ),
    /Could not find edits\[0\]\.endText/,
  );
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const original = "prefix START“STOP”\nkeep this\n";
    await writeFile(path, original);
    const preview = (endText: string) =>
      replaceTextInFiles(
        {
          preview: true,
          files: [{ path, edits: [{ oldText: "START", endText, newText: "replacement" }] }],
        },
        directory,
      );

    const rejected = await preview('"STOP"');
    assert.match(rejected.details.error ?? "", /Could not find edits\[0\]\.endText/);
    assert.deepEqual(rejected.details.modifiedFiles, []);
    assert.equal(rejected.details.files[0]?.status, "failed");

    const exact = await preview("“STOP”");
    assert.equal(singleDetails(exact.details).matches[0]?.strategy, "exact");
    assert.match(exact.details.files[0]?.diff ?? "", /^\+prefix replacement$/m);
    assert.equal(await readFile(path, "utf8"), original);

    const withCompleteLine = "prefix START“STOP”\ninside range\n“STOP”\nkeep this\n";
    await writeFile(path, withCompleteLine);
    const corrected = await preview('"STOP"');
    assert.equal(singleDetails(corrected.details).matches[0]?.strategy, "normalized");
    assert.match(corrected.details.files[0]?.diff ?? "", /^-inside range$/m);
    assert.equal(await readFile(path, "utf8"), withCompleteLine);
  });
});

nodeTest("benign typography and trailing whitespace drift match only as complete lines", () => {
  const result = applyTargetedEdits(
    "const label = “ready”;   \nnext();\n",
    [{ oldText: 'const label = "ready";\nnext();', newText: 'const label = "done";\nnext();' }],
    "file.ts",
  );

  assert.equal(result.text, 'const label = "done";\nnext();\n');
  assert.equal(result.matches[0]?.strategy, "normalized");
});

nodeTest("corrected matching preserves distinct leading literals through ordered edits", () => {
  const original = "keep\n\uFEFF“quoted”\n \t“quoted”\n\v“quoted”\n\f“quoted”\nkeep\n";
  const result = applyTargetedEdits(
    original,
    [
      { oldText: '\uFEFF"quoted"', newText: '\uFEFF"changed"' },
      { oldText: '\uFEFF"changed"', newText: "updated" },
      { oldText: '\v"quoted"', newText: "vertical" },
      { oldText: '\f"quoted"', newText: "form" },
    ],
    "leading-literals.txt",
  );
  assert.equal(result.text, "keep\nupdated\n \t“quoted”\nvertical\nform\nkeep\n");
  assert.deepEqual(
    result.matches.map(({ strategy, lines }) => [strategy, lines]),
    [
      ["normalized", [2]],
      ["exact", [2]],
      ["normalized", [4]],
      ["normalized", [5]],
    ],
  );
});

nodeTest("a distinctive interior token disambiguates separator-heavy correction", () => {
  const header = "begin\n".repeat(100);
  const body = `begin\n${"- ".repeat(44)}-\nlong_unique_token\nend`;
  const result = applyTargetedEdits(
    header + body + "  \n",
    [{ oldText: `${body}\n`, newText: "fixed\n" }],
    "file",
  );
  assert.equal(result.text, header + "fixed\n");
  assert.equal(result.matches[0]?.strategy, "normalized");
});

nodeTest("corrected lookups see changed, shifted and newly inserted rows in order", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "ordered.ts");
    await writeFile(path, "  “marker”  \r\nsecond\r\n  “other”\r\n");
    const result = await replaceTextInFiles(
      {
        files: [
          {
            path,
            edits: [
              { oldText: '"marker"', newText: "first" },
              { oldText: "second", newText: "  “marker”" },
              { oldText: '  "marker"', newText: "longer replacement\nadded" },
              { oldText: '"other"', newText: "done" },
            ],
          },
        ],
      },
      directory,
    );
    assert.equal(result.details.error, undefined, result.summary);
    assert.equal(result.details.files[0]?.status, "applied");
    assert.deepEqual(
      result.details.files[0].matches.map((match) => [match.strategy, match.lines]),
      [
        ["indent-normalized", [1]],
        ["exact", [2]],
        ["normalized", [2]],
        ["indent-normalized", [4]],
      ],
    );
    assert.equal(
      await readFile(path, "utf8"),
      "  first\r\nlonger replacement\r\nadded\r\n  done\r\n",
    );
  });
});

nodeTest("corrected matching does not fold distinct Unicode identifiers", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "demo.js");
    const original = 'const file = "public";\nconst ﬁle = "private";\n';
    await writeFile(path, original);

    const result = await replaceTextInFiles(
      {
        files: [
          {
            path,
            edits: [{ oldText: 'const file = "private";', newText: 'const file = "masked";' }],
          },
        ],
      },
      directory,
    );

    assert.match(result.details.error ?? "", /Could not find edits\[0\]\.oldText/);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.equal(await readFile(path, "utf8"), original);
  });
});

nodeTest("uniform indentation drift reindents the replacement", () => {
  const result = applyTargetedEdits(
    "function run() {\n    if (ready) {\n        start();\n    }\n}\n",
    [
      {
        oldText: "if (ready) {\n    start();\n}",
        newText: "if (ready) {\n    prepare();\n    start();\n}",
      },
    ],
    "file.ts",
  );

  assert.equal(
    result.text,
    "function run() {\n    if (ready) {\n        prepare();\n        start();\n    }\n}\n",
  );
  assert.equal(result.matches[0]?.strategy, "indent-normalized");
});

nodeTest("indent-normalized replacements apply the candidate-versus-search indent delta", () => {
  const result = applyTargetedEdits(
    "  if (ready) {\n    start();\n  }\n",
    [
      {
        oldText: "    if (ready) {\n      start();\n    }",
        newText: "if (ready) {\n  prepare();\n}",
      },
    ],
    "file.ts",
  );

  assert.equal(result.text, "if (ready) {\nprepare();\n}\n");
  assert.equal(result.matches[0]?.strategy, "indent-normalized");
});

nodeTest(
  "indent correction preserves relative width when common indentation cuts through a tab",
  () => {
    const result = applyTargetedEdits(
      "    if (ready) {\n      start();\n    }\n",
      [
        {
          oldText: "  if (ready) {\n\tstart();\n  }",
          newText: "  if (ready) {\n\tprepare();\n  }",
        },
      ],
      "file.ts",
    );

    assert.equal(result.text, "    if (ready) {\n\t  prepare();\n    }\n");
    assert.equal(result.matches[0]?.strategy, "indent-normalized");
  },
);

nodeTest("indent correction preserves non-indentation Unicode whitespace", () => {
  const result = applyTargetedEdits(
    "  if (ready)\n    old\n",
    [{ oldText: "if (ready)\n  old", newText: "if (ready)\n  \u00a0value" }],
    "file.ts",
  );

  assert.equal(result.text, "  if (ready)\n    \u00a0value\n");
  assert.equal(result.matches[0]?.strategy, "indent-normalized");
});

nodeTest(
  "indent correction preserves recipe tabs for zero, positive, and negative shifts",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "Makefile");
      async function verifyRecipe(
        actual: string,
        anchor: string,
        replacement: string,
        expected: string,
      ): Promise<void> {
        await writeFile(path, `build:\n${actual}`);
        await execFile("make", ["-n", "-f", path]);
        const result = await replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: anchor, newText: replacement }] }] },
          directory,
        );
        assert.equal(await readFile(path, "utf8"), `build:\n${expected}`);
        await execFile("make", ["-n", "-f", path]);
        assert.match(result.summary, /indent-normalized matching \(start line 2\)/);
        assert.doesNotMatch(result.summary, /safely/);
      }
      for (const [actual, anchor, replacement, expected] of [
        ["\t@echo before\n", "    @echo before\n", "\t@echo after\n \t\n", "\t@echo after\n \t\n"],
        ["\t@echo before\n", "    @echo before\n", "    @echo after\n", "\t@echo after\n"],
        ["\t\t@echo before\n", "    @echo before\n", "    @echo after\n", "\t\t@echo after\n"],
        ["\t@echo before\n", "        @echo before\n", "        @echo after\n", "\t@echo after\n"],
      ] as const) {
        await verifyRecipe(actual, anchor, replacement, expected);
      }
      const original = "build:\n\t@echo before\n";
      await writeFile(path, original);
      await assertFailure(
        replaceTextInFiles(
          {
            files: [{ path, edits: [{ oldText: "      @echo before", newText: "\t@echo after" }] }],
          },
          directory,
        ),
        /Cannot preserve tab indentation.*Use exact oldText/,
      );
      assert.equal(await readFile(path, "utf8"), original);
      await execFile("make", ["-n", "-f", path]);
    });
  },
);

nodeTest(
  "nonzero indentation shifts reuse target tabs and preserve relative depth at new levels",
  () => {
    const result = applyTargetedEdits(
      "\tif (ready) {\n\t\told();\n\t}\n",
      [
        {
          oldText: "if (ready) {\n    old();\n}",
          newText: "if (ready) {\n\tprepare();\n\t\tdeep();\n}",
        },
      ],
      "tabs.ts",
    );
    assert.equal(result.text, "\tif (ready) {\n\t\tprepare();\n\t\t\tdeep();\n\t}\n");
    assert.equal(result.matches[0]?.strategy, "indent-normalized");
  },
);

nodeTest("indent correction does not replace caller tabs with a known space-only depth", () => {
  const result = applyTargetedEdits(
    "    if (ready) {\n      old();\n    }\n",
    [{ oldText: "  if (ready) {\n    old();\n  }", newText: "  if (ready) {\n\tnew();\n  }" }],
    "tabs.ts",
  );
  assert.equal(result.text, "    if (ready) {\n\t  new();\n    }\n");
});

nodeTest("ordered edits can match prior CRLF output with LF anchors", async () => {
  await inTemporaryDirectory(async (directory) => {
    const cwd = await realpath(directory);
    const path = join(cwd, "windows.txt");
    await writeFile(path, "one\r\ntwo\r\n");
    const edits = [
      { oldText: "one", newText: "ONE\nadded" },
      { oldText: "ONE\nadded", newText: "done" },
    ];
    const result = await replaceTextInFiles({ files: [{ path, edits }] }, cwd);

    assert.deepEqual(result.details.modifiedFiles, [path]);
    assert.equal(result.details.files[0]?.status, "applied");
    const details = singleDetails(result.details);
    assert.deepEqual(
      details.matches.map((match) => match.strategy),
      ["exact", "exact"],
    );
    assert.equal(await readFile(path, "utf8"), "done\r\ntwo\r\n");
  });
});

nodeTest("replace-all skips reindentation for discarded overlapping windows", () => {
  const result = applyTargetedEdits(
    "    “old”\n    “old”\n\t“old”\n\t“old”\n",
    [{ oldText: '"old"\n"old"\n', newText: "new\n", all: true }],
    "overlap.txt",
  );
  assert.equal(result.text, "    new\n\tnew\n");
  const match = result.matches[0];
  assert.ok(match);
  assert.deepEqual(match.lines, [1, 3]);
  assert.equal(match.strategy, "indent-normalized");
});

nodeTest("edits to an unterminated last line add lines with that file's line ending", async () => {
  await inTemporaryDirectory(async (directory) => {
    const cases = [
      { path: "exact-crlf.txt", ending: "\r\n", oldText: "second", strategy: "exact" },
      { path: "exact-lf.txt", ending: "\n", oldText: "second", strategy: "exact" },
      { path: "corrected-crlf.txt", ending: "\r\n", oldText: "second ", strategy: "normalized" },
      { path: "corrected-lf.txt", ending: "\n", oldText: "second ", strategy: "normalized" },
      {
        path: "indented-crlf.txt",
        ending: "\r\n",
        oldText: "  second",
        newText: "  second\n  third",
        strategy: "indent-normalized",
      },
    ] as const;
    await Promise.all(
      cases.map((item) => writeFile(join(directory, item.path), `first${item.ending}second`)),
    );
    const result = await replaceTextInFiles(
      {
        files: cases.map((item) => ({
          path: item.path,
          edits: [
            {
              oldText: item.oldText,
              newText: "newText" in item ? item.newText : "second\nthird",
            },
          ],
        })),
      },
      directory,
    );
    assert.equal(result.details.error, undefined, result.summary);
    assert.deepEqual(
      result.details.modifiedFiles,
      await Promise.all(cases.map((item) => realpath(join(directory, item.path)))),
    );
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      cases.map(() => "applied"),
    );
    assert.deepEqual(
      result.details.files.map((file) => file.matches.map((match) => match.strategy)),
      cases.map((item) => [item.strategy]),
    );
    assert.deepEqual(
      await Promise.all(cases.map((item) => readFile(join(directory, item.path), "utf8"))),
      cases.map((item) => `first${item.ending}second${item.ending}third`),
    );
  });
});

nodeTest(
  "replace-all uses local endings and the fallback on an unterminated last line",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "mixed.txt");
      await writeFile(path, "old\r\nold\r\nold\nold");
      const result = await replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: "old", newText: "new\nline", all: true }] }] },
        directory,
      );
      assert.equal(result.details.error, undefined, result.summary);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(path)]);
      assert.equal(result.details.files[0]?.status, "applied");
      assert.equal(result.details.files[0].matches[0]?.replacements, 4);
      assert.equal(
        await readFile(path, "utf8"),
        "new\r\nline\r\nnew\r\nline\r\nnew\nline\nnew\r\nline",
      );
    });
  },
);

nodeTest("targeted edits match internal U+FEFF anchors exactly", () => {
  assert.equal(
    applyTargetedEdits(
      "p|\uFEFFtoken|s",
      [{ oldText: "\uFEFFtoken", newText: "changed" }],
      "internal-feff.txt",
    ).text,
    "p|changed|s",
  );
  assert.equal(
    applyTargetedEdits(
      "p|\uFEFFtoken|s",
      [{ oldText: "\uFEFFtoken", newText: "X", insert: "before" }],
      "internal-feff.txt",
    ).text,
    "p|X\uFEFFtoken|s",
  );
});

nodeTest("insert before/after anchors without replacing them", () => {
  const after = applyTargetedEdits(
    'import fs from "node:fs";\n',
    [
      {
        oldText: 'import fs from "node:fs";',
        newText: '\nimport path from "node:path";',
        insert: "after",
      },
    ],
    "a.ts",
  );
  assert.equal(after.text, 'import fs from "node:fs";\nimport path from "node:path";\n');

  const before = applyTargetedEdits(
    "export function main() {}\n",
    [{ oldText: "export function main()", newText: "// entry\n", insert: "before" }],
    "a.ts",
  );
  assert.equal(before.text, "// entry\nexport function main() {}\n");
});

nodeTest("insert all applies at every match and empty insert text fails", () => {
  const result = applyTargetedEdits(
    "item\nitem\n",
    [{ oldText: "item", newText: "!", insert: "after", all: true }],
    "list.txt",
  );
  assert.equal(result.text, "item!\nitem!\n");

  assert.throws(
    () =>
      applyTargetedEdits("item\n", [{ oldText: "item", newText: "", insert: "after" }], "list.txt"),
    /newText must not be empty when insert is set/,
  );
});

nodeTest(
  "indent-normalized matching works on 250 KB files with multi-line blocks without skipping",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "medium.ts");
      const rows = Array.from({ length: 25 }, (_, index) => `const line_${index} = ${index};`);
      const actual = rows.map((row) => `    ${row}`).join("\n");
      const padding = ("// filler ".padEnd(100, "x") + "\n").repeat(2_500);
      await writeFile(path, `${padding}${actual}\n`);
      const result = await replaceTextInFiles(
        {
          files: [
            { path, edits: [{ oldText: rows.join("\n"), newText: "const replaced = true;" }] },
          ],
        },
        directory,
      );
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(result.details.files[0]?.matches[0]?.strategy, "indent-normalized");
      assert.equal(await readFile(path, "utf8"), `${padding}    const replaced = true;\n`);
    });
  },
);

nodeTest("explicitly mixed replacement line endings stay byte-faithful on exact matches", () => {
  const mixed = "a\nb\r\n";
  const result = applyTargetedEdits(
    "first\r\nold\r\nlast\r\n",
    [{ oldText: "old", newText: mixed }],
    "mixed.txt",
  );
  assert.equal(result.text, `first\r\n${mixed}\r\nlast\r\n`);
  const uniform = applyTargetedEdits(
    "old\r\n",
    [{ oldText: "old", newText: "a\nb\n" }],
    "windows.txt",
  );
  assert.equal(uniform.text, "a\r\nb\r\n\r\n");
});

for (const [strategy, oldText] of [
  ["exact", "first\r\nsecond\n"],
  ["normalized", "first\nsecond \t\n"],
] as const) {
  nodeTest(`${strategy} insert-after uses the final anchor line's ending`, () => {
    const result = applyTargetedEdits(
      "first\r\nsecond\nkeep\r\n",
      [{ oldText, newText: "added\nlines\n", insert: "after" }],
      "mixed.txt",
    );
    assert.equal(result.matches[0]?.strategy, strategy);
    assert.equal(result.text, "first\r\nsecond\nadded\nlines\nkeep\r\n");
  });
}

nodeTest("matching normalizers and blank-line checks preserve U+FEFF content", () => {
  const preserved = errorMessageOf(() =>
    applyTargetedEdits(
      "“value”  \uFEFF\n",
      [{ oldText: '"value"', newText: "changed" }],
      "file.txt",
    ),
  );
  assert.match(preserved, /Could not find edits\[0\]\.oldText/);
  const lineOnly = errorMessageOf(() =>
    applyTargetedEdits("\uFEFF\n", [{ oldText: "\t", newText: "x" }], "file.txt"),
  );
  assert.match(lineOnly, /Could not find edits\[0\]\.oldText/);
  assert.equal(
    applyTargetedEdits("“ready”  \n", [{ oldText: '"ready"', newText: '"done"' }], "file.txt").text,
    '"done"\n',
  );
});

nodeTest("insert after never skips a match with identical adjacent text", () => {
  for (const [original, oldText, newText, all, expected] of [
    ["test\n", "tes", "t", false, "testt\n"],
    ["x!\ny\nx\n", "x", "!", true, "x!!\ny\nx!\n"],
    [
      "x<!--done-->\ny\nx\n",
      "x",
      "<!--done-->",
      true,
      "x<!--done--><!--done-->\ny\nx<!--done-->\n",
    ],
  ] as const) {
    assert.equal(
      applyTargetedEdits(original, [{ oldText, newText, insert: "after", all }], "file.txt").text,
      expected,
    );
  }
});

nodeTest("exact overlapping matches are ambiguous without all", () => {
  assert.throws(
    () => applyTargetedEdits("banana\n", [{ oldText: "ana", newText: "X" }], "overlap.txt"),
    /matched 2 locations/,
  );
});

nodeTest("all: true selects overlapping matches left to right, like replaceAll", () => {
  // Skipped windows must not count toward the expansion budget: 101 overlapping
  // windows would exceed it, but the 2 selected windows stay well within it.
  const large = "y".repeat(100_000);
  for (const [original, edit, text, replacements] of [
    ["banana\n", { oldText: "ana", newText: "X" }, "bXna\n", 1],
    ["a\n\n\n\nb\n", { oldText: "\n\n\n", newText: "\n\n" }, "a\n\n\nb\n", 1],
    ["def f():\n    return 1\n", { oldText: "  ", newText: "\t" }, "def f():\n\t\treturn 1\n", 2],
    ["a   \na   \na   \na   \n", { oldText: "a\na", newText: "b" }, "b\nb\n", 2],
    ["a \na \na \n", { oldText: "a\na", newText: "!", insert: "after" }, "a \na !\na \n", 1],
    [
      "x   \n".repeat(200),
      { oldText: Array.from({ length: 100 }, () => "x").join("\n"), newText: large },
      `${large}\n${large}\n`,
      2,
    ],
  ] as const) {
    const result = applyTargetedEdits(original, [{ ...edit, all: true }], "overlap.txt");
    assert.equal(result.text, text);
    assert.equal(result.matches[0]?.replacements, replacements);
  }
});

nodeTest("exact match wins in mixed-line-ending files", () => {
  const result = applyTargetedEdits(
    "A\nB\n---\r\nA\r\nB\r\n",
    [{ oldText: "A\nB\n", newText: "X\n" }],
    "mixed.txt",
  );
  assert.equal(result.text, "X\n---\r\nA\r\nB\r\n");
  assert.equal(result.matches[0]?.strategy, "exact");
});
