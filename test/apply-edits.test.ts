import assert from "node:assert/strict";
import { readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  applyTargetedEdits,
  replaceTextInFiles,
  type EditingExecution,
  type TargetedEdit,
} from "../src/apply-edits.ts";
import { FUZZY_CONTENT_CHARS, MAX_REPLACEMENTS } from "../src/editing/contracts.ts";
import { CorrectionLines } from "../src/editing/correction-lines.ts";
import { prepareIndentLine, reindentReplacement } from "../src/editing/indentation.ts";
import { toReplacement } from "../src/editing/matching.ts";
import { normalizeForSimilarity } from "../src/editing/similarity.ts";
import { applyReplacements } from "../src/editing/replacements.ts";
import { findOccurrences, foldName, isBlankLine, utf8ByteLength } from "../src/editing/text.ts";
import { execFile, singleDetails, assertFailure, inTemporaryDirectory } from "./editing-support.ts";

function errorMessageOf(run: () => unknown): string {
  let message = "";
  assert.throws(run, (error: unknown) => {
    assert(error instanceof Error);
    message = error.message;
    return true;
  });
  return message;
}

nodeTest("APFS name folding orders combining marks before expanding Greek iota", () => {
  assert.equal(foldName("ᾳ\u030A.md"), foldName("α\u030Aι.md"));
  assert.equal(foldName("A\u030A.MD"), "å.md");
  assert.equal(foldName("StraẞE"), foldName("straße"));
  assert.notEqual(foldName("ı.md"), foldName("I.md"));
});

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

nodeTest("UTF-8 byte counting reuses a scratch buffer without splitting surrogate pairs", (t) => {
  const boundary = "a".repeat(16 * 1024 - 1);
  const inputs = [
    "",
    `${boundary}😀é漢`,
    `${boundary}\uD800${boundary}\uDFFFz\uD800`,
    "é漢😀\uDFFF\uD800Z".repeat(10_000),
  ];
  const encoder = new TextEncoder();
  const expected = inputs.map((value) => encoder.encode(value).byteLength);
  const encodeInto = t.mock.method(TextEncoder.prototype, "encodeInto");
  const lengths = inputs.map(utf8ByteLength);
  const calls = encodeInto.mock.calls;
  encodeInto.mock.restore();

  assert.deepEqual(lengths, expected);
  assert.ok(calls.length > inputs.length);
  const scratch = calls[0]?.arguments[1];
  assert.ok(
    calls.every(
      ({ arguments: [chunk, dest] }) => chunk.length <= boundary.length + 1 && scratch === dest,
    ),
  );
});

nodeTest("occurrence scanning agrees with native search for overlaps and limits", () => {
  const fragment = "😀ab";
  const needle = fragment.repeat(90);
  const fixtures = [
    ["", "a"],
    ["aaaaaa", "aaa"],
    ["x😀😀😀", "😀😀"],
    [`${fragment.repeat(96)}😀ax${fragment.repeat(100)}`, needle],
  ] as const;
  const limits = [0, 1, 2, 3, 7, Number.POSITIVE_INFINITY];
  const results = fixtures.map(([content, search]) => {
    const expected: number[] = [];
    for (
      let index = content.indexOf(search);
      index >= 0;
      index = content.indexOf(search, index + 1)
    ) {
      expected.push(index);
    }
    return {
      actual: limits.map((limit) => findOccurrences(content, search, limit)),
      expected: limits.map((limit) => expected.slice(0, limit)),
    };
  });
  assert.deepEqual(
    results.map(({ actual }) => actual),
    results.map(({ expected }) => expected),
  );
  assert.deepEqual(findOccurrences("not empty", ""), []);
});

nodeTest("long dense overlaps do not repeatedly rescan the whole needle", (t) => {
  const content = "a".repeat(1_000_000);
  const needle = "a".repeat(500_000);
  const nativeSearch = t.mock.method(String.prototype, "indexOf");
  const offsets = findOccurrences(content, needle);
  const searches = nativeSearch.mock.callCount();
  nativeSearch.mock.restore();

  assert.equal(offsets.length, 500_001);
  assert.ok(offsets.every((offset, index) => offset === index));
  assert.ok(searches <= 2, `Repeated the long native search ${searches} times`);
});

nodeTest("similarity collapses Unicode next-line whitespace and preserves literal U+FEFF", () => {
  assert.equal(normalizeForSimilarity("\u0085one\u0085\t two\u0085"), "one two");
  assert.equal(
    normalizeForSimilarity(" \uFEFFone\u0085\uFEFFtwo\uFEFF\t"),
    "\uFEFFone \uFEFFtwo\uFEFF",
  );
  assert.equal(normalizeForSimilarity(" already\t  plain "), "already plain");
  assert.equal(normalizeForSimilarity("already plain"), "already plain");
});

nodeTest("cached line preparation preserves normalization and literal indentation widths", () => {
  const bodies = ["", " \t ", "\u00a0\t", "\t “quoted” \t", " \t \u00a0body\t ", "\uFEFF\t "];
  const expected = [
    { normalized: "", indent: { body: "", width: -1 } },
    { normalized: "", indent: { body: "", width: -1 } },
    { normalized: "", indent: { body: "", width: -1 } },
    { normalized: '\t "quoted"', indent: { body: '"quoted"', width: 5 } },
    { normalized: " \t  body", indent: { body: " body", width: 5 } },
    { normalized: "\uFEFF", indent: { body: "\uFEFF", width: 0 } },
  ];
  const lines = new CorrectionLines(`${bodies.join("\n")}\n`);
  assert.deepEqual(
    bodies.map((_, index) => lines.at(index)),
    expected,
  );
  assert.deepEqual(
    bodies.map(prepareIndentLine),
    expected.map(({ indent }) => indent),
  );
});

nodeTest("corrected probe keys preserve leading literals through scans and updates", () => {
  const lines = new CorrectionLines("\uFEFFtoken\n token\n\vtoken\n\ftoken\n");
  const candidates = (key: string) => lines.candidates({ literal: "token", key, offset: 0 }, 0, 3);
  assert.deepEqual(candidates("token"), [1]);
  assert.deepEqual(candidates("\uFEFFtoken"), [0]);
  assert.deepEqual(candidates("\vtoken"), [2]);
  assert.deepEqual(candidates("\ftoken"), [3]);
  const updated = lines.update(" token\n token\n\vtoken\n\ftoken\n", [
    toReplacement({ start: 0, end: 1, text: " ", line: 1 }),
  ]);
  assert.equal(updated, lines);
  assert.deepEqual(candidates("\uFEFFtoken"), []);
  assert.deepEqual(candidates("token"), [0, 1]);

  const corrected = applyTargetedEdits(
    "keep\n\uFEFF“quoted”\nkeep\n",
    [{ oldText: '\uFEFF"quoted"', newText: "updated" }],
    "internal-feff.txt",
  );
  assert.equal(corrected.matches[0]?.strategy, "normalized");
  assert.equal(corrected.text, "keep\nupdated\nkeep\n");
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

nodeTest(
  "ordered count, overlap, no-change and reindent errors identify the in-memory state",
  () => {
    for (const [body, edit, reason] of [
      ["x".repeat(MAX_REPLACEMENTS + 1), { oldText: "x", newText: "y" }, /matched more than/],
      [
        "\r\nvalue\r\nvalue\r\n",
        { oldText: "\nvalue\r", newText: "\nX\n", all: true },
        /has overlapping matches/,
      ],
      [
        "“value”\n",
        { oldText: '"value"', newText: "“value”" },
        /already produces the requested text/,
      ],
      [
        "\t@echo before\n",
        { oldText: "      @echo before", newText: "\t@echo after" },
        /Cannot preserve tab indentation/,
      ],
    ] satisfies readonly (readonly [string, TargetedEdit, RegExp])[]) {
      const original = `seed\n${body}`;
      const expectedNote =
        " This issue was found after preceding edits in memory. Keep preceding edits when retrying the complete ordered request.";
      assert.throws(
        () => applyTargetedEdits(original, [edit], "file"),
        (single: unknown) => {
          assert(single instanceof Error);
          assert.match(single.message, reason);
          assert.doesNotMatch(single.message, /preceding edits/);
          assert.throws(
            () =>
              applyTargetedEdits(original, [{ oldText: "seed", newText: "ready" }, edit], "file"),
            {
              message: single.message
                .replace("edits[0]", "edits[1]")
                .replace(" No changes were written.", `${expectedNote} No changes were written.`),
            },
          );
          return true;
        },
      );
    }
  },
);

nodeTest(
  "replacement assembly orders inserts before replacements at their start and rejects invalid spans",
  () => {
    const span = (start: number, end: number, text: string) =>
      toReplacement({ start, end, text, line: 1 });
    const replace = span(1, 3, "R");
    assert.equal(
      applyReplacements("abcd", [replace, span(1, 1, "I"), span(3, 3, "J")], 100),
      "aIRJd",
    );
    for (const invalid of [span(-1, 0, ""), span(2, 1, ""), span(4, 5, ""), span(2, 4, "")]) {
      assert.throws(
        () => applyReplacements("abcd", [replace, invalid], 100),
        /Invalid replacement range/,
      );
    }
  },
);

nodeTest("tab evidence survives a conflicting depth without allowing edits at that depth", () => {
  const candidates = ["\tfirst", "    second"];
  assert.equal(
    reindentReplacement("        deeper", ["first", "second"], candidates),
    "\t\t\tdeeper",
  );
  assert.throws(
    () => reindentReplacement("same depth", ["first", "second"], candidates),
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

nodeTest("correction probes favor literal tokens over separator-heavy lines", (t) => {
  const at = t.mock.method(CorrectionLines.prototype, "at");
  const dash = "- ".repeat(44) + "-";
  const header = "begin\n".repeat(100);
  const body = `begin\n${dash}\nlong_unique_token\nend`;
  const result = applyTargetedEdits(
    header + body + "  \n",
    [{ oldText: `${body}\n`, newText: "fixed\n" }],
    "file",
  );
  const calls = at.mock.callCount();
  at.mock.restore();
  assert.equal(result.text, header + "fixed\n");
  assert(calls < 25, `literal probe prepared ${calls} rows`);
});

nodeTest(
  "newline-free exact and corrected replacements never populate an ending conversion cache",
  (t) => {
    const sets = t.mock.method(Map.prototype, "set");
    const exact = applyTargetedEdits(
      "target\r\nend",
      [{ oldText: "target", newText: "done" }],
      "file",
    );
    const corrected = applyTargetedEdits(
      "‘target’  \rend",
      [{ oldText: "'target'", newText: "done" }],
      "file",
    );
    const endings = sets.mock.calls.filter(
      ({ arguments: [key] }) => key === "\r\n" || key === "\r" || key === "\n",
    );
    sets.mock.restore();
    assert.equal(exact.text, "done\r\nend");
    assert.equal(corrected.text, "done\rend");
    assert.equal(endings.length, 0);
  },
);

nodeTest(
  "a fully prepared correction index skips new literal scans and updates an inline row",
  (t) => {
    const content = "Alpha\nBeta\nGamma\n";
    const lines = new CorrectionLines(content);
    for (let index = 0; index < lines.length; index++) {
      lines.at(index);
    }
    const at = t.mock.method(CorrectionLines.prototype, "at");
    const before = lines.candidates({ literal: "Beta", key: "Beta", offset: 0 }, 0, 2);
    const updated = lines.update("Alpha\nNew Beta\nGamma\n", [
      toReplacement({ start: 6, end: 6, text: "New ", line: 2 }),
    ]);
    const after = updated?.candidates({ literal: "New", key: "New Beta", offset: 0 }, 0, 2);
    const scans = at.mock.callCount();
    at.mock.restore();
    assert.deepEqual(before, [1]);
    assert.deepEqual(after, [1]);
    assert.equal(scans, 1);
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

nodeTest("large replace-all runs linearly and bounds structured line details", () => {
  const result = applyTargetedEdits(
    "x\n".repeat(10_000),
    [{ oldText: "x", newText: "y", all: true }],
    "file.txt",
  );

  assert.equal(result.text, "y\n".repeat(10_000));
  assert.equal(result.matches[0]?.replacements, 10_000);
  assert.equal(result.matches[0].lines.length, 32);
  assert.equal(result.matches[0].linesTruncated, true);
});

nodeTest("replacement count is capped before unbounded match arrays can grow", () => {
  assert.throws(
    () =>
      applyTargetedEdits(
        "x".repeat(10_001),
        [{ oldText: "x", newText: "y", all: true }],
        "large.txt",
      ),
    /more than 10,000 locations/,
  );
});

nodeTest("exact replacement growth uses the actual local line endings", () => {
  const newText = "a\n".repeat(3_000_000);
  const result = applyTargetedEdits("old\n", [{ oldText: "old", newText }], "large.txt");
  assert.equal(result.text, `${newText}\n`);
  assert.throws(
    () => applyTargetedEdits("old\r\n", [{ oldText: "old", newText }], "large.txt"),
    /expand the result/,
  );
});

nodeTest("replace-all growth sums replacements with different local line endings", () => {
  const padding = "x".repeat(8 * 1024 * 1024);
  const result = applyTargetedEdits(
    "START\nold\r\nold\n",
    [
      { oldText: "START", newText: padding, insert: "after" },
      // At the growth limit, the CRLF match adds one character and the LF match removes one.
      { oldText: "old", newText: "\n\n", all: true },
    ],
    "large.txt",
  );
  assert.equal(result.text, `START${padding}\n\r\n\r\n\r\n\n\n\n`);
});

nodeTest("corrected replace-all allows later matches to shrink the final result", () => {
  const result = applyTargetedEdits(
    `${"old\r\n".repeat(42)}old${" ".repeat(150_000)}\n`,
    [{ oldText: "old\t", newText: "\n".repeat(100_000), all: true }],
    "large.txt",
  );
  assert.equal(result.matches[0]?.strategy, "normalized");
  assert.equal(result.text, `${"\r\n".repeat(42 * 100_001)}${"\n".repeat(100_001)}`);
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

const longDiagnosticBlock = Array.from(
  { length: 15 },
  (_, index) => `const label_${index} = "${"abcdefgh".repeat(19)}";`,
).join("\n");
function boilerplateRecovery(body: readonly string[], decoys: number, label: string) {
  const head = [
    "fn start {",
    "  shared boilerplate A",
    "  shared boilerplate B",
    "  shared boilerplate C",
  ];
  const tail = ["  shared boilerplate D", "  shared boilerplate E", "  shared boilerplate F", "}"];
  const block = (lines: readonly string[]) => [...head, ...lines, ...tail].join("\n");
  const oldText = block(body);
  const actual = oldText.replace("blue", "cyan");
  const decoy = block(body.map(() => "  empty"));
  const blockLines = head.length + body.length + tail.length;
  return {
    name: `${label} recovery distinguishes blocks with identical boilerplate`,
    original: `${`${decoy}\n`.repeat(decoys)}${actual}`,
    edits: [{ oldText, newText: "updated" }],
    expected: [
      new RegExp(`${label} is lines ${decoys * blockLines + 1}-${(decoys + 1) * blockLines}`),
      /configure cyan channel/,
      /Use the actual block above as oldText/,
    ],
    forbidden: [],
  };
}

const diagnosticChannels = [
  "  configure blue channel",
  "  configure green channel",
  "  configure red channel",
  "  configure alpha channel",
];
for (const fixture of [
  {
    name: "complete nearby block and possible idempotence",
    original: "alpha\nconst answer = 42;\nomega\n",
    edits: [{ oldText: "const answer = 41;", newText: "const answer = 42;" }],
    expected: [
      /replacement text already appears at line 2/i,
      /Closest block is lines 2-2/,
      /Use the actual block above as oldText/,
    ],
    forbidden: [/truncated/i, /in-memory/i],
  },
  {
    name: "similar neighboring lines do not change the closest block or its score",
    original: "const first = 1;\nconst answer = 42;\nconst answers = [answer, answer];\n",
    edits: [{ oldText: "const answer = 41;", newText: "const answer = 43;" }],
    expected: [/Closest block is lines 2-2 \(88% similar\):\nconst answer = 42;\n/],
    forbidden: [],
  },
  {
    name: "reordered lines do not appear to be a perfect match",
    original: "begin\nalpha\nbegin\nbeta\nbegin\n",
    edits: [{ oldText: "begin\nbeta\nbegin\nalpha\nbegin", newText: "new" }],
    expected: [/Closest block is lines 1-5 \(99% similar\)/],
    forbidden: [/100% similar/],
  },
  {
    name: "clipped nearby block is not a complete retry anchor",
    original: `${longDiagnosticBlock}\n`,
    edits: [{ oldText: longDiagnosticBlock.replace("label_14", "label_X"), newText: "fixed" }],
    expected: [/Closest block is lines 1-15/, /excerpt truncated/i, /read.*lines 1-15/i],
    forbidden: [/Use the actual block above/],
  },
  boilerplateRecovery(diagnosticChannels, 17, "Closest block"),
  boilerplateRecovery(
    [...Array<string>(12).fill("  empty"), ...diagnosticChannels],
    800,
    "Similar sampled block",
  ),
  {
    name: "preceding edits are identified as unpublished intermediate state",
    original: "const value = 1;\nreturn value;\n",
    edits: [
      { oldText: "const value = 1;", newText: "const value = 2;" },
      {
        oldText: "const value = 0;\nreturn value;",
        newText: "const value = 3;\nreturn value;",
      },
    ],
    expected: [
      /in-memory.*preceding edits/i,
      /not.*written.*disk/i,
      /keep.*preceding edits.*retry/i,
      /const value = 2;\nreturn value;/,
    ],
    forbidden: [],
  },
]) {
  nodeTest(`missing text recovery: ${fixture.name}`, async () => {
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
      assert.ok(Buffer.byteLength(message) < 2_000);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => [file.path, file.status]),
        [[path, "failed"]],
      );
      assert.equal(await readFile(path, "utf8"), fixture.original);
      assert.deepEqual(await readdir(directory), ["file.ts"]);
    });
  });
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
    name: "verifies endText only after the range start and keeps newText unchanged",
    original: "heading\r\ntarget\r\nrange start\r\ntarget\r\nheading\r\ntarget\r\n",
    initial: {
      oldText: "range start\r\n",
      endText: "target",
      newText: "changed",
    } satisfies TargetedEdit,
    guidance: /Use a retry string as endText without changing newText/,
    label: "Retry for line 6: ",
    anchor: "heading\r\ntarget",
    retry: (anchor: string): TargetedEdit => ({
      oldText: "range start\r\n",
      endText: anchor,
      newText: "changed",
    }),
    expected: "heading\r\ntarget\r\nchanged\r\n",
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

      const advice = error.split("\n").find((line) => line.startsWith(fixture.label));
      assert(advice !== undefined, error);
      const anchor: unknown = JSON.parse(advice.slice(fixture.label.length));
      assert.equal(anchor, fixture.anchor);
      assert(typeof anchor === "string");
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

nodeTest("an identical pair beside real edits is skipped and named in the receipt", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "a.txt");
    await writeFile(path, "one\ntwo\nthree\ntwo\n“kept”\n");
    const result = await replaceTextInFiles(
      {
        files: [
          {
            path: "a.txt",
            edits: [
              { oldText: "one", newText: "ONE" },
              // Matches two places: with nothing to replace there is nothing to choose.
              { oldText: "two", newText: "two" },
              { oldText: "three", newText: "THREE" },
              // Found only by typography correction, which must not rewrite the line.
              { oldText: '"kept"', newText: '"kept"', all: true },
            ],
          },
        ],
      },
      directory,
    );
    assert.equal(
      result.summary,
      "Updated 1 file (+2/-2): a.txt. Warning: edits[1], edits[3] in a.txt made no change: oldText and newText are identical.",
    );
    assert.deepEqual(
      result.details.files.map((item) => [item.status, item.editsRequested, item.editsApplied]),
      [["applied", 4, 2]],
    );
    const file = singleDetails(result.details);
    assert.deepEqual(
      file.matches.map((match) => [match.index, match.replacements, match.lines]),
      [
        [0, 1, [1]],
        [1, 0, [2, 4]],
        [2, 1, [3]],
        [3, 0, [5]],
      ],
    );
    assert.deepEqual(file.warnings, [
      "edits[1], edits[3] in a.txt made no change: oldText and newText are identical.",
    ]);
    assert.equal(await readFile(path, "utf8"), "ONE\ntwo\nTHREE\ntwo\n“kept”\n");
  });
});

for (const fixture of [
  {
    preview: false,
    summary:
      "Updated 1 file (+1/-1): a.txt. Warning: edits[0] in b.txt made no change: oldText and newText are identical.",
    outcomes: [
      ["edit", "applied", 1],
      ["no_change", "unchanged", 0],
    ],
    modified: ["a.txt"],
    content: "new\n",
  },
  {
    preview: true,
    summary:
      "Would update 1 file (+1/-1): a.txt. No files written. Warning: edits[0] in b.txt made no change: oldText and newText are identical.",
    outcomes: [
      ["edit", "unattempted", 0],
      ["no_change", "unchanged", 0],
    ],
    modified: [],
    content: "old\n",
  },
]) {
  nodeTest(
    `a file of identical pairs is unchanged beside a file that changes (preview: ${fixture.preview})`,
    async () => {
      await inTemporaryDirectory(async (directory) => {
        await writeFile(join(directory, "a.txt"), "old\n");
        await writeFile(join(directory, "b.txt"), "keep\n");
        const result = await replaceTextInFiles(
          {
            preview: fixture.preview,
            files: [
              { path: "a.txt", edits: [{ oldText: "old", newText: "new" }] },
              { path: "b.txt", edits: [{ oldText: "keep", newText: "keep" }] },
            ],
          },
          directory,
        );
        assert.equal(result.details.error, undefined);
        assert.equal(result.summary, fixture.summary);
        assert.deepEqual(
          result.details.files.map((file) => [file.operation, file.status, file.editsApplied]),
          fixture.outcomes,
        );
        const root = await realpath(directory);
        assert.deepEqual(
          result.details.modifiedFiles,
          fixture.modified.map((name) => join(root, name)),
        );
        assert.equal(await readFile(join(directory, "a.txt"), "utf8"), fixture.content);
        assert.equal(await readFile(join(directory, "b.txt"), "utf8"), "keep\n");
      });
    },
  );
}

// Calls that were refused before identical pairs could be skipped. `refusal` is the text they
// were refused with then, and `expected` adds what else is wrong.
const identicalPairRefusals = [
  {
    name: "the only edit",
    preview: false,
    files: [{ path: "a.txt", edits: [{ oldText: "old", newText: "old" }] }],
    refusal:
      /^files\[0\]: edits\[0\] would make no change because oldText and newText are identical/,
    expected:
      "files[0]: edits[0] would make no change because oldText and newText are identical, and no other edit in this call changes a file. No changes were written.",
  },
  {
    name: "every edit of every file, in preview",
    preview: true,
    files: [
      { path: "a.txt", edits: [{ oldText: "old", newText: "old", all: true }] },
      { path: "b.txt", edits: [{ oldText: "keep", newText: "keep" }] },
    ],
    refusal:
      /^files\[0\]: edits\[0\] would make no change because oldText and newText are identical/,
    expected:
      "files[0]: edits[0] would make no change because oldText and newText are identical, and no other edit in this call changes a file. No changes were written.",
  },
  {
    name: "text that is not in the file",
    preview: false,
    files: [{ path: "a.txt", edits: [{ oldText: "absent", newText: "absent" }] }],
    refusal:
      /^files\[0\]: edits\[0\] would make no change because oldText and newText are identical/,
    expected:
      "files[0]: edits[0] would make no change because oldText and newText are identical, and its oldText was not found in a.txt. No changes were written.",
  },
  {
    name: "text that an earlier edit of the call changed",
    preview: false,
    files: [
      {
        path: "a.txt",
        edits: [
          { oldText: "old", newText: "new" },
          { oldText: "old\n", newText: "old\n" },
        ],
      },
    ],
    refusal:
      /^files\[0\]: edits\[1\] would make no change because oldText and newText are identical/,
    expected:
      "files[0]: edits[1] would make no change because oldText and newText are identical, and its oldText was not found in a.txt after the preceding edits. No changes were written.",
  },
];
async function refusedIdenticalPairs(
  fixture: (typeof identicalPairRefusals)[number],
  directory: string,
): Promise<EditingExecution> {
  await writeFile(join(directory, "a.txt"), "old\n");
  await writeFile(join(directory, "b.txt"), "keep\n");
  const result = await replaceTextInFiles(
    { preview: fixture.preview, files: fixture.files },
    directory,
  );
  assert.deepEqual(result.details.modifiedFiles, []);
  assert.ok(result.details.files.every((file) => file.editsApplied === 0));
  assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "old\n");
  assert.equal(await readFile(join(directory, "b.txt"), "utf8"), "keep\n");
  return result;
}
for (const fixture of identicalPairRefusals) {
  nodeTest(`identical pairs stay refused: ${fixture.name}`, async () => {
    await inTemporaryDirectory(async (directory) => {
      const result = await refusedIdenticalPairs(fixture, directory);
      assert.match(result.details.error ?? "", fixture.refusal);
    });
  });
  nodeTest(`a refused identical pair says what else is wrong: ${fixture.name}`, async () => {
    await inTemporaryDirectory(async (directory) => {
      const result = await refusedIdenticalPairs(fixture, directory);
      assert.equal(result.details.error, fixture.expected);
    });
  });
}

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

nodeTest("identical pairs use presence-only matching without reindent or count failures", () => {
  const repeated = `${"x".repeat(10_001)}\nreal\n`;
  const repeatedResult = applyTargetedEdits(
    repeated,
    [
      { oldText: "x", newText: "x", all: true },
      { oldText: "real", newText: "done" },
    ],
    "large.txt",
  );
  assert.equal(repeatedResult.text, `${"x".repeat(10_001)}\ndone\n`);
  const repeatedMatch = repeatedResult.matches[0];
  assert(repeatedMatch !== undefined);
  assert.equal(repeatedMatch.strategy, "exact");
  assert.equal(repeatedMatch.replacements, 0);
  assert.equal(repeatedMatch.lines.length, 32);
  assert.equal(repeatedMatch.linesTruncated, true);

  const mixed = "  if (ready) {\n    a();\n\tb();\n  }\nreal\n";
  const identical = "if (ready) {\n  a();\n  b();\n}";
  const indentedResult = applyTargetedEdits(
    mixed,
    [
      { oldText: identical, newText: identical },
      { oldText: "real", newText: "done" },
    ],
    "tabs.ts",
  );
  assert.equal(indentedResult.text, "  if (ready) {\n    a();\n\tb();\n  }\ndone\n");
  const indentedMatch = indentedResult.matches[0];
  assert(indentedMatch !== undefined);
  assert.equal(indentedMatch.strategy, "indent-normalized");
  assert.equal(indentedMatch.replacements, 0);
  assert.deepEqual(indentedMatch.lines, [1]);
});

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
