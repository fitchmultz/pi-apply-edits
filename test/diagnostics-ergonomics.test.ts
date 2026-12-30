import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import {
  applyPatchToFiles,
  replaceTextInFiles,
  type EditingExecution,
  type TargetedEdit,
} from "../src/apply-edits.ts";
import { FUZZY_CONTENT_CHARS, FUZZY_CONTENT_LINES } from "../src/editing/contracts.ts";
import { missingEditMessage } from "../src/editing/diagnostics.ts";
import {
  diceSimilarityTo,
  normalizeForSimilarity,
  windowScorer,
} from "../src/editing/similarity.ts";
import { receiptSchema } from "../src/editing/schemas.ts";
import { normalizeTypography } from "../src/editing/text.ts";
import { PATCH_GRAMMAR } from "../src/patch/parser.ts";
import { closestPatchWindow } from "../src/patch/similarity.ts";
import { createEditingTools } from "../src/tools.ts";

async function fixture(t: TestContext, content: string) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-diagnostics-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = "file.ts";
  const target = join(cwd, path);
  await writeFile(target, content);
  return {
    replace: (edit: TargetedEdit) => replaceTextInFiles({ files: [{ path, edits: [edit] }] }, cwd),
    patch: (chunk: string) =>
      applyPatchToFiles(`*** Begin Patch\n*** Update File: ${path}\n${chunk}\n*** End Patch`, cwd),
    read: () => readFile(target, "utf8"),
  };
}

function failed(result: EditingExecution): string {
  assert.deepEqual(result.details.modifiedFiles, []);
  assert.deepEqual(
    result.details.files.map((file) => file.status),
    ["failed"],
  );
  assert(result.details.error !== undefined);
  return result.details.error;
}

function applied(result: EditingExecution): void {
  assert.equal(result.details.error, undefined);
  assert.equal(result.details.modifiedFiles.length, 1);
  assert.deepEqual(
    result.details.files.map((file) => file.status),
    ["applied"],
  );
}

nodeTest(
  "replace_text pinpoints 12 typos beyond the former 500k character / 20k line cutoff",
  async (t) => {
    const actual = "const customerName = loader();";
    const found: number[] = [];
    for (let i = 0; i < 12; i++) {
      const size = 500_001 + Math.floor((i * 399_999) / 11);
      const filler = "const unrelatedValue = 12345;\n";
      const count = Math.floor((size - actual.length - 1) / filler.length);
      const index = Math.floor((i * count) / 11);
      const body = filler.repeat(index) + actual + "\n" + filler.repeat(count - index);
      const file = await fixture(t, body.padEnd(size, "x"));
      const error = failed(
        await file.replace({ oldText: "const customerNane = loader();", newText: "changed" }),
      );
      if (
        error.includes(`Closest block is lines ${index + 1}-${index + 1}`) &&
        error.includes(actual)
      ) {
        found.push(i);
      }
    }
    assert.equal(found.length, 12);
  },
);

nodeTest("a final newline on line 50,000 does not put the diagnostic over budget", async (t) => {
  const content = "x\n".repeat(FUZZY_CONTENT_LINES - 1) + "customerName\n";
  const file = await fixture(t, content);
  const error = failed(await file.replace({ oldText: "customerNane", newText: "updated" }));
  assert.match(error, /Closest block is lines 50000-50000/);
  assert.doesNotMatch(error, /Similarity search was skipped/);
});

nodeTest("oversize diagnostics say when similarity was skipped", async (t) => {
  for (const content of [
    "x".repeat(FUZZY_CONTENT_CHARS + 1),
    "x\n".repeat(FUZZY_CONTENT_LINES + 1),
  ]) {
    const file = await fixture(t, content);
    const error = failed(await file.replace({ oldText: "missing", newText: "replaced" }));
    assert.match(error, /Similarity search was skipped.*file.*size/);
    assert.doesNotMatch(error, /File starts with/);
  }
});

nodeTest(
  "endText fallback cannot expose a decoy or an empty suffix as the file head",
  async (t) => {
    for (const suffix of ["\nlast line", ""]) {
      const file = await fixture(t, `decoy\nstart${suffix}`);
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
    const file = await fixture(t, prefix + boundary + "tail");
    const result = await file.replace({ oldText: "zzzz", newText: "updated" });
    const error = failed(result);
    assert.equal(result.summary.isWellFormed(), true);
    assert.equal(error.isWellFormed(), true);
    assert.match(error, /File starts with:\n\n\na{1195}\n\.\.\./);
  });
}

nodeTest("oldText fallback labels a scoped suffix even when no text remains", () => {
  const prefix = "unrelated decoy\n";
  const edit = {
    index: 0,
    path: "file.ts",
    oldText: "zzzz",
    newText: "changed",
    searchFromOffset: prefix.length,
  };
  const tail = missingEditMessage(prefix + "last line", edit);
  assert.match(tail, /Search scope starts with:\nlast line/);
  assert.doesNotMatch(tail, /unrelated decoy|File starts with|after oldText/);
  const empty = missingEditMessage(prefix, edit);
  assert.match(empty, /Search scope is empty/);
  assert.doesNotMatch(empty, /File is empty|after oldText/);
});

nodeTest("expanded complete blocks are directly usable even above 1,200 bytes", () => {
  const actual = Array.from(
    { length: 12 },
    (_, i) => `const value${i} = "${"x".repeat(100)}";`,
  ).join("\n");
  const error = missingEditMessage(actual, {
    index: 0,
    path: "file.ts",
    oldText: actual.replace("value11", "value12"),
    newText: "updated",
  });
  assert(error.includes(actual));
  assert.match(error, /Use the actual block above as oldText and retry\./);
  assert.doesNotMatch(error, /truncated|read lines/i);
});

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

nodeTest("time a real 500k diagnostic with the closest line at the end", (t) => {
  const content =
    "const someOtherValue = other();\n".repeat(16_000) + "const customerName = loader();";
  const args = {
    index: 0,
    path: "file.ts",
    oldText: "const customerNane = loader();",
    newText: "updated",
  };
  const times: number[] = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    const error = missingEditMessage(content, args);
    times.push(performance.now() - start);
    assert.match(error, /lines 16001-16001/);
  }
  const median = times.toSorted((a, b) => a - b)[3];
  assert(median !== undefined && Number.isFinite(median));
  t.diagnostic(`Median of seven 500k typo diagnostics: ${median.toFixed(2)} ms`);
});

for (const length of [12, 25]) {
  nodeTest(
    `near misses show ${length === 12 ? "the complete 12-line block" : "the drift inside a 25-line block"}`,
    async (t) => {
      const actual = Array.from({ length }, (_, i) => `const value${i + 1} = load(${i + 1});`);
      const diff = length === 12 ? 6 : 14;
      const requested = actual.map((line, i) => (i === diff ? line.replace("load", "read") : line));
      const file = await fixture(t, actual.join("\n") + "\n");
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
  const file = await fixture(t, "const customerName = loader();\n");
  const error = failed(await file.replace({ oldText: "customerNane", newText: "userName" }));
  assert.match(error, /Check the differing text and preserve surrounding content\./);
  assert.doesNotMatch(error, /Use the actual block/);
});

nodeTest("a byte-clipped line keeps a late Unicode difference visible", async (t) => {
  const prefix = "α🙂".repeat(520);
  const file = await fixture(t, "unrelated\n".repeat(10) + prefix + "actual tail\n");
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
  "patch diagnostics distinguish a sampled suggestion from an exhaustive search and keep compact sampled blocks contiguous",
  async (t) => {
    const actual = Array.from({ length: 10 }, (_, i) => `config setting α ${i}`);
    const file = await fixture(t, "unrelated filler\n".repeat(14_000) + actual.join("\n") + "\n");
    const requested = actual
      .map((line) => "-" + line)
      .join("\n")
      .replace("setting α 6", "setting α six");
    const error = failed(await file.patch(`@@\n${requested}\n+changed`));
    assert.match(error, /Sampled search \(not exhaustive\)/);
    assert.match(error, /Closest match in scope \(lines 14001-14010, \d+% similar\):/);
    assert.match(error, /config setting α 6/);
    assert.doesNotMatch(error, /Preceding lines|Following lines|Showing lines/);

    // Even below the 90% expansion threshold, compact sampled suggestions stay intact.
    const looser = actual
      .map((line, i) => `-${i % 3 === 0 ? line.replace("config", "option") : line}`)
      .join("\n");
    const looserError = failed(await file.patch(`@@\n${looser}\n+changed`));
    assert.match(looserError, /Sampled search \(not exhaustive\)/);
    assert.match(looserError, /Closest match in scope \(lines 14001-14010, \d+% similar\):/);
    assert.doesNotMatch(looserError, /Preceding lines|Following lines|Showing lines/);
  },
);

nodeTest(
  "ASCII sliding similarity stays exhaustive and fallback clears sampled when every start fits budget",
  async (t) => {
    const actual = Array.from({ length: 10 }, (_, i) => `config setting ${i}`);
    const file = await fixture(t, "unrelated filler\n".repeat(14_000) + actual.join("\n") + "\n");
    const requested = actual
      .map((line) => "-" + line)
      .join("\n")
      .replace("setting 6", "setting six");
    const error = failed(await file.patch(`@@\n${requested}\n+changed`));
    assert.doesNotMatch(error, /Sampled search \(not exhaustive\)/);
    assert.match(error, /Closest match in scope \(lines 14001-14010, \d+% similar\):/);
    assert.match(error, /config setting 6/);

    // Actual line-text chars and clamped window length decide exhaustive work, not stale scopedChars.
    const clamped = closestPatchWindow(
      ["item α 1", "item α 2"],
      ["item α 1", "item α 3", "extra"],
      {
        start: 0,
        scopedChars: 5_000_000,
      },
    );
    assert.equal(clamped?.start, 0);
    assert.equal(clamped.sampled, false);

    // Non-ASCII fallback that scores every window within budget reports sampled: false.
    const shortBlock = Array.from({ length: 14 }, (_, i) => `item α ${i + 1}`);
    const pattern = Array.from({ length: 10 }, (_, i) => `item α ${i + 5}!`);
    const allScored = closestPatchWindow(["x".repeat(250_000), ...shortBlock], pattern, {
      start: 0,
      scopedChars: 250_200,
    });
    assert.equal(allScored?.start, 5);
    assert.equal(allScored.sampled, false);

    // When any supplied start exceeds remaining fallback budget, sampled stays true.
    const skippedStart = closestPatchWindow(
      [...Array.from({ length: 5 }, () => "x".repeat(250_000)), ...shortBlock.slice(4)],
      pattern,
      { start: 0, scopedChars: 1_250_200 },
    );
    assert.equal(skippedStart?.start, 5);
    assert.equal(skippedStart.sampled, true);
  },
);

nodeTest(
  "blank-only delete and context chunks disambiguate earlier repeated lines without empty-addition retries",
  async (t) => {
    const deleted = await fixture(t, "X\n\nX\n");
    applied(await deleted.patch("@@\n-X\n+A\n@@\n-"));
    assert.equal(await deleted.read(), "A\nX\n");

    const contextOnly = await fixture(t, "X\n\nX\n");
    applied(await contextOnly.patch("@@\n-X\n+A\n@@\n "));
    assert.equal(await contextOnly.read(), "A\n\nX\n");

    // Replacing a blank line with an addition still allows EOF newline retry, keeping chunk 1 ambiguous.
    const replacement = await fixture(t, "X\n\nX\n");
    const error = failed(await replacement.patch("@@\n-X\n+A\n@@\n-\n+Z"));
    assert.match(error, /Ambiguous context in chunk 1: matches at lines 1, 3/);
  },
);

nodeTest(
  "numeric anchor parsing and unique-anchor selection never strip or misclassify U+FEFF as whitespace",
  async (t) => {
    const interior = await fixture(t, "other\n\uFEFFtarget\nold\n");
    applied(await interior.patch("@@ -1,2 +1,2 @@ \uFEFFtarget\n-old\n+new"));
    assert.equal(await interior.read(), "other\n\uFEFFtarget\nnew\n");

    const plain = await fixture(t, "target\nold\n");
    assert.match(
      failed(await plain.patch("@@ -1,2 +1,2 @@ \uFEFFtarget\n-old\n+new")),
      /Could not find anchor in chunk 1/,
    );
    assert.match(
      failed(await plain.patch("@@ -1,2 +1,2 @@ \uFEFF\n-old\n+new")),
      /Could not find anchor in chunk 1/,
    );

    const bomAnchor = await fixture(t, "head\n}\n\uFEFF-1,2 +1,2 @@\n}\n");
    const error = failed(await bomAnchor.patch("@@\n-}\n+};"));
    const suggested = error.match(/^@@ .+$/m)?.[0];
    assert.equal(suggested, "@@ \uFEFF-1,2 +1,2 @@");
    applied(await bomAnchor.patch(`${suggested}\n-}\n+};`));
    assert.equal(await bomAnchor.read(), "head\n}\n\uFEFF-1,2 +1,2 @@\n};\n");
  },
);

nodeTest(
  "BOM-marked line 1 does not hide later differences in EOF or long non-EOF misses, while no-BOM files still report line 1",
  async (t) => {
    const eofLines = Array.from({ length: 20 }, (_, i) => `const step${i + 1} = load(${i + 1});`);
    const eofBody =
      "@@\n" +
      eofLines
        .map((line, i) => {
          const prefix = i === 0 ? "\uFEFF" : "";
          const text = i === 14 ? line.replace("load", "read") : line;
          return `-${prefix}${text}`;
        })
        .join("\n") +
      "\n+updated\n*** End of File";

    const bomEof = await fixture(t, "\uFEFF" + eofLines.join("\n") + "\n");
    const bomEofError = failed(await bomEof.patch(eofBody));
    assert.match(bomEofError, /First difference at line 15\./);
    assert.match(bomEofError, /const step15 = load\(15\);/);

    const noBomEof = await fixture(t, eofLines.join("\n") + "\n");
    const noBomEofError = failed(await noBomEof.patch(eofBody));
    assert.match(noBomEofError, /First difference at line 1\./);

    const longLines = Array.from({ length: 25 }, (_, i) => `const value${i + 1} = load(${i + 1});`);
    const longBody =
      "@@\n" +
      longLines
        .map((line, i) => {
          const prefix = i === 0 ? "\uFEFF" : "";
          const text = i === 14 ? line.replace("load", "read") : line;
          return `-${prefix}${text}`;
        })
        .join("\n") +
      "\n+updated";

    const bomLong = await fixture(t, "\uFEFF" + longLines.join("\n") + "\n");
    const bomLongError = failed(await bomLong.patch(longBody));
    assert.match(bomLongError, /First difference at line 15\./);
    assert.match(bomLongError, /const value15 = load\(15\);/);

    const noBomLong = await fixture(t, longLines.join("\n") + "\n");
    const noBomLongError = failed(await noBomLong.patch(longBody));
    assert.match(noBomLongError, /First difference at line 1\./);

    // Double-BOM content files with trailing whitespace keep the content BOM intact.
    const doubleBomLines = [
      "\uFEFFabc  ",
      ...Array.from({ length: 24 }, (_, i) => `const value${i + 2} = load(${i + 2});`),
    ];
    const doubleBom = await fixture(t, "\uFEFF" + doubleBomLines.join("\n") + "\n");
    for (const firstLine of ["\uFEFFabc", "\uFEFF\uFEFFabc"]) {
      const patchBody =
        "@@\n" +
        doubleBomLines
          .map((line, i) => {
            if (i === 0) {
              return `-${firstLine}`;
            }
            return `-${i === 14 ? line.replace("load", "read") : line}`;
          })
          .join("\n") +
        "\n+updated";
      const nonEofError = failed(await doubleBom.patch(patchBody));
      assert.match(nonEofError, /First difference at line 15\./);
      assert.match(nonEofError, /const value15 = load\(15\);/);

      const eofError = failed(await doubleBom.patch(`${patchBody}\n*** End of File`));
      assert.match(eofError, /First difference at line 15\./);
      assert.match(eofError, /const value15 = load\(15\);/);
    }

    // BOM-prefixed ASCII pattern normalizes its boundary BOM before scoring and stays exhaustive.
    const bomAsciiActual = Array.from({ length: 10 }, (_, i) => `config setting ${i}`);
    const bomAsciiFile = await fixture(
      t,
      "\uFEFF" + bomAsciiActual.join("\n") + "\n" + "unrelated filler\n".repeat(14_000),
    );
    const bomAsciiRequested = bomAsciiActual
      .map((line, i) => `-${i === 0 ? "\uFEFF" : ""}${line}`)
      .join("\n")
      .replace("setting 6", "setting six");
    const bomAsciiError = failed(await bomAsciiFile.patch(`@@\n${bomAsciiRequested}\n+changed`));
    assert.doesNotMatch(bomAsciiError, /Sampled search \(not exhaustive\)/);
    assert.match(bomAsciiError, /Closest match in scope \(lines 1-10, \d+% similar\):/);
    assert.match(bomAsciiError, /config setting 6/);
  },
);

nodeTest(
  "anchor hints inspect the penultimate match block for adjacent whitespace-variant blocks and replay cleanly",
  async (t) => {
    const trailing = await fixture(t, "alpha  \nbeta   \nalpha \nbeta  \n");
    const trailingError = failed(await trailing.patch("@@\n-alpha\n-beta\n+changed"));
    const trailingAnchor = trailingError.match(/^@@ .+$/m)?.[0];
    assert.equal(trailingAnchor, "@@ beta   ");
    applied(await trailing.patch(`${trailingAnchor}\n-alpha\n-beta\n+changed`));
    assert.equal(await trailing.read(), "alpha  \nbeta   \nchanged\n");

    const indented = await fixture(t, "  alpha\n  beta\n\talpha\n  beta\n");
    const indentedError = failed(await indented.patch("@@\n-alpha\n-beta\n+changed"));
    const indentedAnchor = indentedError.match(/^@@ .+$/m)?.[0];
    assert.equal(indentedAnchor, "@@   alpha");
    applied(await indented.patch(`${indentedAnchor}\n-alpha\n-beta\n+changed`));
    assert.equal(await indented.read(), "  alpha\n  beta\nchanged\n");
  },
);

nodeTest(
  "closest-match diagnostics use pass-aware line comparison so trailing whitespace on line 1 does not hide a line 15 typo",
  async (t) => {
    const actual = Array.from({ length: 25 }, (_, i) =>
      i === 0 ? "const value1 = load(1);  " : `const value${i + 1} = load(${i + 1});`,
    );
    const requested = actual.map((line, i) => {
      if (i === 0) {
        return "const value1 = load(1);";
      }
      return i === 14 ? line.replace("load", "read") : line;
    });
    const file = await fixture(t, actual.join("\n") + "\n");
    const error = failed(
      await file.patch(`@@\n${requested.map((line) => `-${line}`).join("\n")}\n+changed`),
    );
    assert.match(error, /First difference at line 15\./);
    assert.match(error, /const value15 = load\(15\);/);
  },
);

nodeTest(
  "insert-before retries preserve the insertion point and disambiguate against unlisted hits",
  async (t) => {
    const content = ["one", "two", "three", "four", "five"]
      .map((tag, i) => `target\n${i === 0 || i === 4 ? "shared" : tag}\n${tag}\n`)
      .join("");
    const file = await fixture(t, content);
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
  const file = await fixture(t, shared + "first tail\n" + shared + "second tail\n");
  const replace = failed(await file.replace({ oldText: "target", newText: "changed" }));
  assert.match(replace, /target\\nfirst tail/);
  const patch = failed(await file.patch("@@\n-target\n+changed"));
  assert.match(patch, /Below line 9 \(line 10\):\nfirst tail/);
  assert.match(patch, /Below line 19 \(line 20\):\nsecond tail/);
});

nodeTest(
  "a suggested @@ skips repeated lines to find the nearest unique function header",
  async (t) => {
    const body = "  const result = load();\n  return result;\n}\n";
    const first = "function firstHandler() {\n" + body;
    const second = "function secondHandler() {\n" + body;
    const file = await fixture(t, first + second);
    const error = failed(await file.patch("@@\n-}\n+};"));
    const anchor = error.match(/^@@ .+$/m)?.[0];
    assert.equal(anchor, "@@ function secondHandler() {");
    applied(await file.patch(`${anchor}\n-}\n+};`));
    assert.equal(await file.read(), first + second.replace("}", "};"));
  },
);

nodeTest("a suggested @@ anchor actually resolves a second-chunk closing brace", async (t) => {
  const file = await fixture(t, "header\nfirst();\n}\nsecond();\n}\n");
  const chunk = "@@\n-header\n+updated\n";
  const error = failed(await file.patch(chunk + "@@\n-}\n+};"));
  assert.match(error, /@@ second\(\);/);
  assert.doesNotMatch(error, /@@ first\(\);/);
  applied(await file.patch(chunk + "@@ second();\n-}\n+};"));
  assert.equal(await file.read(), "updated\nfirst();\n}\nsecond();\n};\n");
});

nodeTest("a repeated literal header gives context and a usable bare @@ retry", async (t) => {
  const file = await fixture(t, "first\nrepeated\nsecond\nrepeated\n");
  const error = failed(await file.patch("@@ repeated\n+added"));
  assert.match(
    error,
    /Use bare @@ and include the repeated anchor plus a unique adjacent line as chunk context/,
  );
  assert.match(error, /Above line 4 \(line 3\):\nsecond/);
  applied(await file.patch("@@\n second\n repeated\n+added"));
  assert.equal(await file.read(), "first\nrepeated\nsecond\nrepeated\nadded\n");
});

nodeTest(
  "tool declarations shrink without changing strict arguments, receipts or patch grammar",
  () => {
    const tools = createEditingTools();
    const chars = tools.reduce(
      (sum, tool) =>
        sum +
        tool.description.length +
        JSON.stringify(tool.parameters).length +
        (tool.promptGuidelines ?? []).join("").length,
      0,
    );
    // Guard total declaration footprint across descriptions, schemas, and guidelines.
    assert(Math.ceil(chars / 4) < Math.ceil(4025 / 4));
    for (const tool of tools) {
      assert.equal(tool.outputSchema, receiptSchema);
      assert.partialDeepStrictEqual(tool.parameters, { additionalProperties: false });
      assert.deepEqual(tool.parameters.required, [tool.name === "apply_patch" ? "input" : "files"]);
    }
    const [patch, replace, write] = tools;
    assert.deepEqual(patch.constrainedSampling, {
      type: "grammar",
      variants: { openai_lark: PATCH_GRAMMAR },
    });
    assert.match(patch.description, /EACH @@ unique/);
    assert.match(patch.description, /BEFORE the next unique context line/);
    assert.match(patch.description, /bare @@ then \+lines only/);
    assert.deepEqual(Object.keys(patch.parameters.properties), ["input", "preview"]);
    assert.doesNotMatch(patch.description, /tools\.apply_patch/);
    assert.deepEqual(replace.parameters.properties.files.items.properties.edits.items.required, [
      "oldText",
      "newText",
    ]);
    assert.deepEqual(write.parameters.properties.files.items.required, ["path", "content", "mode"]);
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

nodeTest(
  "multiline scorers reuse overlapping Unicode lines and ignore unprobed ASCII windows",
  () => {
    for (const wanted of ["abc ab🙂 xyz", "abc abd xyz"]) {
      const variants = [" \t", "abc ab🙂", "xyz xyz"];
      const rows = Array.from({ length: 100 }, (_, i) => variants[i % variants.length] ?? "");
      const reads = new Map<number, number>();
      const observed = new Proxy(rows, {
        get(target, key, receiver): unknown {
          if (typeof key === "string" && /^\d+$/.test(key)) {
            const index = Number(key);
            reads.set(index, (reads.get(index) ?? 0) + 1);
          }
          return Reflect.get(target, key, receiver);
        },
      });
      const score = windowScorer(wanted, observed, 4);
      assert.equal(reads.size, 0);
      for (const start of [1, 2, 3, 60, 62, 96]) {
        assert.equal(
          score(start, 0),
          reference(wanted, normalizeForSimilarity(rows.slice(start, start + 4).join("\n"))),
        );
      }
      assert.deepEqual(
        [...reads.keys()],
        [1, 2, 3, 4, 5, 6, 60, 61, 62, 63, 64, 65, 96, 97, 98, 99],
      );
      assert([...reads.values()].every((count) => count === 1));
    }
  },
);

nodeTest(
  "packed Unicode Dice counts surrogate pairs and repeats without slicing candidate bigrams",
  (t) => {
    const wanted = "猫🙂猫🙂猫\uFFFF";
    const rows = ["猫🙂猫\udbff", "🙂猫🙂🙂猫", "猫猫猫\uFFFF", "猫🙂猫\udbff"];
    const expected = rows.map((row) => reference(wanted, row));
    const slice = t.mock.method(String.prototype, "slice");
    const score = diceSimilarityTo(wanted);
    const actual = rows.map((row) => score(row));
    const calls = slice.mock.calls.filter(
      ({ this: value }) => value === wanted || rows.includes(String(value)),
    );
    slice.mock.restore();
    assert.deepEqual(actual, expected);
    assert.equal(calls.length, 0);
  },
);

nodeTest(
  "short ASCII scorers share typed-array scratch without leaking counts between patterns",
  (t) => {
    const signed = t.mock.method(globalThis, "Int32Array");
    const unsigned = t.mock.method(globalThis, "Uint32Array");
    const scores = ["ababaca", "abaaaaa", "xyzzy"].map(diceSimilarityTo);
    const rows = ["ababa🙂", "ababaaa", "zzyx", "ababa🙂"];
    const actual = rows.map((row) => scores.map((score) => score(row)));
    const allocations = signed.mock.callCount() + unsigned.mock.callCount();
    signed.mock.restore();
    unsigned.mock.restore();
    assert.deepEqual(
      actual,
      rows.map((row) => ["ababaca", "abaaaaa", "xyzzy"].map((wanted) => reference(wanted, row))),
    );
    assert.equal(allocations, 0);
  },
);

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

nodeTest("sparse diagnostic probes leave unvisited Unicode lines unnormalized", (t) => {
  const filler = "漢\t" + "x".repeat(248);
  const rows = Array.from(
    { length: 18 },
    (_, i) => `const value${i} = build(${i}); ${"Q".repeat(800)}`,
  );
  const actual = rows.join("\n");
  const wanted = actual.replace("value5", "valye5");
  const content = `${filler}\n`.repeat(3500) + actual;
  const replace = t.mock.method(String.prototype, "replace");
  const message = missingEditMessage(content, {
    index: 0,
    path: "file",
    oldText: wanted,
    newText: "changed",
  });
  const normalizations = replace.mock.calls.filter(
    ({ this: value, arguments: [pattern] }) =>
      value === filler && pattern instanceof RegExp && pattern.source === "\\p{White_Space}+",
  ).length;
  replace.mock.restore();
  assert.match(message, /Similar sampled block is lines 3501-3518/);
  assert(normalizations > 0 && normalizations < 3000, `normalized ${normalizations} filler lines`);
});

nodeTest("already-present hints find LF replacements in native CR and CRLF files", async (t) => {
  for (const ending of ["\r", "\r\n"]) {
    const content = ["first value", "second value", "other"].join(ending);
    const file = await fixture(t, content);
    const message = failed(
      await file.replace({ oldText: "unrelated\nmissing", newText: "first value\nsecond value" }),
    );
    assert.match(message, /replacement text already appears at line 1/);
    assert.equal(await file.read(), content);
  }
});

nodeTest("mixed-EOL duplicates of a suggested block require distinguishing context", async (t) => {
  const content = "same start\nsame end\nother\rsame start\r\nsame end\r\n";
  const file = await fixture(t, content);
  const message = failed(
    await file.replace({ oldText: "same strt\nsame end", newText: "changed" }),
  );
  assert.match(message, /Closest block is lines 1-2/);
  assert.match(message, /appears more than once in scope/);
  assert.doesNotMatch(message, /Use the actual block above/);
  assert.equal(await file.read(), content);
});
