import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { applyTargetedEdits, type TargetedEdit } from "../src/apply-edits.ts";
import { matchExcerpt } from "../src/editing/ambiguity.ts";
import { missingEditMessage } from "../src/editing/diagnostics.ts";
import { parsePatch } from "../src/patch/parser.ts";
import { applyPatchUpdate } from "../src/patch/update.ts";

function errorMessageOf(run: () => unknown): string {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof Error, "Expected call to throw an Error");
  return caught.message;
}

function parseLineJson(error: string, prefix: string): string {
  const line = error.split("\n").find((entry) => entry.startsWith(prefix));
  assert(line !== undefined, `Expected line starting with ${JSON.stringify(prefix)} in:\n${error}`);
  const parsed: unknown = JSON.parse(line.slice(prefix.length));
  assert.equal(typeof parsed, "string");
  return String(parsed);
}

nodeTest("suffix retries preserve CRLF when the original anchor consumes the LF", () => {
  const original = "same\r\nTARGET\r\nONE\r\nsame\r\nTARGET\r\nTWO\r\n";
  const error = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "TARGET\r", newText: "REPLACED\r\n" }], "crlf.txt"),
  );
  const anchor = parseLineJson(error, "Suffix retry for line 2: ");
  const newText = parseLineJson(error, "newText for line 2: ");
  assert.match(error, /keep the added prefix or suffix in newText:/);
  assert.equal(anchor, "TARGET\r\nONE");
  assert.equal(newText, "REPLACED\r\nONE");
  const retried = applyTargetedEdits(original, [{ oldText: anchor, newText }], "crlf.txt");
  assert.equal(retried.text, "same\r\nREPLACED\r\nONE\r\nsame\r\nTARGET\r\nTWO\r\n");
});

nodeTest("prefix retries cannot add a trailing newline to a CRLF-half deletion", () => {
  const original = "headA\r\nTARGET\r\nbody\r\nheadB\r\nTARGET\r\nbody\r\n";
  const deleted = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "TARGET\r", newText: "" }], "crlf.txt"),
  );
  assert.doesNotMatch(deleted, /Retry for line 2:/);
  assert.doesNotMatch(deleted, /Retry for line 5:/);

  const nonEmpty = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "TARGET\r", newText: "X" }], "crlf.txt"),
  );
  const anchor = parseLineJson(nonEmpty, "Retry for line 2: ");
  const newText = parseLineJson(nonEmpty, "newText for line 2: ");
  const retried = applyTargetedEdits(original, [{ oldText: anchor, newText }], "crlf.txt");
  assert.equal(retried.text, "headA\r\nX\nbody\r\nheadB\r\nTARGET\r\nbody\r\n");
});

nodeTest("suffix retries cannot add a leading newline to a CRLF-half deletion", () => {
  const original = "same\r\nTARGET\r\nONE\r\nsame\r\nTARGET\r\nTWO\r\n";
  const error = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "\nTARGET", newText: "" }], "crlf.txt"),
  );
  assert.match(error, /Line 1: nothing unique above it|Line 2: nothing unique above it/);
  assert.doesNotMatch(error, /Suffix retry for line/);
});

nodeTest("missing-tail diagnostics clip the last available line", () => {
  const longLine = "x".repeat(1_500);
  const single = matchExcerpt([longLine], [longLine, "missing tail"], 0.8);
  assert.equal(single.start, 0);
  assert.equal(single.end, 1);
  assert.equal(single.diff, 1);
  assert.equal(single.clipped, true);
  assert.equal(single.complete, false);
  assert.equal(single.text.length > 0, true);
  assert.equal(single.text.length <= 1_200, true);

  const multi = matchExcerpt(["short", longLine], ["short", longLine, "missing tail"], 0.8);
  assert.equal(multi.start, 1);
  assert.equal(multi.end, 2);
  assert.equal(multi.diff, 2);
  assert.equal(multi.clipped, true);
  assert.equal(multi.complete, false);
  assert.equal(multi.text.length > 0, true);
  assert.equal(multi.text.length <= 1_200, true);

  const patch = parsePatch(
    [
      "*** Begin Patch",
      "*** Update File: file.txt",
      "@@",
      " head",
      ` ${longLine}`,
      "-missing tail",
      "+added tail",
      "*** End of File",
      "*** End Patch",
    ].join("\n"),
  );
  const update = patch.operations[0];
  assert(update !== undefined && update.kind === "update");
  const patchError = errorMessageOf(() => applyPatchUpdate(`head\n${longLine}\n`, update));
  assert.match(patchError, /\[Showing lines 2-2 of original source lines 1-2\.\]/);
  assert.match(patchError, /\[Excerpt truncated\.\]/);
  assert.match(patchError, /Source ended after line 2\./);
  assert.equal(patchError.includes("x".repeat(100)), true);
});

nodeTest("ambiguity explains when its context cannot be used as a retry", () => {
  const sharedPrefix = "p".repeat(1_250);
  const original = `${sharedPrefix}TARGET alpha\n${sharedPrefix}TARGET beta\n`;
  const noRetry = errorMessageOf(() =>
    applyTargetedEdits(
      original,
      [{ oldText: "TARGET", newText: "!", insert: "after" }],
      "file.txt",
    ),
  );
  assert.match(noRetry, /oldText matched 2 locations/);
  assert.match(noRetry, /Context for line 1 \(not a retry string\):/);
  assert.match(noRetry, /Context for line 2 \(not a retry string\):/);
  assert.match(noRetry, /No retry string is available within the excerpt budget/);
  assert.doesNotMatch(noRetry, /Use a retry string/);

  const withRetry = errorMessageOf(() =>
    applyTargetedEdits(
      "first = TARGET\nsecond = TARGET\n",
      [{ oldText: "TARGET", newText: "!", insert: "after" }],
      "file.txt",
    ),
  );
  assert.match(
    withRetry,
    /Use a retry string as oldText with insert: "after" without changing newText:/,
  );
  assert.match(withRetry, /Retry for line 1: "first = TARGET"/);

  const repeatedEnd = `${"same\n".repeat(9)}END alpha\n${"same\n".repeat(9)}END beta\n`;
  const endNoRetry = errorMessageOf(() =>
    applyTargetedEdits(
      `START\n${repeatedEnd}`,
      [{ oldText: "START\n", endText: "END", newText: "DONE" }],
      "file.txt",
    ),
  );
  assert.match(endNoRetry, /endText matched 2 locations/);
  assert.match(endNoRetry, /No retry string is available within the excerpt budget/);
  assert.doesNotMatch(endNoRetry, /Use a retry string/);
});

nodeTest("range matching ignores earlier and straddling end anchors", () => {
  const manyBefore = `${"END\n".repeat(10_005)}START\n`;
  const beforeError = errorMessageOf(() =>
    applyTargetedEdits(
      manyBefore,
      [{ oldText: "START\n", endText: "END\n", newText: "DONE\n" }],
      "file.txt",
    ),
  );
  assert.match(
    beforeError,
    /edits\[0\]\.endText must match after oldText in file\.txt \(oldText line 10006, endText line 1\)/,
  );
  assert.doesNotMatch(beforeError, /matched more than 10,000 locations/);

  const manyWithSuffix = `${"END\n".repeat(10_005)}START_END\n`;
  const suffixError = errorMessageOf(() =>
    applyTargetedEdits(
      manyWithSuffix,
      [{ oldText: "START_END\n", endText: "END\n", newText: "DONE\n" }],
      "file.txt",
    ),
  );
  assert.match(
    suffixError,
    /edits\[0\]\.endText already matches the end of oldText in file\.txt \(oldText line 10006, endText line 10006\)/,
  );
  assert.doesNotMatch(suffixError, /matched more than 10,000 locations/);

  const manyNormalizedInStart = "“END”\n".repeat(10_001);
  const normalizedSuffixError = errorMessageOf(() =>
    applyTargetedEdits(
      manyNormalizedInStart,
      [{ oldText: manyNormalizedInStart, endText: '"END"\n', newText: "DONE\n" }],
      "file.txt",
    ),
  );
  assert.match(
    normalizedSuffixError,
    /edits\[0\]\.endText already matches the end of oldText in file\.txt \(oldText line 1, endText line 10001\)/,
  );
  assert.doesNotMatch(normalizedSuffixError, /matched more than 10,000 locations/);

  const exactStraddle = errorMessageOf(() =>
    applyTargetedEdits(
      "START_END\n",
      [{ oldText: "START_", endText: "_END", newText: "DONE" }],
      "file.txt",
    ),
  );
  assert.match(
    exactStraddle,
    /edits\[0\]\.endText must match after oldText in file\.txt \(oldText line 1, endText line 1\)/,
  );
  assert.doesNotMatch(exactStraddle, /Could not find/);

  const normalizedStraddle = errorMessageOf(() =>
    applyTargetedEdits(
      "START\n  “STOP”\n",
      [{ oldText: "START\n  ", endText: '  "STOP"', newText: "DONE" }],
      "file.txt",
    ),
  );
  assert.match(
    normalizedStraddle,
    /edits\[0\]\.endText must match after oldText in file\.txt \(oldText line 1, endText line 2\)/,
  );

  const indentOnlyPartial = errorMessageOf(() =>
    applyTargetedEdits(
      "START\n  “STOP”\n",
      [{ oldText: "START\n  ", endText: '"STOP"', newText: "DONE" }],
      "file.txt",
    ),
  );
  assert.match(indentOnlyPartial, /Could not find edits\[0\]\.endText/);
});

nodeTest("batch and sequential replacements agree on CRLF, CR, and mixed line endings", () => {
  const cases = [
    {
      name: "CRLF out-of-order plain edits",
      original: "alpha one\r\nbeta two\r\ngamma three\r\ndelta four\r\n",
      edits: [
        { oldText: "delta four", newText: "DELTA_4" },
        { oldText: "alpha one", newText: "ALPHA_1" },
        { oldText: "beta two", newText: "" },
      ] satisfies TargetedEdit[],
    },
    {
      name: "CR-only file plain edits",
      original: "first line\rsecond line\rthird line\r",
      edits: [
        { oldText: "third", newText: "3rd" },
        { oldText: "first", newText: "1st" },
      ] satisfies TargetedEdit[],
    },
    {
      name: "mixed-EOL out-of-order plain edits",
      original: "alpha one\r\nbeta two\ngamma three\rdelta four\r\n",
      edits: [
        { oldText: "delta four", newText: "DELTA_4" },
        { oldText: "beta two", newText: "BETA_2" },
      ] satisfies TargetedEdit[],
    },
  ];
  for (const fixture of cases) {
    const fast = applyTargetedEdits(fixture.original, fixture.edits, `${fixture.name}.txt`);
    const sequential = applyTargetedEdits(
      fixture.original,
      fixture.edits.map((edit): TargetedEdit => ({
        oldText: edit.oldText,
        newText: edit.newText,
        all: false,
      })),
      `${fixture.name}.txt`,
    );
    assert.deepEqual(fast, sequential);
  }

  const interactingOriginal = "left_a\r\nright_b\r\n";
  const interactingEdits: TargetedEdit[] = [
    { oldText: "left_a", newText: "left_right_b" },
    { oldText: "right_b", newText: "DONE" },
  ];
  assert.equal(
    errorMessageOf(() => applyTargetedEdits(interactingOriginal, interactingEdits, "crlf.txt")),
    errorMessageOf(() =>
      applyTargetedEdits(
        interactingOriginal,
        interactingEdits.map((edit): TargetedEdit => ({
          oldText: edit.oldText,
          newText: edit.newText,
          all: false,
        })),
        "crlf.txt",
      ),
    ),
  );
});

nodeTest("late insertions and malformed edits keep batch and sequential semantics", () => {
  const lines = Array.from({ length: 1_000 }, (_, i) => `const item_${i} = ${i};`);
  const original = `${lines.join("\n")}\n`;
  const plainEdits: TargetedEdit[] = Array.from({ length: 50 }, (_, i) => ({
    oldText: `const item_${i} = ${i};`,
    newText: `const item_${i} = ${i + 1000};`,
  }));
  const mixedWithInsertLast: TargetedEdit[] = [
    ...plainEdits,
    { oldText: "const item_999 = 999;", newText: "\n// tail", insert: "after" },
  ];
  const fastResult = applyTargetedEdits(original, mixedWithInsertLast, "file.ts");
  const sequentialResult = applyTargetedEdits(
    original,
    mixedWithInsertLast.map((edit): TargetedEdit =>
      edit.insert === undefined
        ? { oldText: edit.oldText, newText: edit.newText, all: false }
        : edit,
    ),
    "file.ts",
  );
  assert.deepEqual(fastResult, sequentialResult);

  const invalidLast: TargetedEdit[] = [...plainEdits, { oldText: "", newText: "bad" }];
  const invalidError = errorMessageOf(() => applyTargetedEdits(original, invalidLast, "file.ts"));
  assert.match(invalidError, /edits\[50\]\.oldText must not be empty/);
});

nodeTest("large Unicode missing-match diagnostics retain the sampled location", () => {
  const decoyLine = "abc_def_ghi ".repeat(75);
  const targetBlock = Array.from(
    { length: 200 },
    (_, i) => `const café_entry_${i} = "${"z".repeat(240)}";`,
  );
  const contentWithTarget = [...Array.from({ length: 700 }, () => decoyLine), ...targetBlock].join(
    "\n",
  );
  const pattern = targetBlock
    .map((line, i) => (i === 100 ? line.replace("café", "thé") : line))
    .join("\n");

  const matchedError = missingEditMessage(contentWithTarget, {
    index: 0,
    path: "unicode.ts",
    oldText: pattern,
    newText: "updated",
  });
  assert.match(matchedError, /Could not find edits\[0\]\.oldText in unicode\.ts\./);
  assert.match(matchedError, /Similar sampled block is lines 701-900/);

  const content = Array.from({ length: 900 }, () => decoyLine).join("\n");

  for (const length of [10, 200]) {
    const message = missingEditMessage(content, {
      index: 0,
      path: "unicode.ts",
      oldText: Array.from({ length }, () => "é").join("\n"),
      newText: "updated",
    });
    assert.match(message, /Could not find edits\[0\]\.oldText in unicode\.ts\./);
    assert.doesNotMatch(message, /Similar sampled block/);
  }
});

nodeTest("similar-block retry advice depends on whether the block is unique in scope", () => {
  const repeatedLf = missingEditMessage(
    "const answer = 42;\nconst other = 1;\nconst answer = 42;\n",
    {
      index: 0,
      path: "file.ts",
      oldText: "const answer = 41;",
      newText: "const answer = 43;",
    },
  );
  assert.match(repeatedLf, /Closest block is lines 1-1/);
  assert.match(repeatedLf, /not unique/);
  assert.match(repeatedLf, /distinguishing/);
  assert.doesNotMatch(repeatedLf, /Use the actual block above as oldText/);

  const repeatedCrlf = missingEditMessage(
    "alpha = 1;\r\nbeta = 2;\r\nsep;\r\nalpha = 1;\r\nbeta = 2;\r\n",
    {
      index: 0,
      path: "crlf.ts",
      oldText: "alpha = 1;\nbeta = 3;",
      newText: "done",
    },
  );
  assert.match(repeatedCrlf, /not unique/);
  assert.doesNotMatch(repeatedCrlf, /Use the actual block above as oldText/);

  const uniqueCrlf = missingEditMessage(
    "alpha = 1;\r\nbeta = 2;\r\nsep;\r\ngamma = 3;\r\ndelta = 4;\r\n",
    {
      index: 0,
      path: "crlf.ts",
      oldText: "alpha = 1;\nbeta = 9;",
      newText: "done",
    },
  );
  assert.match(uniqueCrlf, /Use the actual block above as oldText and retry\./);

  const scopedContent = "const end = 42;\nSTART\nconst end = 42;\n";
  const scopeStart = scopedContent.indexOf("START\n") + "START\n".length;
  const scopedUnique = missingEditMessage(scopedContent, {
    index: 0,
    path: "file.ts",
    oldText: "const end = 41;",
    newText: "",
    field: "endText",
    mode: "range",
    searchFromOffset: scopeStart,
  });
  assert.match(scopedUnique, /Use the actual block above as endText and retry\./);

  const scopedDuplicated = missingEditMessage("START\nconst end = 42;\nmiddle\nconst end = 42;\n", {
    index: 0,
    path: "file.ts",
    oldText: "const end = 41;",
    newText: "",
    field: "endText",
    mode: "range",
    searchFromOffset: "START\n".length,
  });
  assert.match(scopedDuplicated, /not unique/);
  assert.doesNotMatch(scopedDuplicated, /Use the actual block above as endText/);
});

nodeTest("exact ambiguity never returns a retry split at an emoji", () => {
  const original = "😺ptarget\n" + "qtarget\n".repeat(9999);
  const error = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "target", newText: "done" }], "file"),
  );
  const oldText = parseLineJson(error, "Retry for line 1: ");
  const newText = parseLineJson(error, "newText for line 1: ");
  assert(oldText.isWellFormed() && newText.isWellFormed());
  assert.equal(
    applyTargetedEdits(original, [{ oldText, newText }], "file").text,
    original.replace("😺ptarget", "😺pdone"),
  );
});

nodeTest("ambiguity does not offer retry anchors that exceed the encoded excerpt budget", () => {
  const heading = `one${'"'.repeat(750)}`;
  const source = `${heading}\n“target”\ntwo${'"'.repeat(750)}\n“target”\n`;
  const error = errorMessageOf(() =>
    applyTargetedEdits(source, [{ oldText: '"target"', newText: "done" }], "file"),
  );
  assert.match(error, /matched 2 locations/);
  assert.doesNotMatch(error, /Retry for line 2: "one/);
});

nodeTest("ambiguity separates the mid-line prefix from above-line CR context", () => {
  const source = "one\rsame\rpre target\rtwo\rsame\rpre target\r";
  const error = errorMessageOf(() =>
    applyTargetedEdits(source, [{ oldText: "target", newText: "done" }], "file"),
  );
  assert.match(error, /Above line 3 \(lines 1-2\):\none\nsame\nBefore the match on line 3:\npre /);
  assert.doesNotMatch(error, /\r/);
  const oldText = parseLineJson(error, "Retry for line 3: ");
  const newText = parseLineJson(error, "newText for line 3: ");
  assert.equal(
    applyTargetedEdits(source, [{ oldText, newText }], "file").text,
    "one\rsame\rpre done\rtwo\rsame\rpre target\r",
  );
});

nodeTest("mixed prefix and suffix ambiguity recipes tell callers to keep either side", () => {
  const source = "TARGET one\nheading\nTARGET two\n";
  const error = errorMessageOf(() =>
    applyTargetedEdits(source, [{ oldText: "TARGET", newText: "done" }], "file"),
  );
  assert.match(error, /keep the added prefix or suffix in newText:/);
  assert.equal(parseLineJson(error, "Suffix retry for line 1: "), "TARGET one");
  assert.equal(parseLineJson(error, "Retry for line 3: "), "heading\nTARGET");
});

nodeTest("suffix-only ambiguity recipes tell callers to keep the suffix", () => {
  const heading = "same\n".repeat(9);
  const source = `${heading}TARGET one\n${heading}TARGET two\n`;
  const error = errorMessageOf(() =>
    applyTargetedEdits(source, [{ oldText: "TARGET", newText: "done" }], "file"),
  );
  assert.match(error, /keep the added suffix in newText:/);
  assert.equal(parseLineJson(error, "Suffix retry for line 10: "), "TARGET one");
  assert.equal(parseLineJson(error, "Suffix retry for line 20: "), "TARGET two");
});
