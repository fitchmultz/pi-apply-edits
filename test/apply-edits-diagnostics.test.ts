import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyTargetedEdits, replaceTextInFiles, type TargetedEdit } from "../src/apply-edits.ts";
import { matchExcerpt } from "../src/editing/ambiguity.ts";
import { MAX_REPLACEMENTS } from "../src/editing/contracts.ts";
import { inTemporaryDirectory } from "./editing-support.ts";
import { errorMessageOf } from "./diagnostic-support.ts";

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

nodeTest("multi-edit replace_text reports multiple failing edits in one file together", () => {
  assert.throws(
    () =>
      applyTargetedEdits(
        "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n",
        [
          { oldText: "const alpha = 1;", newText: "const alpha = 10;" },
          { oldText: "const beta = 99;", newText: "const beta = 20;" },
          { oldText: "const gamma = 99;", newText: "const gamma = 30;" },
        ],
        "multi.ts",
      ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /edits\[1\]\.oldText/);
      assert.match(error.message, /edits\[2\]\.oldText/);
      assert.match(error.message, /Additional edit issues/);
      return true;
    },
  );
});

nodeTest(
  "long-block missing oldText (>40 lines) locates deep match and centers on first differing line",
  () => {
    const prefix = Array.from({ length: 60 }, (_, i) => `const header_${i} = ${i};`);
    const target = Array.from(
      { length: 50 },
      (_, i) => `const body_line_${i} = "${"x".repeat(40)}_${i}";`,
    );
    const source = [...prefix, ...target, "const tail = true;"].join("\n") + "\n";
    const searched = target
      .map((line, i) => (i === 42 ? line.replace("body_line_42", "body_typo_42") : line))
      .join("\n");
    assert.throws(
      () => applyTargetedEdits(source, [{ oldText: searched, newText: "replaced" }], "deep.ts"),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /Closest block is lines 61-110/);
        assert.match(error.message, /first difference at line 103/);
        assert.match(error.message, /const body_line_42 =/);
        assert.doesNotMatch(error.message, /File starts with:/);
        return true;
      },
    );
  },
);

nodeTest("repeated indented lines stay bounded and closest-block diagnostics stay accurate", () => {
  const repeated = "    const item = value;\n".repeat(49_000);
  const searchTailDiff = `${"  const item = value;\n".repeat(199)}  const item = other;`;
  assert.throws(
    () => applyTargetedEdits(repeated, [{ oldText: searchTailDiff, newText: "x" }], "huge.ts"),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Could not find edits\[0\]\.oldText/);
      return true;
    },
  );

  const sharedPrefix = Array.from({ length: 12 }, (_, i) => `const shared_${i} = ${i};`);
  const wrongBlock = [
    ...sharedPrefix,
    ...Array.from({ length: 8 }, (_, i) => `const wrong_tail_${i} = "alpha_${i}";`),
  ];
  const rightBlock = [
    ...sharedPrefix,
    ...Array.from({ length: 8 }, (_, i) => `const target_tail_${i} = "omega_${i}";`),
  ];
  const searchRightWithOneTypo = rightBlock.map((line, i) =>
    i === 19 ? line.replace("omega_7", "omega_typo") : line,
  );
  const twoBlockSource = `${wrongBlock.join("\n")}\n// gap\n${rightBlock.join("\n")}\n`;
  assert.throws(
    () =>
      applyTargetedEdits(
        twoBlockSource,
        [{ oldText: searchRightWithOneTypo.join("\n"), newText: "replaced" }],
        "blocks.ts",
      ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /Closest block is lines 22-41/);
      return true;
    },
  );

  // Raw whitespace/indentation mismatch on line 6 reports line 6, and a clipped single line stays honest.
  const longLineSource = [
    `const head = "${"a".repeat(1_300)}";`,
    "const line2 = 2;",
    "const line3 = 3;",
    "const line4 = 4;",
    "const line5 = 5;",
    "const line6 =  6;",
  ].join("\n");
  const longLineSearch = longLineSource.replace("const line6 =  6;", "const line6 = 6;");
  assert.throws(
    () =>
      applyTargetedEdits(
        longLineSource,
        [{ oldText: longLineSearch, newText: "replaced" }],
        "long.ts",
      ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /first difference at line 6/);
      return true;
    },
  );
  const clippedHeadSearch = longLineSource.replace('const head = "aaa', 'const head = "bbb');
  assert.throws(
    () =>
      applyTargetedEdits(
        longLineSource,
        [{ oldText: clippedHeadSearch, newText: "replaced" }],
        "clipped.ts",
      ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /showing line 1 \(clipped\)/);
      return true;
    },
  );

  // Literal file contents containing "expand the file" never suppress later edit errors.
  assert.throws(
    () =>
      applyTargetedEdits(
        "const note = 'expand the file safely';\nconst keep = 1;\n",
        [
          { oldText: "const note = 'expand the file typoo';", newText: "a" },
          { oldText: "const missing_second = 2;", newText: "b" },
        ],
        "literal.ts",
      ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /edits\[0\]\.oldText/);
      assert.match(error.message, /edits\[1\]\.oldText/);
      return true;
    },
  );
});

nodeTest(
  "missing endText diagnostic searches only after oldText and reports accurate file line numbers",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "scoped-end.ts");
      const content = [
        "// before marker: very close decoy",
        "const endMarkerCandidate = 1;",
        "const startAnchor = true;",
        "const middleWork = 2;",
        "const endMarkerActual = 3;",
        "",
      ].join("\n");
      await writeFile(target, content);
      const result = await replaceTextInFiles(
        {
          files: [
            {
              path: target,
              edits: [
                {
                  oldText: "const startAnchor = true;",
                  endText: "const endMarkerCandidat = 1;",
                  newText: "const replaced = true;",
                },
              ],
            },
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.details.error, /Could not find edits\[0\]\.endText/);
      assert.doesNotMatch(result.details.error, /endMarkerCandidate/);
      assert.match(result.details.error, /lines 5-5/);
      assert.match(result.details.error, /endMarkerActual/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["failed"],
      );
      assert.equal(result.details.files.filter((file) => file.status === "applied").length, 0);
      assert.equal(result.details.files.filter((file) => file.status === "unattempted").length, 0);
      assert.equal(result.details.files.filter((file) => file.status === "uncertain").length, 0);
    });
  },
);

nodeTest("partial-probe diagnostics use exhaustive search only when full scoring fits", () => {
  const head = Array.from(
    { length: 4 },
    (_, index) => `const shared_header_${index} = "header_${index}";`,
  );
  const body = Array.from(
    { length: 17 },
    (_, index) => `const channel_${index} = "configure blue channel_${index}";`,
  );
  const tail = Array.from(
    { length: 4 },
    (_, index) => `const shared_footer_${index} = "footer_${index}";`,
  );
  const actualBlock = [...head, ...body, ...tail].join("\n");
  const oldText = actualBlock.replace("blue channel_8", "cyan channel_8");
  const decoyBlock = Array.from(
    { length: 25 },
    (_, index) => `const unrelated_${index} = "decoy payload ${index}";`,
  ).join("\n");
  const source = (decoys: number): string => `${`${decoyBlock}\n`.repeat(decoys)}${actualBlock}\n`;

  const exhaustive = errorMessageOf(() =>
    applyTargetedEdits(source(20), [{ oldText, newText: "updated" }], "blocks.ts"),
  );
  assert.match(exhaustive, /Closest block is lines 501-525/);
  assert.doesNotMatch(exhaustive, /Similar sampled block/);

  const sampled = errorMessageOf(() =>
    applyTargetedEdits(source(100), [{ oldText, newText: "updated" }], "blocks.ts"),
  );
  assert.match(sampled, /Similar sampled block is lines 2501-2525/);
  assert.doesNotMatch(sampled, /\nClosest block is/);
});

nodeTest("missing edit idempotence hints require replace mode and distinctive evidence", () => {
  const original = "const flag = false;\nconst answer = 42;\n";
  const plain = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "missing statement;", newText: "false" }], "file.ts"),
  );
  assert.doesNotMatch(plain, /replacement text already appears/);
  const range = errorMessageOf(() =>
    applyTargetedEdits(
      `${original}const done = true;\n`,
      [
        {
          oldText: "missing statement;",
          endText: "never",
          newText: "const answer = 42;\nconst done = true;",
        },
      ],
      "file.ts",
    ),
  );
  assert.doesNotMatch(range, /replacement text already appears/);
  const insert = errorMessageOf(() =>
    applyTargetedEdits(
      original,
      [{ oldText: "missing anchor", newText: "const answer = 42;", insert: "before" }],
      "file.ts",
    ),
  );
  assert.doesNotMatch(insert, /replacement text already appears/);
  const endText = errorMessageOf(() =>
    applyTargetedEdits(
      "start\n" + original,
      [{ oldText: "start", endText: "missing anchor", newText: "const answer = 42;" }],
      "file.ts",
    ),
  );
  assert.match(endText, /Could not find edits\[0\]\.endText/);
  assert.doesNotMatch(endText, /replacement text already appears/);
  const whitespace = errorMessageOf(() =>
    applyTargetedEdits(
      "keep\n\n\n",
      [{ oldText: "missing statement;", newText: "\n\n" }],
      "file.ts",
    ),
  );
  assert.doesNotMatch(whitespace, /replacement text already appears/);
  const legitimate = errorMessageOf(() =>
    applyTargetedEdits(
      original,
      [{ oldText: "const answer = 41;", newText: "const answer = 42;" }],
      "file.ts",
    ),
  );
  assert.match(legitimate, /replacement text already appears at line 2/);
});

nodeTest("ordered non-missing errors identify unpublished preceding changes", () => {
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
    const single = errorMessageOf(() => applyTargetedEdits(original, [edit], "file"));
    assert.match(single, /^edits\[0\]/);
    assert.match(single, reason);
    assert.doesNotMatch(single, /preceding edits/);

    const ordered = errorMessageOf(() =>
      applyTargetedEdits(original, [{ oldText: "seed", newText: "ready" }, edit], "file"),
    );
    assert.match(ordered, /^edits\[1\]/);
    assert.match(ordered, reason);
    assert.match(ordered, /after preceding edits in memory.*No changes were written\.$/);
  }
});

nodeTest("endText ordering errors keep ordered state before the final no-writes suffix", () => {
  const reversed = errorMessageOf(() =>
    applyTargetedEdits(
      "first\nEND\nSTART\n",
      [
        { oldText: "first", newText: "changed" },
        { oldText: "START\n", endText: "END\n", newText: "" },
      ],
      "file.txt",
    ),
  );
  assert.match(reversed, /edits\[1\]\.endText must match after oldText/);
  assert.match(reversed, /in-memory state after preceding edits/);
  assert.ok(reversed.endsWith("No changes were written."));
  const overlapping = errorMessageOf(() =>
    applyTargetedEdits(
      "opening\nSTART\nbody\nEND\nafter\n",
      [
        { oldText: "opening", newText: "changed" },
        { oldText: "START\nbody\nEND", endText: "END", newText: "DONE" },
      ],
      "file.txt",
    ),
  );
  assert.match(overlapping, /edits\[1\]\.endText already matches the end of oldText/);
  assert.match(overlapping, /in-memory state after preceding edits/);
  assert.ok(overlapping.endsWith("No changes were written."));
});

nodeTest("ordered missing-text fallback uses the in-memory excerpt instead of disk", () => {
  const error = errorMessageOf(() =>
    applyTargetedEdits(
      "old heading\n",
      [
        { oldText: "old heading", newText: "new heading" },
        { oldText: "zzzzzzzz", newText: "updated" },
      ],
      "file.txt",
    ),
  );
  assert.match(error, /File starts with:\nnew heading/);
  assert.match(error, /Use the in-memory excerpt above and keep preceding edits/);
  assert.match(error, /do not re-read disk/);
  assert.doesNotMatch(error, /Re-read the target area/);
});

nodeTest("ordered diagnostics do not claim earlier edits when they failed", () => {
  const error = errorMessageOf(() =>
    applyTargetedEdits(
      "same\ntarget\nsame\ntarget\n",
      [
        { oldText: "missing", newText: "x" },
        { oldText: "target", newText: "changed" },
        { oldText: "also-missing", newText: "updated" },
      ],
      "file.txt",
    ),
  );
  assert.match(error, /Could not find edits\[0\]\.oldText/);
  assert.match(error, /edits\[1\]\.oldText matched 2 locations/);
  assert.match(error, /Could not find edits\[2\]\.oldText/);
  assert.doesNotMatch(error, /preceding edits/i);
});

nodeTest("excerpt diffs point to the first missing line", () => {
  const excerpt = matchExcerpt(["same"], ["same", "missing"], 0.8);
  assert.equal(excerpt.diff, 1);
  assert.equal(excerpt.complete, true);
});

nodeTest("missing text with no close match shows the file head", () => {
  assert.throws(
    () =>
      applyTargetedEdits(
        "alpha\nbeta\ngamma\n",
        [{ oldText: "zzzz-not-present", newText: "nope" }],
        "file.txt",
      ),
    /File starts with:\nalpha\nbeta\ngamma/,
  );
});
