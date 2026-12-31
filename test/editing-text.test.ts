import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { normalizeForSimilarity } from "../src/editing/similarity.ts";
import { findOccurrences, foldName, utf8ByteLength } from "../src/editing/text.ts";
import { execFile } from "./editing-support.ts";

nodeTest("APFS name folding orders combining marks before expanding Greek iota", () => {
  assert.equal(foldName("ᾳ\u030A.md"), foldName("α\u030Aι.md"));
  assert.equal(foldName("A\u030A.MD"), "å.md");
  assert.equal(foldName("StraẞE"), foldName("straße"));
  assert.notEqual(foldName("ı.md"), foldName("I.md"));
});

nodeTest("UTF-8 byte counts agree with native encoding across long Unicode inputs", () => {
  const boundary = "a".repeat(16 * 1024 - 1);
  const inputs = [
    "",
    `${boundary}😀é漢`,
    `${boundary}\uD800${boundary}\uDFFFz\uD800`,
    "é漢😀\uDFFF\uD800Z".repeat(10_000),
  ];
  assert.deepEqual(
    inputs.map(utf8ByteLength),
    inputs.map((value) => Buffer.byteLength(value)),
  );
});

nodeTest("occurrence scanning agrees with native search for overlaps and limits", () => {
  const fragment = "😀ab";
  for (const [content, search] of [
    ["", "a"],
    ["aaaaaa", "aaa"],
    ["x😀😀😀", "😀😀"],
    [`${fragment.repeat(96)}😀ax${fragment.repeat(100)}`, fragment.repeat(90)],
  ] as const) {
    const expected: number[] = [];
    for (
      let index = content.indexOf(search);
      index >= 0;
      index = content.indexOf(search, index + 1)
    ) {
      expected.push(index);
    }
    for (const limit of [0, 2, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(findOccurrences(content, search, limit), expected.slice(0, limit));
    }
  }
  assert.deepEqual(findOccurrences("not empty", ""), []);
});

nodeTest("long dense overlaps finish within the search work budget", async () => {
  const moduleUrl = new URL("../src/editing/text.ts", import.meta.url).href;
  await execFile(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from "node:assert/strict";
    import { findOccurrences } from ${JSON.stringify(moduleUrl)};
    const offsets = findOccurrences("a".repeat(1_000_000), "a".repeat(500_000));
    assert.equal(offsets.length, 500_001);
    assert.ok(offsets.every((offset, index) => offset === index));
  `,
    ],
    { timeout: 10_000 },
  );
});

nodeTest("similarity collapses Unicode next-line whitespace and preserves literal U+FEFF", () => {
  assert.equal(normalizeForSimilarity("\u0085one\u0085\t two\u0085"), "one two");
  assert.equal(
    normalizeForSimilarity(" \uFEFFone\u0085\uFEFFtwo\uFEFF\t"),
    "\uFEFFone \uFEFFtwo\uFEFF",
  );
  assert.equal(normalizeForSimilarity(" already\t  plain "), "already plain");
  assert.equal(normalizeForSimilarity("already plain"), "already plain");
});
