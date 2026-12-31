import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyPatchToFiles } from "../src/apply-edits.ts";
import { inCanonicalTemporaryDirectory } from "./editing-support.ts";
import {
  applyPatch,
  assertPatchRecoveryFailure,
  wrapPatch,
  type PatchRecoveryFixture,
} from "./patch-support.ts";

const anchorReplayFixtures = [
  {
    name: "retains the trailing-empty-line retry after narrowing",
    original: "\n".repeat(49_996) + "#\nA\n #\n:\n#",
    prefix: "",
    hunk: "-#\n-\n+Z",
    lines: [49_998, 50_001],
    expected: "\n".repeat(49_996) + "#\nA\n #\n:\nZ",
  },
  {
    name: "falls back past an anchor that aliases the first-line BOM",
    original: "\uFEFFA\n;\nmid\n\uFEFFA\n;\nz",
    prefix: "",
    hunk: "-;",
    lines: [3, 5],
    expected: "\uFEFFA\n;\nmid\n\uFEFFA\nz",
  },
  {
    name: "also disambiguates the previous chunk",
    original: "P\n#\nA\nP\n#\n",
    prefix: "@@\n-P\n+Q\n",
    hunk: "-#\n+Z",
    lines: [1, 4, 5],
    expected: "Q\n#\nA\nP\nZ\n",
  },
  {
    // @@ A leaves both P lines feasible for chunk 1. Only @@ P pins it to line 1.
    name: "falls back past an anchor that leaves the previous chunk ambiguous",
    original: "P\n#\nP\nA\n#\n",
    prefix: "@@\n-P\n+Q\n",
    hunk: "-#\n+Z",
    lines: [1, 3, 5],
    expected: "Q\n#\nP\nA\nZ\n",
  },
  {
    name: "keeps a match that only the next chunk disambiguates",
    original: "#\nA\n#\nS\n#",
    prefix: "",
    hunk: "-#\n+Z\n@@\n-S\n+T",
    targetLine: 3,
    lines: [2, 3, 4],
    expected: "#\nA\nZ\nT\n#",
  },
  {
    name: "preserves the next edit when correction only adds trailing context",
    original: "#\nA\n#\nS\n \n" + "x\n".repeat(49_997),
    prefix: "",
    hunk: "-#\n+Z\n@@\n-S\n+T\n ",
    targetLine: 3,
    lines: [2, 3, 4],
    strategies: ["exact", "exact", "whitespace"],
    expected: "#\nA\nZ\nT\n \n" + "x\n".repeat(49_997),
  },
];

nodeTest("suggested @@ anchor replay", { concurrency: 4 }, async (t) => {
  await Promise.all(
    anchorReplayFixtures.map((fixture) =>
      t.test(fixture.name, async () => {
        await inCanonicalTemporaryDirectory(async (cwd) => {
          const path = join(cwd, "file.txt");
          await writeFile(path, fixture.original);
          const run = (header: string) =>
            applyPatchToFiles(
              wrapPatch(`*** Update File: file.txt\n${fixture.prefix}${header}\n${fixture.hunk}`),
              cwd,
            );

          const refused = await run("@@");
          const message = refused.details.error ?? "";
          assert.match(message, /Ambiguous context/);
          assert.deepEqual(refused.details.modifiedFiles, []);
          assert.equal(refused.details.files[0]?.status, "failed");
          assert.equal(await readFile(path, "utf8"), fixture.original);

          const hint = /^For line (\d+), use:\n(@@ .+)$/m.exec(message);
          assert(hint?.[2] !== undefined, message);
          assert.equal(Number(hint[1]), fixture.targetLine ?? fixture.lines.at(-1));
          const retried = await run(hint[2]);
          assert.equal(retried.details.error, undefined);
          assert.deepEqual(retried.details.modifiedFiles, [path]);
          assert.equal(retried.details.files[0]?.status, "applied");
          assert.deepEqual(
            retried.details.files[0].matches.map(({ strategy, lines }) => ({ strategy, lines })),
            fixture.lines.map((line, index) => ({
              strategy: fixture.strategies?.[index] ?? "exact",
              lines: [line],
            })),
          );
          assert.equal(await readFile(path, "utf8"), fixture.expected);
        });
      }),
    ),
  );
});

const suppressedAnchorHintFixtures: readonly PatchRecoveryFixture[] = [
  {
    // Narrowing re-enables correction of the full hunk before the trailing-empty-line retry.
    name: "no anchor hint when correction would redirect the edit to line 49999",
    original: "\n".repeat(49_996) + "#\nA\n #\n\n#",
    body: "@@\n-#\n-\n+Z",
    expected: [/Ambiguous context in chunk 1: matches at lines 49997, 50001/],
    forbidden: [/^@@ /m],
  },
  {
    name: "no anchor hint when correction would also delete the next space-only line",
    original: "\n".repeat(49_997) + "#\nA\n#\n \nend",
    body: "@@\n-#\n-\n+Z",
    expected: [/Ambiguous context in chunk 1: matches at lines 49998, 50000/],
    forbidden: [/^@@ /m],
  },
  {
    // After @@ A the full hunk matches overlapping pairs at lines 49999 and 50000.
    name: "no anchor hint when correction would introduce overlapping whitespace matches",
    original: "\n".repeat(49_996) + " \nA\n \n\t\n\t\nend",
    body: "@@\n- \n-\n+Z",
    expected: [/Ambiguous context in chunk 1: matches at lines 49997, 49999/],
    forbidden: [/^@@ /m],
  },
  {
    name: "no anchor hint when an interior BOM also matches the first line",
    original: "\uFEFFA\n;\n\uFEFFA\n;\nz",
    body: "@@\n-;",
    expected: [/Ambiguous context in chunk 1: matches at lines 2, 4/],
    forbidden: [/^@@ /m],
  },
  {
    name: "no anchor hint when narrowing would redirect the next chunk from line 2 to line 5",
    original: "#\nS\nA\n#\n S\n",
    body: "@@\n-#\n+Z\n@@\n-S\n+T",
    expected: [/Ambiguous context in chunk 1: matches at lines 1, 4/],
    forbidden: [/^@@ [AS]$/m],
  },
  {
    name: "no anchor hint when the next chunk would also delete the space-only line",
    original: "#\nA\n#\nS\n \n" + "x\n".repeat(49_997),
    body: "@@\n-#\n+Z\n@@\n-S\n+T\n-",
    expected: [/Ambiguous context in chunk 1: matches at lines 1, 3/],
    forbidden: [/^@@ A$/m],
  },
  {
    name: "no anchor hint when narrowing would make the next chunk ambiguous",
    original: "#\nS\nA\n#\n S\n S\n",
    body: "@@\n-#\n+Z\n@@\n-S\n+T",
    expected: [/Ambiguous context in chunk 1: matches at lines 1, 4/],
    forbidden: [/^@@ A$/m],
  },
  {
    name: "no anchor hint when stacking would leave an earlier anchor ambiguous",
    original: "R\nR\nT\n#\nB\n#",
    body: "@@ R\n@@ T\n-#\n+Z",
    expected: [
      /Ambiguous anchor in chunk 1: matches at lines 1, 2/,
      /Ambiguous context in chunk 1: matches at lines 4, 6/,
    ],
    forbidden: [/^@@ /m],
  },
];

nodeTest("anchor hint suppression guards", { concurrency: 4 }, async (t) => {
  await Promise.all(
    suppressedAnchorHintFixtures.map((fixture) =>
      t.test(fixture.name, () => assertPatchRecoveryFailure(fixture)),
    ),
  );
});

nodeTest(
  "suggested @@ anchors skip bare delimiters, numeric headers, and oversized lines, and stack after existing anchors",
  async () => {
    await inCanonicalTemporaryDirectory(async (cwd) => {
      const path = join(cwd, "file.ts");

      const closing =
        "const head = 1;\nfunction first() {\n  run({\n    firstItem: 1,\n  });\n}\n" +
        "function second() {\n  run({\n    secondItem: 2,\n    });\n}\n";
      await writeFile(path, closing);
      const chunk1 = "@@\n-const head = 1;\n+const head = 2;\n";
      const refused = await applyPatchToFiles(
        wrapPatch(`*** Update File: file.ts\n${chunk1}@@\n }\n+function third() {}`),
        cwd,
      );
      assert.equal(refused.details.files[0]?.status, "failed");
      assert.match(refused.details.error ?? "", /^For line 11, use:\n@@     secondItem: 2,$/m);
      const retried = await applyPatchToFiles(
        wrapPatch(
          `*** Update File: file.ts\n${chunk1}@@     secondItem: 2,\n }\n+function third() {}`,
        ),
        cwd,
      );
      assert.equal(retried.details.error, undefined);
      assert.equal(retried.details.files[0]?.status, "applied");
      assert.equal(
        await readFile(path, "utf8"),
        closing.replace("head = 1", "head = 2") + "function third() {}\n",
      );

      const numericSource = "fn first() {\n}\nfn second() {\n-1,2 +1,2 @@ section\n}\n";
      await writeFile(path, numericSource);
      const numeric = await applyPatchToFiles(
        wrapPatch("*** Update File: file.ts\n@@\n }\n+end"),
        cwd,
      );
      assert.equal(numeric.details.files[0]?.status, "failed");
      assert.match(numeric.details.error ?? "", /^For line 5, use:\n@@ fn second\(\) \{$/m);
      const numericRetried = await applyPatchToFiles(
        wrapPatch("*** Update File: file.ts\n@@ fn second() {\n }\n+end"),
        cwd,
      );
      assert.equal(numericRetried.details.error, undefined);
      assert.equal(await readFile(path, "utf8"), `${numericSource}end\n`);

      const oversized = "candidate ".repeat(150);
      const oversizedSource = `same\nshort separator\n${oversized}\nsame\n`;
      await writeFile(path, oversizedSource);
      const oversizedRefused = await applyPatchToFiles(
        wrapPatch("*** Update File: file.ts\n@@\n-same\n+NEW"),
        cwd,
      );
      assert.equal(oversizedRefused.details.files[0]?.status, "failed");
      assert.match(oversizedRefused.details.error ?? "", /^For line 4, use:\n@@ short separator$/m);
      const oversizedRetried = await applyPatchToFiles(
        wrapPatch("*** Update File: file.ts\n@@ short separator\n-same\n+NEW"),
        cwd,
      );
      assert.equal(oversizedRetried.details.error, undefined);
      assert.equal(await readFile(path, "utf8"), `same\nshort separator\n${oversized}\nNEW\n`);

      const stacked =
        "class A {\n  bar() {\n  }\n}\nclass B {\n  foo() {\n  }\n  bar() {\n  }\n}\n";
      await writeFile(path, stacked);
      const anchored = await applyPatchToFiles(
        wrapPatch("*** Update File: file.ts\n@@ class B {\n-  }\n+  };"),
        cwd,
      );
      assert.equal(anchored.details.files[0]?.status, "failed");
      assert.match(
        anchored.details.error ?? "",
        /^For line 9, add after the existing @@ anchor:\n@@   bar\(\) \{$/m,
      );
      const stackedRetried = await applyPatchToFiles(
        wrapPatch("*** Update File: file.ts\n@@ class B {\n@@   bar() {\n-  }\n+  };"),
        cwd,
      );
      assert.equal(stackedRetried.details.error, undefined);
      assert.equal(stackedRetried.details.files[0]?.status, "applied");
      assert.equal(
        await readFile(path, "utf8"),
        "class A {\n  bar() {\n  }\n}\nclass B {\n  foo() {\n  }\n  bar() {\n  };\n}\n",
      );
    });
  },
);

nodeTest("ambiguity advice does not stack a named anchor after a discarded numeric header", () => {
  assert.throws(
    () => applyPatch("repeat\nseparator\nrepeat\n", "@@ -1 +1 @@\n-repeat\n+new"),
    /For line 3, use:\n@@ separator/,
  );
  assert.throws(
    () => applyPatch("head\nrepeat\nseparator\nrepeat\n", "@@ head\n-repeat\n+new"),
    /For line 4, add after the existing @@ anchor:\n@@ separator/,
  );
});

nodeTest("below-match ambiguity context starts after the full multi-line match", async () => {
  await inCanonicalTemporaryDirectory(async (cwd) => {
    const path = join(cwd, "file.txt");
    const pad = Array.from({ length: 8 }, (_, i) => `pad_${i + 1}`).join("\n");
    const block = Array.from({ length: 9 }, (_, i) => `line_${i + 1}`).join("\n");
    await writeFile(path, `${pad}\n${block}\nfirst_tail\n${pad}\n${block}\nsecond_tail\n`);
    const body = block
      .split("\n")
      .map((line, i) => (i === 8 ? `-${line}\n+edited_9` : ` ${line}`))
      .join("\n");
    const refused = await applyPatchToFiles(
      wrapPatch(`*** Update File: file.txt\n@@\n${body}`),
      cwd,
    );
    assert.equal(refused.details.files[0]?.status, "failed");
    assert.match(refused.details.error ?? "", /Below lines 9-17 \(line 18\):\nfirst_tail/);
    assert.match(refused.details.error ?? "", /Below lines 27-35 \(line 36\):\nsecond_tail/);
    const retried = await applyPatchToFiles(
      wrapPatch(`*** Update File: file.txt\n@@\n${body}\n first_tail`),
      cwd,
    );
    assert.equal(retried.details.error, undefined);
    assert.equal(retried.details.files[0]?.status, "applied");
    assert.equal(
      await readFile(path, "utf8"),
      `${pad}\n${block.replace("line_9", "edited_9")}\nfirst_tail\n${pad}\n${block}\nsecond_tail\n`,
    );
  });
});
