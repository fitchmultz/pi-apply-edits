import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  diceSimilarityTo,
  normalizeForSimilarity,
  windowScorer,
} from "../src/editing/similarity.ts";
import { normalizeTypography } from "../src/editing/text.ts";
import { closestPatchWindow } from "../src/patch/similarity.ts";

function reference(left: string, right: string): number {
  if (left === right) {
    return 1;
  }
  if (Math.min(left.length, right.length) < 2) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (let i = 1; i < left.length; i++) {
    const pair = left.slice(i - 1, i + 1);
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 1; i < right.length; i++) {
    const pair = right.slice(i - 1, i + 1);
    const count = counts.get(pair) ?? 0;
    if (count > 0) {
      counts.set(pair, count - 1);
      overlap++;
    }
  }
  return (2 * overlap) / (left.length + right.length - 2);
}

function randomTextGenerator(): (alphabet: string) => string {
  let state = 3519;
  const next = (max: number): number => {
    state = (state * 16807) % 2147483647;
    return state % max;
  };
  return (alphabet) => {
    const chars = Array.from(alphabet);
    return Array.from({ length: next(42) }, () => chars[next(chars.length)]).join("");
  };
}

nodeTest(
  "Dice and rolling overlap equal UTF-16 multiset Dice across random windows and ties",
  () => {
    const random = randomTextGenerator();
    const ascii = "aaaaabbbcXYZ  \n\r\t:";
    const unicode = ascii + "🙂🙃î猫α\u00a0“—";
    for (let i = 0; i < 600; i++) {
      const left = random(i % 3 === 0 ? unicode : ascii);
      const score = diceSimilarityTo(left);
      const source = [
        random(ascii),
        random(unicode),
        "",
        left,
        random(ascii),
        " ",
        left,
        random(unicode),
      ];
      let best = 0;
      for (const right of source) {
        const expected = reference(left, right);
        assert.equal(score(right), expected);
        assert.equal(Math.max(best, score(right, best)), Math.max(best, expected));
        best = Math.max(best, expected);
      }
      const width = 2 + (i % 3);
      const window = windowScorer(left, source, width);
      for (let start = 0; start <= source.length - width; start++) {
        const text = source.slice(start, start + width).join("\n");
        const normalized = normalizeTypography(text).replace(/\s+/g, " ").trim();
        assert.equal(normalizeForSimilarity(text), normalized);
        assert.equal(window(start, 0), reference(left, normalized));
      }
    }
    const tie = closestPatchWindow(["z", "abc", "abc"], ["abd"], { start: 0, scopedChars: 9 });
    assert.equal(tie?.start, 1);
    assert.equal(tie.score, 0.5);
  },
);

nodeTest("exact Dice ties respect the cutoff, including empty and Unicode inputs", () => {
  for (const text of ["", "a", "abab", "😸a😸"]) {
    const score = diceSimilarityTo(text);
    assert.equal(score(text, 0.999), 1);
    assert.equal(score(text, 1), 0);
    assert.equal(score(text, 1.1), 0);
  }
});

nodeTest("rolling windows score overlapping and distant Unicode lines independently", () => {
  const rows = Array.from(
    { length: 36 },
    (_, index) => `item ${index} ${index % 2 === 0 ? "猫" : "🙂"}`,
  );
  for (const wanted of ["item 13 🙂 item 14 猫", "item 1 item 2 item 3"]) {
    const score = windowScorer(wanted, rows, 4);
    for (const start of [0, 1, 2, 2, 29, 30, 32]) {
      assert.equal(
        score(start, 0),
        reference(wanted, normalizeForSimilarity(rows.slice(start, start + 4).join("\n"))),
      );
    }
  }
});

nodeTest("interleaved Dice scorers preserve counts across unrelated patterns", () => {
  const patterns = ["ababaca", "abaaaaa", "xyzzy", "猫🙂猫🙂猫\uFFFF"];
  const scores = patterns.map(diceSimilarityTo);
  for (const row of [
    "ababa🙂",
    "ababaaa",
    "猫🙂猫\udbff",
    "zzyx",
    "🙂猫🙂🙂猫",
    "猫猫猫\uFFFF",
    "猫🙂猫\udbff",
    "ababa🙂",
  ]) {
    assert.deepEqual(
      scores.map((score) => score(row)),
      patterns.map((wanted) => reference(wanted, row)),
    );
  }
});
