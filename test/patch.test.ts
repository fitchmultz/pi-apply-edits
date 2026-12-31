import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyPatchToFiles } from "../src/apply-edits.ts";
import { parsePatch } from "../src/patch/parser.ts";
import { splitLines, type SourceLine } from "../src/patch/source.ts";
import { applyPatchUpdate } from "../src/patch/update.ts";
import { inCanonicalTemporaryDirectory } from "./editing-support.ts";
import { applyPatch, parsePatchUpdate, wrapPatch } from "./patch-support.ts";

// These four input/patch/expected triples reproduce the selected official fixture
// bytes, not output snapshots of this implementation. Copyright 2025 OpenAI,
// Apache-2.0 (LICENSE-codex). Source: codex-rs/apply-patch/tests/fixtures/scenarios
// at 4e21628f9ec9ee656650cd2b62ef92225725b5ac (rust-v0.155.1).
for (const fixture of [
  {
    name: "003_multiple_chunks",
    path: "multi.txt",
    original: "line1\nline2\nline3\nline4\n",
    patch: "@@\n-line2\n+changed2\n@@\n-line4\n+changed4",
    expected: "line1\nchanged2\nline3\nchanged4\n",
  },
  {
    name: "016_pure_addition_update_chunk",
    path: "input.txt",
    original: "line1\nline2\n",
    patch: "@@\n+added line 1\n+added line 2",
    expected: "line1\nline2\nadded line 1\nadded line 2\n",
  },
  {
    name: "022_update_file_end_of_file_marker",
    path: "tail.txt",
    original: "first\nsecond\n",
    patch: "@@\n first\n-second\n+second updated\n*** End of File",
    expected: "first\nsecond updated\n",
  },
  {
    name: "023_preserves_crlf_line_endings",
    path: "lines.txt",
    original: "one\r\ntwo\r\nthree\r\n",
    patch: "@@\n-one\n+ONE\n two\n+between\n three",
    expected: "ONE\r\ntwo\r\nbetween\r\nthree\r\n",
  },
]) {
  nodeTest(`Codex fixture: ${fixture.name}`, () => {
    const operation = parsePatch(
      wrapPatch(`*** Update File: ${fixture.path}\n${fixture.patch}`) + "\n",
    ).operations[0];
    assert(operation !== undefined);
    assert.equal(operation.kind, "update");
    assert.equal(applyPatchUpdate(fixture.original, operation).text, fixture.expected);
  });
}

nodeTest("parses add, empty add, delete, update, move and pure move", () => {
  const { operations, paths } = parsePatch(
    wrapPatch(
      "*** Add File: new\n+hello\n+\n*** Add File: empty\n*** Delete File: gone\n" +
        "*** Update File: old\n*** Move to: moved\n@@\n-old\n+new\n" +
        "*** Update File: unchanged\n*** Move to: destination",
    ),
  );
  assert.deepEqual(operations, [
    { kind: "add", path: "new", content: "hello\n\n" },
    { kind: "add", path: "empty", content: "" },
    { kind: "delete", path: "gone" },
    {
      kind: "update",
      path: "old",
      moveTo: "moved",
      chunks: [
        {
          anchors: [],
          lines: [
            { kind: "delete", text: "old" },
            { kind: "add", text: "new" },
          ],
          endOfFile: false,
        },
      ],
    },
    { kind: "update", path: "unchanged", moveTo: "destination", chunks: [] },
  ]);
  assert.deepEqual(
    paths.map((span) => span.path),
    ["new", "empty", "gone", "old", "moved", "unchanged", "destination"],
  );
  const pureMove = operations[4];
  assert(pureMove !== undefined);
  assert.equal(pureMove.kind, "update");
  assert.equal(
    applyPatchUpdate("\uFEFFunchanged\r\nlast", pureMove).text,
    "\uFEFFunchanged\r\nlast",
  );
});

nodeTest("new files preserve literal body bytes and mixed patch line endings", () => {
  const input =
    "*** Begin Patch\r\n*** Add File: @ literal \r+\uFEFFfirst  \r\n+second\n+third\r*** End Patch";
  assert.deepEqual(parsePatch(input).operations, [
    { kind: "add", path: "@ literal ", content: "\uFEFFfirst  \r\nsecond\nthird\r" },
  ]);
});

nodeTest("parse and update results are fresh values that callers may revise", () => {
  const original = "head\nold\nmiddle\nold\n";
  const input = wrapPatch("*** Update File: draft.txt\n@@ head\n-old\n+new");
  const parsed = parsePatch(input);
  const [path] = parsed.paths;
  assert(path !== undefined);
  path.path = "final.txt";
  parsed.operations.push({ kind: "delete", path: "draft.txt" });
  const operation = parsed.operations[0];
  assert(operation !== undefined);
  assert.equal(operation.kind, "update");
  operation.path = "final.txt";
  const [chunk] = operation.chunks;
  assert(chunk !== undefined);
  const replacement = chunk.lines[1];
  assert(replacement !== undefined);
  // The added anchor disambiguates the repeated "old" context.
  chunk.anchors.push("middle");
  replacement.text = "revised";
  const result = applyPatchUpdate(original, operation);
  // Rebasing a result into an enclosing document cannot leak into later results.
  result.text = `preamble\n${result.text}`;
  for (const match of result.matches) {
    match.line += 1;
  }
  result.matches.unshift({ line: 1, strategy: "exact" });
  assert.deepEqual(applyPatchUpdate(original, operation), {
    text: "head\nold\nmiddle\nrevised\n",
    matches: [
      { line: 1, strategy: "exact" },
      { line: 3, strategy: "exact" },
      { line: 4, strategy: "exact" },
    ],
  });
  const start = input.indexOf("draft.txt");
  assert.deepEqual(parsePatch(input), {
    operations: [
      {
        kind: "update",
        path: "draft.txt",
        chunks: [
          {
            anchors: ["head"],
            lines: [
              { kind: "delete", text: "old" },
              { kind: "add", text: "new" },
            ],
            endOfFile: false,
          },
        ],
      },
    ],
    paths: [{ start, end: start + "draft.txt".length, path: "draft.txt", text: "draft.txt" }],
  });
});

nodeTest("line splitting matches CRLF, CR, and LF with exact UTF-16 spans", () => {
  for (const input of [
    "",
    "🧭",
    "\r",
    "\n",
    "\r\n",
    "\n\r",
    "\r\r\n\n",
    "\n\n",
    "\r\r",
    "\r\n\r\n",
    "\na\r\n🧭\r\rb\u2028\u2029",
    "a\nb\nc\r",
    "a\rb\rc\n",
  ]) {
    const expected: SourceLine[] = [];
    let start = 0;
    for (const match of input.matchAll(/\r\n|\n|\r/g)) {
      const end = match.index + match[0].length;
      expected.push({ text: input.slice(start, match.index), ending: match[0], start, end });
      start = end;
    }
    if (start < input.length) {
      expected.push({ text: input.slice(start), ending: "", start, end: input.length });
    }
    assert.deepEqual(splitLines(input), expected, JSON.stringify(input));
  }
});

nodeTest("grammar rejects malformed envelopes, headers, bodies, and misplaced markers", () => {
  // Deliberate deviations from Codex: no heredoc wrapper, padded marker, empty patch, or env ID.
  const cases: readonly (readonly [string, RegExp])[] = [
    ["", /Invalid patch at line 1: expected '\*\*\* Begin Patch', found end of patch/],
    [
      "*** Add File: f\n+x\n*** End Patch",
      /Invalid patch at line 1: expected '\*\*\* Begin Patch', found "\*\*\* Add File: f"/,
    ],
    [
      " " + wrapPatch("*** Delete File: f"),
      /Invalid patch at line 1: expected '\*\*\* Begin Patch'/,
    ],
    [
      `<<'EOF'\n${wrapPatch("*** Delete File: f")}\nEOF`,
      /Invalid patch at line 1: expected '\*\*\* Begin Patch'/,
    ],
    [
      "*** Begin Patch",
      /Invalid patch at line 2: expected '\*\*\* End Patch' after '\*\*\* Begin Patch', found end of patch/,
    ],
    [
      "*** Begin Patch\n*** Add File: f\n+x",
      /Invalid patch at line 3: expected '\*\*\* End Patch', found "\+x"/,
    ],
    [wrapPatch("*** Delete File: f") + " ", /Invalid patch at line 3: expected '\*\*\* End Patch'/],
    [
      wrapPatch("*** Delete File: f") + "\n*** End Patch",
      /Invalid patch at line 4: unexpected content after earlier '\*\*\* End Patch': found "\*\*\* End Patch"/,
    ],
    [
      wrapPatch("*** Delete File: f") + "\nextra",
      /Invalid patch at line 4: unexpected content after earlier '\*\*\* End Patch': found "extra"/,
    ],
    [
      wrapPatch("*** Delete File: f") + "\n\n",
      /Invalid patch at line 4: unexpected content after earlier '\*\*\* End Patch': found ""/,
    ],
    [
      wrapPatch("*** End Patch\n*** Delete File: f"),
      /Invalid patch at line 3: unexpected content after earlier '\*\*\* End Patch'/,
    ],
    ["*** Begin Patch\n*** End Patch", /Patch must contain at least one file operation/],
    [
      wrapPatch("*** Begin Patch\n*** Delete File: f"),
      /Invalid patch at line 2: expected Add File, Delete File, or Update File header/,
    ],
    [
      wrapPatch("*** Environment ID: remote\n*** Delete File: f"),
      /Invalid patch at line 2: expected Add File, Delete File, or Update File header/,
    ],
    [
      wrapPatch("*** Move to: f"),
      /Invalid patch at line 2: '\*\*\* Move to:' must immediately follow an '\*\*\* Update File:' header/,
    ],
    [
      wrapPatch("*** Update File: f\n*** Move to: g\n*** Move to: h"),
      /Invalid patch at line 4: '\*\*\* Move to:' must immediately follow an '\*\*\* Update File:' header/,
    ],
    [
      wrapPatch("*** Update File: f\n@@\n-old\n+new\n*** Move to: g"),
      /Invalid patch at line 6: '\*\*\* Move to:' must immediately follow an '\*\*\* Update File:' header/,
    ],
    [
      wrapPatch("*** End of File"),
      /Invalid patch at line 2: '\*\*\* End of File' must follow a non-empty update chunk/,
    ],
    [
      wrapPatch("*** Delete File: f\n+x"),
      /Invalid patch at line 3: expected Add File, Delete File, or Update File header/,
    ],
    [
      wrapPatch("*** Update File: f"),
      /Invalid patch at line 2: Update File requires changes or Move to/,
    ],
    [
      wrapPatch("*** Update File: f\n@@"),
      /Invalid patch at line 3: update chunk must contain lines after its anchors/,
    ],
    [
      wrapPatch("*** Update File: f\n@@ a\n@@ b"),
      /Invalid patch at line 3: update chunk must contain lines after its anchors/,
    ],
    [
      wrapPatch("*** Update File: f\n@@\nold\n+new"),
      /Invalid patch at line 4: Update File lines must start with ' ', '\+', or '-'/,
    ],
    [
      wrapPatch("*** Update File: f\n*** End of File"),
      /Invalid patch at line 3: End of File requires a non-empty chunk/,
    ],
    [
      wrapPatch("*** Update File: f\n-old\n+new\n*** End of File\n*** End of File"),
      /Invalid patch at line 5: End of File must be the last line of an update/,
    ],
    [
      wrapPatch("*** Update File: f\n-old\n+new\n*** End of File\n@@\n+extra"),
      /Invalid patch at line 5: End of File must be the last line of an update/,
    ],
  ];
  for (const [patch, expected] of cases) {
    assert.throws(() => parsePatch(patch), expected, JSON.stringify(patch));
  }

  for (const line of ["bad", "", "@@", " x"]) {
    assert.throws(
      () => parsePatch(wrapPatch(`*** Add File: f\n${line}`)),
      /Invalid patch at line 3: Add File lines must start with '\+' \(including blank lines\); do not use @@/,
    );
  }
  for (const kind of ["Add", "Delete", "Update"]) {
    const header = `*** ${kind} File:`;
    for (const suffix of ["", " "]) {
      assert.throws(
        () => parsePatch(wrapPatch(header + suffix)),
        /Invalid patch at line 2: path must be non-empty/,
      );
    }
    for (const suffix of ["file", "\tfile"]) {
      assert.throws(
        () => parsePatch(wrapPatch(header + suffix)),
        /must be followed by a space and path/,
      );
    }
  }
  for (const header of ["*** Move to:", "*** Move to: "]) {
    assert.throws(
      () => parsePatch(wrapPatch(`*** Update File: f\n${header}\n-old\n+new`)),
      /Invalid patch at line 3: path must be non-empty/,
    );
  }
  for (const header of ["*** Move to:g", "*** Move to:\tg"]) {
    assert.throws(
      () => parsePatch(wrapPatch(`*** Update File: f\n${header}\n-old\n+new`)),
      /Invalid patch at line 3: '\*\*\* Move to:' must be followed by a space and destination path/,
    );
  }
});

nodeTest("named anchors distinguish literal FEFF from Unicode whitespace", () => {
  assert.equal(
    applyPatch("head\n\uFEFF\nold\n", "@@ \uFEFF\n-old\n+new").text,
    "head\n\uFEFF\nnew\n",
  );
  for (const anchor of ["@@ ", "@@   ", "@@ \t", "@@ \t\u0085\u2002"]) {
    assert.throws(
      () => parsePatchUpdate(`${anchor}\n-old\n+new`),
      /Invalid patch at line 3: named @@ anchor must be non-empty/,
    );
  }
});

nodeTest("patch boundary errors quote a bounded UTF-8 excerpt of the offending line", () => {
  const line = "x" + "🧭".repeat(125_000);
  const excerpt = "x" + "🧭".repeat(63) + "...";
  assert.throws(() => parsePatch(line), {
    message: `Invalid patch at line 1: expected '*** Begin Patch', found ${JSON.stringify(excerpt)}`,
  });
  assert.throws(() => parsePatch(`${wrapPatch("*** Delete File: f")}\n${line}`), {
    message: `Invalid patch at line 4: unexpected content after earlier '*** End Patch': found ${JSON.stringify(excerpt)}`,
  });
});

nodeTest("validates Unicode and NUL in paths, patch bodies and original text", () => {
  for (const invalid of ["\0", "\ud800", "\udc00"]) {
    assert.throws(() => parsePatch(wrapPatch(`*** Add File: ${invalid}\n+x`)), /NUL|Unicode/);
    assert.throws(() => parsePatch(wrapPatch(`*** Add File: f\n+${invalid}`)), /NUL|Unicode/);
    assert.throws(() => applyPatch(invalid, "@@\n+x"), /NUL|Unicode/);
  }
  assert.equal(applyPatch("🙂\n", "@@\n-🙂\n+🧭").text, "🧭\n");
});

nodeTest("bounds file operations and chunks without obscuring malformed structure", () => {
  const full = Array.from({ length: 64 }, (_, index) => `*** Delete File: file${index}`).join("\n");
  assert.equal(parsePatch(wrapPatch(full)).operations.length, 64);
  assert.throws(() => parsePatch(wrapPatch(`${full}\n*** End Patch`)), /content after earlier/);
  assert.throws(
    () => parsePatch(wrapPatch(`${full}\n*** Move to: elsewhere`)),
    /must immediately follow/,
  );
  assert.throws(
    () => parsePatch(wrapPatch(`${full}\n*** Add File: extra`)),
    /more than 64 file operations/,
  );
  const chunks = (count: number) =>
    Array.from({ length: count }, (_, i) => `@@\n-${i}\n+new ${i}`).join("\n");
  assert.equal(parsePatchUpdate(chunks(100)).chunks.length, 100);
  assert.throws(() => parsePatchUpdate(chunks(101)), /100 chunks/);
});

nodeTest("stacked anchors all resolve in strict source order and appear in match receipts", () => {
  const original = "class A\n  method\n    old\nend\n";
  const result = applyPatch(original, "@@ class A\n@@ method\n-old\n+literal");
  assert.equal(result.text, "class A\n  method\nliteral\nend\n");
  assert.deepEqual(result.matches, [
    { line: 1, strategy: "exact" },
    { line: 2, strategy: "whitespace" },
    { line: 3, strategy: "whitespace" },
  ]);
  for (const anchors of ["@@ absent", "@@ class A\n@@ absent", "@@ method\n@@ class A"]) {
    assert.throws(() => applyPatch(original, `${anchors}\n-old\n+new`), /Could not find anchor/);
  }
  assert.throws(() => applyPatch(original, "@@ absent\n+append"), /Could not find anchor/);
  assert.throws(
    () => applyPatch(original, "@@ absent\n+append\n*** End of File"),
    /Could not find anchor/,
  );
});

nodeTest("unscoped repeated blocks and repeated anchors reject ambiguity", () => {
  const original = "first\nold\nsecond\nold\n";
  assert.throws(() => applyPatch(original, "@@\n-old\n+new"), /Ambiguous context.*2, 4/);
  assert.throws(
    () => applyPatch("method\nold\nmethod\nother\n", "@@ method\n-old\n+new"),
    /Ambiguous anchor/,
  );
  assert.throws(() => applyPatch(" old \n\told\n", "@@\n-old\n+new"), /Ambiguous context/);
  assert.throws(() => applyPatch("“old”\n”old“\n", '@@\n-"old"\n+new'), /Ambiguous context/);
});

nodeTest(
  "unique full context or suffix anchors disambiguate without guessed language boundaries",
  () => {
    const original = "first\nold\nsecond\nold\n";
    assert.equal(applyPatch(original, "@@\n first\n-old\n+new").text, "first\nnew\nsecond\nold\n");
    assert.equal(applyPatch(original, "@@ second\n-old\n+new").text, "first\nold\nsecond\nnew\n");
    // A first-section anchor does not invent a scope ending at the next section.
    assert.throws(() => applyPatch(original, "@@ first\n-old\n+new"), /Ambiguous context/);
  },
);

const correctionContext = Array.from({ length: 120 }, (_, i) => `"step ${i + 1}"`);
const correctedContext = correctionContext
  .map((line) => `  ${line.replaceAll('"', "“")}`)
  .join("\n");
const correctionPadding = "// unchanged filler\n".repeat(1_000);
const correctionBody = `@@\n${correctionContext.map((line) => ` ${line}`).join("\n")}\n-old\n+new`;

const patchApplyFixtures = [
  {
    name: "numeric coordinates are ignored when unique context follows",
    original: "head\nold\n",
    body: "@@ -29,2\t+30,2  @@ \n head\n-old\n+new",
    expected: "head\nnew\n",
  },
  {
    name: "trailing numeric header text acts as a literal anchor",
    original: "section one\nold\nsection two\nold\n",
    body: "@@ -1 +8 @@   section two  \n-old\n+new",
    expected: "section one\nold\nsection two\nnew\n",
  },
  {
    name: "numeric-looking literal source anchor matches literally",
    original: "-1 +1 @@\nold\n",
    body: "@@ -1 +1 @@\n-old\n+new",
    expected: "-1 +1 @@\nnew\n",
  },
  {
    name: "bare blank context selects the correct repeated block",
    original: "head\r\nold\r\ntail\r\nhead\r\n\r\nold\r\ntail\r\n",
    body: "@@\n head\n\n-old\n+new\n tail",
    expected: "head\r\nold\r\ntail\r\nhead\r\n\r\nnew\r\ntail\r\n",
  },
  {
    name: "adjacent replacement chunks may share untouched trailing context",
    original: "a\nb\nc\nd\ne\n",
    body: "@@\n-a\n+A\n b\n c\n d\n@@\n b\n c\n-d\n+D\n e",
    expected: "A\nb\nc\nD\ne\n",
  },
  {
    name: "adjacent insertion chunks may share context and insert at the same boundary",
    original: "head\r\nboundary\r\ntail",
    body: "@@ head\n+first\n boundary\n tail\n@@\n+second\n boundary\n+third\n tail",
    expected: "head\r\nfirst\r\nsecond\r\nboundary\r\nthird\r\ntail",
  },
  {
    name: "the similarity work limit does not block normalized matching",
    original: `${correctionPadding}${correctedContext}\n  old\n`,
    body: correctionBody,
    expected: `${correctionPadding}${correctedContext}\nnew\n`,
  },
];

nodeTest("patch context applies", { concurrency: 4 }, async (t) => {
  await Promise.all(
    patchApplyFixtures.map((fixture) =>
      t.test(fixture.name, async () => {
        await inCanonicalTemporaryDirectory(async (cwd) => {
          const path = join(cwd, "file.txt");
          await writeFile(path, fixture.original);
          const result = await applyPatchToFiles(
            wrapPatch(`*** Update File: file.txt\n${fixture.body}`),
            cwd,
          );
          assert.equal(result.details.error, undefined, result.summary);
          assert.deepEqual(result.details.modifiedFiles, [path]);
          assert.equal(result.details.files[0]?.status, "applied");
          assert.equal(await readFile(path, "utf8"), fixture.expected);
        });
      }),
    ),
  );
});
