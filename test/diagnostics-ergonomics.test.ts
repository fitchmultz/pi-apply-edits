import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { TargetedEdit } from "../src/apply-edits.ts";
import { FUZZY_CONTENT_CHARS, FUZZY_CONTENT_LINES } from "../src/editing/contracts.ts";
import { missingEditMessage } from "../src/editing/diagnostics.ts";
import { applied, diagnosticFile, failed } from "./diagnostic-support.ts";

nodeTest("replace_text pinpoints typos at both ends of a large file", async (t) => {
  const filler = "const unrelatedValue = 12345;\n".repeat(30_000);
  const actual = "const customerName = loader();";
  for (const [before, after, line] of [
    ["", filler, 1],
    [filler, "", 30_001],
  ] as const) {
    const content = `${before}${actual}\n${after}`;
    const file = await diagnosticFile(t, content);
    const error = failed(
      await file.replace({ oldText: "const customerNane = loader();", newText: "changed" }),
    );
    assert(error.includes(`Closest block is lines ${line}-${line}`), error);
    assert(error.includes(actual), error);
    assert.equal(await file.read(), content);
  }
});

nodeTest("a final newline on line 50,000 does not put the diagnostic over budget", async (t) => {
  const content = "x\n".repeat(FUZZY_CONTENT_LINES - 1) + "customerName\n";
  const file = await diagnosticFile(t, content);
  const error = failed(await file.replace({ oldText: "customerNane", newText: "updated" }));
  assert.match(error, /Closest block is lines 50000-50000/);
  assert.doesNotMatch(error, /Similarity search was skipped/);
});

nodeTest("oversize diagnostics say when similarity was skipped", async (t) => {
  for (const content of [
    "x".repeat(FUZZY_CONTENT_CHARS + 1),
    "x\n".repeat(FUZZY_CONTENT_LINES + 1),
  ]) {
    const file = await diagnosticFile(t, content);
    const error = failed(await file.replace({ oldText: "missing", newText: "replaced" }));
    assert.match(error, /Similarity search was skipped.*file.*size/);
    assert.doesNotMatch(error, /File starts with/);
  }
});

nodeTest(
  "endText fallback cannot expose a decoy or an empty suffix as the file head",
  async (t) => {
    for (const suffix of ["\nlast line", ""]) {
      const file = await diagnosticFile(t, `decoy\nstart${suffix}`);
      const error = failed(
        await file.replace({ oldText: "start", endText: "zzzzzzz", newText: "changed" }),
      );
      assert.match(error, /after oldText/);
      assert.doesNotMatch(error, /decoy|File starts with|File is empty/);
      assert.match(error, suffix.length > 0 ? /last line/ : /No text remains/);
    }
  },
);

for (const [name, boundary] of [
  ["surrogate pair", "🙂"],
  ["CRLF", "\r\n"],
] as const) {
  nodeTest(`file head fallback never splits a ${name} at offset 1,200`, async (t) => {
    const prefix = "\r\n\r\n" + "a".repeat(1195);
    const file = await diagnosticFile(t, prefix + boundary + "tail");
    const result = await file.replace({ oldText: "zzzz", newText: "updated" });
    const error = failed(result);
    assert.equal(result.summary.isWellFormed(), true);
    assert.equal(error.isWellFormed(), true);
    assert.match(error, /File starts with:\n\n\na{1195}\n\.\.\./);
  });
}

nodeTest("expanded complete blocks are directly usable even above 1,200 bytes", async (t) => {
  const actual = Array.from(
    { length: 12 },
    (_, i) => `const value${i} = "${"x".repeat(100)}";`,
  ).join("\n");
  const file = await diagnosticFile(t, actual);
  const error = failed(
    await file.replace({
      oldText: actual.replace("value11", "value12"),
      newText: "updated",
    }),
  );
  const suggestion = error.split("\n").slice(2, 14).join("\n");
  assert.equal(suggestion, actual);
  assert.match(error, /Use the actual block above as oldText and retry\./);
  assert.doesNotMatch(error, /truncated|read lines/i);
  applied(await file.replace({ oldText: suggestion, newText: "updated" }));
  assert.equal(await file.read(), "updated");
});

for (const length of [12, 25]) {
  nodeTest(
    `near misses show ${length === 12 ? "the complete 12-line block" : "the drift inside a 25-line block"}`,
    async (t) => {
      const actual = Array.from({ length }, (_, i) => `const value${i + 1} = load(${i + 1});`);
      const diff = length === 12 ? 6 : 14;
      const requested = actual.map((line, i) => (i === diff ? line.replace("load", "read") : line));
      const file = await diagnosticFile(t, actual.join("\n") + "\n");
      const replace = failed(
        await file.replace({ oldText: requested.join("\n"), newText: "changed" }),
      );
      const patch = failed(
        await file.patch(`@@\n${requested.map((line) => "-" + line).join("\n")}\n+changed`),
      );
      const expected = length === 12 ? actual : actual.slice(diff - 2, diff + 3);
      for (const error of [replace, patch]) {
        assert(error.includes(expected.join("\n")), error);
        assert.match(error, length === 12 ? /lines 1-12/ : /first difference at line 15/i);
        assert.doesNotMatch(error, /const value25/);
      }
    },
  );
}

nodeTest("a missing identifier never suggests replacing its containing line", async (t) => {
  const file = await diagnosticFile(t, "const customerName = loader();\n");
  const error = failed(await file.replace({ oldText: "customerNane", newText: "userName" }));
  assert.match(error, /Check the differing text and preserve surrounding content\./);
  assert.doesNotMatch(error, /Use the actual block/);
});

nodeTest("a byte-clipped line keeps a late Unicode difference visible", async (t) => {
  const prefix = "α🙂".repeat(520);
  const file = await diagnosticFile(t, "unrelated\n".repeat(10) + prefix + "actual tail\n");
  const oldText = prefix + "expected tail";
  const replace = failed(await file.replace({ oldText, newText: "updated" }));
  const patch = failed(await file.patch(`@@\n-${oldText}\n+updated`));
  for (const error of [replace, patch]) {
    assert.match(error, /actual tail/);
    assert.match(error, /first difference at line 11/i);
    assert.ok(error.isWellFormed());
  }
});

nodeTest(
  "insert-before retries preserve the insertion point and disambiguate against unlisted hits",
  async (t) => {
    const content = ["one", "two", "three", "four", "five"]
      .map((tag, i) => `target\n${i === 0 || i === 4 ? "shared" : tag}\n${tag}\n`)
      .join("");
    const file = await diagnosticFile(t, content);
    const insert = { oldText: "target", newText: "!", insert: "before" } satisfies TargetedEdit;
    const error = failed(await file.replace(insert));
    const suffix = "target\nshared\none";
    assert(error.includes(`Retry for line 1: ${JSON.stringify(suffix)}`), error);
    applied(await file.replace({ ...insert, oldText: suffix }));
    assert.equal(await file.read(), "!" + content);
  },
);

nodeTest("both tools show unique lines below identical leading context", async (t) => {
  const shared = "shared\n".repeat(8) + "target\n";
  const file = await diagnosticFile(t, shared + "first tail\n" + shared + "second tail\n");
  const replace = failed(await file.replace({ oldText: "target", newText: "changed" }));
  assert.match(replace, /target\\nfirst tail/);
  const patch = failed(await file.patch("@@\n-target\n+changed"));
  assert.match(patch, /Below line 9 \(line 10\):\nfirst tail/);
  assert.match(patch, /Below line 19 \(line 20\):\nsecond tail/);
});

nodeTest("ASCII searches budget the cost of expensive Unicode candidate lines", () => {
  const filler = "漢\t" + "x".repeat(248);
  const actual = Array.from({ length: 18 }, (_, i) => `const value${i} = build(${i});`).join("\n");
  const message = missingEditMessage(`${filler}\n`.repeat(3500) + actual, {
    index: 0,
    path: "file",
    oldText: actual.replace("value5", "valye5"),
    newText: "changed",
  });
  assert.match(message, /Similar sampled block is lines 3501-3518/);
  assert.match(message, /const value5 = build\(5\);/);
});

nodeTest("already-present hints find LF replacements in native CR and CRLF files", async (t) => {
  for (const ending of ["\r", "\r\n"]) {
    const content = ["first value", "second value", "other"].join(ending);
    const file = await diagnosticFile(t, content);
    const message = failed(
      await file.replace({ oldText: "unrelated\nmissing", newText: "first value\nsecond value" }),
    );
    assert.match(message, /replacement text already appears at line 1/);
    assert.equal(await file.read(), content);
  }
});

nodeTest("mixed-EOL duplicates of a suggested block require distinguishing context", async (t) => {
  const content = "same start\nsame end\nother\rsame start\r\nsame end\r\n";
  const file = await diagnosticFile(t, content);
  const message = failed(
    await file.replace({ oldText: "same strt\nsame end", newText: "changed" }),
  );
  assert.match(message, /Closest block is lines 1-2/);
  assert.match(message, /appears more than once in scope/);
  assert.doesNotMatch(message, /Use the actual block above/);
  assert.equal(await file.read(), content);
});
