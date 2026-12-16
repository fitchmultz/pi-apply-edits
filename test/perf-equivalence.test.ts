import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import { applyTargetedEdits, writeFiles, type TargetedEdit } from "../src/apply-edits.ts";
import { FUZZY_CONTENT_CHARS, MAX_EDIT_EXPANSION_CHARS } from "../src/editing/contracts.ts";
import { countTextLines, detectLineEnding, lineNumbersAt } from "../src/editing/text.ts";
import { applyPatchUpdate } from "../src/patch.ts";
import { PatchMatcher, type MatchScope } from "../src/patch/matching.ts";
import type { PatchUpdate } from "../src/patch/source.ts";

interface Change {
  readonly before: string;
  readonly after: string;
}

function changes(): Change[] {
  const cases = [
    { before: `x\n${"b\n".repeat(10)}`, after: "b\n".repeat(11) },
    { before: "b\n".repeat(11), after: `x\n${"b\n".repeat(10)}` },
    { before: "", after: "\n" },
    { before: "\r\n", after: "" },
    { before: "a\nb\nc\nd\ne\nf", after: "a\nb\nc\nd\ne\ng\n" },
  ];
  let state = 0x418ad34c;
  const draw = (limit: number): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  const bodies = ["a", "b", "", "b", "☃", "\r", "x\ry", "a", "🌳", "\uFEFF"];
  const line = (): string => `${bodies[draw(bodies.length)] ?? ""}${draw(3) === 0 ? "\r\n" : "\n"}`;
  for (let i = 0; i < 2_000; i++) {
    const prefix = Array.from({ length: draw(25) }, line).join("");
    const tail = Array.from({ length: draw(25) }, line).join("");
    const suffix = draw(2) === 0 ? tail.trimEnd() : tail;
    const before = prefix + line() + suffix;
    const replacement = draw(3) === 0 ? Array.from({ length: draw(5) }, line).join("") : line();
    const after = prefix + replacement + suffix;
    cases.push({ before, after: draw(4) === 0 ? after.trimEnd() : after });
  }
  return cases;
}

async function preview(directory: string, cases: readonly Change[]) {
  const files = await Promise.all(
    cases.map(async ({ before, after }, i) => {
      const path = `example-${i}`;
      await writeFile(join(directory, path), before);
      return { path, mode: "replace" as const, content: after, preserveFormatting: false };
    }),
  );
  const { details } = await writeFiles({ files, preview: true }, directory);
  assert.equal(details.error, undefined);
  assert.equal(details.files.length, cases.length);
  return details.files;
}

nodeTest(
  "localized receipts agree byte for byte with full jsdiff, including repeated suffixes",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "receipt-diffs-"));
    try {
      const pairs = changes();
      assert.equal(pairs.length, 2_005);
      for (let offset = 0; offset < pairs.length; offset += 40) {
        const batch = pairs.slice(offset, offset + 40);
        const receipts = await preview(directory, batch);
        for (const [i, { before, after }] of batch.entries()) {
          const receipt = receipts[i];
          assert(receipt !== undefined);
          const path = `example-${i}`;
          const patch = structuredPatch(path, path, before, after, undefined, undefined, {
            context: 3,
          });
          const expected = before === after ? "" : formatPatch(patch, FILE_HEADERS_ONLY);
          assert.equal(receipt.diff, expected, `case ${offset + i}`);
          assert.equal(receipt.diffTruncated, false);
          const lines = patch.hunks.flatMap((hunk) => hunk.lines);
          assert.equal(receipt.addedLines, lines.filter((line) => line.startsWith("+")).length);
          assert.equal(receipt.deletedLines, lines.filter((line) => line.startsWith("-")).length);
          assert.equal(receipt.bytesBefore, Buffer.byteLength(before));
          assert.equal(receipt.bytesAfter, Buffer.byteLength(after));
        }
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "distant edits at lines 2,701 and 5,401 in 500 KiB preserve both jsdiff hunks",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "receipt-distant-"));
    try {
      const lines = Array.from({ length: 8_000 }, (_, i) => `${String(i + 1).padEnd(63, ".")}\n`);
      const before = lines.join("");
      assert.equal(Buffer.byteLength(before), 500 * 1024);
      lines[2_700] = "shorter\n";
      lines[5_400] = `${"longer".repeat(12)}\n`;
      const after = lines.join("");
      const [receipt] = await preview(directory, [{ before, after }]);
      const patch = structuredPatch("example-0", "example-0", before, after, undefined, undefined, {
        context: 3,
      });
      assert.equal(patch.hunks.length, 2);
      assert.equal(receipt?.diff, formatPatch(patch, FILE_HEADERS_ONLY));
      assert.equal(receipt.diffTruncated, false);
      assert.equal(receipt.addedLines, 2);
      assert.equal(receipt.deletedLines, 2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

nodeTest("disjoint 505 KiB rewrites omit the diff; bare CR is not a jsdiff separator", async () => {
  const directory = await mkdtemp(join(tmpdir(), "receipt-budget-"));
  try {
    const before = `${"a".repeat(100)}\n`.repeat(5_120);
    const bareCr = "a\r".repeat(5_120);
    const [large, one] = await preview(directory, [
      { before, after: before.replaceAll("a", "b") },
      { before: bareCr, after: bareCr.replaceAll("a", "b") },
    ]);
    assert.equal(large?.diffTruncated, true);
    assert.equal(large.addedLines, undefined);
    assert.equal(large.deletedLines, undefined);
    assert.equal(one?.diffTruncated, false);
    assert.equal(one.addedLines, 1);
    assert.equal(one.deletedLines, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

nodeTest("physical line counts and sorted offsets agree across LF, CRLF and bare CR ties", () => {
  for (const [text, expected] of [
    ["", "\n"],
    ["a\nb\n", "\n"],
    ["a\r\nb\nc\r", "\r\n"],
    ["\ra\n", "\n"],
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

nodeTest(
  "ordered fallback handles overlap, splice-created matches and intermediate expansion",
  () => {
    const cases = [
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
    const results = cases.map(({ text, edits }) => compareEdits(text, edits));
    assert.deepEqual(
      results.map((result) => "error" in result),
      [true, true, true, true, true],
    );
  },
);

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
  "matcher cache separates correction eligibility, BOM, start and EOF, including misses",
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
    assert.equal(matcher.findCandidates(["row"], { ...scope, chunk: 2 }), exact);
    assert.equal(matcher.findCandidates(["row"], { ...scope, eof: true }), undefined);
    assert.equal(matcher.findCandidates(["\uFEFFrow"], scope)?.includesBomAtZero, true);
    const suffix = { ...scope, start: 1 };
    const limited = { ...suffix, scopedChars: FUZZY_CONTENT_CHARS + 1 };
    assert.equal(matcher.findCandidates(["row"], limited), undefined);
    assert.equal(matcher.findCandidates(["row"], suffix)?.strategy, "whitespace");
    assert.equal(matcher.findCandidates(["row"], limited), undefined);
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
