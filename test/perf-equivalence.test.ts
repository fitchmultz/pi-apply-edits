import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { applyTargetedEdits, type TargetedEdit } from "../src/apply-edits.ts";
import {
  FUZZY_CONTENT_CHARS,
  FUZZY_PATTERN_BYTES,
  MAX_EDIT_EXPANSION_CHARS,
} from "../src/editing/contracts.ts";
import {
  convertLineEndings,
  countTextLines,
  detectLineEnding,
  foldName,
  isBlankLine,
  lineNumbersAt,
  normalizeTypography,
  truncateUtf8,
  utf8ByteLength,
} from "../src/editing/text.ts";
import { PatchMatcher, type MatchScope } from "../src/patch/matching.ts";
import type { PatchUpdate } from "../src/patch/source.ts";
import { applyPatchUpdate } from "../src/patch/update.ts";

nodeTest("physical line counts and sorted offsets agree across LF, CRLF and bare CR ties", () => {
  for (const [text, expected] of [
    ["", "\n"],
    ["x", "\n"],
    ["a\nb\n", "\n"],
    ["a\r\nb\nc\r", "\r\n"],
    ["\ra\n", "\n"],
    ["\n\r", "\n"],
    ["\r\r\n\n", "\r\n"],
    ["\r\r", "\r"],
    ["a\rb\r\nc\r", "\r"],
  ] as const) {
    const offsets = Array.from({ length: text.length + 1 }, (_, i) => i);
    const ends = Array.from(text.matchAll(/\r\n|\r|\n/g), (m) => m.index + m[0].length);
    assert.equal(detectLineEnding(text), expected);
    assert.equal(countTextLines(text), text === "" ? 0 : 1 + ends.length);
    assert.deepEqual(
      lineNumbersAt(text, offsets),
      offsets.map((i) => 1 + ends.filter((end) => end <= i).length),
    );
  }
});

nodeTest("text utilities preserve UTF-8, whitespace, typography, filename, and EOL outputs", () => {
  assert.deepEqual(truncateUtf8("短🙂", Number.POSITIVE_INFINITY), {
    text: "短🙂",
    truncated: false,
  });
  assert.deepEqual(truncateUtf8("abc", 9), { text: "abc", truncated: false });
  assert.equal(utf8ByteLength("🙂"), 4);
  assert.deepEqual(truncateUtf8("A🙂Z", 4), { text: "A", truncated: true });
  assert.deepEqual(truncateUtf8("A🙂Z", 5), { text: "A🙂", truncated: true });

  assert.equal(isBlankLine("\t \u00a0\u1680\u200a\u202f\u205f\u3000"), true);
  assert.equal(isBlankLine("\u00a0\uFEFF"), false);
  assert.equal(normalizeTypography(`ASCII punctuation: " ' - \t`), `ASCII punctuation: " ' - \t`);
  assert.equal(normalizeTypography("‘Ogham’\u1680—"), "'Ogham' -");
  assert.equal(foldName("ASCII.TS"), "ascii.ts");
  assert.equal(foldName("STRAẞE"), "strasse");

  assert.equal(convertLineEndings("one\ntwo\n", "\n"), "one\ntwo\n");
  assert.equal(convertLineEndings("single", "\r"), "single");
  assert.equal(convertLineEndings("one\r\ntwo\nthree\r", "\r\n"), "one\r\ntwo\r\nthree\r\n");
});

function runEdits(original: string, edits: TargetedEdit[]) {
  try {
    return applyTargetedEdits(original, edits, "file");
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return { error: error.message };
  }
}

function compareEdits(original: string, edits: TargetedEdit[]) {
  // An explicit all:false retains single-match semantics but uses the ordered path.
  const expected = runEdits(
    original,
    edits.map((edit) => ({ ...edit, all: false })),
  );
  const actual = runEdits(original, edits);
  assert.deepEqual(actual, expected);
  return actual;
}

nodeTest(
  "independent replacements preserve input-order receipts across 100 reversed offsets",
  () => {
    const edits = Array.from({ length: 100 }, (_, i) => ({
      oldText: `[${i}]`,
      newText: `new(${i})`,
    }));
    const padding = ".".repeat(5_120);
    const original = edits.map((edit) => padding + edit.oldText).join("\n");
    const expected = edits.map((edit) => padding + edit.newText).join("\n");
    const result = compareEdits(original, edits.reverse());
    assert("text" in result);
    assert.equal(result.text, expected);
    assert.deepEqual(
      result.matches.map((match) => match.lines[0]),
      edits.map((_, i) => 100 - i),
    );
  },
);

nodeTest("ordered fallback handles overlap, splice boundaries, and intermediate expansion", () => {
  const errorCases: ReadonlyArray<{ readonly text: string; readonly edits: TargetedEdit[] }> = [
    {
      text: "abc",
      edits: [
        { oldText: "ab", newText: "d" },
        { oldText: "bc", newText: "z" },
      ],
    },
    {
      text: "aXb ab",
      edits: [
        { oldText: "X", newText: "" },
        { oldText: "ab", newText: "z" },
      ],
    },
    {
      text: "XY ab",
      edits: [
        { oldText: "X", newText: "a" },
        { oldText: "Y", newText: "b" },
        { oldText: "ab", newText: "z" },
      ],
    },
    {
      text: "aXYb ab",
      edits: [
        { oldText: "X", newText: "" },
        { oldText: "Y", newText: "" },
        { oldText: "ab", newText: "z" },
      ],
    },
    {
      text: "aB",
      edits: [
        { oldText: "a", newText: "x".repeat(MAX_EDIT_EXPANSION_CHARS + 2) },
        { oldText: "B", newText: "" },
      ],
    },
  ];
  for (const item of errorCases) {
    assert("error" in compareEdits(item.text, item.edits));
  }

  const nonSplice = compareEdits("leftXright then [TARGET]", [
    { oldText: "X", newText: "[changed output given enough space" },
    { oldText: "[TARGET]", newText: "done" },
  ]);
  assert("text" in nonSplice);
  assert.equal(nonSplice.text, "left[changed output given enough spaceright then done");
});

function repeatedUpdate(count: number, needle: string, anchors: string[] = []): PatchUpdate {
  return {
    kind: "update",
    path: "file",
    chunks: Array.from({ length: count }, (_, i) => ({
      anchors,
      endOfFile: false,
      lines: [
        { kind: "delete", text: needle },
        { kind: "add", text: `row ${i}` },
      ],
    })),
  };
}

nodeTest(
  "repeated early chunks are disambiguated in order; ambiguous anchors stay ambiguous",
  () => {
    const source = "repeat  \n".repeat(20) + "tail\n".repeat(500);
    const result = applyPatchUpdate(source, repeatedUpdate(20, "repeat"));
    assert.equal(
      result.text,
      Array.from({ length: 20 }, (_, i) => `row ${i}\n`).join("") + "tail\n".repeat(500),
    );
    assert.deepEqual(
      result.matches.map((match) => match.line),
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    assert.throws(
      () => applyPatchUpdate("anchor\nanchor\ntext\n", repeatedUpdate(1, "text", ["anchor"])),
      /unique context/,
    );
  },
);

nodeTest(
  "matcher separates correction eligibility, BOM, start, and EOF scopes without poisoning",
  () => {
    const matcher = new PatchMatcher(["row", "row  ", "tail"], "\uFEFF");
    const scope: MatchScope = {
      start: 0,
      eof: false,
      scopedChars: 15,
      precedingChars: 0,
      kind: "context",
      chunk: 1,
    };
    const exact = matcher.findCandidates(["row"], scope);
    assert.deepEqual(exact?.indices, [0]);
    assert.deepEqual(matcher.findCandidates(["row"], { ...scope, chunk: 2 })?.indices, [0]);
    assert.equal(matcher.findCandidates(["row"], { ...scope, eof: true }), undefined);
    assert.equal(matcher.findCandidates(["\uFEFFrow"], scope)?.includesBomAtZero, true);
    const suffix = { ...scope, start: 1 };
    const limited = { ...suffix, scopedChars: FUZZY_CONTENT_CHARS + 1 };
    assert.equal(matcher.findCandidates(["row"], limited), undefined);
    assert.equal(matcher.findCandidates(["row"], suffix)?.strategy, "whitespace");
    assert.equal(matcher.findCandidates(["row"], limited), undefined);
  },
);

nodeTest(
  "patch pattern correction byte limit matches exact 65,536 vs 65,537 UTF-8 boundaries across multi-byte and surrogate characters",
  () => {
    const matchStrategy = (pattern: readonly string[]) => {
      const source = pattern.map((line) => `${line}  `);
      const scope: MatchScope = {
        start: 0,
        eof: false,
        scopedChars: source.join("\n").length,
        precedingChars: 0,
        kind: "context",
        chunk: 1,
      };
      return new PatchMatcher(source, "").findCandidates(pattern, scope)?.strategy;
    };
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly within: readonly string[];
      readonly over: readonly string[];
    }> = [
      {
        label: "ASCII multi-line",
        within: ["a".repeat(32_768), "a".repeat(32_767)],
        over: ["a".repeat(32_768), "a".repeat(32_768)],
      },
      {
        label: "2-byte UTF-8",
        within: ["é".repeat(32_767), "a"],
        over: ["é".repeat(32_767), "é"],
      },
      {
        label: "3-byte UTF-8 fast-path vs middle-band",
        within: ["中".repeat(21_845), ""],
        over: ["中".repeat(21_845), "a"],
      },
      {
        label: "4-byte surrogate pair single-line",
        within: ["🙂".repeat(16_384)],
        over: [`${"🙂".repeat(16_384)}a`],
      },
      {
        label: "4-byte surrogate pair multi-line",
        within: ["🙂".repeat(16_383), "aaa"],
        over: ["🙂".repeat(16_383), "aaaa"],
      },
    ];
    for (const item of cases) {
      assert.equal(utf8ByteLength(item.within.join("\n")), FUZZY_PATTERN_BYTES, item.label);
      assert.equal(utf8ByteLength(item.over.join("\n")), FUZZY_PATTERN_BYTES + 1, item.label);
      assert.equal(matchStrategy(item.within), "whitespace", item.label);
      assert.equal(matchStrategy(item.over), undefined, item.label);
    }
  },
);

nodeTest(
  "single-line and multi-line matcher patterns stay separated and equivalent across scopes",
  () => {
    const source = ['["a","b"]', "a", "b", 'n:["a","b"]', "", "a  ", "1:a", "a"];
    const matcher = new PatchMatcher(source, "");
    const baseScope: MatchScope = {
      start: 0,
      eof: false,
      scopedChars: source.join("\n").length,
      precedingChars: 0,
      kind: "context",
      chunk: 1,
    };

    assert.deepEqual(matcher.findCandidates(['["a","b"]'], baseScope)?.indices, [0]);
    assert.deepEqual(matcher.findCandidates(["a", "b"], baseScope)?.indices, [1]);
    assert.deepEqual(matcher.findCandidates(['n:["a","b"]'], baseScope)?.indices, [3]);
    assert.deepEqual(matcher.findCandidates(["1:a"], baseScope)?.indices, [6]);
    assert.deepEqual(matcher.findCandidates(['["a","b"]'], baseScope)?.indices, [0]);
    assert.deepEqual(matcher.findCandidates(["a", "b"], baseScope)?.indices, [1]);

    // Verify single-line occurrence scan across start, eof, blank lines, and whitespace fallback.
    assert.deepEqual(matcher.findCandidates(["a"], baseScope)?.indices, [1, 7]);
    assert.deepEqual(matcher.findCandidates(["a"], { ...baseScope, start: 2 })?.indices, [7]);
    assert.deepEqual(matcher.findCandidates(["a"], { ...baseScope, eof: true })?.indices, [7]);
    assert.equal(matcher.findCandidates(["b"], { ...baseScope, eof: true }), undefined);
    assert.deepEqual(matcher.findCandidates([""], baseScope)?.indices, [4]);
    assert.deepEqual(
      matcher.findCandidates(["a"], { ...baseScope, start: 5, eof: false })?.indices,
      [7],
    );
    const trailingOnly = new PatchMatcher(["x", "a  ", "y"], "");
    const whitespaceHit = trailingOnly.findCandidates(["a"], {
      start: 0,
      eof: false,
      scopedChars: 7,
      precedingChars: 0,
      kind: "context",
      chunk: 1,
    });
    assert.equal(whitespaceHit?.strategy, "whitespace");
    assert.deepEqual(whitespaceHit.indices, [1]);
  },
);

nodeTest("unrendered edit and chunk failures still count", () => {
  const edits = Array.from({ length: 10 }, (_, i) => ({ oldText: `missing ${i}`, newText: "x" }));
  assert.throws(
    () => applyTargetedEdits("text", edits, "file"),
    /6 additional edit failures omitted/,
  );
  assert.throws(
    () => applyPatchUpdate("text", repeatedUpdate(10, "missing")),
    /6 additional chunk failures omitted/,
  );
});
