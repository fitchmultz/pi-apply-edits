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
import { normalizeTypography } from "../src/editing/text.ts";
import { PATCH_GRAMMAR } from "../src/patch.ts";
import { closestPatchWindow } from "../src/patch/similarity.ts";
import { createEditingTools } from "../src/tools.ts";
import { receiptSchema } from "../src/tool-results.ts";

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
  "patch diagnostics distinguish a sampled suggestion from an exhaustive search",
  async (t) => {
    const actual = Array.from({ length: 10 }, (_, i) => `config setting ${i}`);
    const file = await fixture(t, "unrelated filler\n".repeat(14_000) + actual.join("\n") + "\n");
    const requested = actual
      .map((line) => "-" + line)
      .join("\n")
      .replace("setting 6", "setting six");
    const error = failed(await file.patch(`@@\n${requested}\n+changed`));
    assert.match(error, /Sampled search \(not exhaustive\)/);
    assert.match(error, /config setting 6/);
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
