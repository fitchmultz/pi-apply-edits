import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { linesOf, parseUnifiedDiff, sliceParsedDiff } from "../roam/diff-parser.ts";

nodeTest(
  "parseUnifiedDiff strips outer headers, preserves in-hunk ---/+++ lines, numbers both sides, and slices cleanly",
  () => {
    const rawDiff = [
      "--- a/notes.md",
      "+++ b/notes.md",
      "@@ -10,4 +20,5 @@",
      " intro",
      "--- old horizontal rule",
      "+++ new plus header",
      "+after",
      " tail",
      "\\ No newline at end of file",
      "@@ -40,2 +50,2 @@",
      "-old fifty",
      "+new fifty",
      " keep fifty-one",
    ].join("\n");

    const rawLines = linesOf(`${rawDiff}\n`);
    assert.equal(rawLines.length, 13);
    assert.deepEqual(linesOf(""), []);
    assert.deepEqual(linesOf("single"), ["single"]);

    const parsed = parseUnifiedDiff(rawLines);
    assert.deepEqual(parsed.lines, [
      {
        kind: "hunk",
        sign: "",
        code: "@@ -10,4 +20,5 @@",
        line: undefined,
        oldLine: undefined,
        oldIndex: undefined,
        newIndex: undefined,
        plain: true,
      },
      {
        kind: "same",
        sign: " ",
        code: "intro",
        line: 20,
        oldLine: 10,
        oldIndex: 0,
        newIndex: 0,
        plain: false,
      },
      {
        kind: "remove",
        sign: "-",
        code: "-- old horizontal rule",
        line: undefined,
        oldLine: 11,
        oldIndex: 1,
        newIndex: undefined,
        plain: false,
      },
      {
        kind: "add",
        sign: "+",
        code: "++ new plus header",
        line: 21,
        oldLine: undefined,
        oldIndex: undefined,
        newIndex: 1,
        plain: false,
      },
      {
        kind: "add",
        sign: "+",
        code: "after",
        line: 22,
        oldLine: undefined,
        oldIndex: undefined,
        newIndex: 2,
        plain: false,
      },
      {
        kind: "same",
        sign: " ",
        code: "tail",
        line: 23,
        oldLine: 12,
        oldIndex: 2,
        newIndex: 3,
        plain: false,
      },
      {
        kind: "same",
        sign: "",
        code: "\\ No newline at end of file",
        line: undefined,
        oldLine: undefined,
        oldIndex: undefined,
        newIndex: undefined,
        plain: true,
      },
      {
        kind: "hunk",
        sign: "",
        code: "@@ -40,2 +50,2 @@",
        line: undefined,
        oldLine: undefined,
        oldIndex: undefined,
        newIndex: undefined,
        plain: true,
      },
      {
        kind: "remove",
        sign: "-",
        code: "old fifty",
        line: undefined,
        oldLine: 40,
        oldIndex: 3,
        newIndex: undefined,
        plain: false,
      },
      {
        kind: "add",
        sign: "+",
        code: "new fifty",
        line: 50,
        oldLine: undefined,
        oldIndex: undefined,
        newIndex: 4,
        plain: false,
      },
      {
        kind: "same",
        sign: " ",
        code: "keep fifty-one",
        line: 51,
        oldLine: 41,
        oldIndex: 4,
        newIndex: 5,
        plain: false,
      },
    ]);
    assert.equal(parsed.oldText, "intro\n-- old horizontal rule\ntail\nold fifty\nkeep fifty-one");
    assert.equal(
      parsed.newText,
      "intro\n++ new plus header\nafter\ntail\nnew fifty\nkeep fifty-one",
    );

    const sliced = sliceParsedDiff(parsed, 4);
    assert.equal(sliced.lines.length, 4);
    assert.equal(sliced.oldText, "intro\n-- old horizontal rule");
    assert.equal(sliced.newText, "intro\n++ new plus header");
    const slicedRemove = sliced.lines[2];
    const slicedAdd = sliced.lines[3];
    assert.ok(slicedRemove && slicedAdd);
    assert.equal(slicedRemove.oldIndex, 1);
    assert.equal(slicedRemove.oldLine, 11);
    assert.equal(slicedRemove.line, undefined);
    assert.equal(slicedAdd.newIndex, 1);
    assert.equal(slicedAdd.line, 21);
  },
);

nodeTest(
  "parseUnifiedDiff skips multi-file and git extended headers, preserves headerless body lines, and treats in-hunk blanks as context",
  () => {
    const multiFileGitDiff = [
      "diff --git a/first.md b/first.md",
      "index 1111111..2222222 100644",
      "--- a/first.md",
      "+++ b/first.md",
      "@@ -1,2 +1,2 @@",
      "--- rule one",
      "+++ rule two",
      " keep",
      "diff --git a/second.md b/second-renamed.md",
      "old mode 100644",
      "new mode 100755",
      "similarity index 95%",
      "rename from second.md",
      "rename to second-renamed.md",
      "index 3333333..4444444",
      "--- a/second.md",
      "+++ b/second-renamed.md",
      "@@ -5 +5 @@",
      "--- inner remove",
      "+++ inner add",
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "index 0000000..5555555",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,1 @@",
      "+created",
      "diff --git a/deleted.txt b/deleted.txt",
      "deleted file mode 100644",
      "index 6666666..0000000",
      "--- a/deleted.txt",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-gone",
      "diff --git a/copied.txt b/copied-dest.txt",
      "dissimilarity index 80%",
      "copy from copied.txt",
      "copy to copied-dest.txt",
      "index 7777777..8888888",
      "--- a/copied.txt",
      "+++ b/copied-dest.txt",
      "@@ -1,1 +1,1 @@",
      "-src",
      "+dst",
    ];
    assert.deepEqual(
      parseUnifiedDiff(multiFileGitDiff).lines.map(({ kind, sign, code, oldLine, line }) => [
        kind,
        sign,
        code,
        oldLine,
        line,
      ]),
      [
        ["hunk", "", "@@ -1,2 +1,2 @@", undefined, undefined],
        ["remove", "-", "-- rule one", 1, undefined],
        ["add", "+", "++ rule two", undefined, 1],
        ["same", " ", "keep", 2, 2],
        ["hunk", "", "@@ -5 +5 @@", undefined, undefined],
        ["remove", "-", "-- inner remove", 5, undefined],
        ["add", "+", "++ inner add", undefined, 5],
        ["hunk", "", "@@ -0,0 +1,1 @@", undefined, undefined],
        ["add", "+", "created", undefined, 1],
        ["hunk", "", "@@ -1,1 +0,0 @@", undefined, undefined],
        ["remove", "-", "gone", 1, undefined],
        ["hunk", "", "@@ -1,1 +1,1 @@", undefined, undefined],
        ["remove", "-", "src", 1, undefined],
        ["add", "+", "dst", undefined, 1],
      ],
    );

    const parsedMultiPlain = parseUnifiedDiff([
      "--- a/one.ts",
      "+++ b/one.ts",
      "@@ -1,1 +1,1 @@",
      "-a",
      "+b",
      "--- a/two.ts",
      "+++ b/two.ts",
      "@@ -1,1 +1,1 @@",
      "-c",
      "+d",
    ]);
    assert.deepEqual(
      parsedMultiPlain.lines.map(({ kind, code }) => [kind, code]),
      [
        ["hunk", "@@ -1,1 +1,1 @@"],
        ["remove", "a"],
        ["add", "b"],
        ["hunk", "@@ -1,1 +1,1 @@"],
        ["remove", "c"],
        ["add", "d"],
      ],
    );

    const parsedHeaderless = parseUnifiedDiff([
      "--- a/doc.md",
      "+++ b/doc.md",
      " intro",
      "--- markdown divider",
      "+++ markdown heading",
    ]);
    assert.deepEqual(
      parsedHeaderless.lines.map(({ kind, sign, code }) => [kind, sign, code]),
      [
        ["same", " ", "intro"],
        ["remove", "-", "-- markdown divider"],
        ["add", "+", "++ markdown heading"],
      ],
    );

    const parsedBlank = parseUnifiedDiff([
      "",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -10,4 +10,4 @@",
      " const a = 1;",
      "",
      "-const b = 2;",
      "+const b = 3;",
      " const c = 4;",
      "",
    ]);
    assert.deepEqual(parsedBlank.lines[0], {
      kind: "same",
      sign: "",
      code: "",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.deepEqual(parsedBlank.lines[3], {
      kind: "same",
      sign: " ",
      code: "",
      line: 11,
      oldLine: 11,
      oldIndex: 1,
      newIndex: 1,
      plain: false,
    });
    assert.equal(parsedBlank.lines[4]?.oldLine, 12);
    assert.equal(parsedBlank.lines[5]?.line, 12);
    const tailContext = parsedBlank.lines[6];
    assert.ok(tailContext);
    assert.equal(tailContext.oldLine, 13);
    assert.equal(tailContext.line, 13);
    assert.deepEqual(parsedBlank.lines[7], parsedBlank.lines[0]);
    assert.equal(parsedBlank.oldText, "const a = 1;\n\nconst b = 2;\nconst c = 4;");
    assert.equal(parsedBlank.newText, "const a = 1;\n\nconst b = 3;\nconst c = 4;");
  },
);

nodeTest(
  "parseUnifiedDiff pairs metadata, handles bare CR context, unnumbered mode, and slice bounds",
  () => {
    assert.deepEqual(parseUnifiedDiff(["+++ heading", "--- rule"]).contents, [
      "++ heading",
      "-- rule",
    ]);
    assert.deepEqual(parseUnifiedDiff(["--- rule", "+heading"]).contents, ["-- rule", "heading"]);

    const underline = "=".repeat(67);
    assert.deepEqual(
      parseUnifiedDiff([
        underline,
        "Index: x.ts",
        `${underline}\r`,
        "--- x.ts",
        "+++ x.ts",
        "@@ -1 +1 @@",
        "-a",
        "+b",
      ]).contents,
      [underline, "@@ -1 +1 @@", "a", "b"],
    );
    const body = ["Index: literal content", underline];
    assert.deepEqual(parseUnifiedDiff(["+start", ...body]).contents, ["start", ...body]);
    assert.deepEqual(parseUnifiedDiff(["@@", ...body]).contents, ["@@", ...body]);
    assert.deepEqual(parseUnifiedDiff(["Index: unpaired", "+start"]).contents, [
      "Index: unpaired",
      "start",
    ]);

    const parsedCr = parseUnifiedDiff([
      "@@ -10,2 +20,2 @@\r",
      "\r",
      "-before\r",
      "+after\r",
      "--- a/next.ts\r",
      "+++ b/next.ts\r",
    ]);
    assert.deepEqual(
      parsedCr.lines.map(({ kind, code, oldLine, line }) => [kind, code, oldLine, line]),
      [
        ["hunk", "@@ -10,2 +20,2 @@\r", undefined, undefined],
        ["same", "\r", 10, 20],
        ["remove", "before\r", 11, undefined],
        ["add", "after\r", undefined, 21],
      ],
    );
    assert.equal(parsedCr.oldText, "\r\nbefore\r");
    assert.equal(parsedCr.newText, "\r\nafter\r");

    const raw = ["@@ -10,4 +20,5 @@ anchor", "-before", "+after"];
    const numbered = parseUnifiedDiff(raw);
    const unnumbered = parseUnifiedDiff(raw, { numbered: false });
    assert.equal(numbered.lines[1]?.oldLine, 10);
    assert.equal(numbered.lines[2]?.line, 20);
    assert.deepEqual(unnumbered.contents, numbered.contents);
    assert.equal(unnumbered.lines[1]?.oldLine, undefined);
    assert.equal(unnumbered.lines[2]?.line, undefined);
    assert.deepEqual(sliceParsedDiff(numbered, -1), parseUnifiedDiff([]));
    assert.deepEqual(sliceParsedDiff(numbered, 0), parseUnifiedDiff([]));
    assert.equal(sliceParsedDiff(numbered, raw.length), numbered);
    assert.equal(sliceParsedDiff(numbered, raw.length + 1), numbered);
  },
);
