import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyPatchToFiles } from "../src/apply-edits.ts";
import { inCanonicalTemporaryDirectory } from "./editing-support.ts";
import {
  applyPatch,
  assertPatchError,
  assertPatchRecoveryFailure,
  wrapPatch,
  type PatchRecoveryFixture,
} from "./patch-support.ts";

const correctionContext = Array.from({ length: 120 }, (_, i) => `"step ${i + 1}"`);
const correctedContext = correctionContext
  .map((line) => `  ${line.replaceAll('"', "“")}`)
  .join("\n");
const correctionPadding = "// unchanged filler\n".repeat(1_000);
const correctionBody = `@@\n${correctionContext.map((line) => ` ${line}`).join("\n")}\n-old\n+new`;
const boilerplatePatchHead = [
  "fn start {",
  "  shared boilerplate A",
  "  shared boilerplate B",
  "  shared boilerplate C",
];
const boilerplatePatchTail = [
  "  shared boilerplate D",
  "  shared boilerplate E",
  "  shared boilerplate F",
  "}",
];
const boilerplatePatchBlock = [
  ...boilerplatePatchHead,
  "  configure blue channel",
  "  configure green channel",
  "  configure red channel",
  "  configure α channel",
  ...boilerplatePatchTail,
];

const patchRecoveryFixtures: readonly PatchRecoveryFixture[] = [
  {
    name: "missing context shows only the remaining original-source suffix",
    original: "outside-only\nconst answer = 41;\nfunction run() {\n  const answer = 42;\n}\n",
    body: "@@ function run() {\n-const answer = 40;\n+  const answer = 43;",
    expected: [
      /Could not find context in chunk 1/,
      /Requested text:\nconst answer = 40;/,
      /original source lines 4-5/,
      /Current scoped context.*\n  const answer = 42;/,
    ],
    forbidden: [/outside-only/, /const answer = 41;/],
  },
  {
    name: "addition-only numeric hunk puts anchor guidance before excerpts",
    original: "const value = 1;\n",
    body: "@@ -1 +1 @@\n+const value = 2;",
    preview: true,
    expected: [
      /Could not find anchor in chunk 1/,
      /unified-diff.*bare @@.*literal source line.*\nRequested text:\n-1 \+1 @@/i,
      /Current scoped context.*\nconst value = 1;/,
    ],
  },
  {
    name: "a missing trailing numeric anchor is not silently discarded",
    original: "const value = 1;\n",
    body: "@@ -1,1\t+1,1 @@  missing section  \n-const value = 1;\n+const value = 2;",
    expected: [
      /Could not find anchor in chunk 1/,
      /unified-diff.*bare @@.*literal source line.*\nRequested text:\nmissing section/i,
    ],
  },
  {
    name: "a numeric hunk cannot append after losing its only old line to newline recovery",
    original: "const value = 1;\n",
    body: "@@ -1,0 +2,1 @@\n\n+const added = true;",
    expected: [/Could not find context in chunk 1/],
  },
  {
    name: "a numeric header cannot disambiguate repeated context using its line numbers",
    original: "old\nseparator\nold\n",
    body: "@@ -3 +3 @@\n-old\n+new",
    expected: [/Ambiguous context in chunk 1: matches at lines 1, 3/],
  },
  {
    name: "a numeric header cannot bypass ambiguity in the literal or recovered anchor",
    original: "-4 +4 @@ section\n-4 +4 @@ section\nsection\nold\n",
    body: "@@ -4 +4 @@ section\n-old\n+new",
    expected: [/Ambiguous anchor in chunk 1: matches at lines 1, 2/],
  },
  {
    name: "a recovered trailing anchor still requires a unique match",
    original: "section\nuntouched\nsection\nold\n",
    body: "@@ -4 +4 @@   section   \n-old\n+new",
    expected: [/Ambiguous anchor in chunk 1: matches at lines 1, 3/, /unified-diff.*bare @@/i],
    forbidden: [/Add unique context above or below/],
  },
  {
    name: "EOF context is limited to the actual tail",
    original: "outside-only\nwanted\nactual tail\n",
    body: "@@\n-wanted\n+new\n*** End of File",
    expected: [
      /Could not find context in chunk 1 at end of file/,
      /original source lines 3-3/,
      /Current scoped context.*\nactual tail/,
    ],
    forbidden: [/outside-only/],
  },
  {
    name: "consumed source reports an empty search scope",
    original: "anchor\n",
    body: "@@ anchor\n-absent\n+new",
    expected: [
      /in chunk 1 after the preceding chunk\/anchor\./,
      /Requested text:\nabsent/,
      /no original lines remain after that boundary/,
      /Adjust or remove the preceding anchor or chunk/,
      /additions-only chunk to append/,
    ],
    forbidden: [/original source lines 2-1/, /re-read the original source and retry/i],
  },
  {
    // Line 12 shares four lines above with the unlisted match at line 16.
    name: "ambiguous context lists four matches with the fewest lines that select each",
    original: "a\nx\nb\nc\nx\nd\nc\nx\np\nq\nr\nx\np\nq\nr\nx\ne\nx\n",
    body: "@@\n-x\n+y",
    expected: [
      /^files\[0\]: Ambiguous context in chunk 1: matches at lines 2, 5, 8, 12 and 2 more\. /,
      /\nAbove line 2 \(line 1\):\na\n/,
      /\nAbove line 5 \(lines 3-4\):\nb\nc\n/,
      /\nAbove line 8 \(lines 6-7\):\nd\nc\n/,
      /\nAbove line 12 \(lines 7-11\):\nc\nx\np\nq\nr\n/,
      /\nAdd unique context above or below/,
    ],
    forbidden: [/line 16/i, /line 18/i],
  },
  {
    // Two repeats share nine identical lines above their matches: no eight-line window separates them.
    name: "ambiguous context that shares the whole window reports the limit",
    original: "a\nb\nc\nd\ne\nf\ng\nh\ni\nx\na\nb\nc\nd\ne\nf\ng\nh\ni\nx\n",
    body: "@@\n-x\n+y",
    expected: [
      /^files\[0\]: Ambiguous context in chunk 1: matches at lines 10, 20\. /,
      /\nLine 10: nothing unique within 8 lines above it\.\nLine 20: nothing unique within 8 lines above it\.\n/,
      /Add unique context above or below the intended match, or use a unique @@ anchor\./,
    ],
    forbidden: [/Above line/, /line 3/, /line 13/, /lines shown|each match that make it unique/i],
  },
  {
    name: "ambiguous context after an earlier chunk offers no consumed line",
    original: "head\nx\nmid\nx\n",
    body: "@@\n head\n@@\n-x\n+y",
    preview: true,
    expected: [
      /Ambiguous context in chunk 2: matches at lines 2, 4\. /,
      /\nLine 2: nothing unique above it inside the search scope \(original source lines 2-4\)\.\nAbove line 4 \(line 3\):\nmid\n/,
    ],
    forbidden: [/head/, /lines shown|each match that make it unique/i],
  },
  {
    // Lines 1 and 3 differ only in spacing, which the matching pass ignores.
    name: "ambiguous corrected context compares the lines above as the match did",
    original: "a\n old\n a \n old\n",
    body: "@@\n-old\n+new",
    expected: [
      /\nLine 2: nothing unique above it inside the search scope \(original source lines 1-4\)\.\nAbove line 4 \(lines 2-3\):\n old\n a \n/,
    ],
    forbidden: [/Above line 2/],
  },
  {
    name: "long Unicode request and current context are explicitly clipped",
    original: `${"🙂".repeat(1000)}actual\n`,
    body: `@@\n-${"🙂".repeat(1000)}missing\n+new`,
    expected: [/Requested text:/, /Current scoped context/, /excerpt truncated/i],
    forbidden: [/\uFFFD/],
  },
  {
    name: "deep-file single-identifier miss shows closest match around line 300",
    original:
      Array.from({ length: 400 }, (_, i) =>
        i === 299 ? "  area" : `const row_${i + 1} = ${i + 1};`,
      ).join("\n") + "\n",
    body: "@@\n-  textarea\n+  input",
    expected: [
      /Could not find context in chunk 1/,
      /Search scope: original source lines 1-400\./,
      /Closest match in scope \(lines 300-300, 60% similar\):\n  area/,
      /Retry with the context above, adding distinguishing lines if it repeats\./,
    ],
    forbidden: [
      /Current scoped context/,
      /const row_1 = 1;/,
      /unique context/,
      /Re-read the target area/,
    ],
  },
  {
    name: "named anchor mismatch deep in file finds closest function signature",
    original:
      Array.from({ length: 300 }, (_, i) =>
        i === 249 ? "function renderArea() {" : `function helper_${i + 1}() {}`,
      ).join("\n") + "\n",
    body: "@@ function renderTextarea() {\n-  return null;\n+  return 1;",
    expected: [
      /Could not find anchor in chunk 1/,
      /Search scope: original source lines 1-300\./,
      /Closest match in scope \(lines 250-250, \d+% similar\):\nfunction renderArea\(\) \{/,
    ],
    forbidden: [/Current scoped context/, /function helper_1\(\)/],
  },
  {
    name: "post-chunk mismatch never leaks a near-identical line before scope start",
    original:
      Array.from({ length: 40 }, (_, i) => {
        if (i === 2) {
          return "const targetValue = renderTextarea();";
        }
        if (i === 14) {
          return 'const checkpoint = "after-chunk-1";';
        }
        return `const unrelated_${i + 1} = ${i + 1};`;
      }).join("\n") + "\n",
    body:
      '@@\n-const checkpoint = "after-chunk-1";\n+const checkpoint = "updated";\n const unrelated_16 = 16;\n' +
      "@@\n-const targetValue = renderTextareaNow();\n+const targetValue = renderInput();",
    expected: [
      /Could not find context in chunk 2/,
      /Last consumed original line: 15\./,
      /Search scope: original source lines 16-40\./,
      /Current scoped context \(first lines\):\nconst unrelated_16 = 16;/,
    ],
    forbidden: [
      /renderTextarea\(\)/,
      /Closest match in scope/,
      /Merge overlapping chunks or reorder/,
    ],
  },
  {
    name: "large in-limit scope finds a closest match by its distinctive lines",
    original: `${correctionPadding}${correctionContext.join("\n")}\nmissing\n`,
    body: correctionBody,
    expected: [
      /Closest match in scope \(lines 1114-1121, \d+% similar\):/,
      /\nmissing\n\[Showing lines 1114-1121 of matched lines 1001-1121\.\]/,
    ],
    forbidden: [/was skipped/, /Current scoped context/],
  },
  {
    name: "large in-limit scope votes with distinctive interior lines past boilerplate decoys",
    original:
      `${[...boilerplatePatchHead, ...Array<string>(4).fill("  empty"), ...boilerplatePatchTail].join("\n")}\n`.repeat(
        1_400,
      ) + `${boilerplatePatchBlock.join("\n").replace("blue", "cyan")}\n`,
    body: ["@@", ...boilerplatePatchBlock.map((line) => `-${line}`), "+updated"].join("\n"),
    expected: [
      /Closest match in scope \(lines 16801-16812, \d+% similar\):/,
      /configure cyan channel/,
      /Sampled search \(not exhaustive\)/,
    ],
    forbidden: [/  empty/, /of matched lines/],
  },
  {
    name: "large in-limit scope samples for a closest match when no anchor lines match",
    original: `${correctionPadding}${correctionContext.map((line) => line.replace("step", "steps")).join("\n")}\nmissing\n`,
    body: correctionBody,
    expected: [/Closest match in scope \(lines 1001-1008, \d+% similar\):\n"steps 1"/],
    forbidden: [/was skipped/, /Current scoped context/],
  },
  {
    name: "oversized context skips corrected and closest-match scanning",
    original: `${"  same\n".repeat(200)}  old\n`,
    body: `@@\n${" same\n".repeat(200)}-old\n+new`,
    expected: [
      /Corrected matching was skipped because the requested text exceeds the corrected-matching size limits/,
      /closest-match scan was also skipped because the requested text exceeds its size limit/,
      /Current scoped context \(first lines\)/,
    ],
    forbidden: [/Closest match in scope/],
  },
  {
    name: "long EOF mismatch focuses the aligned tail around its first difference",
    original:
      [
        ...Array.from({ length: 5 }, (_, i) => `// header ${i + 1}`),
        ...Array.from({ length: 20 }, (_, i) =>
          i === 14 ? "const step15 = loadActual(15);" : `const step${i + 1} = load(${i + 1});`,
        ),
      ].join("\n") + "\n",
    body:
      "@@\n" +
      Array.from({ length: 20 }, (_, i) =>
        i === 14
          ? `-const step${i + 1} = loadExpected(${i + 1});`
          : `-const step${i + 1} = load(${i + 1});`,
      ).join("\n") +
      "\n+updated\n*** End of File",
    expected: [
      /Could not find context in chunk 1 at end of file/,
      /Search scope: original source lines 6-25\./,
      /Current scoped context \(at the tail\):\nconst step13 = load\(13\);\nconst step14 = load\(14\);\nconst step15 = loadActual/,
      /\[Showing lines 18-25 of original source lines 6-25\.\]/,
      /First difference at line 20\./,
    ],
    forbidden: [/Current scoped context \(at the tail\):\nconst step1 = load\(1\);/],
  },
  {
    name: "out-of-order chunk identifies an earlier normalized exact match",
    original: "prefix\n  earlier\n  block\ncheckpoint\nremaining\n",
    body: "@@\n-checkpoint\n+changed\n@@\n earlier\n-block\n+new",
    expected: [
      /Could not find context in chunk 2/,
      /Merge overlapping chunks or reorder them against the original file\./,
      /matched earlier in the original file at lines 2-3 \(before last consumed line 4\)/,
      /Search scope: original source lines 5-5\./,
    ],
    forbidden: [/\n  earlier/, /\n  block/],
  },
  {
    name: "out-of-order chunk identifies an exact match on the last consumed line",
    original: "prefix\nold\nremaining\n",
    body: "@@\n-old\n+changed\n@@\n-old\n+new",
    expected: [
      /matched earlier in the original file at line 2 \(through last consumed line 2\)/,
      /Search scope: original source lines 3-3\./,
    ],
    forbidden: [/Closest match in scope/],
  },
  {
    name: "out-of-order chunk reports the nearest earlier single-line match",
    original: "older\nold\nmiddle\nold\nafter\nlast\n",
    body: "@@\n-after\n+AFTER\n@@\n-old\n+NEW",
    expected: [/matched earlier in the original file at line 4 \(before last consumed line 5\)/],
    forbidden: [/at line 2/],
  },
  {
    name: "normalized matching still refuses ambiguity above the similarity work limit",
    original: `${correctionPadding}${correctedContext}\n  old\n${correctedContext}\n  old\n`,
    body: correctionBody,
    expected: [/Ambiguous context in chunk 1: matches at lines 1001, 1122/],
  },
  {
    name: "reordered lines never show a perfect similarity score on a miss",
    original: `begin\nalpha\nbegin\nbeta\nbegin\n${"filler\n".repeat(5)}`,
    body: "@@\n-begin\n-beta\n-begin\n-alpha\n-begin\n+new",
    expected: [/Closest match in scope \(lines 1-5, 99% similar\)/],
    forbidden: [/100% similar/],
  },
  {
    name: "long hunk mismatch centers the 8-line excerpt around the differing line",
    original:
      [
        ...Array.from({ length: 49 }, (_, i) => `// filler ${i + 1}`),
        "function computeTotal() {",
        ...Array.from({ length: 9 }, (_, i) => `  const step${i + 1} = load(${i + 1});`),
        "  const step10 = loadActual(10);",
        "  const step11 = load(11);",
        "  return step11;",
        "}",
        ...Array.from({ length: 37 }, (_, i) => `// tail ${i + 1}`),
      ].join("\n") + "\n",
    body: [
      "@@",
      " function computeTotal() {",
      ...Array.from({ length: 9 }, (_, i) => `   const step${i + 1} = load(${i + 1});`),
      "-  const step10 = loadExpected(10);",
      "+  const step10 = loadUpdated(10);",
      "   const step11 = load(11);",
      "   return step11;",
      " }",
    ].join("\n"),
    expected: [
      /Search scope: original source lines 1-100\./,
      /Closest match in scope \(lines 56-63, \d+% similar\):\n  const step6 = load\(6\);/,
      /  const step10 = loadActual\(10\);/,
      /\[Showing lines 56-63 of matched lines 50-63\.\]/,
      /Re-read the target area and retry using exact context from the file\./,
    ],
    forbidden: [
      /Closest match in scope[^\n]*\nfunction computeTotal\(\)/,
      /\/\/ filler 1\b/,
      /Retry with the context above/,
    ],
  },
  {
    name: "completely unrelated request falls back to current scoped context",
    original:
      Array.from({ length: 30 }, (_, i) => `const alpha_${i + 1} = ${i + 1};`).join("\n") + "\n",
    body: "@@\n-zzzzz qqqqq xxxxx\n+replaced",
    expected: [
      /Search scope: original source lines 1-30\./,
      /Current scoped context \(first lines\):\nconst alpha_1 = 1;/,
      /Re-read the target area and retry using exact context from the file\./,
    ],
    forbidden: [/Closest match in scope/, /Retry with the context above/],
  },
  {
    name: "long Unicode nearest match stays well-formed and within message budget",
    original:
      Array.from({ length: 30 }, (_, i) =>
        i === 19
          ? `const unicodeTarget = "${"🙂".repeat(500)}";`
          : `const filler_${i + 1} = ${i + 1};`,
      ).join("\n") + "\n",
    body: `@@\n-const unicodeTargets = "${"🙂".repeat(500)}";\n+const unicodeTargets = "";`,
    expected: [
      /Closest match in scope \(lines 20-20, \d+% similar\):/,
      /const unicodeTarget =/,
      /\[Excerpt truncated\.\]/,
    ],
    forbidden: [/\uFFFD/, /const filler_1 = 1;/],
  },
];

nodeTest("patch recovery diagnostics", { concurrency: 4 }, async (t) => {
  await Promise.all(
    patchRecoveryFixtures.map((fixture) =>
      t.test(fixture.name, () => assertPatchRecoveryFailure(fixture)),
    ),
  );
});

nodeTest(
  "a refused addition-only numeric hunk leaves its target untouched while valid sibling files apply",
  async () => {
    await inCanonicalTemporaryDirectory(async (cwd) => {
      const path = join(cwd, "file.txt");
      await writeFile(path, "section\nold\n");
      const result = await applyPatchToFiles(
        wrapPatch(
          "*** Add File: before.txt\n+before\n" +
            "*** Update File: file.txt\n@@ -2,0 +3,1 @@ section\n+added\n" +
            "*** Add File: after.txt\n+after",
        ),
        cwd,
      );
      assert.match(result.details.error ?? "", /Could not find anchor.*\nUnified-diff/);
      assert.deepEqual(result.details.modifiedFiles, [
        join(cwd, "before.txt"),
        join(cwd, "after.txt"),
      ]);
      assert.deepEqual(
        result.details.files.map((file) => [file.path, file.status]),
        [
          [join(cwd, "before.txt"), "applied"],
          [path, "failed"],
          [join(cwd, "after.txt"), "applied"],
        ],
      );
      assert.equal(await readFile(path, "utf8"), "section\nold\n");
      assert.deepEqual(
        (await readdir(cwd)).toSorted((left, right) => left.localeCompare(right)),
        ["after.txt", "before.txt", "file.txt"],
      );
    });
  },
);

nodeTest("grouped ambiguities keep every location and give retry guidance once", async () => {
  await inCanonicalTemporaryDirectory(async (cwd) => {
    const source = "a\nx\nb\nx\nc\ny\nd\ny\n";
    await writeFile(join(cwd, "first"), source);
    await writeFile(join(cwd, "second"), source);
    await writeFile(join(cwd, "anchored"), source);
    const patch =
      "*** Update File: first\n@@\n-x\n+X\n@@\n-y\n+Y\n*** Update File: second\n@@\n-x\n+X\n" +
      "*** Update File: anchored\n@@ x\n+Z";
    for (const preview of [true, false]) {
      const result = await applyPatchToFiles(
        wrapPatch(`${patch}\n*** Add File: good\n+created`),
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
});

nodeTest("an ambiguity error names lines that select each match when added", async () => {
  await inCanonicalTemporaryDirectory(async (cwd) => {
    const path = join(cwd, "file.txt");
    const original = "function load() {\n  check();\n}\nfunction save() {\n  check();\n}\n";
    await writeFile(path, original);
    const refused = await applyPatchToFiles(
      wrapPatch("*** Update File: file.txt\n@@\n   check();\n+  log();"),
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
      const retried = await applyPatchToFiles(wrapPatch(`*** Update File: file.txt\n${body}`), cwd);
      assert.equal(retried.details.error, undefined);
      assert.equal(
        await readFile(path, "utf8"),
        "function load() {\n  check();\n  log();\n}\nfunction save() {\n  check();\n}\n",
      );
    }
  });
});

nodeTest("multi-chunk failures report together and cap at four chunks in source order", () => {
  const source = "alpha\ndup\nbeta\ndup\ngamma\nother\ndelta\nother\n";
  assertPatchError(
    () => applyPatch(source, "@@\n-dup\n+DUP\n@@\n-other\n+OTHER"),
    [/Ambiguous context in chunk 1/, /Ambiguous context in chunk 2/],
  );
  assertPatchError(
    () => applyPatch(source, "@@\n-missing_one\n+x\n@@\n-missing_two\n+y"),
    [/Could not find context in chunk 1/, /Could not find context in chunk 2/],
  );
  assertPatchError(
    () => applyPatch("a\na\n", "@@\n-a\n+A\n@@\n-missing\n+M"),
    [/Ambiguous context in chunk 1/, /Could not find context in chunk 2/],
  );

  const fourMissing = [1, 2, 3, 4].map((index) => `@@\n-no match ${index}`).join("\n");
  assertPatchError(
    () => applyPatch("repeat\nmiddle\nrepeat\n", `${fourMissing}\n@@\n-repeat`),
    [/Could not find context in chunk 4/, /1 additional chunk failure omitted/],
    [/Ambiguous/, /Add unique context above or below/],
  );
  assertPatchError(
    () => applyPatch("repeat\nmiddle\nrepeat\n", `@@\n-repeat\n${fourMissing}`),
    [
      /Ambiguous context in chunk 1[\s\S]*Could not find context in chunk 4[\s\S]*1 additional chunk failure omitted/,
      /Add unique context above or below/,
    ],
    [/Could not find context in chunk 5/, /no match 4/],
  );
});

nodeTest("truncated EOF tails report the actual final source line", () => {
  assertPatchError(
    () =>
      applyPatch(
        "line1\nline2\nline3\nline4\n",
        "@@\n-line1\n-line2\n-line3\n-line4\n-line5\n+new\n*** End of File",
      ),
    [/Search scope: original source lines 1-4\./, /Source ended after line 4\./],
    [/First difference at line 5/],
  );
  assertPatchError(
    () =>
      applyPatch(
        "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n",
        "@@ l8\n-l9\n-l10\n-l11\n+new\n*** End of File",
      ),
    [/Search scope: original source lines 9-10\./, /Source ended after line 10\./],
    [/First difference at line 11/],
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
  assertPatchError(
    () =>
      applyPatch(
        original,
        "@@\n" + pattern.map((line) => `-${line}`).join("\n") + "\n+updated\n*** End of File",
      ),
    [/First difference at line 15\./],
    [/First difference at line 1\./],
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
  assertPatchError(() => applyPatch(longOriginal, longBody), [/First difference at line 1\./]);
});

nodeTest("large source scopes still run bounded closest-match scans and name scope limits", () => {
  const source = `${"x\n".repeat(50_000)}const targetValue = loadActual();\n`;
  assertPatchError(
    () => applyPatch(source, "@@\n-const targetValue = loadExpected();\n+changed"),
    [
      /Corrected matching was skipped because the remaining source scope exceeds the corrected-matching size limits/,
      /Closest match in scope \(lines 50001-50001/,
    ],
    [/closest-match scan was also skipped/],
  );
});

nodeTest("missing context names the original source for chunk 1 at offset 0", () => {
  assertPatchError(
    () => applyPatch("alpha\n", "@@\n-missing\n+x"),
    [/^Could not find context in chunk 1 in the original source\./],
    [/after the preceding chunk\/anchor/],
  );
  assertPatchError(
    () => applyPatch("", "@@\n-missing\n+x"),
    [
      /^Could not find context in chunk 1 in the original source\./,
      /The original-source search scope is empty\./,
      /Check the target file, or use an additions-only chunk if appending\./,
    ],
    [/re-read/i, /after the preceding chunk\/anchor/],
  );
});

nodeTest("a truncated closest-match excerpt names the actual end of the source", () => {
  const lines = Array.from({ length: 20 }, (_, index) => `settings value ${index}`);
  assertPatchError(
    () =>
      applyPatch(
        lines.join("\n"),
        [...lines, "settings extra"].map((line) => `-${line}`).join("\n"),
      ),
    [/Closest match in scope/, /Source ended after line 20\./],
    [/First difference at line 21/],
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
  assertPatchError(
    () => applyPatch(source, "@@\n-first\n+FIRST\n@@\n-third_actual_typo\n+THIRD"),
    [/Last consumed original line: 1\./, /Closest match in scope/],
    [/Merge overlapping chunks or reorder/],
  );
});
