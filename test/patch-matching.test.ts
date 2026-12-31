import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyPatchToFiles } from "../src/apply-edits.ts";
import { FUZZY_CONTENT_LINES, FUZZY_PATTERN_BYTES } from "../src/editing/contracts.ts";
import { normalizeTypography } from "../src/editing/text.ts";
import { applyPatchUpdate } from "../src/patch/update.ts";
import { ambiguousPatchChunk, missingPatchMessage } from "../src/patch/diagnostics.ts";
import { PatchMatcher, type MatchScope } from "../src/patch/matching.ts";
import { parsePatch } from "../src/patch/parser.ts";
import {
  SequencePlanner,
  type PlannedAnchorStep,
  type PlannedContextStep,
  type PlannedStep,
  type SequenceHost,
} from "../src/patch/sequence.ts";
import { closestPatchWindow } from "../src/patch/similarity.ts";
import { splitLines, type PatchOperation } from "../src/patch/source.ts";

const wrap = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;
function update(body: string): Extract<PatchOperation, { kind: "update" }> {
  const operation = parsePatch(wrap(`*** Update File: file.txt\n${body}`)).operations[0];
  assert(operation !== undefined);
  assert.equal(operation.kind, "update");
  return operation;
}
const apply = (original: string, body: string) => applyPatchUpdate(original, update(body));

function matchScope(start: number, eof = false, scopedChars = 100): MatchScope {
  return { kind: "context", chunk: 1, start, eof, scopedChars, precedingChars: start };
}

function observedLines(lines: readonly string[], read: (index: number) => void): readonly string[] {
  return new Proxy(lines, {
    get(target, key, receiver): unknown {
      if (typeof key === "string" && /^\d+$/u.test(key)) {
        read(Number(key));
      }
      return Reflect.get(target, key, receiver);
    },
  });
}

nodeTest("empty and too-long patterns never read source lines", () => {
  const reads: number[] = [];
  const matcher = new PatchMatcher(
    observedLines(["a", "b"], (index) => reads.push(index)),
    "",
  );
  for (const eof of [false, true]) {
    assert.equal(matcher.findCandidates([], matchScope(0, eof)), undefined);
    assert.equal(matcher.findCandidates(["a", "b"], matchScope(1, eof)), undefined);
  }
  assert.deepEqual(reads, []);
});

nodeTest("single-window context stops all matching passes at the first mismatch", () => {
  for (const eof of [false, true]) {
    const read: number[] = [];
    const matcher = new PatchMatcher(
      observedLines(["prefix", "different", "last"], (index) => read.push(index)),
      "",
    );
    assert.equal(
      matcher.findCandidates(["unmatched", "last"], matchScope(eof ? 0 : 1, eof)),
      undefined,
    );
    assert.deepEqual([...new Set(read)], [1]);
    assert.deepEqual(
      matcher.findCandidates(["different ", "last"], matchScope(1, eof))?.indices,
      [1],
    );
  }
});

nodeTest(
  "EOF probes share cached answers only when their effective correction budgets agree",
  () => {
    const matcher = new PatchMatcher(["before", "tail "], "", () => 5);
    const first = matcher.findCandidates(["tail"], matchScope(0, true, 2_000_000));
    assert.deepEqual(first?.indices, [1]);
    assert.equal(matcher.findCandidates(["tail"], matchScope(1, true, 5)), first);
    assert.equal(matcher.findCandidates(["tail"], matchScope(1, true, 2_000_000)), undefined);
  },
);

nodeTest(
  "ASCII normalization shortcuts preserve punctuation, whitespace, and literal FEFF",
  (t) => {
    const whitespace = new PatchMatcher(["ending ", "other"], "").findCandidates(
      ["ending"],
      matchScope(0),
    );
    const typography = new PatchMatcher(["“quoted”"], "").findCandidates(
      ['"quoted"'],
      matchScope(0),
    );
    assert.equal(whitespace?.strategy, "whitespace");
    assert.equal(typography?.strategy, "typography");
    const replace = t.mock.method(String.prototype, "replace");
    assert.equal(whitespace.normalize("plain ASCII"), "plain ASCII");
    assert.equal(typography.normalize("\t plain ASCII \v"), "plain ASCII");
    assert.equal(replace.mock.callCount(), 0);
    replace.mock.restore();
    assert.equal(whitespace.normalize("literal\uFEFF"), "literal\uFEFF");
    assert.equal(typography.normalize(" \uFEFF“marked”\u0085"), '\uFEFF"marked"');
  },
);

nodeTest("normalization near the end caches adjacent lines without filling earlier gaps", () => {
  const reads: number[] = [];
  const start = 10_000;
  const lines = [...Array<string>(start).fill("unused"), "head ", "middle ", "tail "];
  const matcher = new PatchMatcher(
    observedLines(lines, (index) => reads.push(index)),
    "",
  );
  assert.deepEqual(matcher.findCandidates(["middle"], matchScope(start + 1))?.indices, [start + 1]);
  assert.deepEqual(matcher.findCandidates(["head", "middle"], matchScope(start))?.indices, [start]);
  assert.equal(reads.filter((index) => index === start + 1).length, 3);
  assert.ok(reads.every((index) => index >= start));
});

nodeTest("ordering diagnostics stop at the nearest earlier single-line match", () => {
  const reads: number[] = [];
  const matcher = new PatchMatcher(
    observedLines(["older", "old", "middle", "old", "last"], (index) => reads.push(index)),
    "",
  );
  const message = matcher.missing(["old"], { ...matchScope(4), chunk: 2 })();
  assert.match(message, /matched earlier in the original file at line 4/);
  assert.deepEqual(
    reads.filter((index) => index < 4),
    [3],
  );
});

const wholeSimilarityScope = { start: 0, scopedChars: 0 };

nodeTest("sampled searches with no distinctive lines skip vote buckets", (t) => {
  const source = ["x".repeat(2_000_001), "similar text?", "similar text?"];
  const counters = t.mock.method(globalThis, "Uint16Array");
  assert.equal(
    closestPatchWindow(source, ["similar text", "similar text"], wholeSimilarityScope)?.start,
    1,
  );
  assert.equal(counters.mock.callCount(), 0);
});

nodeTest("overfull vote buckets select the earliest tied start", () => {
  const source = ["x".repeat(2_000_001), ...Array<string>(160).fill("same line")];
  assert.deepEqual(closestPatchWindow(source, ["same line"], wholeSimilarityScope), {
    start: 1,
    score: 1,
    sampled: true,
  });
});

nodeTest("anchor voting never normalizes source lines shorter than the smallest anchor", (t) => {
  const source = ["x".repeat(2_000_001), "\u0085z", "distinct long target"];
  const replace = t.mock.method(String.prototype, "replace");
  const best = closestPatchWindow(source, ["distinct long target"], wholeSimilarityScope);
  replace.mock.restore();
  assert.equal(best?.start, 2);
  assert.ok(!replace.mock.calls.some((call) => String(call.this) === "\u0085z"));
});

nodeTest("fallback scoring reaches the tail before heavy head windows exhaust its budget", () => {
  const wanted = "a".repeat(40);
  const near = `${wanted.slice(1)}?`;
  const heavy = ["x".repeat(124_999), "x".repeat(125_000)];
  const source = [...Array.from({ length: 11 }, () => heavy).flat(), near, near];
  assert.equal(closestPatchWindow(source, [wanted, wanted], wholeSimilarityScope)?.start, 22);
  const tied = ["x".repeat(2_000_001), near, near, "z", near, near];
  assert.equal(closestPatchWindow(tied, [wanted, wanted], wholeSimilarityScope)?.start, 1);
});

nodeTest(
  "fallback scoring skips voted misses but still reaches a better unvoted candidate",
  (t) => {
    const source = [
      "distinct",
      "z".repeat(500),
      "x".repeat(2_000_001),
      "distinc!",
      "a".repeat(39) + "?",
    ];
    const slice = t.mock.fn(source.slice.bind(source));
    source.slice = slice;
    assert.equal(
      closestPatchWindow(source, ["distinct", "a".repeat(40)], wholeSimilarityScope)?.start,
      3,
    );
    assert.equal(slice.mock.calls.filter((call) => call.arguments[0] === 0).length, 1);
  },
);

nodeTest("exhaustive scoring does not copy a whole source already scoped at zero", (t) => {
  const source = ["first", "similar text?", "last"];
  const slice = t.mock.fn(source.slice.bind(source));
  source.slice = slice;
  assert.equal(closestPatchWindow(source, ["similar text"], wholeSimilarityScope)?.start, 1);
  assert.equal(slice.mock.callCount(), 0);
  assert.equal(
    closestPatchWindow(source, ["similar text"], { start: 1, scopedChars: 0 })?.start,
    1,
  );
  assert.equal(slice.mock.callCount(), 1);
});

nodeTest("grouped ambiguities keep every location and give retry guidance once", async (t) => {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "pi-patch-group-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const source = "a\nx\nb\nx\nc\ny\nd\ny\n";
  await writeFile(join(cwd, "first"), source);
  await writeFile(join(cwd, "second"), source);
  await writeFile(join(cwd, "anchored"), source);
  const patch =
    "*** Update File: first\n@@\n-x\n+X\n@@\n-y\n+Y\n*** Update File: second\n@@\n-x\n+X\n" +
    "*** Update File: anchored\n@@ x\n+Z";
  for (const preview of [true, false]) {
    const result = await applyPatchToFiles(
      wrap(`${patch}\n*** Add File: good\n+created`),
      cwd,
      preview,
    );
    const error = result.details.error ?? "";
    assert.equal(error.match(/Ambiguous context in chunk 1: matches at lines 2, 4/g)?.length, 2);
    assert.match(error, /Ambiguous context in chunk 2: matches at lines 6, 8/);
    assert.match(error, /Ambiguous anchor in chunk 1: matches at lines 2, 4/);
    assert.doesNotMatch(error, /Add unique anchors or surrounding context/);
    assert.equal(error.match(/Add unique context above or below/g)?.length, 1);
    assert.equal((error.match(/No changes were written/g) ?? []).length, preview ? 1 : 0);
    assert.deepEqual(result.details.modifiedFiles, preview ? [] : [join(cwd, "good")]);
    assert.partialDeepStrictEqual(result.details.files[0], {
      status: "failed",
      editsRequested: 2,
      editsApplied: 0,
      bytesBefore: source.length,
    });
    assert.equal(Object.hasOwn(result.details.files[0] ?? {}, "bytesAfter"), false);
  }
});

nodeTest("an ambiguity error names lines that select each match when added", async (t) => {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "pi-patch-recovery-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "file.txt");
  const original = "function load() {\n  check();\n}\nfunction save() {\n  check();\n}\n";
  await writeFile(path, original);
  const refused = await applyPatchToFiles(
    wrap("*** Update File: file.txt\n@@\n   check();\n+  log();"),
    cwd,
  );
  assert.equal(
    refused.details.error,
    "files[0]: Ambiguous context in chunk 1: matches at lines 2, 5. " +
      "Distinguishing context:\n" +
      "Above line 2 (line 1):\nfunction load() {\n" +
      "Above line 5 (line 4):\nfunction save() {\n" +
      "Add unique context above or below the intended match, or use a unique @@ anchor. No changes were written.",
  );
  assert.deepEqual(refused.details.modifiedFiles, []);
  assert.equal(await readFile(path, "utf8"), original);
  // Following either instruction selects the first place, which no anchor can.
  for (const body of [
    "@@\n function load() {\n   check();\n+  log();",
    "@@\n   check();\n+  log();\n }\n function save() {",
  ]) {
    await writeFile(path, original);
    const retried = await applyPatchToFiles(wrap(`*** Update File: file.txt\n${body}`), cwd);
    assert.equal(retried.details.error, undefined);
    assert.equal(
      await readFile(path, "utf8"),
      "function load() {\n  check();\n  log();\n}\nfunction save() {\n  check();\n}\n",
    );
  }
});

nodeTest("patch recovery does not reject a numeric-looking literal source anchor", async (t) => {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "pi-patch-recovery-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "file.txt");
  await writeFile(path, "-1 +1 @@\nold\n");
  const result = await applyPatchToFiles(
    wrap("*** Update File: file.txt\n@@ -1 +1 @@\n-old\n+new"),
    cwd,
  );
  assert.equal(result.details.error, undefined, result.summary);
  assert.deepEqual(result.details.modifiedFiles, [path]);
  assert.equal(result.details.files[0]?.status, "applied");
  assert.equal(await readFile(path, "utf8"), "-1 +1 @@\nnew\n");
});

nodeTest("matching prioritizes exact, trailing-whitespace, trimmed, then punctuation", () => {
  assert.deepEqual(apply("  old  \nold\n", "@@\n-old\n+new"), {
    text: "  old  \nnew\n",
    matches: [{ line: 2, strategy: "exact" }],
  });
  assert.deepEqual(apply("  old\nold  \n", "@@\n-old\n+new"), {
    text: "  old\nnew\n",
    matches: [{ line: 2, strategy: "whitespace" }],
  });
  assert.deepEqual(apply("  “old”—value\u00a0here  \n", '@@\n-"old"-value here\n+  literal\t'), {
    text: "  literal\t\n",
    matches: [{ line: 1, strategy: "typography" }],
  });
  assert.throws(() => apply("ﬁle\n", "@@\n-file\n+new"), /Could not find/);
  assert.throws(() => apply("prefix old suffix\n", "@@\n-old\n+new"), /Could not find/);
});

nodeTest("fuzzy context survives byte-for-byte; inserted indentation stays literal", () => {
  const original = "  “context”  \r\n    old\rnext\nfinal";
  const result = apply(original, '@@\n "context"\n-old\n+\tnew\n next');
  assert.equal(result.text, "  “context”  \r\n\tnew\rnext\nfinal");
  assert.deepEqual(result.matches, [{ line: 1, strategy: "typography" }]);
});

nodeTest("BOM, local mixed line endings and missing terminal newline survive updates", () => {
  const original = "\uFEFFone\r\ntwo\nthree\rfour";
  assert.equal(
    apply(original, "@@\n-one\n+ONE\n two\n-three\n+THREE\n-four\n+FOUR").text,
    "\uFEFFONE\r\ntwo\nTHREE\rFOUR",
  );
  assert.equal(apply("\uFEFF\uFEFFkeep\nold", "@@\n-old\n+new").text, "\uFEFF\uFEFFkeep\nnew");
  assert.throws(() => apply("before\n\uFEFFold\n", "@@\n-old\n+new"), /Could not find/);
  assert.equal(apply("\uFEFFold", "@@\n-old").text, "\uFEFF");
});

nodeTest("verbatim first-line BOM patches preserve exactly one encoding BOM", () => {
  const original = '\uFEFFexport const value = 1;\r\nexport const label = "stable";\r\n';
  const result = apply(
    original,
    "@@\n-\uFEFFexport const value = 1;\n+\uFEFFexport const value = 2;",
  );
  assert.deepEqual(result, {
    text: '\uFEFFexport const value = 2;\r\nexport const label = "stable";\r\n',
    matches: [{ line: 1, strategy: "exact" }],
  });
});

nodeTest("BOM-aware anchors and fuzzy context stay at the source boundary", () => {
  const original = "\uFEFF  “head”  \r\nold\rtail";
  assert.deepEqual(apply(original, '@@ \uFEFF"head"\n-old\n+new'), {
    text: "\uFEFF  “head”  \r\nnew\rtail",
    matches: [
      { line: 1, strategy: "typography" },
      { line: 2, strategy: "exact" },
    ],
  });
  assert.equal(apply(original, ' \uFEFF"head"\n-old\n+new').text, "\uFEFF  “head”  \r\nnew\rtail");
  assert.throws(() => apply("\uFEFFhead\nold\n", "@@ head\n-\uFEFFold\n+new"), /Could not find/);
  assert.throws(
    () => apply("\uFEFFhead\nold\n", "-\uFEFFhead\n+new\n*** End of File"),
    /at end of file/,
  );
});

nodeTest("BOM boundary matches participate in uniqueness without rewriting interior U+FEFF", () => {
  const original = "\uFEFFold\n\uFEFFold\n";
  assert.throws(() => apply(original, "-\uFEFFold\n+\uFEFFnew"), /Ambiguous context.*1, 2/);
  assert.throws(() => apply(original, "@@ \uFEFFold\n+new"), /Ambiguous anchor.*1, 2/);
  assert.throws(
    () => apply("\uFEFF“old”\n\uFEFF“old”\n", '-\uFEFF"old"\n+new'),
    /Ambiguous context.*1, 2/,
  );
  assert.deepEqual(apply(original, "-\uFEFFold\n+\uFEFFnew\n*** End of File"), {
    text: "\uFEFFold\n\uFEFFnew\n",
    matches: [{ line: 2, strategy: "exact" }],
  });
  assert.equal(apply(original, "-old\n+new").text, "\uFEFFnew\n\uFEFFold\n");
  assert.deepEqual(apply("\uFEFF old \n\uFEFFold\n", "-\uFEFFold\n+\uFEFFnew"), {
    text: "\uFEFF old \n\uFEFFnew\n",
    matches: [{ line: 2, strategy: "exact" }],
  });
});

nodeTest("updates cannot promote content to an encoding BOM", () => {
  assert.throws(() => apply("heading\n\uFEFFpayload\n", "-heading"), /U\+FEFF/);
  assert.throws(() => apply("old\n", "-old\n+\uFEFFnew"), /U\+FEFF/);
  const result = apply("\uFEFFheading\n\uFEFFpayload\n", "-heading");
  assert.equal(result.text, "\uFEFF\uFEFFpayload\n");
  assert.equal(new TextDecoder().decode(Buffer.from(result.text)), "\uFEFFpayload\n");
});

nodeTest("terminal-newline preservation deliberately differs from Codex normalization", () => {
  // Reuse fixture 014's patch, but deliberately remove its input's final LF:
  // despite its name, the official no_newline.txt fixture has a terminal LF.
  // The absent-LF expectation below comes from our fidelity requirement.
  assert.equal(
    apply("no newline at end", "@@\n-no newline at end\n+first line\n+second line").text,
    "first line\nsecond line",
  );
  // Deleting the unterminated tail transfers its terminal state to the retained
  // last line. Its separator is the explicit exception to untouched-EOL fidelity.
  assert.equal(apply("keep\r\ntail", "@@\n-tail").text, "keep");
});

nodeTest("a final empty old line can stand for the terminating newline, as in Codex", () => {
  // Codex retries an unmatched chunk without a final empty old line, and without a
  // final empty new line (file_update.rs compute_replacements at rust-v0.155.1).
  assert.equal(
    apply("def a():\n    pass\n", "@@\n def a():\n     pass\n+\n+def b():\n+    pass\n ").text,
    "def a():\n    pass\n\ndef b():\n    pass\n",
  );
  assert.equal(apply("x\nold\n", "@@\n-old\n+new\n \n*** End of File").text, "x\nnew\n");
  // Only the old side ends with the empty line, so the new side keeps it as an addition.
  assert.equal(apply("a\nb\n", "@@\n b\n \n+c").text, "a\nb\n\nc\n");
  assert.equal(apply("a\nb", "@@\n-b\n+B\n-").text, "a\nB");
  // Intentional difference from Codex, which inserts at the search start: with no old
  // line left, the chunk follows this parser's additions-only rule and appends.
  assert.equal(apply("a\nb\n", "@@\n \n+c").text, "a\nb\n\nc\n");
  assert.throws(() => apply("a\n", "@@\n-missing\n+new\n "), /Requested text:\nmissing\n\n/);
  assert.throws(
    () => apply("x\n", "@@\n "),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Could not find context in chunk 1 in the original source\./);
      assert.doesNotMatch(error.message, /Ambiguous/);
      return true;
    },
  );
});

nodeTest("pure additions append, including empty files and absent terminal newlines", () => {
  assert.equal(apply("", "@@\n+first\n+second").text, "first\nsecond\n");
  assert.equal(apply("one\r\ntwo", "@@\n+three\n+four").text, "one\r\ntwo\r\nthree\r\nfour");
  assert.equal(apply("one", "@@\n+two\n@@\n+three").text, "one\ntwo\nthree");
  assert.equal(apply("old", "@@\n-old\n+new\n@@\n+tail").text, "new\ntail");
  assert.equal(apply("tail\n\n", "@@\n+new").text, "tail\n\nnew\n");
});

nodeTest("anchored pure additions insert after the anchor; EOF explicitly appends", () => {
  // Intentional difference from Codex: an explicit anchor selects the insertion
  // point, rather than merely validating an anchor and then appending anyway.
  const original = "head\r\ntail";
  assert.equal(apply(original, "@@ head\n+middle").text, "head\r\nmiddle\r\ntail");
  assert.equal(apply(original, "@@ head\n+last\n*** End of File").text, "head\r\ntail\r\nlast");
});

nodeTest("EOF matches the actual tail and never falls back to an unrelated interior block", () => {
  assert.equal(
    apply("old\nseparator\nold\n", "@@\n-old\n+new\n*** End of File").text,
    "old\nseparator\nnew\n",
  );
  assert.throws(() => apply("old\ntail\n", "@@\n-old\n+new\n*** End of File"), /at end of file/);
  assert.throws(
    () => apply("old\nanchor\n", "@@ anchor\n-old\n+new\n*** End of File"),
    /at end of file/,
  );
  assert.throws(() => apply("old\n\n", "@@\n-old\n+new\n*** End of File"), /at end of file/);
  assert.equal(apply("old\n\n", "@@\n-old\n+new\n \n*** End of File").text, "new\n\n");
});

nodeTest("truncated EOF tails report the actual final source line", () => {
  assert.throws(
    () =>
      apply(
        "line1\nline2\nline3\nline4\n",
        "@@\n-line1\n-line2\n-line3\n-line4\n-line5\n+new\n*** End of File",
      ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Search scope: original source lines 1-4\./);
      assert.match(error.message, /Source ended after line 4\./);
      assert.doesNotMatch(error.message, /First difference at line 5/);
      return true;
    },
  );
  assert.throws(
    () =>
      apply(
        "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n",
        "@@ l8\n-l9\n-l10\n-l11\n+new\n*** End of File",
      ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Search scope: original source lines 9-10\./);
      assert.match(error.message, /Source ended after line 10\./);
      assert.doesNotMatch(error.message, /First difference at line 11/);
      return true;
    },
  );
});

nodeTest("EOF tail diagnostics compare with the corrections allowed for the scope", () => {
  const original =
    Array.from({ length: 20 }, (_, i) =>
      i === 14 ? "const step15 = loadActual(15);" : `const step${i + 1} = load(${i + 1});`,
    ).join("\n") + "\n";
  const pattern = Array.from({ length: 20 }, (_, i) => {
    const line =
      i === 14 ? "const step15 = loadExpected(15);" : `const step${i + 1} = load(${i + 1});`;
    return i === 0 ? `${line}  ` : line;
  });
  const body =
    "@@\n" + pattern.map((line) => `-${line}`).join("\n") + "\n+updated\n*** End of File";
  assert.throws(
    () => apply(original, body),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /First difference at line 15\./);
      assert.doesNotMatch(error.message, /First difference at line 1\./);
      return true;
    },
  );

  const longOriginal = Array.from({ length: 201 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const longBody =
    "@@\n" +
    Array.from({ length: 201 }, (_, i) => {
      if (i === 0) {
        return "-line 1  ";
      }
      return i === 1 ? "-line 2 changed" : `-line ${i + 1}`;
    }).join("\n") +
    "\n+updated\n*** End of File";
  assert.throws(
    () => apply(longOriginal, longBody),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /First difference at line 1\./);
      return true;
    },
  );
});

nodeTest("bounded corrections do not restrict exact matching on a 150,000-line file", () => {
  const rows = Array.from({ length: 150_000 }, (_, i) => `export const value_${i} = ${i};\n`);
  const original = rows.join("");
  const result = apply(
    original,
    "@@\n-export const value_149999 = 149999;\n+export const value_149999 = 0;",
  );
  assert.equal(result.text, original.replace("value_149999 = 149999", "value_149999 = 0"));
  assert.deepEqual(result.matches, [{ line: 150_000, strategy: "exact" }]);
  assert.throws(
    () => apply(original, "@@\n- export const value_149999 = 149999;\n+changed"),
    /Corrected matching was skipped because the remaining source scope exceeds the corrected-matching size limits/,
  );
  // Exact anchoring narrows a large file to a small corrected-match suffix.
  assert.equal(
    apply(
      original,
      "@@ export const value_149998 = 149998;\n- export const value_149999 = 149999;\n+changed",
    ).text,
    rows.slice(0, -1).join("") + "changed\n",
  );
});

nodeTest("EOF tail corrections work beyond the full-file correction budget", () => {
  const rows = Array.from({ length: 60_000 }, (_, i) => `export const value_${i} = ${i};\n`);
  const original = rows.join("");
  const result = apply(
    original,
    "@@\n- export const value_59999 = 59999;\n+changed\n*** End of File",
  );
  assert.equal(result.text, rows.slice(0, -1).join("") + "changed\n");
  assert.deepEqual(result.matches, [{ line: 60_000, strategy: "whitespace" }]);

  const wide = `${"x".repeat(1_000_001)}\n  old\n`;
  const corrected = apply(wide, "@@\n-old\n+new\n*** End of File");
  assert.equal(corrected.text, `${"x".repeat(1_000_001)}\nnew\n`);
  assert.deepEqual(corrected.matches, [{ line: 2, strategy: "whitespace" }]);
});

nodeTest("large source scopes still run bounded closest-match scans and name scope limits", () => {
  const source = `${"x\n".repeat(50_000)}const targetValue = loadActual();\n`;
  assert.throws(
    () => apply(source, "@@\n-const targetValue = loadExpected();\n+changed"),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(
        error.message,
        /Corrected matching was skipped because the remaining source scope exceeds the corrected-matching size limits/,
      );
      assert.match(error.message, /Closest match in scope \(lines 50001-50001/);
      assert.doesNotMatch(error.message, /closest-match scan was also skipped/);
      return true;
    },
  );
});

nodeTest("missing context names the original source for chunk 1 at offset 0", () => {
  assert.throws(
    () => apply("alpha\n", "@@\n-missing\n+x"),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /^Could not find context in chunk 1 in the original source\./);
      assert.doesNotMatch(error.message, /after the preceding chunk\/anchor/);
      return true;
    },
  );
  assert.throws(
    () => apply("", "@@\n-missing\n+x"),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /^Could not find context in chunk 1 in the original source\./);
      assert.match(error.message, /The original-source search scope is empty\./);
      assert.match(
        error.message,
        /Check the target file, or use an additions-only chunk if appending\./,
      );
      assert.doesNotMatch(error.message, /re-read/i);
      assert.doesNotMatch(error.message, /after the preceding chunk\/anchor/);
      return true;
    },
  );
  assert.throws(
    () => apply("anchor\n", "@@ anchor\n-missing\n+x"),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /in chunk 1 after the preceding chunk\/anchor\./);
      assert.match(error.message, /no original lines remain after that boundary/);
      assert.match(error.message, /Adjust or remove the preceding anchor or chunk/);
      assert.match(error.message, /additions-only chunk to append/);
      assert.doesNotMatch(error.message, /re-read the original source and retry/i);
      return true;
    },
  );
});

nodeTest("long repeated exact context is linear and does not use argument spreads", () => {
  const original = "repeat\n".repeat(150_000) + "unique end\n";
  const context = " repeat\n".repeat(25_000);
  assert.equal(
    apply(original, `@@\n${context}-unique end\n+changed`).text,
    "repeat\n".repeat(150_000) + "changed\n",
  );
  assert.throws(
    () => apply(original, "@@\n-repeat\n+changed"),
    /Ambiguous context in chunk 1: matches at lines 1, 2, 3, 4 and 149996 more\./,
  );
});

nodeTest("retains the existing net-expansion bound for updates", () => {
  assert.throws(() => apply("old\n", "@@\n+" + "x".repeat(8 * 1024 * 1024 + 1)), /expand the file/);
});

function plannedContext(
  scope: MatchScope,
  line: string,
  indices: PlannedContextStep["indices"],
): PlannedContextStep {
  return {
    kind: "context",
    chunkNumber: scope.chunk,
    delta: 1,
    strategy: "exact",
    includesBomAtZero: false,
    scope,
    normalize: (value) => value,
    indices,
    lines: [{ kind: "context", text: line }],
    pinnedToAnchor: false,
    transition: { kind: "match", primary: { pattern: [line], delta: 1 }, retry: { kind: "none" } },
  };
}

nodeTest(
  "repeated offset-zero insertions strip only the encoding BOM, not a later literal FEFF",
  () => {
    assert.deepEqual(apply("\uFEFFold\n", "+first\n \uFEFFold\n@@\n+\uFEFFliteral\n \uFEFFold"), {
      text: "\uFEFFfirst\n\uFEFFliteral\nold\n",
      matches: [
        { line: 1, strategy: "exact" },
        { line: 1, strategy: "exact" },
      ],
    });
  },
);

nodeTest("ambiguity advice does not stack a named anchor after a discarded numeric header", () => {
  assert.throws(
    () => apply("repeat\nseparator\nrepeat\n", "@@ -1 +1 @@\n-repeat\n+new"),
    /For line 3, use:\n@@ separator/,
  );
  assert.throws(
    () => apply("head\nrepeat\nseparator\nrepeat\n", "@@ head\n-repeat\n+new"),
    /For line 4, add after the existing @@ anchor:\n@@ separator/,
  );
});

nodeTest("overflow replacement lines inherit the last available replaced line ending", () => {
  assert.equal(
    apply("first\r\nsecond\rtail\n", "-first\n-second\n+one\n+two\n+overflow").text,
    "one\r\ntwo\roverflow\rtail\n",
  );
  assert.equal(
    apply("first\r\nsecond\rtail", "-first\n-second\n-tail\n+one\n+two\n+three\n+overflow").text,
    "one\r\ntwo\rthree\roverflow",
  );
});

nodeTest("mixed failures build evidence only for the first four chunks in source order", (t) => {
  const ambiguity = t.mock.method(PatchMatcher.prototype, "ambiguous");
  const missing = [1, 2, 3, 4].map((index) => `@@\n-no match ${index}`).join("\n");
  assert.throws(
    () => apply("repeat\nmiddle\nrepeat\n", `${missing}\n@@\n-repeat`),
    /1 additional chunk failure omitted/,
  );
  assert.equal(ambiguity.mock.callCount(), 0);
  assert.throws(
    () => apply("repeat\nmiddle\nrepeat\n", `@@\n-repeat\n${missing}`),
    /Ambiguous context in chunk 1[\s\S]*1 additional chunk failure omitted/,
  );
  assert.equal(ambiguity.mock.callCount(), 1);
});

nodeTest("successful standalone chunks do not materialize their newline retry", (t) => {
  const operation = update("-old\n+new\n ");
  const chunk = operation.chunks[0];
  assert(chunk);
  const scans = t.mock.fn(chunk.lines.findLastIndex.bind(chunk.lines));
  chunk.lines.findLastIndex = scans;
  assert.equal(applyPatchUpdate("old\n\n", operation).text, "new\n\n");
  assert.equal(scans.mock.callCount(), 0);
  assert.equal(applyPatchUpdate("old\n", operation).text, "new\n");
  assert.ok(scans.mock.callCount() > 0);
});

nodeTest("a matched context computes the cursor delta once before committing", () => {
  const operation = update("-old\n+new\n trailing");
  const chunk = operation.chunks[0];
  assert(chunk);
  let iterations = 0;
  chunk.lines = new Proxy(chunk.lines, {
    get(target, key, receiver): unknown {
      if (key === Symbol.iterator) {
        iterations++;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  assert.equal(applyPatchUpdate("old\ntrailing\n", operation).text, "new\ntrailing\n");
  assert.equal(iterations, 2, "one delta pass and one reconstruction pass");
});

nodeTest("multiple ambiguity hints reuse the original resolved contexts", (t) => {
  const original = "head\nfirst\nseparator A\nfirst\nsecond\nseparator B\nsecond\n";
  const set = t.mock.method(Map.prototype, "set");
  assert.throws(
    () => apply(original, "-head\n+HEADER\n@@\n-first\n+ONE\n@@\n-second\n+TWO"),
    /Ambiguous context in chunk 2[\s\S]*Ambiguous context in chunk 3/,
  );
  set.mock.restore();
  const contexts: unknown[] = [];
  for (const call of set.mock.calls) {
    const args: readonly unknown[] = call.arguments;
    const [key, value] = args;
    if (key === 1 && typeof value === "object" && value !== null && "transition" in value) {
      contexts.push(value);
    }
  }
  assert.ok(
    contexts.length >= 2,
    "the original and at least one replay report their resolved prefix",
  );
  assert.equal(new Set(contexts).size, contexts.length);
});

function plannedAnchor(
  scope: MatchScope,
  line: string,
  indices: PlannedContextStep["indices"],
  fallback: PlannedAnchorStep["fallback"] = { kind: "none" },
): PlannedAnchorStep {
  return {
    ...plannedContext(scope, line, indices),
    kind: "anchor",
    delta: 1,
    primaryPattern: [line],
    fallback,
  };
}

function sequenceFixture(lines: readonly string[], fuzzyStart = 0) {
  const matcher = new PatchMatcher(lines, "");
  const scope: SequenceHost["scope"] = (kind, eof, chunk, start) => ({
    ...matchScope(start, eof),
    kind,
    chunk,
  });
  const planner = new SequencePlanner({
    lineCount: lines.length,
    matcher,
    fuzzyTailStart: () => fuzzyStart,
    scope,
  });
  return { matcher, scope, planner };
}

function plannedRetry(
  step: PlannedContextStep,
  primary: Extract<PlannedContextStep["transition"], { kind: "match" }>["primary"],
  retry: Extract<PlannedContextStep["transition"], { kind: "match" }>["retry"],
): PlannedContextStep {
  return { ...step, transition: { kind: "match", primary, retry } };
}

nodeTest("best-effort feasibility resets stale numeric-anchor recovery at a broken suffix", () => {
  const numeric = "-1 +1 @@";
  const { scope, planner } = sequenceFixture([
    "repeat",
    numeric,
    "fence",
    "repeat",
    "anchor",
    "tail",
  ]);
  const repeated = plannedContext(scope("context", false, 1, 0), "repeat", [0, 3]);
  const context = plannedContext(scope("context", false, 2, 5), "", [5]);
  const steps: PlannedStep[] = [
    repeated,
    plannedAnchor(scope("anchor", false, 2, 1), numeric, [1], { kind: "discard-numeric" }),
    plannedAnchor(scope("anchor", false, 2, 2), "anchor", [4]),
    plannedRetry(
      { ...context, delta: 0, pinnedToAnchor: true },
      { pattern: [""], delta: 1 },
      { kind: "empty-addition", placement: "pinned" },
    ),
    plannedContext(scope("context", false, 3, 2), "fence", [2]),
  ];
  assert.deepEqual(planner.pruneBestEffort(steps)[0]?.indices, [0, 3]);
});

nodeTest(
  "an EOF primary with a newline retry is probed only once across the fuzzy boundary",
  (t) => {
    const { scope, planner, matcher } = sequenceFixture(["repeat", "filler", "repeat", "tail"], 2);
    const repeated = plannedContext(scope("context", false, 1, 0), "repeat", [0, 2]);
    const tail = plannedContext(scope("context", true, 2, 1), "tail", [3]);
    const primary = { pattern: ["tail", ""], delta: 2 } as const;
    const probe = t.mock.method(matcher, "findCandidates");
    const steps = [
      repeated,
      plannedRetry(tail, primary, { kind: "pattern", spec: { pattern: ["tail"], delta: 1 } }),
    ];
    assert.deepEqual(planner.prune(steps)[0]?.indices, [0, 2]);
    assert.equal(
      probe.mock.calls.filter((call) => call.arguments[0] === primary.pattern).length,
      1,
    );
  },
);

nodeTest("recovery does not re-probe context before an anchor with no fallback", (t) => {
  const { scope, planner, matcher } = sequenceFixture([
    "repeat",
    "named",
    "gap",
    "fence",
    "repeat",
    "tail",
  ]);
  const repeated = plannedContext(scope("context", false, 1, 0), "repeat", [0, 4]);
  const context = plannedContext(scope("context", false, 2, 2), "", [2]);
  const primary = { pattern: [""], delta: 1 } as const;
  const probe = t.mock.method(matcher, "findCandidates");
  const steps = [
    repeated,
    plannedAnchor(scope("anchor", false, 2, 1), "named", [1]),
    plannedRetry({ ...context, pinnedToAnchor: true, delta: 0 }, primary, {
      kind: "empty-addition",
      placement: "pinned",
    }),
    plannedContext(scope("context", false, 3, 2), "fence", [3]),
  ];
  assert.deepEqual(planner.prune(steps)[0]?.indices, [0]);
  assert.equal(probe.mock.calls.filter((call) => call.arguments[0] === primary.pattern).length, 1);
});

nodeTest("unreachable EOF, pinned, and discard fallbacks do not trigger primary probes", (t) => {
  const { scope, planner, matcher } = sequenceFixture(
    ["repeat", "filler", "fence", "repeat", "tail"],
    4,
  );
  const repeated = plannedContext(scope("context", false, 1, 0), "repeat", [0, 3]);
  const fence = plannedContext(scope("context", false, 3, 2), "fence", [2]);
  const primary = { pattern: [""], delta: 1 } as const;
  const probe = t.mock.method(matcher, "findCandidates");
  for (const placement of ["eof", "pinned"] as const) {
    const step = plannedContext(scope("context", placement === "eof", 2, 3), "", [4]);
    planner.prune([
      repeated,
      plannedRetry(step, primary, { kind: "empty-addition", placement }),
      fence,
    ]);
  }
  const anchor = plannedAnchor(scope("anchor", false, 2, 3), "-1 +1 @@", [3], {
    kind: "discard-numeric",
  });
  planner.prune([repeated, anchor, fence]);
  assert.equal(probe.mock.calls.filter((call) => call.arguments[1].chunk === 2).length, 0);
});

nodeTest(
  "primary preimage does not probe impossible windows before a feasible short retry",
  (t) => {
    const { scope, planner, matcher } = sequenceFixture([
      "repeat",
      "gap",
      "fence",
      "repeat",
      "tail",
    ]);
    const repeated = plannedContext(scope("context", false, 1, 0), "repeat", [0, 3]);
    const context = plannedContext(scope("context", false, 2, 2), "", [2]);
    const primary = { pattern: ["old", "long", "chunk", ""], delta: 1 } as const;
    const probe = t.mock.method(matcher, "findCandidates");
    const steps = [
      repeated,
      plannedAnchor(scope("anchor", false, 2, 1), "gap", [1]),
      plannedRetry({ ...context, pinnedToAnchor: true, delta: 0 }, primary, {
        kind: "empty-addition",
        placement: "pinned",
      }),
      plannedContext(scope("context", false, 3, 2), "fence", [2]),
    ];
    assert.deepEqual(planner.prune(steps)[0]?.indices, [0]);
    assert.ok(!probe.mock.calls.some((call) => call.arguments[0] === primary.pattern));
  },
);

nodeTest("exact-only misses are not retried in the fuzzy suffix", (t) => {
  const { scope, planner, matcher } = sequenceFixture(
    ["repeat", "gap", "repeat", "gap", "tail"],
    2,
  );
  const repeated = plannedContext(scope("context", false, 1, 0), "repeat", [0, 2]);
  const tail = plannedContext(scope("context", false, 2, 1), "tail", [4]);
  const primary = { pattern: ["x".repeat(FUZZY_PATTERN_BYTES + 1)], delta: 1 } as const;
  const probe = t.mock.method(matcher, "findCandidates");
  const context = plannedRetry(tail, primary, {
    kind: "pattern",
    spec: { pattern: ["tail"], delta: 1 },
  });
  assert.deepEqual(planner.prune([repeated, context])[0]?.indices, [0, 2]);
  assert.equal(probe.mock.calls.filter((call) => call.arguments[0] === primary.pattern).length, 1);
});

nodeTest("strict pruning stops evaluating earlier transitions after an infeasible suffix", () => {
  const { scope, planner } = sequenceFixture(["repeat", "middle", "repeat", "last"]);
  const repeated = plannedContext(scope("context", false, 1, 0), "repeat", [0, 2]);
  const middle = plannedContext(scope("context", false, 2, 1), "middle", [1]);
  let reads = 0;
  const tapped: PlannedContextStep = {
    ...middle,
    transition: {
      kind: "match",
      primary: { pattern: ["middle"], delta: 1 },
      get retry() {
        reads++;
        return { kind: "none" } as const;
      },
    },
  };
  const impossible = plannedContext(scope("context", false, 3, 2), "absent", [2]);
  assert.deepEqual(planner.prune([repeated, tapped, impossible])[0]?.indices, [0, 2]);
  assert.equal(reads, 0);
});

nodeTest("a truncated closest-match excerpt names the actual end of the source", () => {
  const lines = Array.from({ length: 20 }, (_, index) => `settings value ${index}`);
  assert.throws(
    () =>
      apply(lines.join("\n"), [...lines, "settings extra"].map((line) => `-${line}`).join("\n")),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Closest match in scope/);
      assert.match(error.message, /Source ended after line 20\./);
      assert.doesNotMatch(error.message, /First difference at line 21/);
      return true;
    },
  );
});

nodeTest("closest-window scoring keeps the literal FEFF for interior candidates only", () => {
  const lines = ["abcdef", ...Array<string>(7).fill("unrelated"), "\uFEFFabcdeg", "unrelated"];
  assert.throws(
    () => apply("\uFEFF" + lines.join("\n"), "-\uFEFFabcdeh\n+new"),
    /Closest match in scope \(lines 9-9, 83% similar\):\n\uFEFFabcdeg/,
  );

  const boundaryPattern = ["alpha", "beta", "gamma"];
  const pattern = ["\uFEFF  alpha", "beta", "gamma"];
  const head = ["different", "beta?", "gamma?"];
  const expected = closestPatchWindow(
    [...head, ...boundaryPattern],
    pattern,
    wholeSimilarityScope,
    boundaryPattern,
  );
  assert.equal(expected?.start, head.length);
  assert(expected.score < 1);
  const filler = Array<string>(6_000).fill("z".repeat(120));
  const large = closestPatchWindow(
    [...head, ...filler, ...boundaryPattern],
    pattern,
    wholeSimilarityScope,
    boundaryPattern,
  );
  assert.deepEqual(large, { ...expected, start: head.length + filler.length });
});

nodeTest("EOF differences use only the broadest permitted normalization", (t) => {
  const narrow = t.mock.fn((line: string) => line);
  const widest = t.mock.fn(normalizeTypography);
  const message = missingPatchMessage(
    ["“same”", "wrong"],
    ['"same"', "right"],
    matchScope(0, true),
    {
      patternLimited: false,
      scopeLimited: false,
      earlierMatch: undefined,
      passes: [{ normalize: narrow }, { normalize: widest }],
      hasBom: false,
    },
  );
  assert.match(message, /First difference at line 2/);
  assert.equal(narrow.mock.callCount(), 0);
  assert.equal(widest.mock.callCount(), 4);
});

nodeTest("oversized source lines do not reach the anchor candidate regexes", (t) => {
  const oversized = "candidate ".repeat(150);
  const regex = t.mock.method(RegExp.prototype, "test");
  const result = ambiguousPatchChunk(
    ["same", "short separator", oversized, "same"],
    [0, 3],
    { ...matchScope(0), anchorHint: { stacked: false, selects: () => true } },
    (line) => line,
    1,
  );
  regex.mock.restore();
  assert.match(result.message, /@@ short separator/);
  assert.ok(!regex.mock.calls.some((call) => call.arguments[0] === oversized));
});

nodeTest("backward pruning only reads suffixes that can narrow a repeated context", () => {
  const text = "header\nprefix\nrepeat\nbridge\nfence\nrepeat\n" + "tail\n".repeat(512);
  const lines = splitLines(text);
  const scope: SequenceHost["scope"] = (kind, eof, chunk, start) => {
    const precedingChars = lines[start]?.start ?? text.length;
    return { kind, eof, chunk, start, precedingChars, scopedChars: text.length - precedingChars };
  };
  for (const kind of ["context", "anchor"] as const) {
    const reads = new Uint32Array(lines.length);
    const source = new Proxy(
      lines.map((line) => line.text),
      {
        get(target, key, receiver): unknown {
          if (typeof key === "string" && /^\d+$/u.test(key)) {
            const index = Number(key);
            reads[index] = (reads[index] ?? 0) + 1;
          }
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const planner = new SequencePlanner({
      lineCount: lines.length,
      matcher: new PatchMatcher(source, ""),
      fuzzyTailStart: () => 0,
      scope,
    });
    const repeated = plannedContext(scope("context", false, 3, 2), "repeat", [2, 5]);
    const bridge = plannedContext(scope("context", false, 4, 3), "bridge", [3]);
    const steps: PlannedStep[] = [
      plannedContext(scope("context", false, 1, 0), "header", [0]),
      plannedContext(scope("context", false, 2, 1), "prefix", [1]),
      repeated,
      kind === "context"
        ? bridge
        : {
            ...bridge,
            kind: "anchor",
            delta: 1,
            scope: scope("anchor", false, 4, 3),
            primaryPattern: ["bridge"],
            fallback: { kind: "none" },
          },
      plannedContext(scope("context", false, 5, 4), "fence", [4]),
    ];
    assert.deepEqual(planner.prune(steps), steps.with(2, { ...repeated, indices: [2] }));
    assert.equal(reads[1], 0, "the singleton prefix needs no preimage");
    const fenceReads = reads[4] ?? 0;
    assert.ok(
      fenceReads <= 2,
      `the fence and bridge each need one scan, but read the fence ${fenceReads} times`,
    );
  }
});

nodeTest("backward pruning skips an infeasible exact-prefix probe without a fallback", () => {
  const text = "repeat\nbridge\nfence\nrepeat\n" + "tail\n".repeat(FUZZY_CONTENT_LINES - 1);
  const lines = splitLines(text);
  const scope: SequenceHost["scope"] = (kind, eof, chunk, start) => {
    const precedingChars = lines[start]?.start ?? text.length;
    return { kind, eof, chunk, start, precedingChars, scopedChars: text.length - precedingChars };
  };
  let prefixProbes = 0;
  const planner = new SequencePlanner({
    lineCount: lines.length,
    matcher: new PatchMatcher(
      lines.map((line) => line.text),
      "",
    ),
    fuzzyTailStart: () => lines.length - FUZZY_CONTENT_LINES,
    scope: (kind, eof, chunk, start) => {
      if (kind === "context" && chunk === 2 && start === 2) {
        prefixProbes++;
      }
      return scope(kind, eof, chunk, start);
    },
  });
  const repeated = plannedContext(scope("context", false, 1, 0), "repeat", [0, 3]);
  const pinnedInsertion: PlannedContextStep = {
    ...plannedContext(scope("context", false, 2, 2), "", [2]),
    delta: 0,
    pinnedToAnchor: true,
    lines: [{ kind: "add", text: "inserted" }],
    transition: {
      kind: "match",
      primary: { pattern: [""], delta: 1 },
      retry: { kind: "empty-addition", placement: "pinned" },
    },
  };
  const steps: PlannedStep[] = [
    repeated,
    {
      ...plannedContext(scope("anchor", false, 2, 1), "bridge", [1]),
      kind: "anchor",
      delta: 1,
      primaryPattern: ["bridge"],
      fallback: { kind: "none" },
    },
    pinnedInsertion,
    plannedContext(scope("context", false, 3, 2), "fence", [2]),
  ];
  assert.deepEqual(planner.prune(steps), steps.with(0, { ...repeated, indices: [0] }));
  // The fallback can insert before the fence, but consuming an old line would pass it.
  assert.equal(prefixProbes, 1, "only the fallback-capable preimage needs the exact-prefix probe");
});

nodeTest("reports multiple failing chunks in one file together instead of one per retry", () => {
  const source = "alpha\ndup\nbeta\ndup\ngamma\nother\ndelta\nother\n";
  assert.throws(
    () => apply(source, "@@\n-dup\n+DUP\n@@\n-other\n+OTHER"),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Ambiguous context in chunk 1/);
      assert.match(error.message, /Ambiguous context in chunk 2/);
      return true;
    },
  );
  assert.throws(
    () => apply(source, "@@\n-missing_one\n+x\n@@\n-missing_two\n+y"),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Could not find context in chunk 1/);
      assert.match(error.message, /Could not find context in chunk 2/);
      return true;
    },
  );
});

nodeTest("omits overlap/reorder hint when chunk 2+ has a closest match inside scope", () => {
  const source =
    [
      "first",
      "second",
      "third_actual_value",
      "fourth",
      "fifth",
      "sixth",
      "seventh",
      "eighth",
      "ninth",
      "tenth",
      "eleventh",
    ].join("\n") + "\n";
  assert.throws(
    () => apply(source, "@@\n-first\n+FIRST\n@@\n-third_actual_typo\n+THIRD"),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Last consumed original line: 1\./);
      assert.match(error.message, /Closest match in scope/);
      assert.doesNotMatch(error.message, /Merge overlapping chunks or reorder/);
      return true;
    },
  );
});

nodeTest(
  "sequence disambiguation refuses non-unique assignments enabled by weaker tiers or newline retries",
  () => {
    // Alternative (line 3 exact `a`, line 4 trimmed ` b`) is valid under normalization rules.
    assert.throws(
      () => apply("a\nb\na\n b\n", "@@\n-a\n+A\n@@\n-b\n+B"),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /Ambiguous context in chunk 1: matches at lines 1, 3\./);
        return true;
      },
    );
    // Alternative (line 4 `a`, line 5 `b` via trailing-empty-line retry) is also valid.
    assert.throws(
      () => apply("a\nb\n\na\nb\n", "@@\n-a\n+A\n@@\n-b\n-"),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /Ambiguous context in chunk 1: matches at lines 1, 4\./);
        return true;
      },
    );
    // When a later exact hit shadows the weaker match in that suffix, only one ordered
    // assignment actually exists under exact-first matching rules—even across many repeats.
    assert.equal(
      apply("a\nb\na\n b\nc\nb\n", "@@\n-a\n+A\n@@\n-b\n+B\n@@\n-c\n+C").text,
      "A\nB\na\n b\nC\nb\n",
    );
    const repeatedShadowed = `a\nb\n${"a\n".repeat(40)} b\nc\nb\n`;
    assert.equal(
      apply(repeatedShadowed, "@@\n-a\n+A\n@@\n-b\n+B\n@@\n-c\n+C").text,
      `A\nB\n${"a\n".repeat(40)} b\nC\nb\n`,
    );
    const hugeShadowed = `a\nb\n${"a\n".repeat(5_000)} b\nc\nb\n`;
    assert.equal(
      apply(hugeShadowed, "@@\n-a\n+A\n@@\n-b\n+B\n@@\n-c\n+C").text,
      `A\nB\n${"a\n".repeat(5_000)} b\nC\nb\n`,
    );
  },
);

nodeTest("long repeated multi-line pattern stays linear instead of per-hit cursor scans", () => {
  const source = "repeat\n".repeat(150_000);
  const pattern = Array.from({ length: 25_000 }, () => " repeat");
  pattern[0] = "-repeat";
  const patch = `@@\n${pattern.join("\n")}\n+changed`;
  assert.throws(
    () => apply(source, patch),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Ambiguous context in chunk 1: matches at lines 1, 2, 3, 4/);
      return true;
    },
  );
});

nodeTest("reports ambiguous and missing chunks together in one error", () => {
  assert.throws(
    () => apply("a\na\n", "@@\n-a\n+A\n@@\n-missing\n+M"),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Ambiguous context in chunk 1/);
      assert.match(error.message, /Could not find context in chunk 2/);
      return true;
    },
  );
});
