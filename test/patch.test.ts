import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { applyPatchToFiles, resolveInputPath } from "../src/apply-edits.ts";
import { FUZZY_CONTENT_LINES, FUZZY_PATTERN_BYTES } from "../src/editing/contracts.ts";
import { normalizeTypography } from "../src/editing/text.ts";
import { applyPatchUpdate, bindPatchPaths, parsePatch, type PatchOperation } from "../src/patch.ts";
import { ambiguousPatchChunk, missingPatchMessage } from "../src/patch/diagnostics.ts";
import { PatchMatcher, type MatchScope } from "../src/patch/matching.ts";
import {
  displayRelativePath,
  isWindowsPathStyle,
  readPatch,
  resolvePatchPath,
  windowsRootLength,
} from "../src/patch/parser.ts";
import {
  SequencePlanner,
  withoutFinalNewline,
  type PlannedAnchorStep,
  type PlannedContextStep,
  type PlannedStep,
  type SequenceHost,
} from "../src/patch/sequence.ts";
import { closestPatchWindow } from "../src/patch/similarity.ts";
import { splitLines, type SourceLine } from "../src/patch/source.ts";

const wrap = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;
function update(body: string): Extract<PatchOperation, { kind: "update" }> {
  const operation = parsePatch(wrap(`*** Update File: file.txt\n${body}`)).operations[0];
  assert(operation !== undefined);
  assert.equal(operation.kind, "update");
  return operation;
}
const apply = (original: string, body: string) => applyPatchUpdate(original, update(body));

nodeTest("named anchors distinguish literal FEFF from Unicode whitespace", () => {
  assert.equal(apply("head\n\uFEFF\nold\n", "@@ \uFEFF\n-old\n+new").text, "head\n\uFEFF\nnew\n");
  assert.throws(() => update("@@ \t\u0085\u2002\n-old\n+new"), /named @@ anchor must be non-empty/);
});

nodeTest("incomplete device paths are not mistaken for UNC volumes", () => {
  for (const path of ["\\\\?\\UNC\\", "\\\\?\\UNC\\server", "//?/UNC/server", "\\\\?\\C:"]) {
    assert.equal(windowsRootLength(path), 1, path);
    assert.equal(isWindowsPathStyle(path), false, path);
  }
  const drive = "\\\\?\\C:\\";
  assert.equal(windowsRootLength(`${drive}work`), drive.length);
  assert.equal(isWindowsPathStyle(`${drive}work`), true);
});

nodeTest("display paths leave UNC volumes intact under a partial root", () => {
  for (const [path, roots] of [
    ["\\\\server\\share\\file", ["\\", "\\\\", "\\\\server", "//server/"]],
    ["\\\\?\\UNC\\server\\share\\file", ["\\", "\\\\?", "\\\\?\\UNC", "\\\\?\\UNC\\server"]],
  ] as const) {
    for (const root of roots) {
      assert.equal(displayRelativePath(path, root, true), path, root);
    }
    assert.equal(displayRelativePath(path, path.slice(0, -5), true), "file");
  }
});

nodeTest("Windows display paths distinguish a device drive from its root directory", () => {
  for (const [drive, separator] of [
    ["\\\\?\\C:", "\\"],
    ["//?/C:", "/"],
    ["\\\\.\\C:", "\\"],
    ["//./C:", "/"],
  ] as const) {
    const root = drive + separator;
    const child = `${root}file`;
    assert.deepEqual(
      [
        displayRelativePath(drive, root, true),
        displayRelativePath(child, drive, true),
        displayRelativePath(child, root, true),
        displayRelativePath(root, root + separator, true),
      ],
      [drive, child, "file", "."],
    );
  }
  assert.equal(displayRelativePath("\\\\?\\C:", "\\\\?\\C:\\"), "\\\\?\\C:");
});

nodeTest("Windows display prefixes preserve raw offsets when case conversion expands", () => {
  assert.equal(displayRelativePath("C:\\İ\\Child", "c:/i\u0307"), "Child");
  assert.equal(displayRelativePath("C:\\i\u0307\\Child", "c:/İ"), "Child");
  assert.equal(displayRelativePath("C:\\i\u0307", "c:/İ"), ".");
  assert.equal(displayRelativePath("C:\\İnew\\Child", "c:/i\u0307"), "C:\\İnew\\Child");
  assert.equal(displayRelativePath("\\\\srv\\İ\\Child", "//srv/i\u0307", true), "Child");
});

nodeTest("file operation limit does not obscure malformed patch structure", () => {
  const full = Array.from({ length: 64 }, (_, index) => `*** Delete File: file${index}`).join("\n");
  assert.equal(parsePatch(wrap(full)).operations.length, 64);
  assert.throws(() => parsePatch(wrap(`${full}\n*** End Patch`)), /content after earlier/);
  assert.throws(
    () => parsePatch(wrap(`${full}\n*** Move to: elsewhere`)),
    /must immediately follow/,
  );
  assert.throws(
    () => parsePatch(wrap(`${full}\n*** Add File: extra`)),
    /more than 64 file operations/,
  );
});

nodeTest("malformed operation paths name the empty path or missing separator", () => {
  for (const kind of ["Add", "Delete", "Update"]) {
    const header = `*** ${kind} File:`;
    for (const suffix of ["", " "]) {
      assert.throws(
        () => parsePatch(wrap(header + suffix)),
        /Invalid patch at line 2: path must be non-empty/,
      );
    }
    for (const suffix of ["file", "\tfile"]) {
      assert.throws(
        () => parsePatch(wrap(header + suffix)),
        /must be followed by a space and path/,
      );
    }
  }
});

nodeTest("invalid working directories neither parse nor replace the cached patch view", () => {
  const current = wrap("*** Add File: current");
  const other = wrap("*** Add File: other");
  const view = readPatch(current);
  assert.throws(() => bindPatchPaths(other, "relative"), /cwd must be absolute/);
  assert.equal(readPatch(current), view);
  assert.throws(() => bindPatchPaths("malformed", "\0"), /cwd cannot contain NUL bytes/);
});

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

function observeArrayPush(observe: (item: unknown) => void, run: () => void): void {
  const prototype: object = Array.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "push");
  assert(descriptor !== undefined);
  const push = Array.prototype.push as (...items: unknown[]) => number;
  Object.defineProperty(prototype, "push", {
    ...descriptor,
    value(this: unknown[], ...items: unknown[]): number {
      if (items.length === 1) {
        observe(items[0]);
      }
      return push.apply(this, items);
    },
  });
  try {
    run();
  } finally {
    Object.defineProperty(prototype, "push", descriptor);
  }
}

nodeTest("normalization near the end caches adjacent lines without filling earlier gaps", () => {
  const reads: number[] = [];
  const start = 10_000;
  const lines = [...Array<string>(start).fill("unused"), "head ", "middle ", "tail "];
  const matcher = new PatchMatcher(
    observedLines(lines, (index) => reads.push(index)),
    "",
  );
  let cached = 0;
  observeArrayPush(
    (item) => {
      if (item === "head" || item === "middle" || item === "tail") {
        cached++;
      }
    },
    () => {
      assert.deepEqual(matcher.findCandidates(["middle"], matchScope(start + 1))?.indices, [
        start + 1,
      ]);
      assert.deepEqual(matcher.findCandidates(["head", "middle"], matchScope(start))?.indices, [
        start,
      ]);
    },
  );
  assert.equal(cached, 3);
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

nodeTest("overfull vote buckets preserve earliest ties without retaining all starts", () => {
  const source = ["x".repeat(2_000_001), ...Array<string>(160).fill("same line")];
  let candidates = 0;
  observeArrayPush(
    (item) => {
      if (typeof item === "number" && item >= 1 && item <= 160) {
        candidates++;
      }
    },
    () => {
      assert.deepEqual(closestPatchWindow(source, ["same line"], wholeSimilarityScope), {
        start: 1,
        score: 1,
        sampled: true,
      });
    },
  );
  assert.equal(candidates, 64);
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
    const operation = parsePatch(wrap(`*** Update File: ${fixture.path}\n${fixture.patch}`) + "\n")
      .operations[0];
    assert(operation !== undefined);
    assert.equal(operation.kind, "update");
    assert.equal(applyPatchUpdate(fixture.original, operation).text, fixture.expected);
  });
}

nodeTest("parses add, empty add, delete, update, move and pure move", () => {
  const { operations, paths } = parsePatch(
    wrap(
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

nodeTest("parse and update results are fresh values that callers may revise", () => {
  const original = "head\nold\nmiddle\nold\n";
  const input = wrap("*** Update File: draft.txt\n@@ head\n-old\n+new");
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

nodeTest("requires a strict envelope and rejects malformed or duplicate structural markers", () => {
  // Deliberate deviations: no heredoc wrapper, padded marker, empty patch, or environment ID.
  for (const patch of [
    "",
    "*** Begin Patch\n*** End Patch",
    "*** Begin Patch\n*** Add File: f\n+x",
    "*** Add File: f\n+x\n*** End Patch",
    wrap("*** Begin Patch\n*** Delete File: f"),
    wrap("*** End Patch\n*** Delete File: f"),
    wrap("*** Delete File: f") + "\n*** End Patch",
    " " + wrap("*** Delete File: f"),
    wrap("*** Delete File: f") + " ",
    `<<'EOF'\n${wrap("*** Delete File: f")}\nEOF`,
    wrap("*** Environment ID: remote\n*** Delete File: f"),
    wrap("*** Add File: \n+x"),
    wrap("*** Update File: \n-old\n+new"),
    wrap("*** Delete File: "),
    wrap("*** Update File: f\n*** Move to: "),
    wrap("*** Move to: f"),
    wrap("*** Update File: f\n*** Move to: g\n*** Move to: h"),
    wrap("*** Delete File: f\n+x"),
    wrap("*** Add File: f\n x"),
    wrap("*** Update File: f"),
    wrap("*** Update File: f\n@@"),
    wrap("*** Update File: f\n@@ \n-old\n+new"),
    wrap("*** Update File: f\n@@\nold\n+new"),
    wrap("*** Update File: f\n*** End of File"),
    wrap("*** Update File: f\n-old\n+new\n*** End of File\n*** End of File"),
    wrap("*** Update File: f\n-old\n+new\n*** End of File\n@@\n+extra"),
  ]) {
    assert.throws(() => parsePatch(patch), /patch|Patch|Update|File/);
  }
});

nodeTest("body parse failures name the offending line", () => {
  // Advancing before validation used to report the following line.
  for (const line of ["bad", "", "@@"]) {
    assert.throws(
      () => parsePatch(wrap(`*** Add File: f\n${line}`)),
      /Invalid patch at line 3: Add File lines must start with '\+' \(including blank lines\); do not use @@/,
    );
  }
  assert.throws(
    () => parsePatch(wrap("*** Update File: \n-old\n+new")),
    /Invalid patch at line 2: path must be non-empty/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Update File: f\n@@\nold\n+new")),
    /Invalid patch at line 4: Update File lines must start with ' ', '\+', or '-'/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Delete File: ")),
    /Invalid patch at line 2: path must be non-empty/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Update File: f\n@@ \n-old\n+new")),
    /Invalid patch at line 3: named @@ anchor must be non-empty/,
  );
  for (const anchor of ["@@   ", "@@ \t"]) {
    assert.throws(
      () => parsePatch(wrap(`*** Update File: f\n${anchor}\n-old\n+new`)),
      /Invalid patch at line 3: named @@ anchor must be non-empty/,
    );
  }
  assert.throws(
    () => apply("head\n  \nold\n  \nold\n", "@@   \n-old\n+new"),
    /Invalid patch at line 3: named @@ anchor must be non-empty/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Update File: f\n*** End of File")),
    /Invalid patch at line 3: End of File requires a non-empty chunk/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Update File: f")),
    /Invalid patch at line 2: Update File requires changes or Move to/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Update File: f\n@@")),
    /Invalid patch at line 3: update chunk must contain lines after its anchors/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Update File: f\n@@ a\n@@ b")),
    /Invalid patch at line 3: update chunk must contain lines after its anchors/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Update File: f\n-old\n+new\n*** End of File\n@@\n+extra")),
    /Invalid patch at line 5: End of File must be the last line of an update/,
  );
});

nodeTest("malformed move destinations are reported at their own header", () => {
  for (const header of ["*** Move to:", "*** Move to: "]) {
    assert.throws(
      () => parsePatch(wrap(`*** Update File: f\n${header}\n-old\n+new`)),
      /Invalid patch at line 3: path must be non-empty/,
    );
  }
  for (const header of ["*** Move to:g", "*** Move to:\tg"]) {
    assert.throws(
      () => parsePatch(wrap(`*** Update File: f\n${header}\n-old\n+new`)),
      /Invalid patch at line 3: '\*\*\* Move to:' must be followed by a space and destination path/,
    );
  }
});

nodeTest("reports patch boundary failures with line numbers and offending text", () => {
  assert.throws(
    () => parsePatch(""),
    /Invalid patch at line 1: expected '\*\*\* Begin Patch', found end of patch/,
  );
  assert.throws(
    () => parsePatch("*** Add File: f\n+x\n*** End Patch"),
    /Invalid patch at line 1: expected '\*\*\* Begin Patch', found "\*\*\* Add File: f"/,
  );
  assert.throws(
    () => parsePatch("*** Begin Patch"),
    /Invalid patch at line 2: expected '\*\*\* End Patch' after '\*\*\* Begin Patch', found end of patch/,
  );
  assert.throws(
    () => parsePatch("*** Begin Patch\n*** Add File: f\n+x"),
    /Invalid patch at line 3: expected '\*\*\* End Patch', found "\+x"/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Delete File: f") + "\n*** End Patch"),
    /Invalid patch at line 4: unexpected content after earlier '\*\*\* End Patch': found "\*\*\* End Patch"/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Delete File: f") + "\nextra"),
    /Invalid patch at line 4: unexpected content after earlier '\*\*\* End Patch': found "extra"/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Delete File: f") + "\n\n"),
    /Invalid patch at line 4: unexpected content after earlier '\*\*\* End Patch': found ""/,
  );
});

nodeTest("patch boundary errors quote a bounded UTF-8 excerpt of the offending line", () => {
  const line = "x" + "🧭".repeat(125_000);
  const excerpt = "x" + "🧭".repeat(63) + "...";
  assert.throws(() => parsePatch(line), {
    message: `Invalid patch at line 1: expected '*** Begin Patch', found ${JSON.stringify(excerpt)}`,
  });
  assert.throws(() => parsePatch(`${wrap("*** Delete File: f")}\n${line}`), {
    message: `Invalid patch at line 4: unexpected content after earlier '*** End Patch': found ${JSON.stringify(excerpt)}`,
  });
});

nodeTest("rejects misplaced structural markers with the offending line", () => {
  assert.throws(
    () => parsePatch(wrap("*** Move to: f")),
    /Invalid patch at line 2: '\*\*\* Move to:' must immediately follow an '\*\*\* Update File:' header/,
  );
  assert.throws(
    () => parsePatch(wrap("*** Update File: f\n@@\n-old\n+new\n*** Move to: g")),
    /Invalid patch at line 6: '\*\*\* Move to:' must immediately follow an '\*\*\* Update File:' header/,
  );
  assert.throws(
    () => parsePatch(wrap("*** End of File")),
    /Invalid patch at line 2: '\*\*\* End of File' must follow a non-empty update chunk/,
  );
});

nodeTest("validates Unicode and NUL in paths, patch bodies and original text", () => {
  for (const invalid of ["\0", "\ud800", "\udc00"]) {
    assert.throws(() => parsePatch(wrap(`*** Add File: ${invalid}\n+x`)), /NUL|Unicode/);
    assert.throws(() => parsePatch(wrap(`*** Add File: f\n+${invalid}`)), /NUL|Unicode/);
    assert.throws(() => apply(invalid, "@@\n+x"), /NUL|Unicode/);
  }
  assert.equal(apply("🙂\n", "@@\n-🙂\n+🧭").text, "🧭\n");
});

nodeTest("binds original UTF-16 header spans only, expanding leading ~/", () => {
  const paths = [
    "🙂 @ ~ file\u00a0 ",
    "~/expanded",
    "./~/literal",
    "@name",
    "file://literal",
    "  ",
    resolve("/tmp", "absolute") + "/../kept  ",
  ];
  const input =
    "*** Begin Patch\r\n" +
    paths
      .map((path, index) =>
        index % 2 === 0
          ? `*** Add File: ${path}\r\n+*** Update File: body path\r\n+@ ~ \u2009text  \r\n`
          : `*** Update File: ${path}\r\n*** Move to: move ${index} \r\n@@\r\n-old\r\n+new\r\n`,
      )
      .join("") +
    "*** End Patch\r\n";
  const parsed = parsePatch(input);
  for (const span of parsed.paths) {
    assert.equal(input.slice(span.start, span.end), span.path);
  }
  const cwd = resolve("/tmp", "literal-cwd");
  const bound = bindPatchPaths(input, cwd, resolveInputPath);
  const rebound = parsePatch(bound);
  assert.deepEqual(readPatch(bound), rebound);
  assert.deepEqual(readPatch(input), parsed);
  const home = homedir();
  const homePrefix = home.endsWith("/") ? home : `${home}/`;
  assert.deepEqual(
    rebound.paths.map((span) => span.path),
    parsed.paths.map((span) => {
      if (span.path.startsWith("~/")) {
        return `${homePrefix}${span.path.slice(2)}`;
      }
      return isAbsolute(span.path) ? span.path : `${cwd}/${span.path}`;
    }),
  );
  const withoutPaths = (text: string) => {
    const spans = parsePatch(text).paths;
    let body = text;
    for (const span of spans.toReversed()) {
      body = body.slice(0, span.start) + "<PATH>" + body.slice(span.end);
    }
    return body;
  };
  assert.equal(withoutPaths(bound), withoutPaths(input));
  assert.equal(bindPatchPaths(bound, resolve("/elsewhere")), bound);
  assert.equal(
    bindPatchPaths(wrap("*** Add File: note\n+content"), "\\\\server/share\\work"),
    wrap("*** Add File: \\\\server/share\\work\\note\n+content"),
  );
  assert.throws(() => bindPatchPaths(input, "relative"), /cwd must be absolute/);
  assert.throws(() => bindPatchPaths(input, "/bad\0"), /NUL/);
});

nodeTest("binding validates every resolver result before caching a patch", () => {
  const cwd = resolve("/tmp", "bind");
  const input = wrap("*** Update File: source\n*** Move to: destination");
  for (const [invalid, expected] of [
    ["a\0b", /Patch path cannot contain NUL bytes/],
    ["\ud800", /Patch path must contain valid Unicode text/],
    ["\udc00", /Patch path must contain valid Unicode text/],
    ["", /Patch path must be non-empty/],
    ["a\nb", /Patch path contains a line break/],
  ] as const) {
    assert.throws(
      () => bindPatchPaths(input, cwd, (path) => (path === "destination" ? invalid : path)),
      expected,
    );
  }
  const nonStringResolver = new Proxy((path: string) => path, { apply: () => false });
  assert.throws(() => bindPatchPaths(input, cwd, nonStringResolver), /Patch path must be a string/);
  const url = pathToFileURL(join(cwd, "a\0b")).href;
  assert.throws(
    () => bindPatchPaths(wrap(`*** Delete File: ${url}`), cwd, resolveInputPath),
    /Patch path cannot contain NUL bytes/,
  );
  assert.deepEqual(readPatch(input), parsePatch(input));
});

nodeTest(
  "repeated raw paths bind positionally even when the resolver returns different paths",
  () => {
    const input = wrap(
      "*** Update File: same\n*** Move to: same\n@@\n-old\n+new\n*** Delete File: same\n*** Add File: same\n+x",
    );
    const destinations = ["/first 🧭", "same", "/third", "/first 🧭"];
    const bound = bindPatchPaths(input, "/workspace", () => destinations.shift() ?? assert.fail());
    assert.equal(
      bound,
      wrap(
        "*** Update File: /first 🧭\n*** Move to: same\n@@\n-old\n+new\n*** Delete File: /third\n*** Add File: /first 🧭\n+x",
      ),
    );
    assert.deepEqual(readPatch(bound), parsePatch(bound));
  },
);

nodeTest("binding relative patch paths rejects line breaks in the working directory", () => {
  const input = wrap("*** Add File: rel\n+content");
  const absolute = wrap(`*** Delete File: ${resolve("/tmp", "existing")}`);
  for (const ending of ["\n", "\r"]) {
    const cwd = `${resolve("/tmp", "safe")}${ending}*** Delete File: ${resolve("/tmp", "important")}`;
    assert.throws(() => bindPatchPaths(input, cwd), /line break/);
    assert.equal(bindPatchPaths(absolute, cwd), absolute);
  }
});

nodeTest("display paths keep root and home syntax distinct when stripping the cwd", () => {
  for (const [path, cwd, windows, expected] of [
    ["/notes", "", false, "/notes"],
    ["C:/notes", "C:", true, "C:/notes"],
    ["C:", "C:/", true, "C:"],
    ["C:/", "C:\\\\", true, "."],
    ["/work", "/work///", false, "."],
    ["/work///", "/work/", false, "."],
    ["c:\\Work", "C:/work\\\\", true, "."],
    ["\\\\SERVER\\share", "\\\\server\\Share\\", true, "."],
    ["//SERVER/SHARE/Work", "\\\\server\\share\\work\\", true, "."],
    ["//host/share", "/", false, "//host/share"],
    ["//", "/", false, "//"],
    ["//foo", "//", false, "foo"],
    ["//", "//", false, "."],
    ["/foo", "//", false, "/foo"],
    ["\\foo", "\\\\", true, "\\foo"],
    ["\\", "\\\\", true, "\\"],
    ["/foo", "///", false, "foo"],
    ["/", "/", false, "."],
    ["/workbench/a", "/work", false, "/workbench/a"],
    ["/work///notes", "/work//", false, "notes"],
    ["/work///~/notes", "/work", false, "./~/notes"],
    ["/work///~\\notes", "/work", false, "~\\notes"],
    ["C:/work/\\\\~\\notes", "c:\\work", true, ".\\~\\notes"],
    ["C:/work/\\\\~/notes", "c:\\work", true, "./~/notes"],
  ] as const) {
    assert.equal(displayRelativePath(path, cwd, windows), expected, JSON.stringify({ path, cwd }));
  }
});

nodeTest("recognizes extended UNC roots and leaves drive-relative paths on their own drive", () => {
  for (const [root, end] of [
    ["\\\\?\\UNC\\server\\share", "\\"],
    ["//?/uNc/server/share", "/"],
    ["\\\\?\\uNc/server\\share", "/"],
    ["\\\\server\\share", "\\"],
    ["C:", "\\"],
  ] as const) {
    const prefix = root + end;
    assert.equal(windowsRootLength(`${prefix}dir`), prefix.length);
  }
  const share = "\\\\?\\UNC\\server\\share";
  assert.equal(windowsRootLength(share), share.length);
  for (const path of ["C:", "c:child", "D:..\\child"]) {
    assert.equal(resolvePatchPath(path, "C:\\work"), path);
    assert.equal(resolvePatchPath(path, share), path);
    assert.equal(resolvePatchPath(path, "/work"), `/work/${path}`);
  }
  assert.equal(resolvePatchPath("D:\\child", "C:\\work"), "D:\\child");
  assert.equal(resolvePatchPath("child", share), `${share}\\child`);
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

nodeTest("new files preserve literal body bytes and mixed patch line endings", () => {
  const input =
    "*** Begin Patch\r\n*** Add File: @ literal \r+\uFEFFfirst  \r\n+second\n+third\r*** End Patch";
  assert.deepEqual(parsePatch(input).operations, [
    { kind: "add", path: "@ literal ", content: "\uFEFFfirst  \r\nsecond\nthird\r" },
  ]);
});

nodeTest("bounds file operations and chunks without a blanket text-size ceiling", () => {
  const files = (count: number) =>
    wrap(Array.from({ length: count }, (_, i) => `*** Add File: ${i}`).join("\n"));
  assert.equal(parsePatch(files(64)).operations.length, 64);
  assert.throws(() => parsePatch(files(65)), /64 file operations/);
  const chunks = (count: number) =>
    Array.from({ length: count }, (_, i) => `@@\n-${i}\n+new ${i}`).join("\n");
  assert.equal(update(chunks(100)).chunks.length, 100);
  assert.throws(() => update(chunks(101)), /100 chunks/);
});

nodeTest("stacked anchors all resolve in strict source order and appear in match receipts", () => {
  const original = "class A\n  method\n    old\nend\n";
  const result = apply(original, "@@ class A\n@@ method\n-old\n+literal");
  assert.equal(result.text, "class A\n  method\nliteral\nend\n");
  assert.deepEqual(result.matches, [
    { line: 1, strategy: "exact" },
    { line: 2, strategy: "whitespace" },
    { line: 3, strategy: "whitespace" },
  ]);
  for (const anchors of ["@@ absent", "@@ class A\n@@ absent", "@@ method\n@@ class A"]) {
    assert.throws(() => apply(original, `${anchors}\n-old\n+new`), /Could not find anchor/);
  }
  assert.throws(() => apply(original, "@@ absent\n+append"), /Could not find anchor/);
  assert.throws(
    () => apply(original, "@@ absent\n+append\n*** End of File"),
    /Could not find anchor/,
  );
});

nodeTest("unscoped repeated blocks and repeated anchors reject ambiguity", () => {
  const original = "first\nold\nsecond\nold\n";
  assert.throws(() => apply(original, "@@\n-old\n+new"), /Ambiguous context.*2, 4/);
  assert.throws(
    () => apply("method\nold\nmethod\nother\n", "@@ method\n-old\n+new"),
    /Ambiguous anchor/,
  );
  assert.throws(() => apply(" old \n\told\n", "@@\n-old\n+new"), /Ambiguous context/);
  assert.throws(() => apply("“old”\n”old“\n", '@@\n-"old"\n+new'), /Ambiguous context/);
});

nodeTest(
  "unique full context or suffix anchors disambiguate without guessed language boundaries",
  () => {
    const original = "first\nold\nsecond\nold\n";
    assert.equal(apply(original, "@@\n first\n-old\n+new").text, "first\nnew\nsecond\nold\n");
    assert.equal(apply(original, "@@ second\n-old\n+new").text, "first\nold\nsecond\nnew\n");
    // A first-section anchor does not invent a scope ending at the next section.
    assert.throws(() => apply(original, "@@ first\n-old\n+new"), /Ambiguous context/);
  },
);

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

for (const fixture of [
  {
    name: "missing context shows only the remaining original-source suffix",
    original: "outside-only\nconst answer = 41;\nfunction run() {\n  const answer = 42;\n}\n",
    body: "@@ function run() {\n-const answer = 40;\n+  const answer = 43;",
    preview: false,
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
    forbidden: [],
  },
  {
    name: "a missing trailing numeric anchor is not silently discarded",
    original: "const value = 1;\n",
    body: "@@ -1,1\t+1,1 @@  missing section  \n-const value = 1;\n+const value = 2;",
    preview: false,
    expected: [
      /Could not find anchor in chunk 1/,
      /unified-diff.*bare @@.*literal source line.*\nRequested text:\nmissing section/i,
    ],
    forbidden: [],
  },
  {
    name: "a numeric hunk cannot append after losing its only old line to newline recovery",
    original: "const value = 1;\n",
    body: "@@ -1,0 +2,1 @@\n\n+const added = true;",
    preview: false,
    expected: [/Could not find context in chunk 1/],
    forbidden: [],
  },
  {
    name: "a numeric header cannot disambiguate repeated context using its line numbers",
    original: "old\nseparator\nold\n",
    body: "@@ -3 +3 @@\n-old\n+new",
    preview: false,
    expected: [/Ambiguous context in chunk 1: matches at lines 1, 3/],
    forbidden: [],
  },
  {
    name: "a numeric header cannot bypass ambiguity in the literal or recovered anchor",
    original: "-4 +4 @@ section\n-4 +4 @@ section\nsection\nold\n",
    body: "@@ -4 +4 @@ section\n-old\n+new",
    preview: false,
    expected: [/Ambiguous anchor in chunk 1: matches at lines 1, 2/],
    forbidden: [],
  },
  {
    name: "a recovered trailing anchor still requires a unique match",
    original: "section\nuntouched\nsection\nold\n",
    body: "@@ -4 +4 @@   section   \n-old\n+new",
    preview: false,
    expected: [/Ambiguous anchor in chunk 1: matches at lines 1, 3/, /unified-diff.*bare @@/i],
    forbidden: [/Add unique context above or below/],
  },
  {
    name: "EOF context is limited to the actual tail",
    original: "outside-only\nwanted\nactual tail\n",
    body: "@@\n-wanted\n+new\n*** End of File",
    preview: false,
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
    preview: false,
    expected: [/Requested text:\nabsent/, /search scope is empty/i],
    forbidden: [/original source lines 2-1/],
  },
  {
    // Line 12 shares four lines above with the unlisted match at line 16.
    name: "ambiguous context lists four matches with the fewest lines that select each",
    original: "a\nx\nb\nc\nx\nd\nc\nx\np\nq\nr\nx\np\nq\nr\nx\ne\nx\n",
    body: "@@\n-x\n+y",
    preview: false,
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
    preview: false,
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
    // Narrowing re-enables correction of the full hunk before the trailing-empty-line retry.
    name: "no anchor hint when correction would redirect the edit to line 49999",
    original: "\n".repeat(49_996) + "#\nA\n #\n\n#",
    body: "@@\n-#\n-\n+Z",
    preview: false,
    expected: [/Ambiguous context in chunk 1: matches at lines 49997, 50001/],
    forbidden: [/^@@ /m],
  },
  {
    name: "no anchor hint when correction would also delete the next space-only line",
    original: "\n".repeat(49_997) + "#\nA\n#\n \nend",
    body: "@@\n-#\n-\n+Z",
    preview: false,
    expected: [/Ambiguous context in chunk 1: matches at lines 49998, 50000/],
    forbidden: [/^@@ /m],
  },
  {
    // After @@ A the full hunk matches overlapping pairs at lines 49999 and 50000.
    name: "no anchor hint when correction would introduce overlapping whitespace matches",
    original: "\n".repeat(49_996) + " \nA\n \n\t\n\t\nend",
    body: "@@\n- \n-\n+Z",
    preview: false,
    expected: [/Ambiguous context in chunk 1: matches at lines 49997, 49999/],
    forbidden: [/^@@ /m],
  },
  {
    name: "no anchor hint when an interior BOM also matches the first line",
    original: "\uFEFFA\n;\n\uFEFFA\n;\nz",
    body: "@@\n-;",
    preview: false,
    expected: [/Ambiguous context in chunk 1: matches at lines 2, 4/],
    forbidden: [/^@@ /m],
  },
  {
    name: "no anchor hint when narrowing would redirect the next chunk from line 2 to line 5",
    original: "#\nS\nA\n#\n S\n",
    body: "@@\n-#\n+Z\n@@\n-S\n+T",
    preview: false,
    expected: [/Ambiguous context in chunk 1: matches at lines 1, 4/],
    forbidden: [/^@@ [AS]$/m],
  },
  {
    name: "no anchor hint when the next chunk would also delete the space-only line",
    original: "#\nA\n#\nS\n \n" + "x\n".repeat(49_997),
    body: "@@\n-#\n+Z\n@@\n-S\n+T\n-",
    preview: false,
    expected: [/Ambiguous context in chunk 1: matches at lines 1, 3/],
    forbidden: [/^@@ A$/m],
  },
  {
    name: "no anchor hint when narrowing would make the next chunk ambiguous",
    original: "#\nS\nA\n#\n S\n S\n",
    body: "@@\n-#\n+Z\n@@\n-S\n+T",
    preview: false,
    expected: [/Ambiguous context in chunk 1: matches at lines 1, 4/],
    forbidden: [/^@@ A$/m],
  },
  {
    name: "no anchor hint when stacking would leave an earlier anchor ambiguous",
    original: "R\nR\nT\n#\nB\n#",
    body: "@@ R\n@@ T\n-#\n+Z",
    preview: false,
    expected: [
      /Ambiguous anchor in chunk 1: matches at lines 1, 2/,
      /Ambiguous context in chunk 1: matches at lines 4, 6/,
    ],
    forbidden: [/^@@ /m],
  },
  {
    // Lines 1 and 3 differ only in spacing, which the matching pass ignores.
    name: "ambiguous corrected context compares the lines above as the match did",
    original: "a\n old\n a \n old\n",
    body: "@@\n-old\n+new",
    preview: false,
    expected: [
      /\nLine 2: nothing unique above it inside the search scope \(original source lines 1-4\)\.\nAbove line 4 \(lines 2-3\):\n old\n a \n/,
    ],
    forbidden: [/Above line 2/],
  },
  {
    name: "long Unicode request and current context are explicitly clipped",
    original: `${"🙂".repeat(1000)}actual\n`,
    body: `@@\n-${"🙂".repeat(1000)}missing\n+new`,
    preview: false,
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
    preview: false,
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
    preview: false,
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
    preview: false,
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
    preview: false,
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
    preview: false,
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
    preview: false,
    expected: [/Closest match in scope \(lines 1001-1008, \d+% similar\):\n"steps 1"/],
    forbidden: [/was skipped/, /Current scoped context/],
  },
  {
    name: "oversized context skips corrected and closest-match scanning",
    original: `${"  same\n".repeat(200)}  old\n`,
    body: `@@\n${" same\n".repeat(200)}-old\n+new`,
    preview: false,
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
    preview: false,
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
    preview: false,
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
    preview: false,
    expected: [
      /matched earlier in the original file at line 2 \(through last consumed line 2\)/,
      /Search scope: original source lines 3-3\./,
    ],
    forbidden: [/Closest match in scope/],
  },
  {
    name: "normalized matching still refuses ambiguity above the similarity work limit",
    original: `${correctionPadding}${correctedContext}\n  old\n${correctedContext}\n  old\n`,
    body: correctionBody,
    preview: false,
    expected: [/Ambiguous context in chunk 1: matches at lines 1001, 1122/],
    forbidden: [],
  },
  {
    name: "reordered lines never show a perfect similarity score on a miss",
    original: `begin\nalpha\nbegin\nbeta\nbegin\n${"filler\n".repeat(5)}`,
    body: "@@\n-begin\n-beta\n-begin\n-alpha\n-begin\n+new",
    preview: false,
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
    preview: false,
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
    preview: false,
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
    preview: false,
    expected: [
      /Closest match in scope \(lines 20-20, \d+% similar\):/,
      /const unicodeTarget =/,
      /\[Excerpt truncated\.\]/,
    ],
    forbidden: [/\uFFFD/, /const filler_1 = 1;/],
  },
]) {
  nodeTest(`patch recovery: ${fixture.name}`, async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-patch-recovery-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const path = join(cwd, "file.txt");
    await writeFile(path, fixture.original);
    const result = await applyPatchToFiles(
      wrap(`*** Update File: file.txt\n${fixture.body}`),
      cwd,
      fixture.preview,
    );
    const message = result.details.error ?? "";
    for (const expected of fixture.expected) {
      assert.match(message, expected);
    }
    for (const forbidden of fixture.forbidden) {
      assert.doesNotMatch(message, forbidden);
    }
    assert.ok(message.isWellFormed());
    assert.ok(Buffer.byteLength(message) < 3_200);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(
      result.details.files.map((file) => [file.path, file.status]),
      [[path, "failed"]],
    );
    assert.equal(result.details.preview, fixture.preview ? true : undefined);
    assert.equal(await readFile(path, "utf8"), fixture.original);
    assert.deepEqual(await readdir(cwd), ["file.txt"]);
  });
}

nodeTest("grouped ambiguities keep every location and give retry guidance once", async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-patch-group-")));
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
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-patch-recovery-")));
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
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-patch-recovery-")));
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

for (const fixture of [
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
]) {
  nodeTest(`patch applies: ${fixture.name}`, async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-patch-apply-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const path = join(cwd, "file.txt");
    await writeFile(path, fixture.original);
    const result = await applyPatchToFiles(wrap(`*** Update File: file.txt\n${fixture.body}`), cwd);
    assert.equal(result.details.error, undefined, result.summary);
    assert.deepEqual(result.details.modifiedFiles, [path]);
    assert.equal(result.details.files[0]?.status, "applied");
    assert.equal(await readFile(path, "utf8"), fixture.expected);
  });
}

nodeTest(
  "a refused addition-only numeric hunk leaves its target untouched while valid sibling files apply",
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-patch-recovery-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const path = join(cwd, "file.txt");
    await writeFile(path, "section\nold\n");
    const result = await applyPatchToFiles(
      wrap(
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
    assert.deepEqual((await readdir(cwd)).sort(), ["after.txt", "before.txt", "file.txt"]);
  },
);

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

nodeTest("typography normalization matches every Unicode spacing variant", () => {
  for (const space of [
    "\u00a0",
    ...Array.from({ length: 11 }, (_, index) => String.fromCharCode(0x2000 + index)),
    "\u202f",
    "\u205f",
    "\u3000",
  ]) {
    assert.equal(normalizeTypography(`a${space}b`), "a b");
    const result = apply(`a${space}b\n`, "@@\n-a b\n+updated");
    assert.equal(result.text, "updated\n");
    assert.deepEqual(result.matches, [{ line: 1, strategy: "typography" }]);
  }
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

nodeTest("double-leading BOM content survives explicit and omitted encoding markers", () => {
  for (const marker of ["\uFEFF", "\uFEFF\uFEFF"]) {
    assert.equal(
      apply("\uFEFF\uFEFFold\r\n", `-${marker}old\n+${marker}new`).text,
      "\uFEFF\uFEFFnew\r\n",
    );
  }
  assert.equal(apply("\uFEFFold", "-\uFEFFold\n+new").text, "\uFEFFnew");
  assert.equal(apply("\uFEFFold", "-old\n+new").text, "\uFEFFnew");
  assert.equal(
    apply("\uFEFFold", "-\uFEFFold\n+\uFEFFnew\n+\uFEFFinterior").text,
    "\uFEFFnew\n\uFEFFinterior",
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

nodeTest("actual edits and context-only chunks consume original lines in source order", () => {
  for (const patch of [
    "@@\n-b\n+B\n@@\n-a\n+A", // reversed
    "@@\n a\n-b\n+B\n@@\n b\n-c\n+C", // context overlaps a consumed edit
    "@@\n a\n b\n@@\n-b\n+B", // a context-only chunk still advances
    "@@\n b\n+insert\n c\n@@\n-a\n+A", // cannot edit before a pure insertion
    "@@\n-a\n+A\n@@\n-A\n+again", // cannot match newly produced text
    "@@\n+tail\n@@\n-a\n+A", // cannot return to the interior after append
  ]) {
    assert.throws(() => apply("a\nb\nc\n", patch), /Could not find/);
  }
  assert.equal(apply("a\nb\nc\n", "@@\n-a\n+A\n@@\n-b\n+B").text, "A\nB\nc\n");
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

nodeTest(
  "ordered chunk sequences disambiguate repeated context when only one assignment fits",
  () => {
    // Two identical repeated lines edited by two ordered chunks have only one valid assignment.
    const repeated = "first\nold\nsecond\nold\n";
    assert.equal(
      apply(repeated, "@@\n-old\n+one\n@@\n-old\n+two").text,
      "first\none\nsecond\ntwo\n",
    );
    // A later unique chunk pins an earlier ambiguous chunk to the only preceding occurrence.
    assert.equal(
      apply(repeated, "@@\n-old\n+one\n@@\n-second\n+SECOND").text,
      "first\none\nSECOND\nold\n",
    );
    // Interior repeated context bounded on both sides resolves uniquely.
    const sandwich = "top\n}\nmiddle\n}\nbottom\n";
    assert.equal(
      apply(sandwich, "@@\n-top\n+TOP\n@@\n }\n+inserted\n@@\n-middle\n+MIDDLE").text,
      "TOP\n}\ninserted\nMIDDLE\n}\nbottom\n",
    );
    // Still refuses when multiple ordered assignments remain between surrounding chunks.
    assert.throws(
      () =>
        apply(
          "top\n}\nalpha\n}\nmiddle\n}\n",
          "@@\n-top\n+TOP\n@@\n }\n+inserted\n@@\n-middle\n+MIDDLE",
        ),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /Ambiguous context in chunk 2: matches at lines 2, 4\./);
        assert.doesNotMatch(error.message, /matches at lines[^.]*\b6\b/);
        return true;
      },
    );
  },
);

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

nodeTest("a newline retry cannot turn a lone blank delete or context into an empty edit", () => {
  for (const kind of ["delete", "context"] as const) {
    assert.equal(withoutFinalNewline([{ kind, text: "" }]), undefined);
  }
  assert.throws(() => apply("not blank\n", "-"), /Could not find context/);
  assert.equal(apply("not blank\n\n", "-").text, "not blank\n");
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
    const retryUpdated = apply(
      retryBoundary,
      "@@\n-marker\n+MARKER\n@@\n-target\n-\n+TARGET\n@@\n-stop\n+STOP",
    );
    assert.equal(
      retryUpdated.text.split("\n").slice(0, 9).join("\n"),
      "MARKER\nTARGET\nmarker\nfiller\n  target\n\nSTOP\ntarget\npad",
    );

    // Normalization-boundary gap with whitespace-matched successor (fuzzyTailStart = 4).
    const fuzzyBoundary = `X\nY\nX\nZ\nY \n${"Z\n".repeat(49_999)}`;
    const fuzzyUpdated = apply(fuzzyBoundary, "@@\n-X\n+A\n@@\n-Y\n+B");
    assert.equal(fuzzyUpdated.text.slice(0, 10), "A\nB\nX\nZ\nY ");

    // Numeric anchor fallback cannot admit cursors before the fallback starts.
    const numericAnchored = apply(
      "X\n-1 +1 @@\nX\nC\n-1 +1 @@ \n",
      "@@\n-X\n+A\n@@ -1 +1 @@\n-C\n+D",
    );
    assert.equal(numericAnchored.text, "A\n-1 +1 @@\nX\nD\n-1 +1 @@ \n");

    // Anchored trailing-empty-line retry pins immediately after the anchor rather than jumping to EOF.
    assert.throws(
      () => apply("X\nH\n\nX\n H\nC\n", "@@\n-X\n+Y\n@@ H\n-\n+K\n@@\n-C\n+D"),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /Ambiguous context in chunk 1: matches at lines 1, 4\./);
        return true;
      },
    );

    // A shortened exact-prefix retry must still model the full normalized pattern past fuzzyTailStart.
    const retryToFull = `X\na\nf\nX\n a\n\nstop\na\n${"z\n".repeat(49_996)}`;
    assert.throws(
      () => apply(retryToFull, "@@\n-X\n+A\n@@\n-a\n-\n+B\n@@\n-stop\n+STOP"),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /Ambiguous context in chunk 1: matches at lines 1, 4\./);
        return true;
      },
    );

    // Recovering a numeric header forbids a pinned empty retry on the following context step.
    assert.equal(
      apply("X\n-1 +1 @@\n\nX\nend\n", "@@\n-X\n+A\n@@ -1 +1 @@\n-\n+B\n@@\n-end\n+END").text,
      "A\n-1 +1 @@\nB\nX\nEND\n",
    );
    assert.equal(
      apply("X\n-1 +1 @@\nX\nend\n", "@@\n-X\n+A\n@@ -1 +1 @@\n-\n+B\n*** End of File").text,
      "A\n-1 +1 @@\nX\nend\nB\n",
    );

    // Best-effort diagnostics over large disjoint feasible intervals never spread onto the call stack.
    const largeDisjoint = `${"X\n".repeat(150_000)}Y\nX\nX\nX\nX\n Y\n${"Z\n".repeat(49_999)}`;
    assert.throws(
      () => apply(largeDisjoint, "@@\n-X\n+A\n@@\n-Y\n+B\n@@\n-missing\n+M"),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /Could not find context in chunk 3/);
        assert.match(error.message, /Ambiguous context in chunk 1/);
        return true;
      },
    );
  },
);

for (const fixture of [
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
]) {
  nodeTest(`suggested @@ anchor ${fixture.name}`, async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-patch-anchor-replay-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const path = join(cwd, "file.txt");
    await writeFile(path, fixture.original);
    const run = (header: string) =>
      applyPatchToFiles(
        wrap(`*** Update File: file.txt\n${fixture.prefix}${header}\n${fixture.hunk}`),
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
}

nodeTest(
  "suggested @@ anchors skip bare delimiters and numeric headers and stack after existing anchors",
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-patch-anchor-hints-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const path = join(cwd, "file.ts");

    const closing =
      "const head = 1;\nfunction first() {\n  run({\n    firstItem: 1,\n  });\n}\n" +
      "function second() {\n  run({\n    secondItem: 2,\n    });\n}\n";
    await writeFile(path, closing);
    const chunk1 = "@@\n-const head = 1;\n+const head = 2;\n";
    const refused = await applyPatchToFiles(
      wrap(`*** Update File: file.ts\n${chunk1}@@\n }\n+function third() {}`),
      cwd,
    );
    assert.equal(refused.details.files[0]?.status, "failed");
    assert.match(refused.details.error ?? "", /^For line 11, use:\n@@     secondItem: 2,$/m);
    const retried = await applyPatchToFiles(
      wrap(`*** Update File: file.ts\n${chunk1}@@     secondItem: 2,\n }\n+function third() {}`),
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
    const numeric = await applyPatchToFiles(wrap("*** Update File: file.ts\n@@\n }\n+end"), cwd);
    assert.equal(numeric.details.files[0]?.status, "failed");
    assert.match(numeric.details.error ?? "", /^For line 5, use:\n@@ fn second\(\) \{$/m);
    const numericRetried = await applyPatchToFiles(
      wrap("*** Update File: file.ts\n@@ fn second() {\n }\n+end"),
      cwd,
    );
    assert.equal(numericRetried.details.error, undefined);
    assert.equal(await readFile(path, "utf8"), `${numericSource}end\n`);

    const stacked = "class A {\n  bar() {\n  }\n}\nclass B {\n  foo() {\n  }\n  bar() {\n  }\n}\n";
    await writeFile(path, stacked);
    const anchored = await applyPatchToFiles(
      wrap("*** Update File: file.ts\n@@ class B {\n-  }\n+  };"),
      cwd,
    );
    assert.equal(anchored.details.files[0]?.status, "failed");
    assert.match(
      anchored.details.error ?? "",
      /^For line 9, add after the existing @@ anchor:\n@@   bar\(\) \{$/m,
    );
    const stackedRetried = await applyPatchToFiles(
      wrap("*** Update File: file.ts\n@@ class B {\n@@   bar() {\n-  }\n+  };"),
      cwd,
    );
    assert.equal(stackedRetried.details.error, undefined);
    assert.equal(stackedRetried.details.files[0]?.status, "applied");
    assert.equal(
      await readFile(path, "utf8"),
      "class A {\n  bar() {\n  }\n}\nclass B {\n  foo() {\n  }\n  bar() {\n  };\n}\n",
    );
  },
);

nodeTest("below-match ambiguity context starts after the full multi-line match", async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-patch-below-multiline-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "file.txt");

  const pad = Array.from({ length: 8 }, (_, i) => `pad_${i + 1}`).join("\n");
  const block = Array.from({ length: 9 }, (_, i) => `line_${i + 1}`).join("\n");
  await writeFile(path, `${pad}\n${block}\nfirst_tail\n${pad}\n${block}\nsecond_tail\n`);
  const body = block
    .split("\n")
    .map((line, i) => (i === 8 ? `-${line}\n+edited_9` : ` ${line}`))
    .join("\n");
  const refused = await applyPatchToFiles(wrap(`*** Update File: file.txt\n@@\n${body}`), cwd);
  assert.equal(refused.details.files[0]?.status, "failed");
  assert.match(refused.details.error ?? "", /Below lines 9-17 \(line 18\):\nfirst_tail/);
  assert.match(refused.details.error ?? "", /Below lines 27-35 \(line 36\):\nsecond_tail/);
  const retried = await applyPatchToFiles(
    wrap(`*** Update File: file.txt\n@@\n${body}\n first_tail`),
    cwd,
  );
  assert.equal(retried.details.error, undefined);
  assert.equal(retried.details.files[0]?.status, "applied");
  assert.equal(
    await readFile(path, "utf8"),
    `${pad}\n${block.replace("line_9", "edited_9")}\nfirst_tail\n${pad}\n${block}\nsecond_tail\n`,
  );
});
