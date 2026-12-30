import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyPatch } from "diff";
import {
  applyPatchToFiles,
  writeFiles,
  applyTargetedEdits,
  replaceTextInFiles,
  type TargetedEdit,
} from "../src/apply-edits.ts";
import { matchExcerpt } from "../src/editing/ambiguity.ts";
import { FUZZY_CONTENT_LINES, FUZZY_PATTERN_BYTES } from "../src/editing/contracts.ts";
import { missingEditMessage } from "../src/editing/diagnostics.ts";
import { MatchingDocument } from "../src/editing/matching.ts";
import { singleDetails, assertFailure, inTemporaryDirectory } from "./editing-support.ts";

nodeTest("oversized misses skip correction work but oversized exact anchors still work", (t) => {
  const ascii = "x".repeat(FUZZY_PATTERN_BYTES + 1);
  const multibyte = "漢".repeat(Math.floor(FUZZY_PATTERN_BYTES / 3) + 1);
  let replacementReads = 0;
  const search = {
    oldText: ascii,
    get newText() {
      replacementReads++;
      return "replacement\n";
    },
    applyAll: false,
    maxResultLength: Number.MAX_SAFE_INTEGER,
  };
  const encode = t.mock.method(TextEncoder.prototype, "encode");
  const encodeInto = t.mock.method(TextEncoder.prototype, "encodeInto");
  const missed = new MatchingDocument("keep\n").find(search);
  const encodingCalls = encode.mock.callCount() + encodeInto.mock.callCount();
  encode.mock.restore();
  encodeInto.mock.restore();

  const skipped = { strategy: "missing", correctionSkipped: true };
  assert.deepEqual(missed, skipped);
  assert.equal(encodingCalls, 0);
  assert.equal(replacementReads, 0);
  assert.deepEqual(new MatchingDocument("keep\n").find({ ...search, oldText: multibyte }), skipped);
  const exact = applyTargetedEdits(
    `keep\n${ascii}\n`,
    [{ oldText: ascii, newText: "replacement" }],
    "large.txt",
  );
  assert.equal(exact.matches[0]?.strategy, "exact");
  assert.equal(exact.text, "keep\nreplacement\n");
});

nodeTest("range edits reject ambiguous, missing, reversed, and incompatible anchors", () => {
  assert.throws(
    () =>
      applyTargetedEdits(
        "START\none\nSTART\ntwo\nEND\n",
        [{ oldText: "START\n", endText: "END\n", newText: "" }],
        "file.txt",
      ),
    /range start unique/,
  );
  assert.throws(
    () =>
      applyTargetedEdits(
        "START\none\nEND\ntwo\nEND\n",
        [{ oldText: "START\n", endText: "END\n", newText: "" }],
        "file.txt",
      ),
    /range end unique/,
  );
  assert.throws(
    () =>
      applyTargetedEdits(
        "START\none\n",
        [{ oldText: "START\n", endText: "END\n", newText: "" }],
        "file.txt",
      ),
    /Could not find edits\[0\]\.endText/,
  );
  assert.throws(
    () =>
      applyTargetedEdits(
        "END\none\nSTART\n",
        [{ oldText: "START\n", endText: "END\n", newText: "" }],
        "file.txt",
      ),
    /endText must match after oldText in file\.txt \(oldText line 3, endText line 1\)/,
  );
  assert.throws(
    () =>
      applyTargetedEdits(
        "START\nbody\nEND\nafter\n",
        [{ oldText: "START\nbody\nEND", endText: "END", newText: "DONE" }],
        "file.txt",
      ),
    /endText already matches the end of oldText in file\.txt \(oldText line 1, endText line 3\), with no match after oldText\. Omit endText to replace oldText alone, or use a distinct endText after it\. No changes were written\./,
  );
  assert.throws(
    () =>
      applyTargetedEdits(
        "START\nEND\n",
        [{ oldText: "START\n", endText: "END\n", newText: "", all: true }],
        "file.txt",
      ),
    /all cannot be combined with endText/,
  );
  assert.throws(
    () =>
      applyTargetedEdits(
        "START\nEND\n",
        [{ oldText: "START\n", endText: "END\n", newText: "x", insert: "after" }],
        "file.txt",
      ),
    /insert cannot be combined with endText/,
  );
  assert.throws(
    () =>
      applyTargetedEdits(
        `START${"x".repeat(10_001)}`,
        [{ oldText: "START", endText: "x", newText: "" }],
        "file.txt",
      ),
    /endText matched more than 10,000 locations/,
  );
});

nodeTest("repeated text requires all or more context", () => {
  assert.throws(
    () => applyTargetedEdits("x\nx\n", [{ oldText: "x", newText: "y" }], "file.txt"),
    /matched 2 locations.*all: true/s,
  );

  const result = applyTargetedEdits(
    "x\nx\n",
    [{ oldText: "x", newText: "y", all: true }],
    "file.txt",
  );
  assert.equal(result.text, "y\ny\n");
  assert.equal(result.matches[0]?.replacements, 2);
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
  const moduleUrl = new URL("../src/apply-edits.ts", import.meta.url).href;
  const program = `
    import { applyTargetedEdits } from ${JSON.stringify(moduleUrl)};
    const content = "x\\n".repeat(1_000_000);
    try {
      applyTargetedEdits(content, [{ oldText: "missing\\nblock", newText: "done" }], "large.txt");
    } catch {
      process.stdout.write("bounded");
    }
  `;
  const result = spawnSync(
    process.execPath,
    ["--max-old-space-size=64", "--input-type=module", "--eval", program],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "bounded");
});

nodeTest(
  "a new corrected duplicate makes a later lookup ambiguous without publishing",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "ambiguous.txt");
      const original = "before\n“marker”\n";
      await writeFile(path, original);
      const result = await replaceTextInFiles(
        {
          files: [
            {
              path,
              edits: [
                { oldText: '"marker"', newText: '"marker"' },
                { oldText: "before", newText: "“marker”" },
                { oldText: '"marker"', newText: "wrong" },
              ],
            },
          ],
        },
        directory,
      );
      assert.match(result.details.error ?? "", /matched 2 locations.*lines 1, 2/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.equal(result.details.files[0]?.status, "failed");
      assert.equal(await readFile(path, "utf8"), original);
    });
  },
);

nodeTest("ambiguous normalized matches fail without choosing one", () => {
  assert.throws(
    () =>
      applyTargetedEdits(
        "  if (ok) {\n    run();\n  }\n\n    if (ok) {\n      run();\n    }\n",
        [{ oldText: "if (ok) {\n  run();\n}", newText: "if (ok) stop();" }],
        "file.ts",
      ),
    /matched 2 locations/,
  );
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

nodeTest("a prefix retry starting on the LF of a CRLF replaces the whole line ending", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.ts");
    const original = "header\r\nx\r\nmid\r\nx\r\ntail";
    await writeFile(path, original);
    const replace = (edit: TargetedEdit) =>
      replaceTextInFiles({ files: [{ path, edits: [edit] }] }, directory);
    const refused = await replace({ oldText: "\nx", newText: "\ny" });
    const error = refused.details.error ?? "";
    assert.match(error, /oldText matched 2 locations/);
    assert.deepEqual(refused.details.modifiedFiles, []);
    assert.equal(await readFile(path, "utf8"), original);
    const recipe = (label: string): string => {
      const line = error.split("\n").find((entry) => entry.startsWith(label));
      assert(line !== undefined, error);
      const value: unknown = JSON.parse(line.slice(label.length));
      assert(typeof value === "string");
      return value;
    };
    const retry = await replace({
      oldText: recipe("Retry for line 1: "),
      newText: recipe("newText for line 1: "),
    });
    assert.equal(retry.details.error, undefined, retry.summary);
    assert.deepEqual(retry.details.modifiedFiles, [await realpath(path)]);
    assert.deepEqual(await readFile(path), Buffer.from("header\r\ny\r\nmid\r\nx\r\ntail"));
  });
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

nodeTest("all must be a boolean even through the core API", () => {
  assert.throws(() => {
    Reflect.apply(applyTargetedEdits, undefined, [
      "x\nx\n",
      [{ oldText: "x", newText: "y", all: 1 }],
      "file.txt",
    ]);
  }, /all must be a boolean/);
});

nodeTest("empty, NUL, and no-op targeted edits fail", () => {
  assert.throws(
    () => applyTargetedEdits("x", [{ oldText: "", newText: "y" }], "f"),
    /must not be empty/,
  );
  assert.throws(() => applyTargetedEdits("x", [{ oldText: "x", newText: "x" }], "f"), /no change/);
  assert.throws(
    () => applyTargetedEdits("xy", [{ oldText: "x", endText: "", newText: "" }], "f"),
    /endText must not be empty/,
  );
  assert.throws(
    () => applyTargetedEdits("xy", [{ oldText: "x", endText: "\0", newText: "" }], "f"),
    /NUL/,
  );
  assert.throws(() => applyTargetedEdits("x", [{ oldText: "x", newText: "\0" }], "f"), /NUL/);
  assert.throws(
    () => applyTargetedEdits("x", [{ oldText: "x", newText: "\ud800" }], "f"),
    /valid Unicode/,
  );
  assert.throws(
    () => applyTargetedEdits("xy", [{ oldText: "x", endText: "\ud800", newText: "" }], "f"),
    /valid Unicode/,
  );
});

nodeTest("real edits that cancel out are refused beside an identical pair", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "a.txt"), "old\n");
    const result = await replaceTextInFiles(
      {
        files: [
          {
            path: "a.txt",
            edits: [
              { oldText: "old", newText: "new" },
              { oldText: "new", newText: "old" },
              { oldText: "old", newText: "old" },
            ],
          },
        ],
      },
      directory,
    );
    assert.equal(
      result.details.error,
      "files[0]: The ordered edits cancel each other out in a.txt. No changes were written.",
    );
    assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "old\n");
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

nodeTest(
  "a batch with invalid edit options rejects upfront before matching and leaves the file unchanged",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      const original = Buffer.from("one\ntwo\n");
      await writeFile(path, original);

      const result = await replaceTextInFiles(
        {
          files: [
            {
              path,
              edits: [
                { oldText: "one", newText: "changed" },
                { oldText: "missing", newText: "never" },
                { oldText: "two", endText: "two", newText: "", all: true },
              ],
            },
          ],
        },
        directory,
      );
      assert.match(result.details.error ?? "", /edits\[2\]\.all cannot be combined with endText/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => [file.path, file.status]),
        [[path, "unattempted"]],
      );
      assert.deepEqual(await readFile(path), original);
      assert.deepEqual((await readdir(directory)).sort(), ["file.txt"]);
    });
  },
);

nodeTest("diff statistics count content that resembles patch headers", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "patch-like.txt");
    await writeFile(path, "--before\n");

    const result = await writeFiles(
      { files: [{ path, content: "++after\n", mode: "replace" }] },
      directory,
    );

    assert.equal(singleDetails(result.details).addedLines, 1);
    assert.equal(singleDetails(result.details).deletedLines, 1);
  });
});

nodeTest("sparse edits in a 2200-line file retain a useful diff", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "large.txt");
    const original = Array.from({ length: 2_200 }, (_, index) => `line ${index}\n`).join("");
    await writeFile(path, original);
    const result = await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "line 1200\n", newText: "changed\n" }] }] },
      directory,
    );
    const details = singleDetails(result.details);
    assert.equal(details.diffTruncated, false);
    assert.equal(details.addedLines, 1);
    assert.equal(details.deletedLines, 1);
    assert.equal(applyPatch(original, details.diff), await readFile(path, "utf8"));
  });
});

nodeTest("generated patches larger than 32 KiB remain complete and applicable", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "large.txt");
    const before = Array.from({ length: 120 }, (_, index) => `${index}:${"a".repeat(300)}\n`).join(
      "",
    );
    const after = before.replaceAll("a", "b");
    await writeFile(path, before);
    const largePatch = singleDetails(
      (await writeFiles({ files: [{ path, content: after, mode: "replace" }] }, directory)).details,
    );
    assert(Buffer.byteLength(largePatch.diff) > 32 * 1024);
    assert.equal(largePatch.diffTruncated, false);
    assert.equal(applyPatch(before, largePatch.diff), after);
  });
});

nodeTest("many-line rewrites skip quadratic diff work even when byte size is small", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "many-lines.txt");
    await writeFile(path, "a\n".repeat(5_000));

    const result = await writeFiles(
      { files: [{ path, content: "b\n".repeat(5_000), mode: "replace" }] },
      directory,
    );

    assert.equal(singleDetails(result.details).diffTruncated, true);
    assert.match(singleDetails(result.details).diff, /Diff omitted/);
    assert.equal(singleDetails(result.details).addedLines, undefined);
    assert.equal(singleDetails(result.details).deletedLines, undefined);
  });
});

nodeTest("adversarial diff work finishes within a bounded subprocess", async () => {
  await inTemporaryDirectory(async (directory) => {
    const result = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=128",
        "--input-type=module",
        "--eval",
        `
      import { writeFile } from "node:fs/promises";
      import { join } from "node:path";
      import { writeFiles } from ${JSON.stringify(new URL("../src/apply-edits.ts", import.meta.url).href)};
      const directory = process.argv[1];
      const text = Array.from({ length: 8000 }, (_, i) => "before-" + i + "\\n").join("");
      await writeFile(join(directory, "file"), text);
      const result = await writeFiles({ files: [{ path: "file", content: text.replaceAll("before", "after"), mode: "replace" }], preview: true }, directory);
      if (result.details.error) throw new Error(result.details.error);
      console.log(result.details.files[0]?.diffTruncated ? "bounded" : "unbounded");
    `,
        directory,
      ],
      { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "bounded");
  });
});

nodeTest(
  "batch summary omits aggregate counts when one changed diff count is unavailable",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "small.txt"), "a\n");
      await writeFile(join(directory, "large.txt"), "a\n".repeat(5_000));

      const result = await writeFiles(
        {
          files: [
            { path: "small.txt", content: "b\n", mode: "replace" },
            { path: "large.txt", content: "b\n".repeat(5_000), mode: "replace" },
          ],
        },
        directory,
      );

      assert.doesNotMatch(result.summary, /\(\+\d+\/-\d+\)/);
      assert.ok("files" in result.details);
      assert.equal(result.details.files[1]?.addedLines, undefined);
    });
  },
);

nodeTest("large rewrites skip expensive diff computation", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "large.txt");
    const original = `${"a".repeat(2_100_000)}\n`;
    const replacement = `b${original.slice(1)}`;
    await writeFile(path, original);

    const result = await writeFiles(
      { files: [{ path, content: replacement, mode: "replace" }] },
      directory,
    );

    assert.match(singleDetails(result.details).diff, /Diff omitted/);
    assert.equal(singleDetails(result.details).diffTruncated, true);
    assert.equal(await readFile(path, "utf8"), replacement);
  });
});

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

nodeTest(
  "batch safety and structural errors still reject the whole call even when content also fails",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const sibling = join(directory, "sibling.txt");
      const hardlinked = join(directory, "linked.txt");
      const alias = join(directory, "linked-alias.txt");
      await writeFile(sibling, "before\n");
      await writeFile(hardlinked, "actual\n");
      await link(hardlinked, alias);
      const hardlinkResult = await replaceTextInFiles(
        {
          files: [
            { path: sibling, edits: [{ oldText: "before", newText: "after" }] },
            { path: hardlinked, edits: [{ oldText: "missing", newText: "after" }] },
          ],
        },
        directory,
      );
      assert.match(hardlinkResult.summary, /hard-linked file/);
      assert.match(hardlinkResult.details.error ?? "", /hard-linked file/);
      assert.deepEqual(
        hardlinkResult.details.files.map((file) => file.status),
        ["unattempted", "failed"],
      );
      assert.deepEqual(hardlinkResult.details.modifiedFiles, []);
      assert.equal(await readFile(sibling, "utf8"), "before\n");

      const invalidOptionsResult = await replaceTextInFiles(
        {
          files: [
            { path: sibling, edits: [{ oldText: "before", newText: "after" }] },
            {
              path: hardlinked,
              edits: [{ oldText: "actual", endText: "actual", newText: "after", all: true }],
            },
          ],
        },
        directory,
      );
      assert.match(invalidOptionsResult.summary, /all cannot be combined with endText/);
      assert.match(invalidOptionsResult.details.error ?? "", /all cannot be combined with endText/);
      assert.deepEqual(
        invalidOptionsResult.details.files.map((file) => [
          file.status,
          file.editsRequested,
          file.editsApplied,
          file.bytesBefore,
          file.bytesAfter,
        ]),
        [
          ["unattempted", 1, 0, undefined, undefined],
          ["unattempted", 1, 0, undefined, undefined],
        ],
      );
      assert.deepEqual(invalidOptionsResult.details.modifiedFiles, []);
      assert.equal(await readFile(sibling, "utf8"), "before\n");

      const occupied = join(directory, "occupied.txt");
      await writeFile(occupied, "keep\n");
      const missingMoveConflict = await applyPatchToFiles(
        `*** Begin Patch\n*** Update File: ${sibling}\n@@\n-before\n+after\n` +
          `*** Update File: ${join(directory, "missing-src.txt")}\n*** Move to: ${occupied}\n*** End Patch`,
        directory,
      );
      assert.match(missingMoveConflict.summary, /Move destination already exists/);
      assert.match(missingMoveConflict.details.error ?? "", /Move destination already exists/);
      assert.deepEqual(
        missingMoveConflict.details.files.map((file) => file.status),
        ["unattempted", "failed"],
      );
      assert.deepEqual(missingMoveConflict.details.modifiedFiles, []);
      assert.equal(await readFile(sibling, "utf8"), "before\n");
      assert.equal(await readFile(occupied, "utf8"), "keep\n");
    });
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
  "preview receipts stay order-independent and partial summaries separate applied from unchanged",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const changed = join(directory, "changed.txt");
      const same = join(directory, "same.txt");
      const bad = join(directory, "bad.txt");
      await writeFile(changed, "before\n");
      await writeFile(same, "steady\n");
      await writeFile(bad, "alpha\nbeta\n");

      const previewA = await writeFiles(
        {
          files: [
            { path: same, content: "steady\n", mode: "replace" },
            { path: join(directory, "missing.txt"), content: "x\n", mode: "replace" },
          ],
          preview: true,
        },
        directory,
      );
      const previewB = await writeFiles(
        {
          files: [
            { path: join(directory, "missing.txt"), content: "x\n", mode: "replace" },
            { path: same, content: "steady\n", mode: "replace" },
          ],
          preview: true,
        },
        directory,
      );
      const firstPreview = previewA.details.files[0];
      const secondPreview = previewB.details.files[1];
      assert(firstPreview !== undefined && secondPreview !== undefined);
      assert.equal(firstPreview.status, "unchanged");
      assert.equal(firstPreview.operation, "no_change");
      assert.deepEqual(firstPreview, secondPreview);

      const partial = await replaceTextInFiles(
        {
          files: [
            { path: changed, edits: [{ oldText: "before", newText: "after" }] },
            { path: same, edits: [{ oldText: "steady", newText: "steady" }] },
            {
              path: bad,
              edits: [
                { oldText: "missing_one", newText: "1" },
                { oldText: "missing_two", newText: "2" },
              ],
            },
          ],
        },
        directory,
      );
      assert.match(
        partial.summary,
        /^Applied 1\/3 files \(changed\.txt\), 1 unchanged; 1 file failed/,
      );
      assert.match(
        partial.details.error ?? "",
        /^Applied 1\/3 files \(changed\.txt\), 1 unchanged; 1 file failed/,
      );
      assert.doesNotMatch(partial.summary, /No changes were written/);
      assert.deepEqual(
        partial.details.files.map((file) => file.status),
        ["applied", "unchanged", "failed"],
      );
      assert.deepEqual(partial.details.modifiedFiles, [await realpath(changed)]);
      assert.equal(await readFile(changed, "utf8"), "after\n");
    });
  },
);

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

function errorMessageOf(run: () => unknown): string {
  let message = "";
  assert.throws(run, (error: unknown) => {
    assert(error instanceof Error);
    message = error.message;
    return true;
  });
  return message;
}

nodeTest("indent-normalized replace retries include the reindented newText", () => {
  const original =
    "block A\n  if (ok) {\n    run();\n  }\nblock B\n    if (ok) {\n      run();\n    }\n";
  const edits = [{ oldText: "if (ok) {\n  run();\n}", newText: "if (ok) {\n  stop();\n}" }];
  const error = errorMessageOf(() => applyTargetedEdits(original, edits, "file.ts"));
  assert.match(error, /oldText matched 2 locations/);
  const lines = error.split("\n");
  const anchorLine = lines.find((line) => line.startsWith("Retry for line 2: "));
  const newTextLine = lines.find((line) => line.startsWith("newText for line 2: "));
  assert(anchorLine !== undefined && newTextLine !== undefined, error);
  const anchor: unknown = JSON.parse(anchorLine.slice("Retry for line 2: ".length));
  const newText: unknown = JSON.parse(newTextLine.slice("newText for line 2: ".length));
  assert.equal(anchor, "block A\n  if (ok) {\n    run();\n  }");
  assert.equal(newText, "block A\n  if (ok) {\n    stop();\n  }");
  assert(typeof anchor === "string");
  assert(typeof newText === "string");
  const result = applyTargetedEdits(original, [{ oldText: anchor, newText }], "file.ts");
  assert.equal(
    result.text,
    "block A\n  if (ok) {\n    stop();\n  }\nblock B\n    if (ok) {\n      run();\n    }\n",
  );
});

nodeTest("plain replace suffix retries keep their suffix in the emitted newText", () => {
  const original = "same\ntarget\nkeep one\nsame\ntarget\nkeep two\n";
  const error = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "target", newText: "changed" }], "file.txt"),
  );
  assert.doesNotMatch(error, /preserve suffix in plain replacements/);
  const lines = error.split("\n");
  const anchorLine = lines.find((line) => line.startsWith("Suffix retry for line 2: "));
  const newTextLine = lines.find((line) => line.startsWith("newText for line 2: "));
  assert(anchorLine !== undefined && newTextLine !== undefined, error);
  const anchor: unknown = JSON.parse(anchorLine.slice("Suffix retry for line 2: ".length));
  const newText: unknown = JSON.parse(newTextLine.slice("newText for line 2: ".length));
  assert.equal(anchor, "target\nkeep one");
  assert.equal(newText, "changed\nkeep one");
  assert(typeof anchor === "string");
  assert(typeof newText === "string");
  assert.equal(
    applyTargetedEdits(original, [{ oldText: anchor, newText }], "file.txt").text,
    "same\nchanged\nkeep one\nsame\ntarget\nkeep two\n",
  );
});

nodeTest("oversized retry newText is omitted with preservation guidance", () => {
  const huge = "X".repeat(2_000);
  const original = "same\ntarget\nkeep one\nsame\ntarget\nkeep two\n";
  const error = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: "target", newText: huge }], "file.txt"),
  );
  assert.match(error, /Suffix retry for line 2:/);
  assert.match(error, /Preserve the suffix in newText\./);
  assert.doesNotMatch(error, /newText for line 2:/);
  assert.equal(error.includes(huge), false);
});

nodeTest("mixed-EOL suffix retries are rejected unless byte-faithful", () => {
  const match = "ALPHA\nBETA";
  const original = `${match}\r\nGAMMA\r\n${match}\r\nDELTA\r\n`;
  const error = errorMessageOf(() =>
    applyTargetedEdits(original, [{ oldText: match, newText: "DONE" }], "mixed.txt"),
  );
  const lines = error.split("\n");
  const anchorLine = lines.find((line) => line.startsWith("Suffix retry for line 1: "));
  const newTextLine = lines.find((line) => line.startsWith("newText for line 1: "));
  assert(anchorLine !== undefined && newTextLine !== undefined, error);
  const anchor: unknown = JSON.parse(anchorLine.slice("Suffix retry for line 1: ".length));
  const newText: unknown = JSON.parse(newTextLine.slice("newText for line 1: ".length));
  assert(typeof anchor === "string");
  assert(typeof newText === "string");
  assert.equal(
    applyTargetedEdits(original, [{ oldText: anchor, newText }], "mixed.txt").text,
    original.replace(match, "DONE"),
  );
});

nodeTest("same-line endText ambiguity finds scoped prefix anchors and deduplicates lines", () => {
  const original = "start xEND y END\n";
  const error = errorMessageOf(() =>
    applyTargetedEdits(
      original,
      [{ oldText: "start", endText: "END", newText: "done" }],
      "file.txt",
    ),
  );
  assert.match(error, /endText matched 2 locations in file\.txt \(lines 1\)\./);
  assert.doesNotMatch(error, /\(lines 1, 1\)/);
  assert.match(error, /Retry for line 1: " xEND"/);
  assert.equal(
    applyTargetedEdits(
      original,
      [{ oldText: "start", endText: " xEND", newText: "done" }],
      "file.txt",
    ).text,
    "done y END\n",
  );
});

nodeTest("minified lines produce code-point-safe partial prefix and suffix retries", () => {
  const leftA = `${"a".repeat(650)}🙂${"a".repeat(650)}`;
  const leftB = `${"b".repeat(650)}🙂${"b".repeat(650)}`;
  const prefixSource = `${leftA}TARGET gap ${leftB}TARGET end\n`;
  const prefixError = errorMessageOf(() =>
    applyTargetedEdits(prefixSource, [{ oldText: "TARGET", newText: "X" }], "min.txt"),
  );
  assert.equal(prefixError.isWellFormed(), true);
  const prefixLines = prefixError.split("\n");
  const prefixAnchorLine = prefixLines.find((line) => line.startsWith("Retry for line 1: "));
  const prefixNewTextLine = prefixLines.find((line) => line.startsWith("newText for line 1: "));
  assert(prefixAnchorLine !== undefined && prefixNewTextLine !== undefined, prefixError);
  const prefixAnchor: unknown = JSON.parse(prefixAnchorLine.slice("Retry for line 1: ".length));
  const prefixNewText: unknown = JSON.parse(prefixNewTextLine.slice("newText for line 1: ".length));
  assert(typeof prefixAnchor === "string");
  assert(typeof prefixNewText === "string");
  assert(prefixAnchor.includes("🙂"));
  assert.equal(
    applyTargetedEdits(prefixSource, [{ oldText: prefixAnchor, newText: prefixNewText }], "min.txt")
      .text,
    prefixSource.replace("TARGET", "X"),
  );

  const shared = `${"a".repeat(700)}${"🙂".repeat(130)}`;
  const suffixSource = `${shared}TARGET ONE${shared}TARGET TWO${"z".repeat(1300)}\n`;
  const suffixError = errorMessageOf(() =>
    applyTargetedEdits(suffixSource, [{ oldText: "TARGET", newText: "X" }], "min.txt"),
  );
  assert.equal(suffixError.isWellFormed(), true);
  const suffixLines = suffixError.split("\n");
  const suffixAnchorLine = suffixLines.find((line) => line.startsWith("Suffix retry for line 1: "));
  const suffixNewTextLine = suffixLines.find((line) => line.startsWith("newText for line 1: "));
  assert(suffixAnchorLine !== undefined && suffixNewTextLine !== undefined, suffixError);
  const suffixAnchor: unknown = JSON.parse(
    suffixAnchorLine.slice("Suffix retry for line 1: ".length),
  );
  const suffixNewText: unknown = JSON.parse(suffixNewTextLine.slice("newText for line 1: ".length));
  assert(typeof suffixAnchor === "string");
  assert(typeof suffixNewText === "string");
  assert.equal(
    applyTargetedEdits(suffixSource, [{ oldText: suffixAnchor, newText: suffixNewText }], "min.txt")
      .text,
    suffixSource.replace("TARGET", "X"),
  );
});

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
  const endText = missingEditMessage(original, {
    index: 0,
    path: "file.ts",
    oldText: "missing anchor",
    newText: "const answer = 42;",
    field: "endText",
    mode: "range",
  });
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

nodeTest("ordered edit failures without location are prefixed", () => {
  const indentation = errorMessageOf(() =>
    applyTargetedEdits(
      "build:\n\t@echo before\n",
      [
        { oldText: "build:", newText: "all:" },
        { oldText: "      @echo before", newText: "\t@echo after" },
      ],
      "Makefile",
    ),
  );
  assert.match(indentation, /^edits\[1\] in Makefile: Cannot preserve tab indentation/);
  const tooMany = errorMessageOf(() =>
    applyTargetedEdits(
      "x".repeat(10_001),
      [{ oldText: "x", newText: "y", all: true }],
      "large.txt",
    ),
  );
  assert.match(tooMany, /^edits\[0\] in large\.txt: oldText matched more than 10,000 locations/);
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

nodeTest("a cancel-out failure drops the no-writes suffix in a partial batch", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "a.txt"), "one\n");
    await writeFile(join(directory, "b.txt"), "old\n");
    const result = await replaceTextInFiles(
      {
        files: [
          { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] },
          {
            path: "b.txt",
            edits: [
              { oldText: "old", newText: "new" },
              { oldText: "new", newText: "old" },
            ],
          },
        ],
      },
      directory,
    );
    assert.match(result.details.error ?? "", /cancel each other out in b\.txt\.$/);
    assert.doesNotMatch(result.details.error ?? "", /No changes were written/);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["applied", "failed"],
    );
    assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "two\n");
    assert.equal(await readFile(join(directory, "b.txt"), "utf8"), "old\n");
  });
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

nodeTest("insert-before suffix retries keep newText literal without reindentation", () => {
  const original = [
    "function a() {",
    "    if (ready) {",
    "      run();",
    "    }",
    "    tail one",
    "}",
    "function b() {",
    "      if (ready) {",
    "        run();",
    "      }",
    "      tail two",
    "}",
  ].join("\n");
  const edit = {
    oldText: "if (ready) {\n  run();\n}",
    newText: "// inserted\n",
    insert: "before" as const,
  };
  const error = errorMessageOf(() => applyTargetedEdits(original, [edit], "file.ts"));
  assert.match(error, /oldText matched 2 locations/);
  assert.match(
    error,
    /Use a suffix retry string as oldText with insert: "before" without changing newText:/,
  );
  assert.doesNotMatch(error, /newText for line|Match the candidate's indentation in newText/);
  const lines = error.split("\n");
  const anchorLine = lines.find((line) => line.startsWith("Retry for line 2: "));
  assert(anchorLine !== undefined, error);
  const anchor: unknown = JSON.parse(anchorLine.slice("Retry for line 2: ".length));
  assert(typeof anchor === "string");
  const retried = applyTargetedEdits(
    original,
    [{ oldText: anchor, newText: edit.newText, insert: "before" }],
    "file.ts",
  );
  assert.equal(
    retried.text,
    original.replace(
      "    if (ready) {\n      run();\n    }",
      "// inserted\n    if (ready) {\n      run();\n    }",
    ),
  );
});

nodeTest("range start ambiguity never emits suffix retries", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const original = "START\none\nEND\nSTART\ntwo\nEND\n";
    await writeFile(path, original);
    const refused = await replaceTextInFiles(
      {
        files: [{ path, edits: [{ oldText: "START\n", endText: "END\n", newText: "DONE\n" }] }],
      },
      directory,
    );
    const error = refused.details.error ?? "";
    assert.match(error, /range start unique/);
    assert.match(error, /Use a retry string as oldText and keep the added prefix in newText:/);
    assert.doesNotMatch(error, /Suffix retry/);
    const retryLine = error.split("\n").find((line) => line.startsWith("Retry for line 4: "));
    const newTextLine = error.split("\n").find((line) => line.startsWith("newText for line 4: "));
    assert(retryLine !== undefined && newTextLine !== undefined, error);
    const anchor: unknown = JSON.parse(retryLine.slice("Retry for line 4: ".length));
    const newText: unknown = JSON.parse(newTextLine.slice("newText for line 4: ".length));
    assert(typeof anchor === "string");
    assert(typeof newText === "string");
    const applied = await replaceTextInFiles(
      {
        files: [{ path, edits: [{ oldText: anchor, endText: "END\n", newText }] }],
      },
      directory,
    );
    assert.equal(applied.details.error, undefined, applied.summary);
    assert.equal(await readFile(path, "utf8"), "START\none\nEND\nDONE\n");
  });
});

nodeTest("mixed-EOL range endText retries apply through replaceTextInFiles", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "mixed.txt");
    const original = "heading\ntarget\r\nrange start\r\ntarget\nheading\r\ntarget\r\n";
    await writeFile(path, original);
    const refused = await replaceTextInFiles(
      {
        files: [
          {
            path,
            edits: [{ oldText: "range start\r\n", endText: "target", newText: "changed" }],
          },
        ],
      },
      directory,
    );
    const error = refused.details.error ?? "";
    assert.match(error, /Use a retry string as endText without changing newText/);
    const anchorLine = error.split("\n").find((line) => line.startsWith("Retry for line 6: "));
    assert(anchorLine !== undefined, error);
    const anchor: unknown = JSON.parse(anchorLine.slice("Retry for line 6: ".length));
    assert(typeof anchor === "string");
    assert.equal(anchor, "heading\r\ntarget");
    const applied = await replaceTextInFiles(
      {
        files: [
          {
            path,
            edits: [{ oldText: "range start\r\n", endText: anchor, newText: "changed" }],
          },
        ],
      },
      directory,
    );
    assert.equal(applied.details.error, undefined, applied.summary);
    assert.equal(await readFile(path, "utf8"), "heading\ntarget\r\nchanged\r\n");
  });
});
