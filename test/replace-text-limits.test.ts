import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyTargetedEdits, replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import { FUZZY_CONTENT_LINES, FUZZY_PATTERN_BYTES } from "../src/editing/contracts.ts";
import { assertFailure, inTemporaryDirectory } from "./editing-support.ts";

nodeTest("oversized anchors skip correction by UTF-8 size but still match exactly", () => {
  const ascii = "x".repeat(FUZZY_PATTERN_BYTES + 1);
  const multibyte = "漢".repeat(Math.floor(FUZZY_PATTERN_BYTES / 3) + 1);
  for (const oldText of [ascii, multibyte]) {
    const edits = [{ oldText, newText: "replacement" }];
    assert.throws(
      () => applyTargetedEdits("keep\n", edits, "large.txt"),
      /corrected matching was skipped.*budget/i,
    );
    const exact = applyTargetedEdits(`keep\n${oldText}\n`, edits, "large.txt");
    assert.equal(exact.matches[0]?.strategy, "exact");
    assert.equal(exact.text, "keep\nreplacement\n");
  }
});

nodeTest("replace-all amplification is rejected under a bounded heap", () => {
  // Measure replacement memory without loading Pi's SDK through the file mutation queue.
  const moduleUrl = new URL("../src/editing/targeted.ts", import.meta.url).href;
  const program = `
    import { applyTargetedEdits } from ${JSON.stringify(moduleUrl)};
    const content = "a\\n".repeat(10_000);
    for (const oldText of ["a", "a ", " a"]) {
      try {
        applyTargetedEdits(
          content,
          [{ oldText, newText: "x".repeat(10_000), all: true }],
          "large.txt",
        );
      } catch (error) {
        process.stdout.write(error.message + "\\n");
      }
    }
  `;
  const result = spawnSync(
    process.execPath,
    ["--max-old-space-size=48", "--input-type=module", "--eval", program],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/expand the result/g)?.length, 3, result.stdout);
});

nodeTest(
  "normalized matching reports its correction budget and supports an exact retry",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "large.txt");
      const rows = Array.from({ length: 10 }, (_, index) => `const item_${index} = ${index};`);
      const actual = rows.map((row) => `  ${row}`).join("\n");
      const padding = ("// filler ".padEnd(100, "x") + "\n").repeat(10_200);
      const content = `${padding}${actual}\n`;
      await writeFile(path, content);
      const result = await replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: rows.join("\n"), newText: "done" }] }] },
        directory,
      );
      assert.match(result.details.error ?? "", /corrected matching was skipped.*budget/i);
      assert.match(result.details.error ?? "", /use exact oldText/i);
      assert.doesNotMatch(result.details.error ?? "", /100% similar/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => [file.path, file.status]),
        [[path, "failed"]],
      );
      assert.equal(await readFile(path, "utf8"), content);

      const retry = await replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: actual, newText: "  done" }] }] },
        directory,
      );
      assert.equal(retry.details.error, undefined, retry.summary);
      assert.deepEqual(retry.details.modifiedFiles, [await realpath(path)]);
      assert.equal(retry.details.files[0]?.status, "applied");
      assert.equal(retry.details.files[0].matches[0]?.strategy, "exact");
      assert.equal(await readFile(path, "utf8"), `${padding}  done\n`);
    });
  },
);

nodeTest("a final terminator does not consume another correction line", async () => {
  await inTemporaryDirectory(async (directory) => {
    const prefix = "pad\n".repeat(FUZZY_CONTENT_LINES - 1);
    const literal = "const label = “ready”;";
    const edit = { oldText: 'const label = "ready";', newText: 'const label = "done";' };
    const endings = ["", "\n", "\r\n", "\r"];
    const over = `${prefix}pad\n${literal}`;
    const contents = [...endings.map((eol) => prefix + literal + eol), over];
    const files = await Promise.all(
      contents.map(async (content, i) => {
        const path = join(directory, `${i}.ts`);
        await writeFile(path, content);
        return { path, edits: [edit] };
      }),
    );

    const { details } = await replaceTextInFiles({ files }, directory);
    assert.match(details.error ?? "", /corrected matching was skipped.*budget/i);
    assert.deepEqual(
      details.files.map((file) => file.status),
      [...endings.map(() => "applied"), "failed"],
    );
    assert.deepEqual(
      details.modifiedFiles,
      await Promise.all(files.slice(0, -1).map(({ path }) => realpath(path))),
    );
    assert.deepEqual(await Promise.all(files.map(({ path }) => readFile(path, "utf8"))), [
      ...endings.map((eol) => prefix + edit.newText + eol),
      over,
    ]);
  });
});

nodeTest("failed-match diagnostics stay bounded under a 64 MB heap", () => {
  const moduleUrl = new URL("../src/editing/targeted.ts", import.meta.url).href;
  const program = `
    import assert from "node:assert/strict";
    import { applyTargetedEdits } from ${JSON.stringify(moduleUrl)};
    const content = "x\\n".repeat(1_000_000);
    assert.throws(
      () => applyTargetedEdits(content, [{ oldText: "missing\\nblock", newText: "done" }], "large.txt"),
      /Could not find edits\\[0\\]\\.oldText.*\\nCorrected matching was skipped/s,
    );
  `;
  const result = spawnSync(
    process.execPath,
    ["--max-old-space-size=64", "--input-type=module", "--eval", program],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 },
  );

  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});

nodeTest("5,000 ambiguous corrections stay bounded with a large replacement", () => {
  const moduleUrl = new URL("../src/editing/targeted.ts", import.meta.url).href;
  const program = `
    import { applyTargetedEdits } from ${JSON.stringify(moduleUrl)};
    try {
      applyTargetedEdits(
        "  old\\n".repeat(5_000),
        [{ oldText: "old\\t", newText: "new\\n".repeat(10_000) }],
        "ambiguous.txt",
      );
    } catch (error) {
      process.stdout.write(error.message + "\\n");
    }
  `;
  const result = spawnSync(
    process.execPath,
    ["--max-old-space-size=48", "--input-type=module", "--eval", program],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 },
  );

  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /matched 5000 locations/);
  assert.match(result.stdout, /4996 more matches not shown/);
});

nodeTest("ambiguous exact matches in half a million lines fit in a small heap", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const original = `${"\n".repeat(250_000)}first heading\ntarget\n${"\n".repeat(250_000)}second heading\ntarget\n`;
    await writeFile(path, original);
    const worker = `
      import assert from "node:assert/strict";
      import { replaceTextInFiles } from ${JSON.stringify(new URL("../src/apply-edits.ts", import.meta.url).href)};
      const [directory, path] = process.argv.slice(1);
      const { details } = await replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: "target", newText: "changed" }] }] },
        directory,
      );
      assert.match(details.error, /oldText matched 2 locations/);
      assert.match(details.error, /Above line 250002 \\(line 250001\\):\\nfirst heading/);
      assert.match(details.error, /Above line 500004 \\(line 500003\\):\\nsecond heading/);
      assert.deepEqual(details.modifiedFiles, []);
      assert.deepEqual(details.files.map((file) => file.status), ["failed"]);
    `;
    const result = spawnSync(
      process.execPath,
      ["--max-old-space-size=64", "--input-type=module", "-e", worker, directory, path],
      { encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(await readFile(path, "utf8"), original);
  });
});

nodeTest("request size limits bound files and ordered edits", async () => {
  assert.throws(
    () =>
      applyTargetedEdits(
        "x",
        Array.from({ length: 101 }, () => ({ oldText: "x", newText: "y" })),
        "f",
      ),
    /more than 100 entries/,
  );
  await inTemporaryDirectory(async (directory) => {
    await assertFailure(
      writeFiles(
        {
          files: Array.from({ length: 65 }, (_, index) => ({
            path: `${index}.txt`,
            content: "x",
            mode: "create" as const,
          })),
        },
        directory,
      ),
      /1–64 entries/,
    );
  });
});

nodeTest("replace-all reports a bounded line list at the replacement limit", () => {
  const result = applyTargetedEdits(
    "x\n".repeat(10_000),
    [{ oldText: "x", newText: "y", all: true }],
    "file.txt",
  );

  assert.equal(result.text, "y\n".repeat(10_000));
  assert.equal(result.matches[0]?.replacements, 10_000);
  assert.equal(result.matches[0].lines.length, 32);
  assert.equal(result.matches[0].linesTruncated, true);
});

nodeTest("replacement count is capped before unbounded match arrays can grow", () => {
  assert.throws(
    () =>
      applyTargetedEdits(
        "x".repeat(10_001),
        [{ oldText: "x", newText: "y", all: true }],
        "large.txt",
      ),
    /more than 10,000 locations/,
  );
});

nodeTest("exact replacement growth uses the actual local line endings", () => {
  const newText = "a\n".repeat(3_000_000);
  const result = applyTargetedEdits("old\n", [{ oldText: "old", newText }], "large.txt");
  assert.equal(result.text, `${newText}\n`);
  assert.throws(
    () => applyTargetedEdits("old\r\n", [{ oldText: "old", newText }], "large.txt"),
    /expand the result/,
  );
});

nodeTest("replace-all growth sums replacements with different local line endings", () => {
  const padding = "x".repeat(8 * 1024 * 1024);
  const result = applyTargetedEdits(
    "START\nold\r\nold\n",
    [
      { oldText: "START", newText: padding, insert: "after" },
      // At the growth limit, the CRLF match adds one character and the LF match removes one.
      { oldText: "old", newText: "\n\n", all: true },
    ],
    "large.txt",
  );
  assert.equal(result.text, `START${padding}\n\r\n\r\n\r\n\n\n\n`);
});

nodeTest("corrected replace-all allows later matches to shrink the final result", () => {
  const result = applyTargetedEdits(
    `${"old\r\n".repeat(42)}old${" ".repeat(150_000)}\n`,
    [{ oldText: "old\t", newText: "\n".repeat(100_000), all: true }],
    "large.txt",
  );
  assert.equal(result.matches[0]?.strategy, "normalized");
  assert.equal(result.text, `${"\r\n".repeat(42 * 100_001)}${"\n".repeat(100_001)}`);
});
