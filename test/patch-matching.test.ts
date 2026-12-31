import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { normalizeTypography } from "../src/editing/text.ts";
import { withoutFinalNewline } from "../src/patch/sequence.ts";
import { closestPatchWindow } from "../src/patch/similarity.ts";
import { applyPatch, assertPatchError } from "./patch-support.ts";

nodeTest("matching prioritizes exact, trailing-whitespace, trimmed, then punctuation", () => {
  assert.deepEqual(applyPatch("  old  \nold\n", "@@\n-old\n+new"), {
    text: "  old  \nnew\n",
    matches: [{ line: 2, strategy: "exact" }],
  });
  assert.deepEqual(applyPatch("  old\nold  \n", "@@\n-old\n+new"), {
    text: "  old\nnew\n",
    matches: [{ line: 2, strategy: "whitespace" }],
  });
  assert.deepEqual(
    applyPatch("  “old”—value\u00a0here  \n", '@@\n-"old"-value here\n+  literal\t'),
    {
      text: "  literal\t\n",
      matches: [{ line: 1, strategy: "typography" }],
    },
  );
  // Typography normalization trims Unicode whitespace like U+0085 while preserving literal U+FEFF.
  assert.deepEqual(applyPatch(" \uFEFF“marked”\u0085\n", '@@\n-\uFEFF"marked"\n+ok'), {
    text: "ok\n",
    matches: [{ line: 1, strategy: "typography" }],
  });
  assert.throws(() => applyPatch("ﬁle\n", "@@\n-file\n+new"), /Could not find/);
  assert.throws(() => applyPatch("prefix old suffix\n", "@@\n-old\n+new"), /Could not find/);
});

nodeTest("typography normalization matches every Unicode spacing variant", () => {
  for (const space of [
    "\u00a0",
    ...Array.from({ length: 11 }, (_, index) => String.fromCharCode(0x2000 + index)),
    "\u202f",
    "\u205f",
    "\u3000",
  ]) {
    assert.equal(normalizeTypography(`a${space}b`), "a b");
    const result = applyPatch(`a${space}b\n`, "@@\n-a b\n+updated");
    assert.equal(result.text, "updated\n");
    assert.deepEqual(result.matches, [{ line: 1, strategy: "typography" }]);
  }
});

nodeTest("fuzzy context survives byte-for-byte; inserted indentation stays literal", () => {
  const original = "  “context”  \r\n    old\rnext\nfinal";
  const result = applyPatch(original, '@@\n "context"\n-old\n+\tnew\n next');
  assert.equal(result.text, "  “context”  \r\n\tnew\rnext\nfinal");
  assert.deepEqual(result.matches, [{ line: 1, strategy: "typography" }]);
});

nodeTest("overflow replacement lines inherit the last available replaced line ending", () => {
  assert.equal(
    applyPatch("first\r\nsecond\rtail\n", "-first\n-second\n+one\n+two\n+overflow").text,
    "one\r\ntwo\roverflow\rtail\n",
  );
  assert.equal(
    applyPatch("first\r\nsecond\rtail", "-first\n-second\n-tail\n+one\n+two\n+three\n+overflow")
      .text,
    "one\r\ntwo\rthree\roverflow",
  );
});

nodeTest("BOM, local mixed line endings and missing terminal newline survive updates", () => {
  const original = "\uFEFFone\r\ntwo\nthree\rfour";
  assert.equal(
    applyPatch(original, "@@\n-one\n+ONE\n two\n-three\n+THREE\n-four\n+FOUR").text,
    "\uFEFFONE\r\ntwo\nTHREE\rFOUR",
  );
  assert.equal(applyPatch("\uFEFF\uFEFFkeep\nold", "@@\n-old\n+new").text, "\uFEFF\uFEFFkeep\nnew");
  assert.throws(() => applyPatch("before\n\uFEFFold\n", "@@\n-old\n+new"), /Could not find/);
  assert.equal(applyPatch("\uFEFFold", "@@\n-old").text, "\uFEFF");
});

nodeTest(
  "double-leading and verbatim first-line BOM patches preserve encoding vs literal markers",
  () => {
    const verbatim = '\uFEFFexport const value = 1;\r\nexport const label = "stable";\r\n';
    assert.deepEqual(
      applyPatch(verbatim, "@@\n-\uFEFFexport const value = 1;\n+\uFEFFexport const value = 2;"),
      {
        text: '\uFEFFexport const value = 2;\r\nexport const label = "stable";\r\n',
        matches: [{ line: 1, strategy: "exact" }],
      },
    );
    for (const marker of ["\uFEFF", "\uFEFF\uFEFF"]) {
      assert.equal(
        applyPatch("\uFEFF\uFEFFold\r\n", `-${marker}old\n+${marker}new`).text,
        "\uFEFF\uFEFFnew\r\n",
      );
    }
    assert.equal(applyPatch("\uFEFFold", "-\uFEFFold\n+new").text, "\uFEFFnew");
    assert.equal(applyPatch("\uFEFFold", "-old\n+new").text, "\uFEFFnew");
    assert.equal(
      applyPatch("\uFEFFold", "-\uFEFFold\n+\uFEFFnew\n+\uFEFFinterior").text,
      "\uFEFFnew\n\uFEFFinterior",
    );
  },
);

nodeTest("BOM-aware anchors and fuzzy context stay at the source boundary", () => {
  const original = "\uFEFF  “head”  \r\nold\rtail";
  assert.deepEqual(applyPatch(original, '@@ \uFEFF"head"\n-old\n+new'), {
    text: "\uFEFF  “head”  \r\nnew\rtail",
    matches: [
      { line: 1, strategy: "typography" },
      { line: 2, strategy: "exact" },
    ],
  });
  assert.equal(
    applyPatch(original, ' \uFEFF"head"\n-old\n+new').text,
    "\uFEFF  “head”  \r\nnew\rtail",
  );
  assert.throws(
    () => applyPatch("\uFEFFhead\nold\n", "@@ head\n-\uFEFFold\n+new"),
    /Could not find/,
  );
  assert.throws(
    () => applyPatch("\uFEFFhead\nold\n", "-\uFEFFhead\n+new\n*** End of File"),
    /at end of file/,
  );
});

nodeTest("BOM boundary matches participate in uniqueness without rewriting interior U+FEFF", () => {
  const original = "\uFEFFold\n\uFEFFold\n";
  assert.throws(() => applyPatch(original, "-\uFEFFold\n+\uFEFFnew"), /Ambiguous context.*1, 2/);
  assert.throws(() => applyPatch(original, "@@ \uFEFFold\n+new"), /Ambiguous anchor.*1, 2/);
  assert.throws(
    () => applyPatch("\uFEFF“old”\n\uFEFF“old”\n", '-\uFEFF"old"\n+new'),
    /Ambiguous context.*1, 2/,
  );
  assert.deepEqual(applyPatch(original, "-\uFEFFold\n+\uFEFFnew\n*** End of File"), {
    text: "\uFEFFold\n\uFEFFnew\n",
    matches: [{ line: 2, strategy: "exact" }],
  });
  assert.equal(applyPatch(original, "-old\n+new").text, "\uFEFFnew\n\uFEFFold\n");
  assert.deepEqual(applyPatch("\uFEFF old \n\uFEFFold\n", "-\uFEFFold\n+\uFEFFnew"), {
    text: "\uFEFF old \n\uFEFFnew\n",
    matches: [{ line: 2, strategy: "exact" }],
  });
});

nodeTest(
  "repeated offset-zero insertions strip only the encoding BOM, not a later literal FEFF",
  () => {
    assert.deepEqual(
      applyPatch("\uFEFFold\n", "+first\n \uFEFFold\n@@\n+\uFEFFliteral\n \uFEFFold"),
      {
        text: "\uFEFFfirst\n\uFEFFliteral\nold\n",
        matches: [
          { line: 1, strategy: "exact" },
          { line: 1, strategy: "exact" },
        ],
      },
    );
  },
);

nodeTest("updates cannot promote content to an encoding BOM", () => {
  assert.throws(() => applyPatch("heading\n\uFEFFpayload\n", "-heading"), /U\+FEFF/);
  assert.throws(() => applyPatch("old\n", "-old\n+\uFEFFnew"), /U\+FEFF/);
  const result = applyPatch("\uFEFFheading\n\uFEFFpayload\n", "-heading");
  assert.equal(result.text, "\uFEFF\uFEFFpayload\n");
  assert.equal(new TextDecoder().decode(Buffer.from(result.text)), "\uFEFFpayload\n");
});

nodeTest("terminal-newline preservation deliberately differs from Codex normalization", () => {
  // Reuse fixture 014's patch, but deliberately remove its input's final LF:
  // despite its name, the official no_newline.txt fixture has a terminal LF.
  assert.equal(
    applyPatch("no newline at end", "@@\n-no newline at end\n+first line\n+second line").text,
    "first line\nsecond line",
  );
  // Deleting the unterminated tail transfers its terminal state to the retained last line.
  assert.equal(applyPatch("keep\r\ntail", "@@\n-tail").text, "keep");
});

nodeTest("a final empty old line can stand for the terminating newline, as in Codex", () => {
  // Codex retries an unmatched chunk without a final empty old line, and without a
  // final empty new line (file_update.rs compute_replacements at rust-v0.155.1).
  assert.equal(
    applyPatch("def a():\n    pass\n", "@@\n def a():\n     pass\n+\n+def b():\n+    pass\n ").text,
    "def a():\n    pass\n\ndef b():\n    pass\n",
  );
  assert.equal(applyPatch("x\nold\n", "@@\n-old\n+new\n \n*** End of File").text, "x\nnew\n");
  // Only the old side ends with the empty line, so the new side keeps it as an addition.
  assert.equal(applyPatch("a\nb\n", "@@\n b\n \n+c").text, "a\nb\n\nc\n");
  assert.equal(applyPatch("a\nb", "@@\n-b\n+B\n-").text, "a\nB");
  // Intentional difference from Codex, which inserts at the search start: with no old
  // line left, the chunk follows this parser's additions-only rule and appends.
  assert.equal(applyPatch("a\nb\n", "@@\n \n+c").text, "a\nb\n\nc\n");
  assert.throws(() => applyPatch("a\n", "@@\n-missing\n+new\n "), /Requested text:\nmissing\n\n/);
  assertPatchError(
    () => applyPatch("x\n", "@@\n "),
    [/Could not find context in chunk 1 in the original source\./],
    [/Ambiguous/],
  );
});

nodeTest("a newline retry cannot turn a lone blank delete or context into an empty edit", () => {
  for (const kind of ["delete", "context"] as const) {
    assert.equal(withoutFinalNewline([{ kind, text: "" }]), undefined);
  }
  assert.throws(() => applyPatch("not blank\n", "-"), /Could not find context/);
  assert.equal(applyPatch("not blank\n\n", "-").text, "not blank\n");
});

nodeTest("pure additions append, including empty files and absent terminal newlines", () => {
  assert.equal(applyPatch("", "@@\n+first\n+second").text, "first\nsecond\n");
  assert.equal(applyPatch("one\r\ntwo", "@@\n+three\n+four").text, "one\r\ntwo\r\nthree\r\nfour");
  assert.equal(applyPatch("one", "@@\n+two\n@@\n+three").text, "one\ntwo\nthree");
  assert.equal(applyPatch("old", "@@\n-old\n+new\n@@\n+tail").text, "new\ntail");
  assert.equal(applyPatch("tail\n\n", "@@\n+new").text, "tail\n\nnew\n");
});

nodeTest("anchored pure additions insert after the anchor; EOF explicitly appends", () => {
  // Intentional difference from Codex: an explicit anchor selects the insertion
  // point, rather than merely validating an anchor and then appending anyway.
  const original = "head\r\ntail";
  assert.equal(applyPatch(original, "@@ head\n+middle").text, "head\r\nmiddle\r\ntail");
  assert.equal(
    applyPatch(original, "@@ head\n+last\n*** End of File").text,
    "head\r\ntail\r\nlast",
  );
});

nodeTest("EOF matches the actual tail and never falls back to an unrelated interior block", () => {
  assert.equal(
    applyPatch("old\nseparator\nold\n", "@@\n-old\n+new\n*** End of File").text,
    "old\nseparator\nnew\n",
  );
  assert.throws(
    () => applyPatch("old\ntail\n", "@@\n-old\n+new\n*** End of File"),
    /at end of file/,
  );
  assert.throws(
    () => applyPatch("old\nanchor\n", "@@ anchor\n-old\n+new\n*** End of File"),
    /at end of file/,
  );
  assert.throws(() => applyPatch("old\n\n", "@@\n-old\n+new\n*** End of File"), /at end of file/);
  assert.equal(applyPatch("old\n\n", "@@\n-old\n+new\n \n*** End of File").text, "new\n\n");
});

nodeTest("actual edits and context-only chunks consume original lines in source order", () => {
  for (const patch of [
    "@@\n-b\n+B\n@@\n-a\n+A", // reversed
    "@@\n a\n-b\n+B\n@@\n b\n-c\n+C", // context overlaps a consumed edit
    "@@\n a\n b\n@@\n-b\n+B", // a context-only chunk still advances
    "@@\n b\n+insert\n c\n@@\n-a\n+A", // cannot edit before a pure insertion
    "@@\n-a\n+A\n@@\n-A\n+again", // cannot match newly produced text
    "@@\n+tail\n@@\n-a\n+A", // cannot return to the interior after append
  ]) {
    assert.throws(() => applyPatch("a\nb\nc\n", patch), /Could not find/);
  }
  assert.equal(applyPatch("a\nb\nc\n", "@@\n-a\n+A\n@@\n-b\n+B").text, "A\nB\nc\n");
});

nodeTest(
  "ordered chunk sequences disambiguate repeated context when only one assignment fits",
  () => {
    const repeated = "first\nold\nsecond\nold\n";
    assert.equal(
      applyPatch(repeated, "@@\n-old\n+one\n@@\n-old\n+two").text,
      "first\none\nsecond\ntwo\n",
    );
    assert.equal(
      applyPatch(repeated, "@@\n-old\n+one\n@@\n-second\n+SECOND").text,
      "first\none\nSECOND\nold\n",
    );
    const sandwich = "top\n}\nmiddle\n}\nbottom\n";
    assert.equal(
      applyPatch(sandwich, "@@\n-top\n+TOP\n@@\n }\n+inserted\n@@\n-middle\n+MIDDLE").text,
      "TOP\n}\ninserted\nMIDDLE\n}\nbottom\n",
    );
    assertPatchError(
      () =>
        applyPatch(
          "top\n}\nalpha\n}\nmiddle\n}\n",
          "@@\n-top\n+TOP\n@@\n }\n+inserted\n@@\n-middle\n+MIDDLE",
        ),
      [/Ambiguous context in chunk 2: matches at lines 2, 4\./],
      [/matches at lines[^.]*\b6\b/],
    );
  },
);

nodeTest(
  "sequence disambiguation refuses non-unique assignments enabled by weaker tiers or newline retries",
  () => {
    // Alternative (line 3 exact `a`, line 4 trimmed ` b`) is valid under normalization rules.
    assertPatchError(
      () => applyPatch("a\nb\na\n b\n", "@@\n-a\n+A\n@@\n-b\n+B"),
      [/Ambiguous context in chunk 1: matches at lines 1, 3\./],
    );
    // Alternative (line 4 `a`, line 5 `b` via trailing-empty-line retry) is also valid.
    assertPatchError(
      () => applyPatch("a\nb\n\na\nb\n", "@@\n-a\n+A\n@@\n-b\n-"),
      [/Ambiguous context in chunk 1: matches at lines 1, 4\./],
    );
    // When a later exact hit shadows the weaker match in that suffix, only one ordered
    // assignment exists under exact-first matching rules, even across thousands of repeats.
    for (const repeats of [1, 5_000]) {
      const middle = "a\n".repeat(repeats);
      assert.equal(
        applyPatch(`a\nb\n${middle} b\nc\nb\n`, "@@\n-a\n+A\n@@\n-b\n+B\n@@\n-c\n+C").text,
        `A\nB\n${middle} b\nC\nb\n`,
      );
    }
  },
);

nodeTest(
  "sequence disambiguation preserves normalization-boundary gaps, numeric bounds, and anchored retries",
  () => {
    // Normalization-boundary gap with trailing-empty-line retry (fuzzyTailStart = 5).
    const retryBoundary = [
      "marker",
      "target",
      "",
      "marker",
      "filler",
      "  target",
      "",
      "stop",
      "target",
      ...Array.from({ length: 49_996 }, () => "pad"),
    ].join("\n");
    const retryUpdated = applyPatch(
      retryBoundary,
      "@@\n-marker\n+MARKER\n@@\n-target\n-\n+TARGET\n@@\n-stop\n+STOP",
    );
    assert.equal(
      retryUpdated.text.split("\n").slice(0, 9).join("\n"),
      "MARKER\nTARGET\nmarker\nfiller\n  target\n\nSTOP\ntarget\npad",
    );

    // Normalization-boundary gap with whitespace-matched successor (fuzzyTailStart = 4).
    const fuzzyBoundary = `X\nY\nX\nZ\nY \n${"Z\n".repeat(49_999)}`;
    assert.equal(
      applyPatch(fuzzyBoundary, "@@\n-X\n+A\n@@\n-Y\n+B").text.slice(0, 10),
      "A\nB\nX\nZ\nY ",
    );

    // Numeric anchor fallback cannot admit cursors before the fallback starts.
    assert.equal(
      applyPatch("X\n-1 +1 @@\nX\nC\n-1 +1 @@ \n", "@@\n-X\n+A\n@@ -1 +1 @@\n-C\n+D").text,
      "A\n-1 +1 @@\nX\nD\n-1 +1 @@ \n",
    );

    // Anchored trailing-empty-line retry pins immediately after the anchor rather than jumping to EOF.
    assertPatchError(
      () => applyPatch("X\nH\n\nX\n H\nC\n", "@@\n-X\n+Y\n@@ H\n-\n+K\n@@\n-C\n+D"),
      [/Ambiguous context in chunk 1: matches at lines 1, 4\./],
    );

    // A shortened exact-prefix retry must still model the full normalized pattern past fuzzyTailStart.
    const retryToFull = `X\na\nf\nX\n a\n\nstop\na\n${"z\n".repeat(49_996)}`;
    assertPatchError(
      () => applyPatch(retryToFull, "@@\n-X\n+A\n@@\n-a\n-\n+B\n@@\n-stop\n+STOP"),
      [/Ambiguous context in chunk 1: matches at lines 1, 4\./],
    );

    // Recovering a numeric header forbids a pinned empty retry on the following context step.
    assert.equal(
      applyPatch("X\n-1 +1 @@\n\nX\nend\n", "@@\n-X\n+A\n@@ -1 +1 @@\n-\n+B\n@@\n-end\n+END").text,
      "A\n-1 +1 @@\nB\nX\nEND\n",
    );
    assert.equal(
      applyPatch("X\n-1 +1 @@\nX\nend\n", "@@\n-X\n+A\n@@ -1 +1 @@\n-\n+B\n*** End of File").text,
      "A\n-1 +1 @@\nX\nend\nB\n",
    );

    // Best-effort diagnostics over large disjoint feasible intervals never spread onto the call stack.
    const largeDisjoint = `${"X\n".repeat(150_000)}Y\nX\nX\nX\nX\n Y\n${"Z\n".repeat(49_999)}`;
    assertPatchError(
      () => applyPatch(largeDisjoint, "@@\n-X\n+A\n@@\n-Y\n+B\n@@\n-missing\n+M"),
      [/Could not find context in chunk 3/, /Ambiguous context in chunk 1/],
    );
  },
);

nodeTest("bounded corrections do not restrict exact matching on a 150,000-line file", () => {
  const rows = Array.from({ length: 150_000 }, (_, i) => `export const value_${i} = ${i};\n`);
  const original = rows.join("");
  const result = applyPatch(
    original,
    "@@\n-export const value_149999 = 149999;\n+export const value_149999 = 0;",
  );
  assert.equal(result.text, original.replace("value_149999 = 149999", "value_149999 = 0"));
  assert.deepEqual(result.matches, [{ line: 150_000, strategy: "exact" }]);
  assert.throws(
    () => applyPatch(original, "@@\n- export const value_149999 = 149999;\n+changed"),
    /Corrected matching was skipped because the remaining source scope exceeds the corrected-matching size limits/,
  );
  // Exact anchoring narrows a large file to a small corrected-match suffix.
  assert.equal(
    applyPatch(
      original,
      "@@ export const value_149998 = 149998;\n- export const value_149999 = 149999;\n+changed",
    ).text,
    rows.slice(0, -1).join("") + "changed\n",
  );
});

nodeTest("EOF tail corrections work beyond the full-file correction budget", () => {
  const rows = Array.from({ length: 60_000 }, (_, i) => `export const value_${i} = ${i};\n`);
  const original = rows.join("");
  const result = applyPatch(
    original,
    "@@\n- export const value_59999 = 59999;\n+changed\n*** End of File",
  );
  assert.equal(result.text, rows.slice(0, -1).join("") + "changed\n");
  assert.deepEqual(result.matches, [{ line: 60_000, strategy: "whitespace" }]);

  const wide = `${"x".repeat(1_000_001)}\n  old\n`;
  const corrected = applyPatch(wide, "@@\n-old\n+new\n*** End of File");
  assert.equal(corrected.text, `${"x".repeat(1_000_001)}\nnew\n`);
  assert.deepEqual(corrected.matches, [{ line: 2, strategy: "whitespace" }]);
});

nodeTest("long repeated exact and multi-line context stays linear without argument spreads", () => {
  const repeated = "repeat\n".repeat(150_000);
  const original = `${repeated}unique end\n`;
  const context = " repeat\n".repeat(25_000);
  assert.equal(
    applyPatch(original, `@@\n${context}-unique end\n+changed`).text,
    `${repeated}changed\n`,
  );
  assert.throws(
    () => applyPatch(original, "@@\n-repeat\n+changed"),
    /Ambiguous context in chunk 1: matches at lines 1, 2, 3, 4 and 149996 more\./,
  );
  const multiLinePattern = ["-repeat", ...Array.from({ length: 24_999 }, () => " repeat")].join(
    "\n",
  );
  assertPatchError(
    () => applyPatch(repeated, `@@\n${multiLinePattern}\n+changed`),
    [/Ambiguous context in chunk 1: matches at lines 1, 2, 3, 4/],
  );
});

nodeTest("retains the existing net-expansion bound for updates", () => {
  assert.throws(
    () => applyPatch("old\n", "@@\n+" + "x".repeat(8 * 1024 * 1024 + 1)),
    /expand the file/,
  );
});

nodeTest(
  "closestPatchWindow handles overfull buckets, non-distinctive repeats, tail budget spread, unvoted fallbacks, and BOM parity",
  () => {
    const wholeScope = { start: 0, scopedChars: 0 };

    // Repeated non-distinctive pattern lines still locate the match via sampled fallback.
    assert.equal(
      closestPatchWindow(
        ["x".repeat(2_000_001), "similar text?", "similar text?"],
        ["similar text", "similar text"],
        wholeScope,
      )?.start,
      1,
    );

    // Overfull vote buckets (>64 ties) select the earliest tied start.
    assert.deepEqual(
      closestPatchWindow(
        ["x".repeat(2_000_001), ...Array<string>(160).fill("same line")],
        ["same line"],
        wholeScope,
      ),
      { start: 1, score: 1, sampled: true },
    );

    // Fallback spread reaches the tail before heavy head windows exhaust budget, preferring earliest on ties.
    const wanted = "a".repeat(40);
    const near = `${wanted.slice(1)}?`;
    const heavy = ["x".repeat(124_999), "x".repeat(125_000)];
    assert.equal(
      closestPatchWindow(
        [...Array.from({ length: 11 }, () => heavy).flat(), near, near],
        [wanted, wanted],
        wholeScope,
      )?.start,
      22,
    );
    assert.equal(
      closestPatchWindow(
        ["x".repeat(2_000_001), near, near, "z", near, near],
        [wanted, wanted],
        wholeScope,
      )?.start,
      1,
    );

    // Fallback scoring reaches a better unvoted candidate when a voted hit fails similarity.
    assert.equal(
      closestPatchWindow(
        ["distinct", "z".repeat(500), "x".repeat(2_000_001), "distinc!", "a".repeat(39) + "?"],
        ["distinct", "a".repeat(40)],
        wholeScope,
      )?.start,
      3,
    );

    // Closest-window scoring keeps literal U+FEFF for interior candidates and matches the rolling BOM scorer.
    const bomLines = ["abcdef", ...Array<string>(7).fill("unrelated"), "\uFEFFabcdeg", "unrelated"];
    assert.throws(
      () => applyPatch("\uFEFF" + bomLines.join("\n"), "-\uFEFFabcdeh\n+new"),
      /Closest match in scope \(lines 9-9, 83% similar\):\n\uFEFFabcdeg/,
    );
    const boundaryPattern = ["alpha", "beta", "gamma"];
    const bomPattern = ["\uFEFF  alpha", "beta", "gamma"];
    const head = ["different", "beta?", "gamma?"];
    const small = closestPatchWindow(
      [...head, ...boundaryPattern],
      bomPattern,
      wholeScope,
      boundaryPattern,
    );
    assert.equal(small?.start, head.length);
    assert(small.score < 1);
    const filler = Array<string>(6_000).fill("z".repeat(120));
    const large = closestPatchWindow(
      [...head, ...filler, ...boundaryPattern],
      bomPattern,
      wholeScope,
      boundaryPattern,
    );
    assert.deepEqual(large, { ...small, start: head.length + filler.length });
  },
);
