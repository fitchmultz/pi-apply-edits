import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  link,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { test as nodeTest } from "node:test";
import { matchExcerpt } from "../src/editing/ambiguity.ts";
import {
  MAX_BATCH_FILES,
  type MutationInput,
  type ReadonlyEditingExecution,
  type TargetedEdit,
} from "../src/editing/contracts.ts";
import { missingEditMessage } from "../src/editing/diagnostics.ts";
import { replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import { planFile } from "../src/editing/planning.ts";
import {
  buildEditingSubject,
  formatEditingReceipt,
  preparePreview,
} from "../src/editing/schemas.ts";
import { applyTargetedEdits } from "../src/editing/targeted.ts";
import { validateBatch } from "../src/editing/validation.ts";
import { parsePatch } from "../src/patch/parser.ts";
import { applyPatchUpdate } from "../src/patch/update.ts";
import { inTemporaryDirectory } from "./editing-support.ts";
import { withRacingEditing } from "./racing.ts";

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

nodeTest("#026 suffixedReplacement drops consumed LF on CRLF-half suffix retries", () => {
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

nodeTest("#026 prefixRetryIsFaithful rejects CRLF-half deletion that gains a trailing EOL", () => {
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

nodeTest("#026 suffixRetryIsFaithful rejects CRLF-half deletion that gains a leading EOL", () => {
  const original = "same\r\nTARGET\r\nONE\r\nsame\r\nTARGET\r\nTWO\r\n";
  const error = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "\nTARGET", newText: "" }], "crlf.txt"),
  );
  assert.match(error, /Line 1: nothing unique above it|Line 2: nothing unique above it/);
  assert.doesNotMatch(error, /Suffix retry for line/);
});

nodeTest("#027 focusedExcerpt clips over-budget tail when diff equals actual.length", () => {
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

nodeTest("#028 ambiguity guidance omits retry header when no retry recipe is emitted", () => {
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

nodeTest("#029 endMatchAfter handles >10,000 earlier hits and straddling endText", () => {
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

nodeTest("#030 independent multi-edits on CRLF/CR/mixed files match sequential output", () => {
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

nodeTest("#031 exactSpans pre-pass handles late non-plain edits without changing semantics", () => {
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

nodeTest("#032 non-ASCII 900x900 + 200-line diagnostic stays bounded and fast", () => {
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

  const startedMatching = performance.now();
  const matchedError = missingEditMessage(contentWithTarget, {
    index: 0,
    path: "unicode.ts",
    oldText: pattern,
    newText: "updated",
  });
  const elapsedMatching = performance.now() - startedMatching;
  assert.equal(elapsedMatching < 2_000, true, `took ${elapsedMatching.toFixed(1)}ms`);
  assert.match(matchedError, /Could not find edits\[0\]\.oldText in unicode\.ts\./);
  assert.match(matchedError, /Similar sampled block is lines 701-900/);

  const content = Array.from({ length: 900 }, () => decoyLine).join("\n");

  const tinyUnicodePattern = Array.from({ length: 200 }, () => "é").join("\n");
  const startedTiny = performance.now();
  const tinyError = missingEditMessage(content, {
    index: 0,
    path: "unicode.ts",
    oldText: tinyUnicodePattern,
    newText: "updated",
  });
  const elapsedTiny = performance.now() - startedTiny;
  assert.equal(elapsedTiny < 2_000, true, `took ${elapsedTiny.toFixed(1)}ms`);
  assert.match(tinyError, /Could not find edits\[0\]\.oldText in unicode\.ts\./);

  const shortUnicodePattern = Array.from({ length: 10 }, () => "é").join("\n");
  const startedShort = performance.now();
  const shortError = missingEditMessage(content, {
    index: 0,
    path: "unicode.ts",
    oldText: shortUnicodePattern,
    newText: "updated",
  });
  const elapsedShort = performance.now() - startedShort;
  assert.equal(elapsedShort < 2_000, true, `took ${elapsedShort.toFixed(1)}ms`);
  assert.match(shortError, /Could not find edits\[0\]\.oldText in unicode\.ts\./);
});

nodeTest("#033 closestBlockHint warns when shown block is duplicated in scope", () => {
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

nodeTest("#034 validateBatch rejects sparse-array holes and non-objects cleanly", () => {
  const leadingHole: MutationInput[] = [];
  leadingHole[1] = { kind: "delete", path: "a.txt" };
  assert.throws(
    () => validateBatch(leadingHole),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.equal(error instanceof TypeError, false);
      assert.match(error.message, /files\[0\]: File mutation input must be an object/);
      return true;
    },
  );

  const trailingHole: MutationInput[] = [{ kind: "delete", path: "a.txt" }];
  trailingHole.length = 2;
  assert.throws(
    () => validateBatch(trailingHole),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.equal(error instanceof TypeError, false);
      assert.match(error.message, /files\[1\]: File mutation input must be an object/);
      return true;
    },
  );

  const invalidEntries: readonly unknown[] = [null, "text", []];
  for (const item of invalidEntries) {
    assert.throws(
      () => Reflect.apply(validateBatch, undefined, [[item]]),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.equal(error instanceof TypeError, false);
        assert.match(error.message, /files\[0\]: File mutation input must be an object/);
        return true;
      },
    );
  }
});

nodeTest(
  "#035 schemas: preparePreview, buildEditingSubject, custom truncatePreview, preview failure summary",
  () => {
    assert.deepEqual(preparePreview({ preview: "TRUE", keep: 1 }), { keep: 1, preview: true });
    assert.deepEqual(preparePreview({ preview: "0", keep: 1 }), { keep: 1, preview: false });
    assert.deepEqual(preparePreview({ preview: null, keep: 1 }), { keep: 1, preview: null });
    assert.deepEqual(preparePreview({ keep: 1 }), { keep: 1 });
    assert.throws(() => preparePreview({ preview: "maybe" }), /preview must be a boolean/);

    assert.deepEqual(
      buildEditingSubject("replace_text", {
        files: JSON.stringify([
          { path: "a.ts", edits: [] },
          { path: "b.ts", edits: [] },
        ]),
        preview: "true",
      }),
      { count: 2, preview: true, paths: ["a.ts", "b.ts"] },
    );
    assert.deepEqual(
      buildEditingSubject("replace_text", {
        files: { path: "single.ts", edits: [] },
      }),
      { count: 1, paths: ["single.ts"] },
    );
    assert.deepEqual(
      buildEditingSubject("write_files", {
        files: JSON.stringify({ path: "out.ts", content: "x", mode: "create" }),
      }),
      { count: 1, paths: ["out.ts"] },
    );
    assert.deepEqual(buildEditingSubject("write_files", { files: "{not-json" }), {});

    const previewExecution: ReadonlyEditingExecution = {
      summary: "Previewed 1 file",
      details: {
        preview: true,
        modifiedFiles: [],
        files: [
          {
            path: "file.ts",
            operation: "edit",
            status: "unattempted",
            preview: true,
            editsRequested: 1,
            editsApplied: 1,
            matches: [],
            diff: "-old\n+new\n",
            diffTruncated: false,
            warnings: [],
          },
        ],
      },
    };
    const oversizedCustom = formatEditingReceipt(previewExecution, {
      maxPreviewBytes: 40,
      truncatePreview: () => ({
        content: `head line\n${"z".repeat(200)}\ntail line`,
        truncated: false,
      }),
    });
    assert.equal(oversizedCustom.previewDiffTruncated, true);
    assert.equal(oversizedCustom.structuredReceipt.previewDiffTruncated, true);
    assert.match(oversizedCustom.previewDiff ?? "", /^head line\n\[Preview truncated\./);
    assert.equal((oversizedCustom.previewDiff ?? "").includes("z".repeat(50)), false);

    const customTruncated = formatEditingReceipt(previewExecution, {
      maxPreviewBytes: 200,
      truncatePreview: () => ({ content: "short", truncated: true }),
    });
    assert.equal(customTruncated.previewDiffTruncated, true);
    assert.match(customTruncated.previewDiff ?? "", /^short\n\[Preview truncated\./);

    const customSmall = formatEditingReceipt(previewExecution, {
      maxPreviewBytes: 200,
      truncatePreview: () => ({ content: "short", truncated: false }),
    });
    assert.equal(customSmall.previewDiff, "short");
    assert.equal(customSmall.previewDiffTruncated, undefined);

    const previewFailed: ReadonlyEditingExecution = {
      summary: "Could not find edits[0].oldText",
      details: {
        preview: true,
        modifiedFiles: [],
        error: "Could not find edits[0].oldText",
        files: [
          {
            path: "file.ts",
            operation: "edit",
            status: "failed",
            preview: true,
            editsRequested: 1,
            editsApplied: 0,
            matches: [],
            diff: "",
            diffTruncated: false,
            warnings: [],
          },
        ],
      },
    };
    const formattedPreviewFailure = formatEditingReceipt(previewFailed);
    assert.equal(formattedPreviewFailure.isError, true);
    assert.equal(
      formattedPreviewFailure.structuredReceipt.summary,
      "Preview failed. files[0] failed. No files written. Inspect error before retrying.",
    );

    const previewEmptyFailed: ReadonlyEditingExecution = {
      summary: "Invalid request",
      details: {
        preview: true,
        modifiedFiles: [],
        error: "Invalid request",
        files: [],
      },
    };
    assert.equal(
      formatEditingReceipt(previewEmptyFailed).structuredReceipt.summary,
      "Preview failed. No files written. Inspect error before retrying.",
    );

    const writeFailed: ReadonlyEditingExecution = {
      summary: "Could not find edits[0].oldText",
      details: {
        modifiedFiles: [],
        error: "Could not find edits[0].oldText",
        files: [
          {
            path: "file.ts",
            operation: "edit",
            status: "failed",
            editsRequested: 1,
            editsApplied: 0,
            matches: [],
            diff: "",
            diffTruncated: false,
            warnings: [],
          },
        ],
      },
    };
    assert.equal(
      formatEditingReceipt(writeFailed).structuredReceipt.summary,
      "Editing failed (0 verified committed paths). files[0] failed. Inspect error before retrying.",
    );
  },
);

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

nodeTest(
  "oversized encoded retry anchors are rejected before searching for their occurrences",
  (t) => {
    const heading = `one${'"'.repeat(750)}`;
    const source = `${heading}\n“target”\ntwo${'"'.repeat(750)}\n“target”\n`;
    const indexOf = t.mock.method(String.prototype, "indexOf");
    const error = errorMessageOf(() =>
      applyTargetedEdits(source, [{ oldText: '"target"', newText: "done" }], "file"),
    );
    const checked = indexOf.mock.calls.some(
      ({ arguments: [text] }) => text === heading + "\n“target”",
    );
    indexOf.mock.restore();
    assert.match(error, /matched 2 locations/);
    assert.doesNotMatch(error, /Retry for line 2: "one/);
    assert.equal(checked, false);
  },
);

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

nodeTest("a patch move refuses a source changed after the entry move was planned", async (t) => {
  await inTemporaryDirectory(async (directory) => {
    const cwd = await realpath(directory);
    const source = join(cwd, "source");
    const saved = join(cwd, "saved");
    const destination = join(cwd, "destination");
    const patch = parsePatch(
      "*** Begin Patch\n*** Update File: source\n*** Move to: destination\n@@\n-before\n+after\n*** End Patch",
    ).operations[0];
    assert(patch?.kind === "update");
    const lstat = nodeFs.promises.lstat;
    for (const change of [
      "missing",
      "replaced",
      "symlink",
      "in-place",
      "permissions",
      "hardlink",
      "ambiguous-hardlink",
    ] as const) {
      await writeFile(source, "before\n", { mode: 0o600 });
      const ambiguous = change === "ambiguous-hardlink";
      let current = "before\n";
      if (change === "in-place") {
        current += "external change\n";
      } else if (ambiguous) {
        current += "before\n";
      }
      let raced = false;
      const hook = t.mock.method(
        nodeFs.promises,
        "lstat",
        async (...args: Parameters<typeof lstat>) => {
          if (args[0] === destination && !raced) {
            raced = true;
            switch (change) {
              case "in-place":
                await writeFile(source, current);
                break;
              case "permissions":
                await chmod(source, 0o400);
                break;
              case "hardlink":
              case "ambiguous-hardlink":
                if (ambiguous) {
                  await writeFile(source, current);
                }
                await link(source, saved);
                break;
              case "missing":
              case "replaced":
              case "symlink":
                await rename(source, saved);
                if (change === "replaced") {
                  await writeFile(source, "before\nbefore\n");
                } else if (change === "symlink") {
                  await symlink(saved, source);
                }
            }
          }
          return lstat(...args);
        },
      );
      syncBuiltinESMExports();
      try {
        await assert.rejects(
          planFile(
            { kind: "patch", path: "source", patch },
            source,
            { cwd, preview: !ambiguous },
            () => {},
          ),
          {
            message: ambiguous
              ? /Ambiguous context in chunk 1: matches at lines 1, 2/
              : "Entry changed while reading source. No changes were written.",
          },
        );
      } finally {
        hook.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(raced, true);
      const retained = change === "in-place" || change === "permissions" ? source : saved;
      assert.equal(await readFile(retained, "utf8"), current);
      assert.equal((await lstat(retained)).nlink, change === "hardlink" || ambiguous ? 2 : 1);
      await assert.rejects(readFile(destination), { code: "ENOENT" });
      await rm(source, { force: true });
      await rm(saved, { force: true });
    }
  });
});

nodeTest("failed chunk matching on a raced move leaves the sibling edit unattempted", async () => {
  await inTemporaryDirectory(async (directory) => {
    const cwd = await realpath(directory);
    const source = join(cwd, "source");
    const sibling = join(cwd, "sibling");
    await writeFile(source, "x\n");
    await writeFile(sibling, "before\n");
    const open = nodeFs.promises.open;
    let raced = false;
    await withRacingEditing(
      (mock) => {
        mock.method(nodeFs.promises, "open", async (...args: Readonly<Parameters<typeof open>>) => {
          if (args[0] === source && !raced) {
            raced = true;
            await writeFile(source, "x\nx\n");
          }
          return open(...args);
        });
      },
      async (editing) => {
        const result = await editing.applyPatchToFiles(
          "*** Begin Patch\n*** Update File: sibling\n@@\n-before\n+after\n" +
            "*** Update File: source\n*** Move to: moved\n@@\n-x\n+y\n*** End Patch",
          cwd,
          false,
        );
        assert.equal(raced, true);
        assert.equal(await readFile(sibling, "utf8"), "before\n");
        assert.equal(await readFile(source, "utf8"), "x\nx\n");
        await assert.rejects(readFile(join(cwd, "moved")), { code: "ENOENT" });
        assert.match(
          result.details.error ?? "",
          /Ambiguous context in chunk 1: matches at lines 1, 2/,
        );
        assert.match(
          result.details.error ?? "",
          /Entry changed while reading source\. No changes were written\./,
        );
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["unattempted", "failed"],
        );
        assert.partialDeepStrictEqual(result.details.files[1], {
          operation: "move",
          editsRequested: 1,
          bytesBefore: 4,
        });
        assert.equal(Object.hasOwn(result.details.files[1] ?? {}, "bytesAfter"), false);
      },
    );
  });
});

nodeTest(
  "deep symlink destinations are budgeted before canonical existence checks",
  {
    skip: !["darwin", "linux", "android"].includes(process.platform),
  },
  async () => {
    const limit = process.platform === "darwin" ? 1024 : 4096;
    await inTemporaryDirectory(async (directory) => {
      const cwd = await realpath(directory);
      let deep = cwd;
      while (deep.length < limit - 124) {
        deep = join(deep, "d".repeat(Math.min(160, limit - 125 - deep.length)));
        await mkdir(deep);
      }
      await symlink(relative(cwd, deep), join(cwd, "alias"));
      const path = `alias/${"f".repeat(150)}`;
      const patchText = `*** Begin Patch\n*** Update File: missing\n*** Move to: ${path}\n*** End Patch`;
      const patch = parsePatch(patchText).operations[0];
      assert(patch?.kind === "update");
      await assert.rejects(
        planFile(
          { kind: "patch", path: "missing", patch },
          join(cwd, "missing"),
          { cwd, preview: true },
          () => {},
        ),
        /planned staging and cleanup require.*PATH_MAX/,
      );
      await assert.rejects(
        planFile(
          { kind: "write", mode: "create", path, content: "new" },
          join(cwd, path),
          { cwd, preview: true },
          () => {},
        ),
        /planned staging and cleanup require.*PATH_MAX/,
      );
      await assert.rejects(readFile(join(deep, "f")), { code: "ENOENT" });
    });
  },
);

nodeTest(
  "planning observes cancellation after reading a snapshot and before decoding it",
  async () => {
    await inTemporaryDirectory(async (cwd) => {
      const path = join(cwd, "file");
      const invalid = Uint8Array.of(0xff);
      await writeFile(path, invalid);
      const controller = new AbortController();
      await assert.rejects(
        planFile(
          { kind: "edit", path, edits: [{ oldText: "old", newText: "new" }] },
          path,
          { cwd, preview: true, signal: controller.signal },
          () => controller.abort(),
        ),
        /Operation aborted before file content was committed/,
      );
      assert.deepEqual(await readFile(path), Buffer.from(invalid));
    });
  },
);

nodeTest("batch parsing uses the same getter values for validation and mutation", async () => {
  await inTemporaryDirectory(async (cwd) => {
    const path = join(cwd, "file");
    const other = join(cwd, "other");
    await writeFile(path, "before");
    await writeFile(other, "before");
    let reads = 0;
    const first = (value: string, next: string) => (++reads <= 1 ? value : next);
    let oldReads = 0;
    let newReads = 0;
    const edited = await replaceTextInFiles(
      {
        files: [
          {
            get path() {
              return first(path, other);
            },
            get edits() {
              return [
                {
                  get oldText() {
                    return ++oldReads === 1 ? "before" : "wrong";
                  },
                  get newText() {
                    return ++newReads === 1 ? "after" : "wrong";
                  },
                },
              ];
            },
          },
        ],
      },
      cwd,
    );
    assert.equal(edited.details.error, undefined);
    assert.equal(edited.details.files[0]?.status, "applied");
    assert.equal(await readFile(path, "utf8"), "after");
    assert.equal(await readFile(other, "utf8"), "before");
    let contentReads = 0;
    const written = await writeFiles(
      {
        files: [
          {
            path,
            mode: "replace",
            get content() {
              return ++contentReads === 1 ? "fresh" : "wrong";
            },
          },
        ],
      },
      cwd,
    );
    assert.equal(written.details.error, undefined);
    assert.equal(written.details.files[0]?.status, "applied");
    assert.equal(await readFile(path, "utf8"), "fresh");
    assert.equal(contentReads, 1);
  });
});

nodeTest(
  "oversized batches retain all unreached evidence without reading edit getters",
  async () => {
    let reads = 0;
    const files = Array.from({ length: MAX_BATCH_FILES + 1 }, (_, index) => ({
      path: `file-${index}`,
      get edits(): TargetedEdit[] {
        reads++;
        throw new Error("batch capacity must be checked before this getter");
      },
    }));
    await inTemporaryDirectory(async (cwd) => {
      const result = await replaceTextInFiles({ files, preview: true }, cwd);
      assert.match(result.details.error ?? "", /files must contain 1–64 entries/);
      assert.equal(result.details.preview, true);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.equal(result.details.files.length, files.length);
      assert(
        result.details.files.every(
          (file) => file.status === "unattempted" && file.editsRequested === 0,
        ),
      );
      assert.equal(reads, 0);
    });
  },
);
