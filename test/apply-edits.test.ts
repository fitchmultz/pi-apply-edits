import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import nodeChildProcess, { execFile as execFileCallback, spawnSync } from "node:child_process";
import nodeFs from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { applyPatch } from "diff";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import {
  applyPatchToFiles,
  writeFiles,
  applyTargetedEdits,
  replaceTextInFiles,
  resolveInputPath,
  type EditingExecution,
  type WriteFilesRequest,
  type ReplaceTextRequest,
  type TargetedEdit,
} from "../src/apply-edits.ts";
import type {
  ReadonlyApplyEditsBatchDetails,
  ReadonlyApplyEditsDetails,
} from "../src/editing/contracts.ts";
import { createEditingTools } from "../src/tools.ts";

import {
  captureSnapshot,
  discardPreparedNestedFiles,
  planNewFile,
  preparePlannedNestedFiles,
  publishNewFile,
  publishPreparedNestedFiles,
  publishReplacement,
} from "../src/file-system.ts";

const execFile = promisify(execFileCallback);

function filePath(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  if (value instanceof URL) {
    return fileURLToPath(value);
  }
  throw new Error("Expected a native filesystem path");
}

function singleDetails(details: ReadonlyApplyEditsBatchDetails): ReadonlyApplyEditsDetails {
  assert.equal(details.error, undefined);
  assert.equal(details.files.length, 1);
  const [file] = details.files;
  assert(file !== undefined);
  return file;
}

async function assertFailure(
  execution: Promise<EditingExecution> | (() => Promise<EditingExecution>),
  expected: RegExp | ((error: unknown) => boolean),
  message?: string,
): Promise<void> {
  const result = await (typeof execution === "function" ? execution() : execution);
  assert.ok(
    result.details.error !== undefined && result.details.error.length > 0,
    message ?? "expected an editing error receipt",
  );
  if (expected instanceof RegExp) {
    // Exhaustive error-validator variants check either the receipt text or the predicate result.
    // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
    assert.match(result.details.error, expected);
  } else {
    // Exhaustive error-validator variants preserve the predicate's exact true-return contract.
    // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
    assert.equal(
      expected(Object.assign(new Error(result.details.error), { details: result.details })),
      true,
    );
  }
}

async function inTemporaryDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "pi-apply-edits-test-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

import { withRacingFileSystem, withRacingEditing } from "./racing.ts";

async function withTimeout<T>(promise: Promise<T>, label: string, milliseconds = 3000): Promise<T> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(milliseconds, undefined, { signal: controller.signal }).then(() => {
        throw new Error(`timeout: ${label}`);
      }),
    ]);
  } finally {
    controller.abort();
  }
}

async function firstExistingFile(paths: readonly string[]): Promise<string | undefined> {
  for (const path of paths) {
    try {
      // Conventional locations are tried in priority order; a successful earlier candidate wins.
      if ((await stat(path)).isFile()) {
        return path;
      }
    } catch {
      // Try the next conventional location.
    }
  }
  return undefined;
}

nodeTest("ordered edits see prior replacements", () => {
  const result = applyTargetedEdits(
    "const state = 'old';\nconsole.log(state);\n",
    [
      { oldText: "const state = 'old';", newText: "const state = 'new';" },
      { oldText: "const state = 'new';\nconsole.log(state);", newText: "const state = 'done';" },
    ],
    "example.ts",
  );

  assert.equal(result.text, "const state = 'done';\n");
  assert.deepEqual(
    result.matches.map((match) => match.strategy),
    ["exact", "exact"],
  );
});

nodeTest("range edits replace both anchors inclusively and stay ordered", () => {
  const result = applyTargetedEdits(
    "before\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> origin/main\nafter\n",
    [
      {
        oldText: "<<<<<<< HEAD\n",
        endText: ">>>>>>> origin/main\n",
        newText: "resolved\n",
        all: false,
      },
      { oldText: "after", newText: "done" },
    ],
    "conflicted.txt",
  );

  assert.equal(result.text, "before\nresolved\ndone\n");
  assert.deepEqual(
    result.matches.map((match) => match.strategy),
    ["exact", "exact"],
  );
});

nodeTest("range anchors use existing line-ending and indentation correction", () => {
  const result = applyTargetedEdits(
    "before\r\n  START\r\n    old\r\n  END\r\nafter\r\n",
    [{ oldText: "START\n  old\n", endText: "END\n", newText: "DONE\n" }],
    "windows.txt",
  );

  assert.equal(result.text, "before\r\n  DONE\r\nafter\r\n");
  assert.equal(result.matches[0]?.strategy, "indent-normalized");
});

nodeTest("range ends are searched and made unique only after oldText", () => {
  const html =
    '<section id="intro">\n  <p>hi</p>\n</section>\n<section id="old">\n  <p>legacy</p>\n</section>\n';
  assert.equal(
    applyTargetedEdits(
      html,
      [{ oldText: '<section id="old">\n', endText: "</section>\n", newText: "" }],
      "page.html",
    ).text,
    '<section id="intro">\n  <p>hi</p>\n</section>\n',
  );
  assert.throws(
    () =>
      applyTargetedEdits(
        "END\nSTART\none\nEND\ntwo\nEND\n",
        [{ oldText: "START\n", endText: "END\n", newText: "" }],
        "file.txt",
      ),
    /endText matched 2 locations in file\.txt \(lines 4, 6\)/,
  );
});

nodeTest("range end correction ignores the partial line after an inline start", async () => {
  assert.throws(
    () =>
      applyTargetedEdits(
        "START\n  “STOP”\n",
        [{ oldText: "START\n  ", endText: '"STOP"', newText: "" }],
        "file.txt",
      ),
    /Could not find edits\[0\]\.endText/,
  );
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const original = "prefix START“STOP”\nkeep this\n";
    await writeFile(path, original);
    const preview = (endText: string) =>
      replaceTextInFiles(
        {
          preview: true,
          files: [{ path, edits: [{ oldText: "START", endText, newText: "replacement" }] }],
        },
        directory,
      );

    const rejected = await preview('"STOP"');
    assert.match(rejected.details.error ?? "", /Could not find edits\[0\]\.endText/);
    assert.deepEqual(rejected.details.modifiedFiles, []);
    assert.equal(rejected.details.files[0]?.status, "failed");

    const exact = await preview("“STOP”");
    assert.equal(singleDetails(exact.details).matches[0]?.strategy, "exact");
    assert.match(exact.details.files[0]?.diff ?? "", /^\+prefix replacement$/m);
    assert.equal(await readFile(path, "utf8"), original);

    const withCompleteLine = "prefix START“STOP”\ninside range\n“STOP”\nkeep this\n";
    await writeFile(path, withCompleteLine);
    const corrected = await preview('"STOP"');
    assert.equal(singleDetails(corrected.details).matches[0]?.strategy, "normalized");
    assert.match(corrected.details.files[0]?.diff ?? "", /^-inside range$/m);
    assert.equal(await readFile(path, "utf8"), withCompleteLine);
  });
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

nodeTest("large replace-all runs linearly and bounds structured line details", () => {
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
    { encoding: "utf8", maxBuffer: 1024 * 1024 },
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
    { encoding: "utf8", maxBuffer: 1024 * 1024 },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "bounded");
});

nodeTest("benign typography and trailing whitespace drift match only as complete lines", () => {
  const result = applyTargetedEdits(
    "const label = “ready”;   \nnext();\n",
    [{ oldText: 'const label = "ready";\nnext();', newText: 'const label = "done";\nnext();' }],
    "file.ts",
  );

  assert.equal(result.text, 'const label = "done";\nnext();\n');
  assert.equal(result.matches[0]?.strategy, "normalized");
});

nodeTest("corrected matching does not fold distinct Unicode identifiers", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "demo.js");
    const original = 'const file = "public";\nconst ﬁle = "private";\n';
    await writeFile(path, original);

    const result = await replaceTextInFiles(
      {
        files: [
          {
            path,
            edits: [{ oldText: 'const file = "private";', newText: 'const file = "masked";' }],
          },
        ],
      },
      directory,
    );

    assert.match(result.details.error ?? "", /Could not find edits\[0\]\.oldText/);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.equal(await readFile(path, "utf8"), original);
  });
});

nodeTest("uniform indentation drift reindents the replacement", () => {
  const result = applyTargetedEdits(
    "function run() {\n    if (ready) {\n        start();\n    }\n}\n",
    [
      {
        oldText: "if (ready) {\n    start();\n}",
        newText: "if (ready) {\n    prepare();\n    start();\n}",
      },
    ],
    "file.ts",
  );

  assert.equal(
    result.text,
    "function run() {\n    if (ready) {\n        prepare();\n        start();\n    }\n}\n",
  );
  assert.equal(result.matches[0]?.strategy, "indent-normalized");
});

nodeTest("indent-normalized replacements apply the candidate-versus-search indent delta", () => {
  const result = applyTargetedEdits(
    "  if (ready) {\n    start();\n  }\n",
    [
      {
        oldText: "    if (ready) {\n      start();\n    }",
        newText: "if (ready) {\n  prepare();\n}",
      },
    ],
    "file.ts",
  );

  assert.equal(result.text, "if (ready) {\nprepare();\n}\n");
  assert.equal(result.matches[0]?.strategy, "indent-normalized");
});

nodeTest(
  "indent correction preserves relative width when common indentation cuts through a tab",
  () => {
    const result = applyTargetedEdits(
      "    if (ready) {\n      start();\n    }\n",
      [
        {
          oldText: "  if (ready) {\n\tstart();\n  }",
          newText: "  if (ready) {\n\tprepare();\n  }",
        },
      ],
      "file.ts",
    );

    assert.equal(result.text, "    if (ready) {\n\t  prepare();\n    }\n");
    assert.equal(result.matches[0]?.strategy, "indent-normalized");
  },
);

nodeTest("indent correction preserves non-indentation Unicode whitespace", () => {
  const result = applyTargetedEdits(
    "  if (ready)\n    old\n",
    [{ oldText: "if (ready)\n  old", newText: "if (ready)\n  \u00a0value" }],
    "file.ts",
  );

  assert.equal(result.text, "  if (ready)\n    \u00a0value\n");
  assert.equal(result.matches[0]?.strategy, "indent-normalized");
});

nodeTest(
  "indent correction preserves recipe tabs for zero, positive, and negative shifts",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "Makefile");
      async function verifyRecipe(
        actual: string,
        anchor: string,
        replacement: string,
        expected: string,
      ): Promise<void> {
        await writeFile(path, `build:\n${actual}`);
        await execFile("make", ["-n", "-f", path]);
        const result = await replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: anchor, newText: replacement }] }] },
          directory,
        );
        assert.equal(await readFile(path, "utf8"), `build:\n${expected}`);
        await execFile("make", ["-n", "-f", path]);
        assert.match(result.summary, /indent-normalized matching \(start line 2\)/);
        assert.doesNotMatch(result.summary, /safely/);
      }
      for (const [actual, anchor, replacement, expected] of [
        ["\t@echo before\n", "    @echo before\n", "\t@echo after\n \t\n", "\t@echo after\n \t\n"],
        ["\t@echo before\n", "    @echo before\n", "    @echo after\n", "\t@echo after\n"],
        ["\t\t@echo before\n", "    @echo before\n", "    @echo after\n", "\t\t@echo after\n"],
        ["\t@echo before\n", "        @echo before\n", "        @echo after\n", "\t@echo after\n"],
      ] as const) {
        await verifyRecipe(actual, anchor, replacement, expected);
      }
      const original = "build:\n\t@echo before\n";
      await writeFile(path, original);
      await assertFailure(
        replaceTextInFiles(
          {
            files: [{ path, edits: [{ oldText: "      @echo before", newText: "\t@echo after" }] }],
          },
          directory,
        ),
        /Cannot preserve tab indentation.*Use exact oldText/,
      );
      assert.equal(await readFile(path, "utf8"), original);
      await execFile("make", ["-n", "-f", path]);
    });
  },
);

nodeTest(
  "nonzero indentation shifts reuse target tabs and preserve relative depth at new levels",
  () => {
    const result = applyTargetedEdits(
      "\tif (ready) {\n\t\told();\n\t}\n",
      [
        {
          oldText: "if (ready) {\n    old();\n}",
          newText: "if (ready) {\n\tprepare();\n\t\tdeep();\n}",
        },
      ],
      "tabs.ts",
    );
    assert.equal(result.text, "\tif (ready) {\n\t\tprepare();\n\t\t\tdeep();\n\t}\n");
    assert.equal(result.matches[0]?.strategy, "indent-normalized");
  },
);

nodeTest("indent correction does not replace caller tabs with a known space-only depth", () => {
  const result = applyTargetedEdits(
    "    if (ready) {\n      old();\n    }\n",
    [{ oldText: "  if (ready) {\n    old();\n  }", newText: "  if (ready) {\n\tnew();\n  }" }],
    "tabs.ts",
  );
  assert.equal(result.text, "    if (ready) {\n\t  new();\n    }\n");
});

nodeTest("ordered edits can match prior CRLF output with LF anchors", async () => {
  await inTemporaryDirectory(async (directory) => {
    const cwd = await realpath(directory);
    const path = join(cwd, "windows.txt");
    await writeFile(path, "one\r\ntwo\r\n");
    const edits = [
      { oldText: "one", newText: "ONE\nadded" },
      { oldText: "ONE\nadded", newText: "done" },
    ];
    const result = await replaceTextInFiles({ files: [{ path, edits }] }, cwd);

    assert.deepEqual(result.details.modifiedFiles, [path]);
    assert.equal(result.details.files[0]?.status, "applied");
    const details = singleDetails(result.details);
    assert.deepEqual(
      details.matches.map((match) => match.strategy),
      ["exact", "exact"],
    );
    assert.equal(await readFile(path, "utf8"), "done\r\ntwo\r\n");
  });
});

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

for (const fixture of [
  {
    name: "oldText shows the minimum context above each match",
    original: "first block\nsame heading\ntarget\nsecond block\nsame heading\ntarget\n",
    edits: [{ oldText: "target", newText: "changed" }],
    expected: [
      /oldText matched 2 locations.*\(lines 3, 6\)\. Add enough surrounding text/,
      /Above line 3 \(lines 1-2\):\nfirst block\nsame heading\n/,
      /Above line 6 \(lines 4-5\):\nsecond block\nsame heading/,
    ],
    forbidden: [],
  },
  {
    name: "endText excerpts exclude the oldText end line and everything above it",
    original: "before range\nend\nstart\nend of start\nend\nsecond end heading\nend\n",
    edits: [{ oldText: "start\nend of start", endText: "end\n", newText: "changed" }],
    expected: [
      /endText matched 2 locations.*\(lines 5, 7\)\./,
      /Line 5: nothing unique above it inside the search scope/,
      /Above line 7 \(line 6\):\nsecond end heading/,
    ],
    forbidden: [/before range/, /end of start/],
  },
  {
    name: "shows four excerpts and counts the rest",
    original: Array.from({ length: 6 }, (_, i) => `heading ${i + 1}\ntarget\n`).join(""),
    edits: [{ oldText: "target", newText: "changed" }],
    expected: [
      /oldText matched 6 locations.*\(lines 2, 4, 6, 8, 10, 12\)\./,
      /Above line 2[\s\S]*heading 1[\s\S]*Above line 4[\s\S]*heading 2/,
      /Above line 6[\s\S]*heading 3[\s\S]*Above line 8[\s\S]*heading 4/,
      /2 more matches/,
    ],
    forbidden: [/heading [56]/],
  },
  {
    name: "normalized matches compare the preceding lines under normalization",
    original: "parent A\n‘shared’  \n‘target’\nparent B\n’shared’\n’target’\n",
    edits: [{ oldText: "'target'", newText: "changed" }],
    expected: [
      /Above line 3 \(lines 1-2\):\nparent A\n‘shared’  /,
      /Above line 6 \(lines 4-5\):\nparent B\n’shared’/,
    ],
    forbidden: [],
  },
  {
    name: "indent-normalized matches compare context relative to each match",
    original:
      "parent A\n  shared\n    target\n      value\nparent B\n    shared\n      target\n        value\n",
    edits: [{ oldText: "target\n  value\n", newText: "changed\n" }],
    expected: [/Above line 3 \(lines 1-2\)/, /Above line 7 \(lines 5-6\)/],
    forbidden: [],
  },
  {
    name: "reports when all eight lines above are shared or there are no lines above",
    original: `target\n${`${"same\n".repeat(8)}target\n`.repeat(2)}`,
    edits: [{ oldText: "target", newText: "changed" }],
    expected: [
      /Line 1: nothing unique above it inside the search scope/,
      /Line 10: nothing unique within 8 lines above it/,
      /Line 19: nothing unique within 8 lines above it/,
    ],
    forbidden: [/Above line/i],
  },
  {
    name: "many matches still refuse the edit when context exceeds the diagnostic budget",
    original: Array.from({ length: 10_000 }, (_, i) => `heading ${i + 1}\ntarget\n`).join(""),
    edits: [{ oldText: "target", newText: "changed" }],
    expected: [/oldText matched 10000 locations/, /Line 2: nothing unique/, /9996 more matches/],
    forbidden: [/Retry for line/],
  },
  {
    name: "insert before shows distinguishing context without advertising a prefixed retry anchor",
    original: "first\ntarget\r\nbody\nsecond\ntarget\r\nbody\n",
    edits: [{ oldText: "target\r\nbody", newText: "!", insert: "before" } satisfies TargetedEdit],
    expected: [
      /oldText matched 2 locations.*\(lines 2, 5\)\./,
      /Prepending context to insert: "before" would move the insertion point before the added prefix; add trailing context after oldText instead, or use a plain replacement or apply_patch:/,
      /Above line 2 \(line 1\):\nfirst/,
      /Above line 5 \(line 4\):\nsecond/,
    ],
    forbidden: [/Retry for line/, /Unique snippet for line/],
  },
  {
    name: "an ordered edit shows unpublished context and line numbers",
    original: "original heading\ntarget\nsecond heading\ntarget\n",
    edits: [
      { oldText: "original heading", newText: "new line\nnew heading" },
      { oldText: "target", endText: "unused", newText: "changed" },
    ],
    expected: [
      /edits\[1\]\.oldText matched 2 locations.*\(lines 3, 5\)\./,
      /Excerpts and line numbers below describe the in-memory state after preceding edits; this state has not been written to disk/,
      /Above line 3 \(line 2\):\nnew heading/,
    ],
    forbidden: [/original heading/],
  },
]) {
  nodeTest(`ambiguous text recovery: ${fixture.name}`, async () => {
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
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => [file.path, file.status]),
        [[path, "failed"]],
      );
      assert.equal(await readFile(path, "utf8"), fixture.original);
    });
  });
}

for (const fixture of [
  {
    name: "expands past a heading that is a suffix of another heading",
    original: "long heading\ntarget\nheading\ntarget\n",
    initial: { oldText: "target", newText: "changed" } satisfies TargetedEdit,
    guidance: /Use a retry string as oldText and keep the added prefix in newText/,
    label: "Retry for line 4: ",
    anchor: "target\nheading\ntarget",
    retry: (anchor: string): TargetedEdit => ({
      oldText: anchor,
      newText: "target\nheading\nchanged",
    }),
    expected: "long heading\ntarget\nheading\nchanged\n",
  },
  {
    name: "includes the same-line prefix for a mid-line match",
    original: "first = target\nsecond = target\n",
    initial: { oldText: "target", newText: "changed" } satisfies TargetedEdit,
    guidance: /Use a retry string as oldText and keep the added prefix in newText/,
    label: "Retry for line 1: ",
    anchor: "first = target",
    retry: (anchor: string): TargetedEdit => ({ oldText: anchor, newText: "first = changed" }),
    expected: "first = changed\nsecond = target\n",
  },
  {
    name: "verifies endText only after the range start and keeps newText unchanged",
    original: "heading\r\ntarget\r\nrange start\r\ntarget\r\nheading\r\ntarget\r\n",
    initial: {
      oldText: "range start\r\n",
      endText: "target",
      newText: "changed",
    } satisfies TargetedEdit,
    guidance: /Use a retry string as endText without changing newText/,
    label: "Retry for line 6: ",
    anchor: "heading\r\ntarget",
    retry: (anchor: string): TargetedEdit => ({
      oldText: "range start\r\n",
      endText: anchor,
      newText: "changed",
    }),
    expected: "heading\r\ntarget\r\nchanged\r\n",
  },
  {
    name: "keeps insert after anchored at matchEnd without changing newText",
    original: "first = target\nsecond = target\n",
    initial: { oldText: "target", newText: "!", insert: "after" } satisfies TargetedEdit,
    guidance: /Use a retry string as oldText with insert: "after" without changing newText/,
    label: "Retry for line 1: ",
    anchor: "first = target",
    retry: (anchor: string): TargetedEdit => ({
      oldText: anchor,
      newText: "!",
      insert: "after",
    }),
    expected: "first = target!\nsecond = target\n",
  },
]) {
  nodeTest(`ambiguous text retry: ${fixture.name}`, async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.ts");
      await writeFile(path, fixture.original);
      const refused = await replaceTextInFiles(
        { files: [{ path, edits: [fixture.initial] }] },
        directory,
      );
      const error = refused.details.error ?? "";
      assert.match(error, /(?:oldText|endText) matched 2 locations/);
      assert.match(error, fixture.guidance);
      assert.deepEqual(refused.details.modifiedFiles, []);
      assert.deepEqual(
        refused.details.files.map((file) => file.status),
        ["failed"],
      );
      assert.equal(await readFile(path, "utf8"), fixture.original);

      const advice = error.split("\n").find((line) => line.startsWith(fixture.label));
      assert(advice !== undefined, error);
      const anchor: unknown = JSON.parse(advice.slice(fixture.label.length));
      assert.equal(anchor, fixture.anchor);
      assert(typeof anchor === "string");
      const retry = await replaceTextInFiles(
        { files: [{ path, edits: [fixture.retry(anchor)] }] },
        directory,
      );
      assert.equal(retry.details.error, undefined);
      assert.deepEqual(retry.details.modifiedFiles, [await realpath(path)]);
      assert.equal(await readFile(path, "utf8"), fixture.expected);
    });
  });
}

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

nodeTest("an identical pair beside real edits is skipped and named in the receipt", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "a.txt");
    await writeFile(path, "one\ntwo\nthree\ntwo\n“kept”\n");
    const result = await replaceTextInFiles(
      {
        files: [
          {
            path: "a.txt",
            edits: [
              { oldText: "one", newText: "ONE" },
              // Matches two places: with nothing to replace there is nothing to choose.
              { oldText: "two", newText: "two" },
              { oldText: "three", newText: "THREE" },
              // Found only by typography correction, which must not rewrite the line.
              { oldText: '"kept"', newText: '"kept"', all: true },
            ],
          },
        ],
      },
      directory,
    );
    assert.equal(
      result.summary,
      "Updated 1 file (+2/-2): a.txt. Warning: edits[1], edits[3] in a.txt made no change: oldText and newText are identical.",
    );
    assert.deepEqual(
      result.details.files.map((item) => [item.status, item.editsRequested, item.editsApplied]),
      [["applied", 4, 2]],
    );
    const file = singleDetails(result.details);
    assert.deepEqual(
      file.matches.map((match) => [match.index, match.replacements, match.lines]),
      [
        [0, 1, [1]],
        [1, 0, [2, 4]],
        [2, 1, [3]],
        [3, 0, [5]],
      ],
    );
    assert.deepEqual(file.warnings, [
      "edits[1], edits[3] in a.txt made no change: oldText and newText are identical.",
    ]);
    assert.equal(await readFile(path, "utf8"), "ONE\ntwo\nTHREE\ntwo\n“kept”\n");
  });
});

for (const fixture of [
  {
    preview: false,
    summary:
      "Updated 1 file (+1/-1): a.txt. Warning: edits[0] in b.txt made no change: oldText and newText are identical.",
    outcomes: [
      ["edit", "applied", 1],
      ["no_change", "unchanged", 0],
    ],
    modified: ["a.txt"],
    content: "new\n",
  },
  {
    preview: true,
    summary:
      "Would update 1 file (+1/-1): a.txt. No files written. Warning: edits[0] in b.txt made no change: oldText and newText are identical.",
    outcomes: [
      ["edit", "unattempted", 0],
      ["no_change", "unchanged", 0],
    ],
    modified: [],
    content: "old\n",
  },
]) {
  nodeTest(
    `a file of identical pairs is unchanged beside a file that changes (preview: ${fixture.preview})`,
    async () => {
      await inTemporaryDirectory(async (directory) => {
        await writeFile(join(directory, "a.txt"), "old\n");
        await writeFile(join(directory, "b.txt"), "keep\n");
        const result = await replaceTextInFiles(
          {
            preview: fixture.preview,
            files: [
              { path: "a.txt", edits: [{ oldText: "old", newText: "new" }] },
              { path: "b.txt", edits: [{ oldText: "keep", newText: "keep" }] },
            ],
          },
          directory,
        );
        assert.equal(result.details.error, undefined);
        assert.equal(result.summary, fixture.summary);
        assert.deepEqual(
          result.details.files.map((file) => [file.operation, file.status, file.editsApplied]),
          fixture.outcomes,
        );
        const root = await realpath(directory);
        assert.deepEqual(
          result.details.modifiedFiles,
          fixture.modified.map((name) => join(root, name)),
        );
        assert.equal(await readFile(join(directory, "a.txt"), "utf8"), fixture.content);
        assert.equal(await readFile(join(directory, "b.txt"), "utf8"), "keep\n");
      });
    },
  );
}

// Calls that were refused before identical pairs could be skipped. `refusal` is the text they
// were refused with then, and `expected` adds what else is wrong.
const identicalPairRefusals = [
  {
    name: "the only edit",
    preview: false,
    files: [{ path: "a.txt", edits: [{ oldText: "old", newText: "old" }] }],
    refusal:
      /^files\[0\]: edits\[0\] would make no change because oldText and newText are identical/,
    expected:
      "files[0]: edits[0] would make no change because oldText and newText are identical, and no other edit in this call changes a file. No changes were written.",
  },
  {
    name: "every edit of every file, in preview",
    preview: true,
    files: [
      { path: "a.txt", edits: [{ oldText: "old", newText: "old", all: true }] },
      { path: "b.txt", edits: [{ oldText: "keep", newText: "keep" }] },
    ],
    refusal:
      /^files\[0\]: edits\[0\] would make no change because oldText and newText are identical/,
    expected:
      "files[0]: edits[0] would make no change because oldText and newText are identical, and no other edit in this call changes a file. No changes were written.",
  },
  {
    name: "text that is not in the file",
    preview: false,
    files: [{ path: "a.txt", edits: [{ oldText: "absent", newText: "absent" }] }],
    refusal:
      /^files\[0\]: edits\[0\] would make no change because oldText and newText are identical/,
    expected:
      "files[0]: edits[0] would make no change because oldText and newText are identical, and its oldText was not found in a.txt. No changes were written.",
  },
  {
    name: "text that an earlier edit of the call changed",
    preview: false,
    files: [
      {
        path: "a.txt",
        edits: [
          { oldText: "old", newText: "new" },
          { oldText: "old\n", newText: "old\n" },
        ],
      },
    ],
    refusal:
      /^files\[0\]: edits\[1\] would make no change because oldText and newText are identical/,
    expected:
      "files[0]: edits[1] would make no change because oldText and newText are identical, and its oldText was not found in a.txt after the preceding edits. No changes were written.",
  },
];
async function refusedIdenticalPairs(
  fixture: (typeof identicalPairRefusals)[number],
  directory: string,
): Promise<EditingExecution> {
  await writeFile(join(directory, "a.txt"), "old\n");
  await writeFile(join(directory, "b.txt"), "keep\n");
  const result = await replaceTextInFiles(
    { preview: fixture.preview, files: fixture.files },
    directory,
  );
  assert.deepEqual(result.details.modifiedFiles, []);
  assert.ok(result.details.files.every((file) => file.editsApplied === 0));
  assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "old\n");
  assert.equal(await readFile(join(directory, "b.txt"), "utf8"), "keep\n");
  return result;
}
for (const fixture of identicalPairRefusals) {
  nodeTest(`identical pairs stay refused: ${fixture.name}`, async () => {
    await inTemporaryDirectory(async (directory) => {
      const result = await refusedIdenticalPairs(fixture, directory);
      assert.match(result.details.error ?? "", fixture.refusal);
    });
  });
  nodeTest(`a refused identical pair says what else is wrong: ${fixture.name}`, async () => {
    await inTemporaryDirectory(async (directory) => {
      const result = await refusedIdenticalPairs(fixture, directory);
      assert.equal(result.details.error, fixture.expected);
    });
  });
}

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
      "files[0]: The ordered edits cancel each other out in a.txt; no changes were written.",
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
  await assertFailure(
    writeFiles(
      {
        files: Array.from({ length: 65 }, (_, index) => ({
          path: `${index}.txt`,
          content: "x",
          mode: "create" as const,
        })),
      },
      process.cwd(),
    ),
    /1–64 entries/,
  );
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

nodeTest("rewrite creation is explicit and creates parent directories", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "nested", "file.txt");
    await assertFailure(
      writeFiles({ files: [{ path, content: "hello\n", mode: "replace" }] }, directory),
      /mode: "create"/,
    );
    await assert.rejects(readFile(path), /ENOENT/);

    const result = await writeFiles(
      { files: [{ path, content: "hello\n", mode: "create" }] },
      directory,
    );
    assert.equal(await readFile(path, "utf8"), "hello\n");
    assert.equal(singleDetails(result.details).operation, "create");
    assert.match(result.summary, /^Created 1 file.*nested\/file\.txt/);
  });
});

nodeTest("missing rewrite failures identify the file before any write", async () => {
  await inTemporaryDirectory(async (directory) => {
    await assertFailure(
      writeFiles(
        {
          files: [
            { path: "a.txt", content: "A\n", mode: "replace" },
            { path: "b.txt", content: "B\n", mode: "replace" },
          ],
        },
        directory,
      ),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /files\[0\].*mode: "create"/s);
        return true;
      },
    );
    await assert.rejects(readFile(join(directory, "a.txt")), /ENOENT/);
    await assert.rejects(readFile(join(directory, "b.txt")), /ENOENT/);
  });
});

nodeTest("create mode refuses a file that appeared", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "appeared.txt");
    await writeFile(path, "external\n");

    await assertFailure(
      writeFiles({ files: [{ path, content: "agent\n", mode: "create" }] }, directory),
      /File now exists.*No changes were written/s,
    );
    assert.equal(await readFile(path, "utf8"), "external\n");
  });
});

nodeTest("create mode commits valid files while leaving an existing target untouched", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "appeared.txt"), "external\n");

    const result = await writeFiles(
      {
        files: [
          { path: "still-missing.txt", content: "new\n", mode: "create" },
          { path: "appeared.txt", content: "agent\n", mode: "create" },
        ],
      },
      directory,
    );
    assert(result.details.error !== undefined);
    assert.match(result.details.error, /Applied 1\/2 files.*Retry only the failed file/s);
    assert.match(result.details.error, /files\[1\]: File now exists/);
    assert.deepEqual(result.details.modifiedFiles, [
      await realpath(join(directory, "still-missing.txt")),
    ]);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["applied", "failed"],
    );
    assert.equal(await readFile(join(directory, "still-missing.txt"), "utf8"), "new\n");
    assert.equal(await readFile(join(directory, "appeared.txt"), "utf8"), "external\n");
  });
});

nodeTest("create reports a file-valued parent without raw filesystem errors", async () => {
  await inTemporaryDirectory(async (directory) => {
    const parent = join(directory, "parent");
    await writeFile(parent, "not a directory\n");

    await assertFailure(
      writeFiles(
        { files: [{ path: join(parent, "child.txt"), content: "content\n", mode: "create" }] },
        directory,
      ),
      /a parent path is not a directory\. No changes were written/,
    );
    assert.equal(await readFile(parent, "utf8"), "not a directory\n");
  });
});

nodeTest("existing rewrites preserve UTF-8 BOM and CRLF line endings", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "windows.txt");
    await writeFile(
      path,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("one\r\ntwo\r\n")]),
    );

    await writeFiles({ files: [{ path, content: "alpha\nbeta\n", mode: "replace" }] }, directory);

    assert.deepEqual(
      await readFile(path),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("alpha\r\nbeta\r\n")]),
    );
  });
});

nodeTest(
  "exact rewrite controls BOM and line endings per file while default and create behavior stay intact",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const original = "\uFEFFbefore\r\n";
      await writeFile(join(directory, "default.txt"), original);
      await writeFile(join(directory, "exact.txt"), original);
      const created = "\uFEFFcreated\r\nmixed\nend\r";
      await writeFiles(
        {
          files: [
            { path: "default.txt", content: "after\n", mode: "replace" },
            { path: "exact.txt", content: "after\n", mode: "replace", preserveFormatting: false },
            { path: "created.txt", content: created, mode: "create", preserveFormatting: true },
          ],
        },
        directory,
      );
      assert.deepEqual(
        await readFile(join(directory, "default.txt")),
        Buffer.from("\uFEFFafter\r\n"),
      );
      assert.deepEqual(await readFile(join(directory, "exact.txt")), Buffer.from("after\n"));
      assert.deepEqual(await readFile(join(directory, "created.txt")), Buffer.from(created));
      await writeFiles(
        {
          files: [
            { path: "exact.txt", content: created, mode: "replace", preserveFormatting: false },
          ],
        },
        directory,
      );
      assert.deepEqual(await readFile(join(directory, "exact.txt")), Buffer.from(created));
    });
  },
);

async function assertMalformedWriteRequestsReceiveReceipts(directory: string): Promise<void> {
  // Shape-invalid requests still resolve to a receipt instead of rejecting from writeFiles.
  for (const request of [
    {},
    { files: "x" },
    { files: [null] },
    { files: [{ path: "", content: "x", mode: "invalid" }] },
  ]) {
    const result: unknown = await Reflect.apply(writeFiles, undefined, [request, directory]);
    assert(typeof result === "object" && result !== null && "details" in result);
    const receipt = result.details;
    assert(typeof receipt === "object" && receipt !== null && "error" in receipt);
    assert.equal(typeof receipt.error, "string");
    assert.deepEqual("files" in receipt ? receipt.files : undefined, []);
  }
}

nodeTest("write controls and preview reject invalid types without writing", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "file"), "before\n");
    const tool = createEditingTools().find((candidate) => candidate.name === "write_files");
    assert(tool?.prepareArguments);
    const prepareArguments = tool.prepareArguments;
    for (const flag of ["preserveFormatting", "preview"]) {
      for (const value of ["false", 0]) {
        const file = {
          path: "file",
          content: "after\n",
          mode: "replace",
          ...(flag === "preserveFormatting" ? { [flag]: value } : {}),
        };
        assert.throws(
          () =>
            prepareArguments({
              files: [file],
              ...(flag === "preview" ? { [flag]: value } : {}),
            }),
          new RegExp(`${flag} must be a boolean`),
        );
      }
    }
    await Promise.all(
      ["\0", "\ud800"].map((content) =>
        assertFailure(
          writeFiles(
            { files: [{ path: "file", content, mode: "replace", preserveFormatting: false }] },
            directory,
          ),
          /NUL|valid Unicode/,
        ),
      ),
    );
    const invalidMode: unknown = await Reflect.apply(writeFiles, undefined, [
      {
        files: [
          { path: "file", content: "after", mode: "create" },
          { path: "second", content: "after", mode: "invalid" },
        ],
      },
      directory,
    ]);
    assert(typeof invalidMode === "object" && invalidMode !== null && "details" in invalidMode);
    const details = invalidMode.details;
    assert(typeof details === "object" && details !== null && "error" in details);
    assert(typeof details.error === "string");
    assert.match(details.error, /mode must be/);
    // An invalid request still names every resolvable input instead of dropping the evidence.
    const files = "files" in details ? details.files : undefined;
    assert(Array.isArray(files));
    const rows = files.map((file: unknown) => {
      assert(typeof file === "object" && file !== null);
      const path = "path" in file ? file.path : undefined;
      const status = "status" in file ? file.status : undefined;
      const operation = "operation" in file ? file.operation : undefined;
      assert(
        typeof path === "string" && typeof status === "string" && typeof operation === "string",
      );
      return [basename(path), status, operation];
    });
    assert.deepEqual(rows, [
      ["file", "unattempted", "create"],
      ["second", "unattempted", "rewrite"],
    ]);
    await assertMalformedWriteRequestsReceiveReceipts(directory);
    assert.equal(await readFile(join(directory, "file"), "utf8"), "before\n");
    assert.deepEqual(await readdir(directory), ["file"]);
  });
});

nodeTest(
  "preview shares ordered range, normalization, insertion, and create planning without staging",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const original = "before\n  START\n  old\n  END\nafter\n";
      await writeFile(join(directory, "file"), original);
      const request: ReplaceTextRequest = {
        files: [
          {
            path: "file",
            edits: [
              { oldText: "START\nold\n", endText: "END\n", newText: "const v = “draft”;\n" },
              { oldText: 'const v = "draft";', newText: 'const v = "ready";' },
              { oldText: 'const v = "ready";', newText: "\n  done();", insert: "after" },
            ],
          },
        ],
      };
      const createRequest: WriteFilesRequest = {
        files: [
          {
            path: "missing/nested.txt",
            content: "\uFEFFexact\r\nmixed\n",
            mode: "create",
            preserveFormatting: false,
          },
        ],
      };
      let preview: EditingExecution | undefined;
      let createPreview: EditingExecution | undefined;
      await withRacingFileSystem(
        (mock) => {
          const noWrites = async () => {
            throw new Error("preview attempted publication preflight or staging");
          };
          for (const name of [
            "access",
            "mkdir",
            "mkdtemp",
            "link",
            "rename",
            "writeFile",
          ] as const) {
            mock.method(nodeFs.promises, name, noWrites);
          }
        },
        async () => {
          preview = await replaceTextInFiles({ ...request, preview: true }, directory);
          createPreview = await writeFiles({ ...createRequest, preview: true }, directory);
        },
      );
      assert(preview && "files" in preview.details);
      assert.equal(preview.details.preview, true);
      assert.equal(
        preview.details.files.every((file) => file.preview === true && file.editsApplied === 0),
        true,
      );
      assert.deepEqual(
        preview.details.files[0]?.matches.map((match) => match.strategy),
        ["indent-normalized", "indent-normalized", "exact"],
      );
      assert.match(preview.summary, /Would update 1 file.*No files written/);
      assert(createPreview && createPreview.details.error === undefined);
      assert.match(createPreview.summary, /Would create 1 file.*No files written/);
      assert.equal(createPreview.details.files[0]?.preview, true);
      assert.match(preview.summary, /edits\[0\] used indent-normalized matching \(start line 2\)/);
      assert.equal(await readFile(join(directory, "file"), "utf8"), original);
      assert.deepEqual(await readdir(directory), ["file"]);
      const applied = await replaceTextInFiles(request, directory);
      const created = await writeFiles(createRequest, directory);
      assert.equal(created.details.error, undefined);
      assert.deepEqual(
        created.details.files.map((file) => file.diff),
        createPreview.details.files.map((file) => file.diff),
      );
      assert.equal(
        await readFile(join(directory, "missing/nested.txt"), "utf8"),
        "\uFEFFexact\r\nmixed\n",
      );
      assert("files" in applied.details);
      assert.deepEqual(
        applied.details.files.map((file) => file.diff),
        preview.details.files.map((file) => file.diff),
      );
      assert.equal(
        await readFile(join(directory, "file"), "utf8"),
        'before\n  const v = "ready";\n  done();\nafter\n',
      );
    });
  },
);

nodeTest("callers may assemble and revise request objects between editing calls", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "note.txt");
    await writeFile(path, "alpha\nbeta\n");
    const committed = [await realpath(path)];
    const outcome = (details: ReadonlyApplyEditsBatchDetails) => ({
      modifiedFiles: details.modifiedFiles,
      files: details.files.map((file) => [file.path, file.status]),
    });
    const edit: TargetedEdit = { oldText: "alpha", newText: "draft" };
    const replace: ReplaceTextRequest = { files: [], preview: true };
    const replacementFile = { path, edits: [edit] };
    replace.files.push(replacementFile);
    const preview = await replaceTextInFiles(replace, directory);
    assert.equal(preview.details.error, undefined, preview.summary);
    assert.deepEqual(outcome(preview.details), {
      modifiedFiles: [],
      files: [[path, "unattempted"]],
    });
    assert.match(preview.details.files[0]?.diff ?? "", /^\+draft$/m);
    edit.newText = "final";
    replacementFile.edits.push({ oldText: "beta", newText: "gamma" });
    replace.preview = false;
    const applied = await replaceTextInFiles(replace, directory);
    assert.equal(applied.details.error, undefined, applied.summary);
    assert.deepEqual(outcome(applied.details), {
      modifiedFiles: committed,
      files: [[path, "applied"]],
    });
    assert.equal(await readFile(path, "utf8"), "final\ngamma\n");

    const write: WriteFilesRequest = { files: [] };
    const writeFileRequest: WriteFilesRequest["files"][number] = {
      path,
      content: "exact\r\nbytes\r\n",
      mode: "create",
    };
    write.files.push(writeFileRequest);
    const refused = await writeFiles(write, directory);
    assert.match(refused.details.error ?? "", /Create mode refuses to overwrite/);
    assert.deepEqual(outcome(refused.details), {
      modifiedFiles: [],
      files: [[path, "failed"]],
    });
    assert.equal(await readFile(path, "utf8"), "final\ngamma\n");
    writeFileRequest.mode = "replace";
    writeFileRequest.preserveFormatting = false;
    const written = await writeFiles(write, directory);
    assert.equal(written.details.error, undefined, written.summary);
    assert.deepEqual(outcome(written.details), {
      modifiedFiles: committed,
      files: [[path, "applied"]],
    });
    assert.equal(await readFile(path, "utf8"), "exact\r\nbytes\r\n");
  });
});

nodeTest(
  "preview is advisory, allows read-only content, and never supplies a stale commit plan",
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file");
      await writeFile(path, "before\n");
      await chmod(path, 0o444);
      const request = { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] };
      try {
        const preview = await replaceTextInFiles({ ...request, preview: true }, directory);
        assert.equal(preview.details.preview, true);
        assert.equal(await readFile(path, "utf8"), "before\n");
        await t.test(
          "read-only commit refuses a non-root POSIX write",
          { skip: process.getuid?.() === 0 },
          async () => {
            await assertFailure(replaceTextInFiles(request, directory), /readable and writable/);
          },
        );
      } finally {
        await chmod(path, 0o644);
      }
      await writeFile(path, "external\n");
      await assertFailure(replaceTextInFiles(request, directory), /Could not find/);
      assert.equal(await readFile(path, "utf8"), "external\n");
    });
  },
);

nodeTest("targeted edits preserve CRLF and BOM", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "windows.txt");
    await writeFile(
      path,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("one\r\ntwo\r\n")]),
    );

    await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "one\ntwo", newText: "one\nthree" }] }] },
      directory,
    );

    assert.deepEqual(
      await readFile(path),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("one\r\nthree\r\n")]),
    );
  });
});

nodeTest("CRLF anchors preserve supplied newlines and literal deletion boundaries", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "windows.txt");
    async function verifyCrlfReplacement(
      edits: readonly Readonly<TargetedEdit>[],
      expected: string,
    ): Promise<void> {
      const original = "first\r\nsecond\r\n";
      await writeFile(path, original);
      await replaceTextInFiles({ files: [{ path, edits: [...edits] }] }, directory);
      assert.equal(await readFile(path, "utf8"), expected);
    }
    for (const [edits, expected] of [
      [[{ oldText: "\nsecond", newText: "\ninserted\nSECOND" }], "first\r\ninserted\r\nSECOND\r\n"],
      [
        [{ oldText: "\n", newText: "inserted\n", insert: "after", all: true }],
        "first\r\ninserted\r\nsecond\r\ninserted\r\n",
      ],
      [
        [{ oldText: "\nsecond", newText: "\ninserted", insert: "before" }],
        "first\r\ninserted\r\nsecond\r\n",
      ],
      [[{ oldText: "\r\nsecond", newText: "" }], "first\r\n"],
      [[{ oldText: "\r", newText: "", all: true }], "first\nsecond\n"],
      [[{ oldText: "second\r", newText: "second" }], "first\r\nsecond\n"],
      [[{ oldText: "\nsecond", newText: "" }], "first\r\r\n"],
      [[{ oldText: "second\r", newText: "SECOND\n" }], "first\r\nSECOND\r\n"],
      [
        [{ oldText: "second\r", newText: "inserted\n", insert: "after" }],
        "first\r\nsecond\r\ninserted\r\n",
      ],
    ] satisfies Array<[TargetedEdit[], string]>) {
      await verifyCrlfReplacement(edits, expected);
    }
    await writeFile(path, "first\r\nsecond\r\nEND\r\n");
    await replaceTextInFiles(
      {
        files: [{ path, edits: [{ oldText: "\nsecond", endText: "END\r", newText: "\nDONE\n" }] }],
      },
      directory,
    );
    assert.equal(await readFile(path, "utf8"), "first\r\nDONE\r\n");
    await writeFile(path, "a\r\nb\r\nc\r\nd\r\n");
    await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "\nb", endText: "c\r", newText: "X" }] }] },
      directory,
    );
    assert.equal(await readFile(path, "utf8"), "a\rX\nd\r\n");
  });
});

nodeTest("edits to an unterminated last line add lines with that file's line ending", async () => {
  await inTemporaryDirectory(async (directory) => {
    const cases = [
      { path: "exact-crlf.txt", ending: "\r\n", oldText: "second", strategy: "exact" },
      { path: "exact-lf.txt", ending: "\n", oldText: "second", strategy: "exact" },
      { path: "corrected-crlf.txt", ending: "\r\n", oldText: "second ", strategy: "normalized" },
      { path: "corrected-lf.txt", ending: "\n", oldText: "second ", strategy: "normalized" },
      {
        path: "indented-crlf.txt",
        ending: "\r\n",
        oldText: "  second",
        newText: "  second\n  third",
        strategy: "indent-normalized",
      },
    ] as const;
    await Promise.all(
      cases.map((item) => writeFile(join(directory, item.path), `first${item.ending}second`)),
    );
    const result = await replaceTextInFiles(
      {
        files: cases.map((item) => ({
          path: item.path,
          edits: [
            {
              oldText: item.oldText,
              newText: "newText" in item ? item.newText : "second\nthird",
            },
          ],
        })),
      },
      directory,
    );
    assert.equal(result.details.error, undefined, result.summary);
    assert.deepEqual(
      result.details.modifiedFiles,
      await Promise.all(cases.map((item) => realpath(join(directory, item.path)))),
    );
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      cases.map(() => "applied"),
    );
    assert.deepEqual(
      result.details.files.map((file) => file.matches.map((match) => match.strategy)),
      cases.map((item) => [item.strategy]),
    );
    assert.deepEqual(
      await Promise.all(cases.map((item) => readFile(join(directory, item.path), "utf8"))),
      cases.map((item) => `first${item.ending}second${item.ending}third`),
    );
  });
});

nodeTest(
  "replace-all uses local endings and the fallback on an unterminated last line",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "mixed.txt");
      await writeFile(path, "old\r\nold\r\nold\nold");
      const result = await replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: "old", newText: "new\nline", all: true }] }] },
        directory,
      );
      assert.equal(result.details.error, undefined, result.summary);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(path)]);
      assert.equal(result.details.files[0]?.status, "applied");
      assert.equal(result.details.files[0].matches[0]?.replacements, 4);
      assert.equal(
        await readFile(path, "utf8"),
        "new\r\nline\r\nnew\r\nline\r\nnew\nline\nnew\r\nline",
      );
    });
  },
);

nodeTest("targeted edits reject newly leading U+FEFF without changing bytes", async () => {
  await inTemporaryDirectory(async (directory) => {
    const withBom = join(directory, "with-bom.txt");
    const withoutBom = join(directory, "without-bom.txt");
    const originalWithBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("one\n")]);
    await writeFile(withBom, originalWithBom);
    await writeFile(withoutBom, "one\n");

    await assertFailure(
      () =>
        replaceTextInFiles(
          { files: [{ path: withBom, edits: [{ oldText: "one", newText: "\uFEFFtwo" }] }] },
          directory,
        ),
      /would move or add U\+FEFF/,
    );
    await assertFailure(
      () =>
        replaceTextInFiles(
          { files: [{ path: withoutBom, edits: [{ oldText: "one", newText: "\uFEFFtwo" }] }] },
          directory,
        ),
      /would move or add U\+FEFF/,
    );

    assert.deepEqual(await readFile(withBom), originalWithBom);
    assert.equal(await readFile(withoutBom, "utf8"), "one\n");
  });
});

nodeTest("targeted edits match internal U+FEFF anchors exactly", () => {
  assert.equal(
    applyTargetedEdits(
      "p|\uFEFFtoken|s",
      [{ oldText: "\uFEFFtoken", newText: "changed" }],
      "internal-feff.txt",
    ).text,
    "p|changed|s",
  );
  assert.equal(
    applyTargetedEdits(
      "p|\uFEFFtoken|s",
      [{ oldText: "\uFEFFtoken", newText: "X", insert: "before" }],
      "internal-feff.txt",
    ).text,
    "p|X\uFEFFtoken|s",
  );
});

nodeTest("targeted edits reject deletion that would silently remove relocated U+FEFF", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "relocated-feff.txt");
    const original = Buffer.from("x\uFEFFy");
    await writeFile(path, original);

    await assertFailure(
      () =>
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "x", newText: "" }] }] },
          directory,
        ),
      /would move or add U\+FEFF/,
    );
    assert.deepEqual(await readFile(path), original);
  });
});

nodeTest("targeted edits preserve a second leading U+FEFF content character", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "double-bom.txt");
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    await writeFile(path, Buffer.concat([bom, bom, Buffer.from("keep\nold\n")]));

    await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "old", newText: "new" }] }] },
      directory,
    );

    assert.deepEqual(await readFile(path), Buffer.concat([bom, bom, Buffer.from("keep\nnew\n")]));
  });
});

nodeTest("non-regular and dangling-link targets are refused", async () => {
  await inTemporaryDirectory(async (directory) => {
    const childDirectory = join(directory, "child");
    const dangling = join(directory, "dangling.txt");
    await mkdir(childDirectory);
    await symlink("missing.txt", dangling);

    await assertFailure(
      replaceTextInFiles(
        { files: [{ path: childDirectory, edits: [{ oldText: "before", newText: "after" }] }] },
        directory,
      ),
      /not a regular file/,
    );
    await assertFailure(
      replaceTextInFiles(
        { files: [{ path: dangling, edits: [{ oldText: "before", newText: "after" }] }] },
        directory,
      ),
      /dangling symbolic link/,
    );
  });
});

nodeTest("editing through a symbolic link preserves the link", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "target.txt");
    const alias = join(directory, "alias.txt");
    await writeFile(target, "before\n");
    await symlink("target.txt", alias);

    await replaceTextInFiles(
      { files: [{ path: alias, edits: [{ oldText: "before", newText: "after" }] }] },
      directory,
    );

    assert.equal((await lstat(alias)).isSymbolicLink(), true);
    assert.equal(await readFile(target, "utf8"), "after\n");
  });
});

nodeTest("existing file mode is preserved", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "script.sh");
    await writeFile(path, "echo before\n");
    await chmod(path, 0o751);

    await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
      directory,
    );

    assert.equal((await stat(path)).mode & 0o777, 0o751);
  });
});

nodeTest("setuid and setgid files are rejected without metadata loss", async () => {
  await inTemporaryDirectory(async (directory) => {
    await Promise.all(
      [0o4755, 0o2755, 0o6755].map(async (mode) => {
        const path = join(directory, mode.toString(8));
        await writeFile(path, "before\n");
        await chmod(path, mode);

        await assertFailure(
          replaceTextInFiles(
            { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
            directory,
          ),
          /setuid or setgid/,
        );
        assert.equal((await stat(path)).mode & 0o7777, mode);
        assert.equal(await readFile(path, "utf8"), "before\n");
      }),
    );
  });
});

nodeTest(
  "capability-bearing Linux files are rejected unchanged",
  { skip: process.platform !== "linux" },
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const setcap = await firstExistingFile([
        "/usr/sbin/setcap",
        "/sbin/setcap",
        "/usr/bin/setcap",
      ]);
      const getcap = await firstExistingFile([
        "/usr/sbin/getcap",
        "/sbin/getcap",
        "/usr/bin/getcap",
      ]);
      if (setcap === undefined || getcap === undefined) {
        t.skip("setcap/getcap are unavailable");
        return;
      }
      const path = join(directory, "capability.txt");
      await writeFile(path, "before\n");
      try {
        await execFile(setcap, ["cap_net_bind_service=ep", path]);
      } catch {
        t.skip("the test user cannot set file capabilities");
        return;
      }

      await assertFailure(
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /capability-bearing Linux file/,
      );
      assert.equal(await readFile(path, "utf8"), "before\n");
      const { stdout } = await execFile(getcap, ["-n", path]);
      assert.notEqual(stdout.trim(), "");
    });
  },
);

nodeTest(
  "atomic replacement preserves macOS extended attributes and ACLs",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "metadata.txt");
      const attribute = "com.pi-apply-edits.test";
      const acl = `user:${userInfo().username} allow read`;
      await writeFile(path, "before\n");
      await execFile("/usr/bin/xattr", ["-w", attribute, "retained", path]);
      await execFile("/bin/chmod", ["+a", acl, path]);

      const result = await replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
        directory,
      );

      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(result.details.files[0]?.status, "applied");
      assert.deepEqual(result.details.modifiedFiles, [await realpath(path)]);
      assert.equal(await readFile(path, "utf8"), "after\n");
      const { stdout } = await execFile("/usr/bin/xattr", ["-p", attribute, path]);
      const { stdout: listing } = await execFile("/bin/ls", ["-le", path]);
      assert.equal(stdout.trim(), "retained");
      assert.match(listing, new RegExp(`user:${userInfo().username} allow read`));
    });
  },
);

nodeTest(
  "macOS replacement uses native copyfile without requiring or spawning /bin/cp",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "native-copy.txt");
      const attribute = "user.pi-apply-edits.no-cp";
      const aclEntry = `user:${userInfo().username} allow read`;
      await writeFile(path, "before\n");
      await chmod(path, 0o751);
      await execFile("/usr/bin/xattr", ["-w", attribute, "retained", path]);
      await execFile("/bin/chmod", ["+a", aclEntry, path]);
      const spawned: string[] = [];

      await withRacingEditing(
        (mock) => {
          const originalAccess = nodeFs.promises.access;
          const originalExecFile = nodeChildProcess.execFile;
          mock.method(
            nodeFs.promises,
            "access",
            async (...args: Readonly<Parameters<typeof originalAccess>>) => {
              const [target] = args;
              if (target === "/bin/cp") {
                throw Object.assign(new Error("missing"), { code: "ENOENT" });
              }
              return originalAccess(...args);
            },
          );
          mock.method(
            nodeChildProcess,
            "execFile",
            (...args: Readonly<Parameters<typeof originalExecFile>>) => {
              spawned.push(args[0]);
              return originalExecFile(...args);
            },
          );
        },
        async (module) => {
          const result = await module.replaceTextInFiles(
            { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
            directory,
          );
          assert.equal(result.details.error, undefined, result.summary);
          assert.deepEqual(
            result.details.files.map(({ status }) => status),
            ["applied"],
          );
        },
      );

      assert.deepEqual(spawned, []);
      assert.equal(await readFile(path, "utf8"), "after\n");
      assert.equal((await stat(path)).mode & 0o777, 0o751);
      assert.equal(
        (await execFile("/usr/bin/xattr", ["-p", attribute, path])).stdout.trim(),
        "retained",
      );
      const { stdout: listing } = await execFile("/bin/ls", ["-le", path]);
      assert.match(listing, new RegExp(`user:${userInfo().username} allow read`));
    });
  },
);

nodeTest(
  "macOS creates inherit the final parent's ACL at the native depth",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const acl = async (path: string) =>
        (await execFile("/bin/ls", ["-ldben", path])).stdout.split("\n").slice(1).join("\n");
      await Promise.all(
        [
          "user:_www allow read,file_inherit",
          "user:_www allow read,file_inherit,limit_inherit",
          "group:staff deny writeattr,file_inherit,directory_inherit,limit_inherit,only_inherit",
          "group:staff deny writeattr,file_inherit,directory_inherit,only_inherit",
        ].map(async (entry, index) => {
          const parent = join(directory, String(index));
          await mkdir(parent);
          await execFile("/bin/chmod", ["+a", entry, parent]);
          await writeFile(join(parent, "native.txt"), "native\n");
          await mkdir(join(parent, "native", "child"), { recursive: true });
          await writeFile(join(parent, "native", "child", "file.txt"), "native\n");
          const result = await writeFiles(
            {
              files: [
                { path: join(parent, "tool.txt"), content: "tool\n", mode: "create" },
                {
                  path: join(parent, "tool", "child", "file.txt"),
                  content: "tool\n",
                  mode: "create",
                },
              ],
            },
            directory,
          );
          const canonicalParent = await realpath(parent);
          assert.equal(result.details.error, undefined, result.summary);
          assert.deepEqual(
            result.details.files.map(({ status }) => status),
            ["applied", "applied"],
          );
          assert.deepEqual(result.details.modifiedFiles, [
            join(canonicalParent, "tool.txt"),
            join(canonicalParent, "tool", "child", "file.txt"),
          ]);
          assert.equal(await readFile(join(parent, "tool.txt"), "utf8"), "tool\n");
          assert.equal(await readFile(join(parent, "tool", "child", "file.txt"), "utf8"), "tool\n");
          await Promise.all(
            [".txt", "", "/child", "/child/file.txt"].map(async (suffix) => {
              const native = join(parent, `native${suffix}`);
              const actual = join(parent, `tool${suffix}`);
              assert.equal(await acl(actual), await acl(native), `${entry}: ${suffix}`);
              assert.equal((await stat(actual)).mode, (await stat(native)).mode);
            }),
          );
        }),
      );
    });
  },
);

nodeTest(
  "macOS replacements preserve source ACLs instead of inheriting current parent rules",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const acl = async (path: string) =>
        (await execFile("/bin/ls", ["-ldben", path])).stdout.split("\n").slice(1).join("\n");
      const plain = join(directory, "plain.txt");
      const inherited = join(directory, "inherited.txt");
      await writeFile(plain, "before\n");
      await execFile("/bin/chmod", [
        "+a",
        "user:_www deny read,file_inherit,directory_inherit,only_inherit",
        directory,
      ]);
      await writeFile(inherited, "before\n");
      const inheritedAcl = await acl(inherited);
      assert.match(inheritedAcl, /inherited deny read/);
      // Staging copies inherit this different current rule; one call must still restore each
      // source ACL exactly, including clearing it for the plain file after an inherited one.
      await execFile("/bin/chmod", ["-N", directory]);
      await execFile("/bin/chmod", [
        "+a",
        "user:_www deny write,file_inherit,directory_inherit,only_inherit",
        directory,
      ]);
      const result = await writeFiles(
        {
          files: [
            { path: inherited, content: "after\n", mode: "replace" },
            { path: plain, content: "after\n", mode: "replace" },
          ],
        },
        directory,
      );
      assert.equal(result.details.error, undefined, result.summary);
      assert.deepEqual(
        result.details.files.map(({ status }) => status),
        ["applied", "applied"],
      );
      assert.deepEqual(result.details.modifiedFiles, [
        await realpath(inherited),
        await realpath(plain),
      ]);
      assert.equal(await readFile(inherited, "utf8"), "after\n");
      assert.equal(await readFile(plain, "utf8"), "after\n");
      assert.equal(await acl(inherited), inheritedAcl);
      assert.equal(await acl(plain), "");
    });
  },
);

nodeTest(
  "macOS creates refuse inherited ACLs that prevent content verification",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await execFile("/bin/chmod", [
        "+a",
        `user:${userInfo().username} deny read,file_inherit,limit_inherit,only_inherit`,
        directory,
      ]);
      await writeFile(join(directory, "native.txt"), "private");
      await assert.rejects(readFile(join(directory, "native.txt")), { code: "EACCES" });
      await assertFailure(
        writeFiles(
          { files: [{ path: "tool.txt", content: "private", mode: "create" }] },
          directory,
        ),
        /EACCES/,
      );
      assert.deepEqual(await readdir(directory), ["native.txt"]);
    });
  },
);

nodeTest(
  "macOS cancellation after private create preparation leaves no targets or private files",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLstat = nodeFs.promises.lstat;
      const controller = new AbortController();
      let armed = true;
      await execFile("/bin/chmod", ["+a", "user:_www allow read,file_inherit", directory]);

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const stats = await originalLstat(...args);
              const name = basename(filePath(args[0]));
              // Abort on the next event-loop turn after the first private directory is checked.
              if (armed && name.startsWith(".pi-apply-edits-") && name.endsWith(".tmpdir")) {
                armed = false;
                setImmediate(() => {
                  controller.abort();
                });
              }
              return stats;
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            {
              files: [
                { path: "first.txt", content: "first\n", mode: "create" },
                { path: "second.txt", content: "second\n", mode: "create" },
              ],
            },
            directory,
            controller.signal,
          );
          assert.match(
            result.details.error ?? "",
            /files\[0\] \(first\.txt\).*Operation aborted before file content was committed/s,
          );
          assert.deepEqual(
            result.details.files.map(({ status }) => status),
            ["failed", "unattempted"],
          );
          assert.deepEqual(result.details.modifiedFiles, []);
        },
      );
      assert.equal(armed, false);
      assert.deepEqual(await readdir(directory), []);
    });
  },
);

nodeTest(
  "macOS cancellation waits for native ACL completion before private cleanup",
  { skip: process.platform !== "darwin" },
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const originalRmdir = nodeFs.promises.rmdir;
      const originalUnlink = nodeFs.promises.unlink;
      const controller = new AbortController();
      const events: string[] = [];
      const recordCleanup = (operation: string, path: unknown): void => {
        if (filePath(path).includes(".pi-apply-edits-")) {
          events.push(`cleanup ${operation}`);
        }
      };
      await execFile("/bin/chmod", ["+a", "user:_www allow read,file_inherit", directory]);

      await withRacingEditing(
        (mock) => {
          let transferId: number | undefined;
          const hook = createHook({
            init(id, type) {
              if (type === "pi-apply-edits:macos-fs" && transferId === undefined) {
                transferId = id;
                // Abort after dispatch, before native completion can reach JS.
                queueMicrotask(() => {
                  events.push("abort");
                  controller.abort();
                });
              }
            },
            before(id) {
              if (id === transferId) {
                events.push("native completion");
              }
            },
          }).enable();
          t.after(() => {
            hook.disable();
          });
          mock.method(
            nodeFs.promises,
            "rmdir",
            async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
              recordCleanup("rmdir", args[0]);
              await originalRmdir(...args);
            },
          );
          mock.method(
            nodeFs.promises,
            "unlink",
            async (...args: Readonly<Parameters<typeof originalUnlink>>) => {
              recordCleanup("unlink", args[0]);
              await originalUnlink(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            {
              files: [
                { path: "first.txt", content: "first\n", mode: "create" },
                { path: "second.txt", content: "second\n", mode: "create" },
              ],
            },
            directory,
            controller.signal,
          );
          assert.match(
            result.details.error ?? "",
            /files\[0\] \(first\.txt\).*Operation aborted before file content was committed/s,
          );
          assert.deepEqual(
            result.details.files.map(({ status }) => status),
            ["failed", "unattempted"],
          );
          assert.deepEqual(result.details.modifiedFiles, []);
        },
      );
      assert.deepEqual(events.slice(0, 2), ["abort", "native completion"], events.join(", "));
      assert.ok(events.length > 2, events.join(", "));
      assert.ok(
        events.slice(2).every((event) => event.startsWith("cleanup ")),
        events.join(", "),
      );
      assert.deepEqual(await readdir(directory), []);
    });
  },
);

type PrivateCopyFlow = "replacement" | "content-move" | "nested-staging" | "nested-publication";
type PrivateCopyScenario = "cancel-during-copy" | "cancel-after-copy";
// Each flow's native copy target: the private replacement, the direct move candidate, the staged
// nested move, and Android's publication copy beside private staging.
const privateCopyTargets: Readonly<Record<PrivateCopyFlow, string>> = {
  replacement: "/replacement",
  "content-move": "/move",
  "nested-staging": "/publish/moved.txt",
  "nested-publication": "/move",
};
// No scenario publishes the moved file. Nested staging fails before publication creates the new
// parent directory.
const unpublishedPaths: Readonly<Record<PrivateCopyFlow, readonly string[]>> = {
  replacement: [],
  "content-move": ["moved.txt"],
  "nested-staging": ["missing"],
  "nested-publication": ["missing/moved.txt"],
};
// Events each cancellation records before cleanup may start.
const privateCopyEventPrefixes: Readonly<Record<PrivateCopyScenario, readonly string[]>> = {
  "cancel-during-copy": ["abort", "close"],
  "cancel-after-copy": ["close"],
};

async function verifyPrivateCopy(
  flow: PrivateCopyFlow,
  scenario: PrivateCopyScenario,
): Promise<void> {
  await inTemporaryDirectory(async (directory) => {
    const originalExecFile = nodeChildProcess.execFile;
    const originalUnlink = nodeFs.promises.unlink;
    const originalRmdir = nodeFs.promises.rmdir;
    const originalRm = nodeFs.promises.rm;
    const controller = new AbortController();
    const destination = flow === "content-move" ? "moved.txt" : "missing/moved.txt";
    const prefix = privateCopyEventPrefixes[scenario];
    const events: string[] = [];
    let copyTarget = "";
    const recordCleanup = (operation: string, path: unknown): void => {
      if (events.length > 0 && filePath(path).includes(".pi-apply-edits-")) {
        events.push(`cleanup ${operation}`);
      }
    };
    await writeFile(join(directory, "f.txt"), "old\n");

    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeChildProcess,
          "execFile",
          (
            file: string,
            args: readonly string[],
            options: Readonly<{ encoding: "utf8"; signal?: AbortSignal }>,
            callback: (...result: readonly unknown[]) => void,
          ) => {
            const target = args.at(-1) ?? "";
            if (
              copyTarget.length > 0 ||
              basename(file) !== "cp" ||
              !target.endsWith(privateCopyTargets[flow])
            ) {
              return originalExecFile(file, args, options, callback);
            }
            copyTarget = target;
            if (scenario === "cancel-during-copy") {
              // The real copy ignores the abort's SIGTERM and finishes, so cleanup that does not
              // wait for the copy process to exit overlaps a live copy. Abort once the handler is set.
              const child = originalExecFile(
                "sh",
                ["-c", 'trap "" TERM; printf ready; sleep 0.05; exec "$0" "$@"', file, ...args],
                options,
                callback,
              );
              child.stdout?.once("data", () => {
                events.push("abort");
                controller.abort();
              });
              child.once("close", () => {
                events.push("close");
              });
              return child;
            }
            const child = originalExecFile(file, args, options, callback);
            child.once("close", () => {
              events.push("close");
              controller.abort();
            });
            return child;
          },
        );
        mock.method(
          nodeFs.promises,
          "unlink",
          async (...args: Readonly<Parameters<typeof originalUnlink>>) => {
            recordCleanup("unlink", args[0]);
            await originalUnlink(...args);
          },
        );
        mock.method(
          nodeFs.promises,
          "rmdir",
          async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
            recordCleanup("rmdir", args[0]);
            await originalRmdir(...args);
          },
        );
        // Nested staging discards its quarantined tree recursively.
        mock.method(
          nodeFs.promises,
          "rm",
          async (...args: Readonly<Parameters<typeof originalRm>>) => {
            recordCleanup("rm", args[0]);
            await originalRm(...args);
          },
        );
      },
      async (module) => {
        const result =
          flow === "replacement"
            ? await module.replaceTextInFiles(
                { files: [{ path: "f.txt", edits: [{ oldText: "old", newText: "new" }] }] },
                directory,
                controller.signal,
              )
            : await module.applyPatchToFiles(
                `*** Begin Patch\n*** Update File: f.txt\n*** Move to: ${destination}\n@@\n-old\n+new\n*** End Patch\n`,
                directory,
                false,
                controller.signal,
              );
        const error = result.details.error ?? "";
        assert.match(error, /aborted/);
        assert.equal(/\nUncertain paths: (.*)\n/u.exec(error)?.[1] ?? "none", "none");
        // Receipt outcome: no verified paths, the request failed, nothing unattempted.
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map(({ path, moveTo, status }) => ({ path, moveTo, status })),
          [
            {
              path: join(directory, "f.txt"),
              moveTo: flow === "replacement" ? undefined : join(directory, destination),
              status: "failed",
            },
          ],
        );
      },
    );

    assert.notEqual(copyTarget, "", "the native copy was not observed");
    assert.equal(await readFile(join(directory, "f.txt"), "utf8"), "old\n");
    assert.deepEqual(events.slice(0, prefix.length), prefix, events.join());
    assert.ok(
      events.slice(prefix.length).every((event) => event.startsWith("cleanup ")),
      events.join(),
    );
    // Cancellation cleanup must run, and only after the copy process closed.
    assert.ok(events.length > prefix.length, events.join());
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
      [],
    );
    await assert.rejects(lstat(copyTarget), { code: "ENOENT" });
    await Promise.all(
      unpublishedPaths[flow].map(async (path) => {
        await assert.rejects(lstat(join(directory, path)), { code: "ENOENT" });
      }),
    );
  });
}

nodeTest(
  "native copy cleanup removes cancelled private copies after the copy process exits",
  { skip: !new Set(["linux", "android"]).has(process.platform) },
  async (t) => {
    for (const [flow, scenario] of [
      ["replacement", "cancel-during-copy"],
      ["replacement", "cancel-after-copy"],
      ["content-move", "cancel-during-copy"],
      ["content-move", "cancel-after-copy"],
      ["nested-staging", "cancel-during-copy"],
      ["nested-staging", "cancel-after-copy"],
    ] as const) {
      await t.test(`${flow}: ${scenario}`, async () => {
        await verifyPrivateCopy(flow, scenario);
      });
    }
  },
);

nodeTest(
  "macOS native copyFile cancellation waits for native completion before private cleanup",
  { skip: process.platform !== "darwin" },
  async (t) => {
    for (const flow of ["replacement", "content-move", "nested-staging"] as const) {
      await t.test(flow, async () => {
        await inTemporaryDirectory(async (directory) => {
          const originalUnlink = nodeFs.promises.unlink;
          const originalRmdir = nodeFs.promises.rmdir;
          const originalRm = nodeFs.promises.rm;
          const controller = new AbortController();
          const destination = flow === "content-move" ? "moved.txt" : "missing/moved.txt";
          const events: string[] = [];
          const recordCleanup = (operation: string, path: unknown): void => {
            if (events.length > 0 && filePath(path).includes(".pi-apply-edits-")) {
              events.push(`cleanup ${operation}`);
            }
          };
          await writeFile(join(directory, "f.txt"), "old\n");

          let nativeCopyId: number | undefined;
          const hook = createHook({
            init(id, type) {
              if (type === "pi-apply-edits:macos-fs" && nativeCopyId === undefined) {
                nativeCopyId = id;
                queueMicrotask(() => {
                  events.push("abort");
                  controller.abort();
                });
              }
            },
            before(id) {
              if (id === nativeCopyId) {
                events.push("native completion");
              }
            },
          }).enable();
          try {
            await withRacingEditing(
              (mock) => {
                mock.method(
                  nodeFs.promises,
                  "unlink",
                  async (...args: Readonly<Parameters<typeof originalUnlink>>) => {
                    recordCleanup("unlink", args[0]);
                    await originalUnlink(...args);
                  },
                );
                mock.method(
                  nodeFs.promises,
                  "rmdir",
                  async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
                    recordCleanup("rmdir", args[0]);
                    await originalRmdir(...args);
                  },
                );
                mock.method(
                  nodeFs.promises,
                  "rm",
                  async (...args: Readonly<Parameters<typeof originalRm>>) => {
                    recordCleanup("rm", args[0]);
                    await originalRm(...args);
                  },
                );
              },
              async (module) => {
                const result =
                  flow === "replacement"
                    ? await module.replaceTextInFiles(
                        { files: [{ path: "f.txt", edits: [{ oldText: "old", newText: "new" }] }] },
                        directory,
                        controller.signal,
                      )
                    : await module.applyPatchToFiles(
                        `*** Begin Patch\n*** Update File: f.txt\n*** Move to: ${destination}\n@@\n-old\n+new\n*** End Patch\n`,
                        directory,
                        false,
                        controller.signal,
                      );
                assert.match(result.details.error ?? "", /aborted/);
                assert.deepEqual(result.details.modifiedFiles, []);
                assert.deepEqual(
                  result.details.files.map(({ status }) => status),
                  ["failed"],
                );
              },
            );
          } finally {
            hook.disable();
          }

          assert.deepEqual(events.slice(0, 2), ["abort", "native completion"], events.join(", "));
          assert.ok(events.length > 2, events.join(", "));
          assert.ok(
            events.slice(2).every((event) => event.startsWith("cleanup ")),
            events.join(", "),
          );
          assert.equal(await readFile(join(directory, "f.txt"), "utf8"), "old\n");
          assert.deepEqual(
            (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
            [],
          );
        });
      });
    }
  },
);

nodeTest(
  "Android nested move publication removes cancelled private copies after the copy process exits",
  { skip: process.platform !== "android" },
  async (t) => {
    for (const scenario of ["cancel-during-copy", "cancel-after-copy"] as const) {
      await t.test(scenario, async () => {
        await verifyPrivateCopy("nested-publication", scenario);
      });
    }
  },
);

nodeTest(
  "Linux native copy preserves ACLs/xattrs and rejects xattr failures before publishing",
  { skip: process.platform !== "linux" },
  async (t) => {
    const setfattr = await firstExistingFile(["/usr/bin/setfattr", "/bin/setfattr"]);
    const getfattr = await firstExistingFile(["/usr/bin/getfattr", "/bin/getfattr"]);
    const setfacl = await firstExistingFile(["/usr/bin/setfacl", "/bin/setfacl"]);
    const getfacl = await firstExistingFile(["/usr/bin/getfacl", "/bin/getfacl"]);
    if (
      setfattr === undefined ||
      getfattr === undefined ||
      setfacl === undefined ||
      getfacl === undefined ||
      spawnSync("cc", ["--version"]).status !== 0
    ) {
      t.skip("native metadata test requires attr, acl, and a C compiler");
      return;
    }
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file");
      const attribute = "user.pi-apply-edits-test";
      await writeFile(path, "before\n");
      await execFile(setfattr, ["-n", attribute, "-v", "retained", path]);
      await execFile(setfacl, ["-m", "u:65534:r--", path]);
      const before = await stat(path);
      const acl = (await execFile(getfacl, ["--omit-header", path])).stdout;
      await writeFiles({ files: [{ path, content: "after\n", mode: "replace" }] }, directory);
      const after = await stat(path);
      assert.deepEqual([after.uid, after.gid, after.mode], [before.uid, before.gid, before.mode]);
      assert.equal((await execFile(getfacl, ["--omit-header", path])).stdout, acl);
      assert.equal(
        (await execFile(getfattr, ["--only-values", "-n", attribute, path])).stdout,
        "retained",
      );

      const library = join(directory, "reject-xattr.so");
      await execFile("cc", [
        "-shared",
        "-fPIC",
        "-o",
        library,
        fileURLToPath(new URL("./fixtures/reject-xattr.c", import.meta.url)),
        "-ldl",
      ]);
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
      import { writeFiles } from ${JSON.stringify(new URL("../src/apply-edits.ts", import.meta.url).href)};
      try {
        const result = await writeFiles({ files: [{ path: ${JSON.stringify(path)}, content: "MUST NOT PUBLISH\\n", mode: "replace" }] }, ${JSON.stringify(directory)});
        if (result.details.error) throw new Error(result.details.error);
        process.exitCode = 1;
      } catch (error) { console.log(error.message); }
    `,
        ],
        { encoding: "utf8", timeout: 10_000, env: { ...process.env, LD_PRELOAD: library } },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /metadata-preserving replacement.*Operation not supported/s);
      assert.equal(await readFile(path, "utf8"), "after\n");
      // The rejected copy leaves no private files behind.
      assert.deepEqual(
        (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
      assert.equal((await execFile(getfacl, ["--omit-header", path])).stdout, acl);
      assert.equal(
        (await execFile(getfattr, ["--only-values", "-n", attribute, path])).stdout,
        "retained",
      );
    });
  },
);

for (const withoutPrefix of [false, true]) {
  nodeTest(
    `Android atomic replacement finds Termux tools ${withoutPrefix ? "without" : "with"} PREFIX`,
    { skip: process.platform !== "android" },
    async () => {
      await inTemporaryDirectory(async (directory) => {
        const paths = ["replace.txt", "write.txt", "patch.txt"].map((name) =>
          join(directory, name),
        );
        await Promise.all(
          paths.map(async (path) => {
            await writeFile(path, "before\n");
            await chmod(path, 0o640);
          }),
        );
        const metadata = async (path: string) => ({
          stats: await stat(path),
          acl: (await execFile("getfacl", ["--absolute-names", "--omit-header", "--", path]))
            .stdout,
          xattrs: (
            await execFile("getfattr", [
              "--absolute-names",
              "--dump",
              "--encoding=hex",
              "-m",
              ".",
              "--",
              path,
            ])
          ).stdout,
        });
        const before = await Promise.all(paths.map(metadata));
        const env = { ...process.env };
        if (withoutPrefix) {
          delete env.PREFIX;
        }
        const child = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `
              import assert from "node:assert/strict";
              import { join } from "node:path";
              import { replaceTextInFiles, writeFiles, applyPatchToFiles } from ${JSON.stringify(new URL("../src/apply-edits.ts", import.meta.url).href)};
              const directory = process.argv[1];
              const paths = ["replace.txt", "write.txt", "patch.txt"].map((name) => join(directory, name));
              const results = [
                await replaceTextInFiles({ files: [{ path: paths[0], edits: [{ oldText: "before", newText: "after" }] }] }, directory),
                await writeFiles({ files: [{ path: paths[1], content: "after\\n", mode: "replace" }] }, directory),
                await applyPatchToFiles("*** Begin Patch\\n*** Update File: " + paths[2] + "\\n@@\\n-before\\n+after\\n*** End Patch", directory),
              ];
              assert.deepEqual(results.map(({ details }) => details.error), [undefined, undefined, undefined]);
              for (const [index, result] of results.entries()) {
                const path = paths[index];
                assert.deepEqual(result.details.modifiedFiles, [path]);
                assert.deepEqual(result.details.files.map(({ path, status }) => ({ path, status })), [{ path, status: "applied" }]);
              }
            `,
            directory,
          ],
          { encoding: "utf8", env },
        );
        assert.equal(child.error, undefined);
        assert.equal(child.status, 0, child.stderr);
        await Promise.all(
          paths.map(async (path, index) => {
            assert.equal(await readFile(path, "utf8"), "after\n");
            const after = await metadata(path);
            const original = before[index];
            assert(original !== undefined);
            assert.deepEqual(
              [after.stats.uid, after.stats.gid, after.stats.mode],
              [original.stats.uid, original.stats.gid, original.stats.mode],
            );
            assert.equal(after.acl, original.acl);
            assert.equal(after.xattrs, original.xattrs);
          }),
        );
      });
    },
  );
}

nodeTest(
  "Android reports a missing tool without requiring one particular path",
  { skip: process.platform !== "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      await writeFile(path, "before\n");
      const prefix = process.env.PREFIX;
      delete process.env.PREFIX;
      try {
        await withRacingEditing(
          (mock) => {
            const access = nodeFs.promises.access;
            mock.method(
              nodeFs.promises,
              "access",
              async (...args: Readonly<Parameters<typeof access>>) => {
                if (basename(filePath(args[0])) === "getfattr") {
                  throw Object.assign(new Error("getfattr unavailable"), { code: "ENOENT" });
                }
                return access(...args);
              },
            );
          },
          async (module) => {
            const result = await module.replaceTextInFiles(
              { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
              directory,
            );
            assert.match(result.details.error ?? "", /requires executable getfattr\./);
            assert.deepEqual(result.details.modifiedFiles, []);
            assert.deepEqual(
              result.details.files.map((file) => ({ path: file.path, status: file.status })),
              [{ path, status: "failed" }],
            );
            assert.equal(await readFile(path, "utf8"), "before\n");
          },
        );
      } finally {
        if (prefix !== undefined) {
          process.env.PREFIX = prefix;
        }
      }
    });
  },
);

nodeTest(
  "Android refuses extended metadata that Termux cp cannot preserve",
  { skip: process.platform !== "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "metadata.txt");
      await writeFile(path, "before\n");
      await execFile("setfattr", ["-n", "user.pi-apply-edits-test", "-v", "retained", path]);

      await assertFailure(
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /cannot preserve extended attribute user\.pi-apply-edits-test/,
      );
      assert.equal(await readFile(path, "utf8"), "before\n");

      await execFile("setfattr", ["-x", "user.pi-apply-edits-test", path]);
      await execFile("setfacl", ["-m", `u:${userInfo().username}:rw`, path]);
      await assertFailure(
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /cannot preserve (?:its extended ACL|extended attribute system\.posix_acl_access)/,
      );
      assert.equal(await readFile(path, "utf8"), "before\n");
    });
  },
);

nodeTest(
  "read-only files are refused even when their directory permits replacement",
  {
    skip: typeof process.getuid === "function" && process.getuid() === 0,
  },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "protected.txt");
      await writeFile(path, "before\n");
      await chmod(path, 0o444);

      await assertFailure(
        replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /must be readable and writable/,
      );
      assert.equal(await readFile(path, "utf8"), "before\n");
    });
  },
);

nodeTest(
  "hard-linked files are refused without changing either name",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const first = join(directory, "first.txt");
      const second = join(directory, "second.txt");
      await writeFile(first, "before\n");
      await link(first, second);

      await assertFailure(
        replaceTextInFiles(
          { files: [{ path: first, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        ),
        /hard-linked file/,
      );
      assert.equal(await readFile(first, "utf8"), "before\n");
      assert.equal(await readFile(second, "utf8"), "before\n");
    });
  },
);

nodeTest("non-UTF-8 and NUL-containing files are refused unchanged", async () => {
  await inTemporaryDirectory(async (directory) => {
    const invalid = join(directory, "invalid.txt");
    const nul = join(directory, "nul.txt");
    await writeFile(invalid, Buffer.from([0xff, 0xfe, 0xfd]));
    await writeFile(nul, Buffer.from("a\0b"));

    await assertFailure(
      replaceTextInFiles(
        { files: [{ path: invalid, edits: [{ oldText: "a", newText: "b" }] }] },
        directory,
      ),
      /non-UTF-8/,
    );
    await assertFailure(
      replaceTextInFiles(
        { files: [{ path: nul, edits: [{ oldText: "a", newText: "b" }] }] },
        directory,
      ),
      /NUL bytes/,
    );
    assert.deepEqual(await readFile(invalid), Buffer.from([0xff, 0xfe, 0xfd]));
    assert.deepEqual(await readFile(nul), Buffer.from("a\0b"));
  });
});

nodeTest("concurrent calls on one path serialize through Pi's mutation queue", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    await writeFile(path, "one\n");

    await Promise.all([
      replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: "one", newText: "two" }] }] },
        directory,
      ),
      replaceTextInFiles(
        { files: [{ path, edits: [{ oldText: "two", newText: "three" }] }] },
        directory,
      ),
    ]);

    assert.equal(await readFile(path, "utf8"), "three\n");
  });
});

nodeTest(
  "focused single and batch mutations register in invocation order despite delayed key discovery",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      const sibling = join(directory, "sibling.txt");
      async function verifyInvocationOrder(
        firstBatch: boolean,
        secondBatch: boolean,
      ): Promise<void> {
        await writeFile(path, "one\n");
        await writeFile(sibling, "one\n");
        const canonical = await realpath(path);
        const discovered: PromiseWithResolvers<void> = Promise.withResolvers();
        const release: PromiseWithResolvers<void> = Promise.withResolvers();
        let held = false;
        await withRacingFileSystem(
          (mock) => {
            const originalRealpath = nodeFs.promises.realpath;
            mock.method(
              nodeFs.promises,
              "realpath",
              async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
                if (filePath(args[0]) === path || filePath(args[0]) === canonical) {
                  if (!held) {
                    held = true;
                    discovered.resolve();
                    await release.promise;
                  }
                  return canonical;
                }
                return originalRealpath(...args);
              },
            );
          },
          async () => {
            const first = { path, edits: [{ oldText: "one", newText: "two" }] };
            const second = { path, edits: [{ oldText: "two", newText: "three" }] };
            const firstCall = replaceTextInFiles(
              { files: firstBatch ? [first, { ...first, path: sibling }] : [first] },
              directory,
            );
            await discovered.promise;
            const secondCall = replaceTextInFiles(
              {
                files: secondBatch
                  ? [
                      second,
                      {
                        path: sibling,
                        edits: [{ oldText: firstBatch ? "two" : "one", newText: "three" }],
                      },
                    ]
                  : [second],
              },
              directory,
            );
            // Drain the second call's ready key lookups while the first lookup remains held.
            const finished = Promise.allSettled([firstCall, secondCall]);
            await immediate();
            release.resolve();
            const results = await withTimeout(finished, "ordered single/batch calls");
            for (const result of results) {
              assert.ok(result.status === "fulfilled");
              assert.equal(result.value.details.error, undefined);
            }
            assert.equal(await readFile(path, "utf8"), "three\n");
            assert.equal(await readFile(sibling, "utf8"), secondBatch ? "three\n" : "two\n");
          },
        );
      }
      for (const [firstBatch, secondBatch] of [
        [false, true],
        [true, false],
        [true, true],
      ] as const) {
        await verifyInvocationOrder(firstBatch, secondBatch);
      }
    });
  },
);

nodeTest("a blocked batch reserves its later keys without blocking unrelated files", async () => {
  await inTemporaryDirectory(async (directory) => {
    const a = join(directory, "a.txt");
    const b = join(directory, "b.txt");
    const c = join(directory, "c.txt");
    await Promise.all([a, b, c].map((path) => writeFile(path, "one\n")));
    const acquired: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const blocker = withFileMutationQueue(a, async () => {
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;
    const batch = replaceTextInFiles(
      {
        files: [a, b].map((path) => ({
          path,
          edits: [{ oldText: "one", newText: "two" }],
        })),
      },
      directory,
    );
    const later = replaceTextInFiles(
      { files: [{ path: b, edits: [{ oldText: "two", newText: "three" }] }] },
      directory,
    );
    const finished = Promise.allSettled([batch, later]);
    try {
      await withTimeout(
        writeFiles({ files: [{ path: c, content: "unrelated\n", mode: "replace" }] }, directory),
        "unrelated file stays parallel",
      );
      assert.equal(await readFile(c, "utf8"), "unrelated\n");
      assert.equal(await readFile(b, "utf8"), "one\n");
    } finally {
      release.resolve();
      await blocker;
    }
    const results = await withTimeout(finished, "batch and later-key edit");
    for (const result of results) {
      assert.ok(result.status === "fulfilled");
      assert.equal(result.value.details.error, undefined);
    }
    assert.equal(await readFile(a, "utf8"), "two\n");
    assert.equal(await readFile(b, "utf8"), "three\n");
  });
});

nodeTest(
  "a reversed batch shares both of Pi's single-file queues in sorted order",
  { timeout: 5000 },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const a = join(directory, "a.txt");
      const b = join(directory, "b.txt");
      await Promise.all([writeFile(a, "one"), writeFile(b, "one")]);
      const { batch, later } = await withFileMutationQueue(b, async () => {
        const editing = replaceTextInFiles(
          {
            files: [
              { path: b, edits: [{ oldText: "native", newText: "two" }] },
              { path: a, edits: [{ oldText: "one", newText: "two" }] },
            ],
          },
          directory,
        );
        // This independent preview completes after the batch requests its first queue.
        const preview = await writeFiles(
          { files: [{ path: "other", mode: "create", content: "other" }], preview: true },
          directory,
        );
        assert.equal(preview.details.error, undefined, preview.summary);
        const observation = withFileMutationQueue(a, () => readFile(a, "utf8"));
        await writeFile(b, "native");
        return { batch: editing, later: observation };
      });
      const result = await batch;
      assert.equal(result.details.error, undefined, result.summary);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "applied"],
      );
      assert.equal(await later, "two");
      assert.equal(await readFile(b, "utf8"), "two");
    });
  },
);

nodeTest("real and symbolic paths share Pi's mutation queue", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "target.txt");
    const alias = join(directory, "alias.txt");
    await writeFile(target, "one\n");
    await symlink("target.txt", alias);

    await Promise.all([
      replaceTextInFiles(
        { files: [{ path: alias, edits: [{ oldText: "one", newText: "two" }] }] },
        directory,
      ),
      replaceTextInFiles(
        { files: [{ path: target, edits: [{ oldText: "two", newText: "three" }] }] },
        directory,
      ),
    ]);

    assert.equal(await readFile(target, "utf8"), "three\n");
    assert.equal((await lstat(alias)).isSymbolicLink(), true);
  });
});

nodeTest("replacement rejects a canonical parent alias swapped before rename", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalParent = join(directory, "original");
    const otherParent = join(directory, "other");
    const alias = join(directory, "alias");
    await mkdir(originalParent);
    await mkdir(otherParent);
    await writeFile(join(originalParent, "file.txt"), "before\n");
    await writeFile(join(otherParent, "file.txt"), "outside\n");
    await symlink(originalParent, alias);
    const snapshot = await captureSnapshot(join(alias, "file.txt"));
    assert.ok(snapshot);

    await assert.rejects(
      publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
        beforeRename: async ({ temporary }) => {
          assert.equal((await lstat(dirname(temporary))).mode & 0o777, 0o700);
          await unlink(alias);
          await symlink(otherParent, alias);
        },
      }),
      /File path changed before commit/,
    );

    assert.equal(await readFile(join(originalParent, "file.txt"), "utf8"), "before\n");
    assert.equal(await readFile(join(otherParent, "file.txt"), "utf8"), "outside\n");
  });
});

nodeTest("replacement rejects a final target changed into a symbolic link", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "target.txt");
    const saved = join(directory, "saved.txt");
    await writeFile(target, "before\n");
    const snapshot = await captureSnapshot(target);
    assert.ok(snapshot);

    await assert.rejects(
      publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
        beforeRename: async () => {
          await rename(target, saved);
          await symlink(saved, target);
        },
      }),
      /File path changed before commit/,
    );

    assert.equal((await lstat(target)).isSymbolicLink(), true);
    assert.equal(await readFile(target, "utf8"), "before\n");
    assert.equal(await readFile(saved, "utf8"), "before\n");
  });
});

nodeTest(
  "replacement rejects an extended-attribute change after the recovery link",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "target.txt");
      await writeFile(target, "before\n");
      const snapshot = await captureSnapshot(target);
      assert.ok(snapshot);

      await assert.rejects(
        publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
          beforeRename: async () => {
            await execFile("/usr/bin/xattr", [
              "-w",
              "com.pi-apply-edits.concurrent",
              "kept",
              target,
            ]);
          },
        }),
        /changed before commit/,
      );

      assert.equal(await readFile(target, "utf8"), "before\n");
      const { stdout } = await execFile("/usr/bin/xattr", [
        "-p",
        "com.pi-apply-edits.concurrent",
        target,
      ]);
      assert.equal(stdout.trim(), "kept");
    });
  },
);

nodeTest("replacement honors an abort from the final rename hook", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    await writeFile(path, "before\n");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);
    const controller = new AbortController();

    await assert.rejects(
      publishReplacement(snapshot, Buffer.from("after\n"), controller.signal, {
        beforeRename: () => controller.abort(),
      }),
      /Operation aborted before file content was committed/,
    );
    assert.equal(await readFile(path, "utf8"), "before\n");
  });
});

nodeTest("replacement cleanup leaves a swapped-in temporary file untouched", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const victim = join(directory, "victim.txt");
    await writeFile(path, "before\n");
    await writeFile(victim, "KEEP\n");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);
    let temporary = "";
    let saved = "";

    await assert.rejects(
      publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
        beforeRename: async (paths) => {
          temporary = paths.temporary;
          saved = `${temporary}.saved`;
          await rename(temporary, saved);
          await rename(victim, temporary);
        },
      }),
      /Temporary replacement changed before commit.*Cleanup was incomplete.*changed identity/s,
    );

    assert.equal(await readFile(path, "utf8"), "before\n");
    assert.equal(await readFile(temporary, "utf8"), "KEEP\n");
    assert.equal(await readFile(saved, "utf8"), "after\n");
    await rm(dirname(temporary), { recursive: true });
  });
});

nodeTest(
  "post-rename read failures report uncertain commit state and retain recovery",
  {
    skip: typeof process.getuid === "function" && process.getuid() === 0,
  },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      await writeFile(path, "before\n");
      const snapshot = await captureSnapshot(path);
      assert.ok(snapshot);
      let recovery = "";

      await assert.rejects(
        publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
          afterRename: async (paths) => {
            recovery = paths.recovery;
            await chmod(recovery, 0o000);
          },
        }),
        /Commit status is uncertain; inspect the target and recovery path/,
      );

      assert.equal(await readFile(path, "utf8"), "after\n");
      await chmod(recovery, 0o644);
      assert.equal(await readFile(recovery, "utf8"), "before\n");
      await unlink(recovery);
    });
  },
);

nodeTest("recovery-side writes retain both versions without automatic rollback", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    await writeFile(path, "before\n");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);
    let recovery = "";

    await assert.rejects(
      publishReplacement(snapshot, Buffer.from("agent\n"), undefined, {
        afterRename: async (paths) => {
          recovery = paths.recovery;
          await writeFile(recovery, "external\n");
        },
      }),
      /The edit was published to the target; no automatic rollback was attempted\. The earlier content, changed externally during commit, remains at /,
    );

    assert.equal(await readFile(path, "utf8"), "agent\n");
    assert.equal(await readFile(recovery, "utf8"), "external\n");
    await unlink(recovery);
  });
});

nodeTest("a target replaced at the former rollback boundary is never overwritten", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const external = join(directory, "external.txt");
    await writeFile(path, "before\n");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);
    let recovery = "";

    await assert.rejects(
      publishReplacement(snapshot, Buffer.from("agent\n"), undefined, {
        afterRename: async (paths) => {
          recovery = paths.recovery;
          await writeFile(recovery, "external-old-inode\n");
        },
        beforeConflictReturn: async () => {
          await writeFile(external, "external-new-inode\n");
          await rename(external, path);
        },
      }),
      /The edit was published to the target; no automatic rollback was attempted\. The earlier content, changed externally during commit, remains at /,
    );

    assert.equal(await readFile(path, "utf8"), "external-new-inode\n");
    assert.equal(await readFile(recovery, "utf8"), "external-old-inode\n");
    await unlink(recovery);
  });
});

nodeTest("simultaneous old-inode and new-inode writers are both retained", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const external = join(directory, "external.txt");
    await writeFile(path, "before\n");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);
    let recovery = "";

    await assert.rejects(
      publishReplacement(snapshot, Buffer.from("agent\n"), undefined, {
        afterRename: async (paths) => {
          recovery = paths.recovery;
          await writeFile(recovery, "external-old-inode\n");
          await writeFile(external, "external-new-inode\n");
          await rename(external, path);
        },
      }),
      /File versions changed.*no automatic rollback was attempted/,
    );

    assert.equal(await readFile(path, "utf8"), "external-new-inode\n");
    assert.equal(await readFile(recovery, "utf8"), "external-old-inode\n");
    await unlink(recovery);
  });
});

nodeTest(
  "post-commit cleanup and sync failures return explicit warnings",
  {
    skip: typeof process.getuid === "function" && process.getuid() === 0,
  },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file.txt");
      await writeFile(path, "before\n");
      const snapshot = await captureSnapshot(path);
      assert.ok(snapshot);
      let recovery = "";
      let warnings: string[] = [];

      try {
        warnings = await publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
          beforeRecoveryCleanup: async (paths) => {
            recovery = paths.recovery;
            await chmod(directory, 0o000);
          },
        });
      } finally {
        await chmod(directory, 0o755);
      }

      assert.equal(await readFile(path, "utf8"), "after\n");
      assert.equal(await readFile(recovery, "utf8"), "before\n");
      assert.match(
        warnings.join(" "),
        /recovery cleanup failed and its final state is unknown; the previous content may remain at .* or elsewhere, or only leftover temporary directories may remain/,
      );
      assert.match(warnings.join(" "), /parent directory could not be synced/);
      await unlink(recovery);
    });
  },
);

nodeTest("recovery cleanup leaves a swapped-in file untouched", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const victim = join(directory, "victim.txt");
    await writeFile(path, "before\n");
    await writeFile(victim, "KEEP\n");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);
    let recovery = "";
    let saved = "";

    const warnings = await publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
      beforeRecoveryCleanup: async (paths) => {
        recovery = paths.recovery;
        saved = `${recovery}.saved`;
        await rename(recovery, saved);
        await rename(victim, recovery);
      },
    });

    assert.equal(await readFile(path, "utf8"), "after\n");
    assert.equal(await readFile(recovery, "utf8"), "KEEP\n");
    assert.equal(await readFile(saved, "utf8"), "before\n");
    assert.match(warnings.join(" "), /changed identity and was left untouched/);
    await unlink(recovery);
    await unlink(saved);
  });
});

nodeTest("recovery cleanup preserves writes made after commit verification", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    await writeFile(path, "before\n");
    const snapshot = await captureSnapshot(path);
    assert.ok(snapshot);

    const warnings = await publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
      beforeRecoveryCleanup: async ({ recovery }) => writeFile(recovery, "EXTERNAL\n"),
    });

    const preserved = /preserved at (.+)$/.exec(warnings.join(" "))?.[1];
    assert.ok(preserved !== undefined && preserved.length > 0);
    assert.equal(await readFile(path, "utf8"), "after\n");
    assert.equal(await readFile(preserved, "utf8"), "EXTERNAL\n");
    await rm(dirname(preserved), { recursive: true });
  });
});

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

nodeTest("adversarial diff work finishes within a bounded subprocess", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--max-old-space-size=128",
      "--input-type=module",
      "--eval",
      `
    import { mkdtemp, writeFile, rm } from "node:fs/promises";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { writeFiles } from ${JSON.stringify(new URL("../src/apply-edits.ts", import.meta.url).href)};
    const directory = await mkdtemp(join(tmpdir(), "pi-diff-work-"));
    try {
      const text = Array.from({ length: 8000 }, (_, i) => "before-" + i + "\\n").join("");
      await writeFile(join(directory, "file"), text);
      const result = await writeFiles({ files: [{ path: "file", content: text.replaceAll("before", "after"), mode: "replace" }], preview: true }, directory);
      if (result.details.error) throw new Error(result.details.error);
      console.log(result.details.files[0]?.diffTruncated ? "bounded" : "unbounded");
    } finally { await rm(directory, { recursive: true, force: true }); }
  `,
    ],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "bounded");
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

nodeTest("snapshot validation detects stale no-change plans", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    const latePath = join(directory, "late.txt");
    await writeFile(path, "same\n");
    await writeFile(latePath, "steady\n");
    const result = await writeFiles(
      {
        files: [
          { path: "file.txt", content: "same\n", mode: "replace" },
          { path: "last.txt", content: "new\n", mode: "create" },
          // Reached only if the first file publishes; its own freshness check never runs here.
          { path: "late.txt", content: "steady\n", mode: "replace" },
        ],
      },
      directory,
      undefined,
      (progress) => {
        if (progress.startsWith("Publishing file.txt")) {
          nodeFs.writeFileSync(path, "changed\n");
        }
      },
    );
    assert.match(result.details.error ?? "", /changed before commit/);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(
      result.details.files.map((file) => [file.status, file.editsApplied]),
      [
        ["failed", 0],
        ["unattempted", 0],
        ["unattempted", 0],
      ],
    );
    assert.match(result.summary, /Completed: none\n/);
    assert.match(result.summary, /Failed or uncertain: file\.txt\n/);
    assert.match(result.summary, /Unattempted: last\.txt, late\.txt\n/);
    assert.equal(await readFile(path, "utf8"), "changed\n");
    assert.equal(await readFile(latePath, "utf8"), "steady\n");
    await assert.rejects(lstat(join(directory, "last.txt")), /ENOENT/);
  });
});

nodeTest("aborted creates remove parent directories created by the call", async () => {
  await inTemporaryDirectory(async (directory) => {
    const firstParent = join(directory, "a");
    const path = join(firstParent, "b", "file.txt");
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      publishNewFile(path, Buffer.from("content"), controller.signal),
      /aborted/,
    );
    await assert.rejects(lstat(firstParent), (error: unknown) => {
      return (
        typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
      );
    });
  });
});

nodeTest("aborted calls and identical rewrites have explicit non-mutating outcomes", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file.txt");
    await writeFile(path, "same\n");
    const controller = new AbortController();
    controller.abort();

    await assertFailure(
      writeFiles(
        { files: [{ path, content: "different\n", mode: "replace" }] },
        directory,
        controller.signal,
      ),
      /aborted before file content/,
    );
    assert.equal(await readFile(path, "utf8"), "same\n");

    const result = await writeFiles(
      { files: [{ path, content: "same\n", mode: "replace" }] },
      directory,
    );
    assert.equal(singleDetails(result.details).operation, "no_change");
    assert.equal(await readFile(path, "utf8"), "same\n");
  });
});

nodeTest("literal Unicode spaces and leading @ path segments are never rewritten", async () => {
  await inTemporaryDirectory(async (directory) => {
    const unicodePath = join(directory, "a\u00a0b.txt");
    const asciiPath = join(directory, "a b.txt");
    const atDirectory = join(directory, "@src");
    const atPath = join(atDirectory, "file.txt");
    await mkdir(atDirectory);
    await writeFile(unicodePath, "unicode\n");
    await writeFile(asciiPath, "ascii\n");
    await writeFile(atPath, "before\n");

    assert.equal(resolveInputPath("a\u00a0b.txt", directory), unicodePath);
    assert.equal(resolveInputPath("@src/file.txt", directory), atPath);
    await replaceTextInFiles(
      { files: [{ path: "a\u00a0b.txt", edits: [{ oldText: "unicode", newText: "changed" }] }] },
      directory,
    );
    await replaceTextInFiles(
      { files: [{ path: "@src/file.txt", edits: [{ oldText: "before", newText: "after" }] }] },
      directory,
    );
    assert.equal(await readFile(unicodePath, "utf8"), "changed\n");
    assert.equal(await readFile(asciiPath, "utf8"), "ascii\n");
    assert.equal(await readFile(atPath, "utf8"), "after\n");

    const literalTilde = join(directory, "~");
    await mkdir(literalTilde);
    assert.equal(resolveInputPath("~", directory), homedir());
    assert.equal(resolveInputPath("~/file.txt", directory), join(homedir(), "file.txt"));
    assert.equal(resolveInputPath("./~", directory), `${directory}/./~`);
    assert.equal(await realpath(resolveInputPath("./~", directory)), await realpath(literalTilde));
  });
});

nodeTest("leading ~/ expands to home while literal cwd ~ paths stay prefixed with ./", async () => {
  await inTemporaryDirectory(async (directory) => {
    const home = join(directory, "home");
    const workspace = join(directory, "workspace");
    await mkdir(home);
    await mkdir(workspace);
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const homeCreated = await writeFiles(
        { files: [{ path: "~/settings.json", content: "{}\n", mode: "create" }] },
        workspace,
      );
      assert.equal(homeCreated.summary, `Created 1 file (+1/-0): ${join(home, "settings.json")}.`);
      assert.equal(await readFile(join(home, "settings.json"), "utf8"), "{}\n");
      await assert.rejects(lstat(join(workspace, "~")), /ENOENT/);

      const created = await writeFiles(
        {
          files: [{ path: join(workspace, "~", "settings.json"), content: "{}\n", mode: "create" }],
        },
        workspace,
      );
      assert.equal(created.summary, "Created 1 file (+1/-0): ./~/settings.json.");
      assert.equal(await readFile(join(workspace, "~", "settings.json"), "utf8"), "{}\n");

      const missing = await replaceTextInFiles(
        { files: [{ path: "~/.zshrc", edits: [{ oldText: "a", newText: "b" }] }] },
        workspace,
      );
      assert.equal(
        missing.details.error,
        `files[0]: Cannot edit missing file ${join(home, ".zshrc")}. Use write_files with mode: "create" to create it.`,
      );
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
  });
});

nodeTest("file URL-shaped paths are always literal", async () => {
  await inTemporaryDirectory(async (directory) => {
    const literalDirectory = join(directory, "file:", "host");
    const literalPath = join(literalDirectory, "x.txt");
    await mkdir(literalDirectory, { recursive: true });
    await writeFile(literalPath, "literal\n");

    assert.equal(
      resolveInputPath("file://host/x.txt", directory),
      `${directory}/file://host/x.txt`,
    );
    assert.equal(
      await readFile(resolveInputPath("file://host/x.txt", directory), "utf8"),
      "literal\n",
    );
    assert.equal(
      resolveInputPath("file://missing/y.txt", directory),
      `${directory}/file://missing/y.txt`,
    );
  });
});

nodeTest("insert before/after anchors without replacing them", () => {
  const after = applyTargetedEdits(
    'import fs from "node:fs";\n',
    [
      {
        oldText: 'import fs from "node:fs";',
        newText: '\nimport path from "node:path";',
        insert: "after",
      },
    ],
    "a.ts",
  );
  assert.equal(after.text, 'import fs from "node:fs";\nimport path from "node:path";\n');

  const before = applyTargetedEdits(
    "export function main() {}\n",
    [{ oldText: "export function main()", newText: "// entry\n", insert: "before" }],
    "a.ts",
  );
  assert.equal(before.text, "// entry\nexport function main() {}\n");
});

nodeTest("insert all applies at every match and empty insert text fails", () => {
  const result = applyTargetedEdits(
    "item\nitem\n",
    [{ oldText: "item", newText: "!", insert: "after", all: true }],
    "list.txt",
  );
  assert.equal(result.text, "item!\nitem!\n");

  assert.throws(
    () =>
      applyTargetedEdits("item\n", [{ oldText: "item", newText: "", insert: "after" }], "list.txt"),
    /newText must not be empty when insert is set/,
  );
});

nodeTest("multi-file batch plans then writes all files", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "a.ts"), "const a = 1;\n");
    await writeFile(join(directory, "b.ts"), "const b = 1;\n");

    const result = await replaceTextInFiles(
      {
        files: [
          { path: "a.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] },
          {
            path: "b.ts",
            edits: [{ oldText: "const b = 1;", newText: "\nexport {};", insert: "after" }],
          },
        ],
      },
      directory,
    );

    assert.match(result.summary, /Updated 2 files/);
    assert.doesNotMatch(result.summary, /Warning:/);
    assert.equal("files" in result.details, true);
    if (!("files" in result.details)) {
      throw new Error("expected batch details");
    }
    assert.equal(result.details.files.length, 2);
    assert.equal(await readFile(join(directory, "a.ts"), "utf8"), "const a = 2;\n");
    assert.equal(await readFile(join(directory, "b.ts"), "utf8"), "const b = 1;\nexport {};\n");
  });
});

nodeTest("multi-file batch publishes sibling creates under one missing root together", async () => {
  await inTemporaryDirectory(async (directory) => {
    const result = await writeFiles(
      {
        files: [
          { path: "shared/a.txt", content: "A\n", mode: "create" },
          { path: "shared/b.txt", content: "B\n", mode: "create" },
          { path: "shared/nested/c.txt", content: "C\n", mode: "create" },
        ],
      },
      directory,
    );

    assert.match(result.summary, /Created 3 files/);
    assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
    assert.equal(await readFile(join(directory, "shared/b.txt"), "utf8"), "B\n");
    assert.equal(await readFile(join(directory, "shared/nested/c.txt"), "utf8"), "C\n");
    await mkdir(join(directory, "native-parent"));
    assert.equal(
      (await stat(join(directory, "shared"))).mode & 0o777,
      (await stat(join(directory, "native-parent"))).mode & 0o777,
    );
    assert.equal((await stat(join(directory, "shared/a.txt"))).nlink, 1);
    assert.equal((await stat(join(directory, "shared/b.txt"))).nlink, 1);
    assert.equal((await stat(join(directory, "shared/nested/c.txt"))).nlink, 1);
    assert.equal(
      (await readdir(directory)).some((name) => name.startsWith(".pi-apply-edits-")),
      false,
    );
  });
});

nodeTest(
  "batch failure lists completed out-of-order nested creates, failed, and unattempted paths",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "failed.txt"), "old\n");
      await writeFile(join(directory, "last.txt"), "old\n");
      const originalRename = nodeFs.promises.rename;
      const updates: string[] = [];
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                basename(filePath(source)) === "replacement" &&
                basename(filePath(target)) === "failed.txt"
              ) {
                throw Object.assign(new Error("forced publication failure"), { code: "EIO" });
              }
              return originalRename(...args);
            },
          );
        },
        async () => {
          await assertFailure(
            writeFiles(
              {
                files: [
                  { path: "shared/a.txt", content: "A\n", mode: "create" },
                  { path: "failed.txt", content: "new\n", mode: "replace" },
                  { path: "shared/b.txt", content: "B\n", mode: "create" },
                  { path: "last.txt", content: "new\n", mode: "replace" },
                ],
              },
              directory,
              undefined,
              (update) => {
                updates.push(update);
              },
            ),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /after 2 verified path changes/);
              assert.match(error.message, /Completed: shared\/a\.txt, shared\/b\.txt\n/);
              assert.match(error.message, /Failed or uncertain: failed\.txt\n/);
              assert.match(error.message, /Unattempted: last\.txt\n/);
              return true;
            },
          );
        },
      );
      assert(
        updates.some((update) => /Completed 2\/4: shared\/a\.txt, shared\/b\.txt/.test(update)),
      );
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/b.txt"), "utf8"), "B\n");
      assert.equal(await readFile(join(directory, "failed.txt"), "utf8"), "old\n");
      assert.equal(await readFile(join(directory, "last.txt"), "utf8"), "old\n");
    });
  },
);

nodeTest(
  "combined planning and publication failures report only committed corrections once",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const edits = [{ oldText: "    old", newText: "    new" }];
      await writeFile(join(directory, "first"), "  old\n");
      await writeFile(join(directory, "last"), "  old\n");
      const controller = new AbortController();
      const result = await replaceTextInFiles(
        { files: ["first", "missing", "last"].map((path) => ({ path, edits })) },
        directory,
        controller.signal,
        (progress) => {
          if (progress.startsWith("Completed")) {
            controller.abort();
          }
        },
      );
      assert.equal(result.details.error, result.summary);
      assert.match(result.summary, /Earlier planning failures/);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "failed", "failed"],
      );
      assert.match(result.summary, /first: edits\[0\] used indent-normalized matching/);
      assert.equal(result.summary.match(/used indent-normalized matching/g)?.length, 1);
      assert.equal(await readFile(join(directory, "last"), "utf8"), "  old\n");
    });
  },
);

nodeTest("progress cannot change a later file's requested edit list", async () => {
  await inTemporaryDirectory(async (directory) => {
    const edits = [{ oldText: "before", newText: "after" }];
    const files = ["first", "last"].map((path) => ({ path, edits }));
    for (const { path } of files) {
      await writeFile(join(directory, path), "before\n");
    }
    const result = await replaceTextInFiles({ files }, directory, undefined, (progress) => {
      if (progress.startsWith("Planned 1/")) {
        const noop = { oldText: "after", newText: "after" };
        edits.push(noop, noop);
      }
    });
    assert.equal(edits.length, 3);
    assert.equal(result.details.error, undefined);
    assert.deepEqual(
      result.details.files.map((file) => [
        file.editsRequested,
        file.editsApplied,
        file.matches.length,
      ]),
      [
        [1, 1, 1],
        [1, 1, 1],
      ],
    );
    assert.equal(await readFile(join(directory, "last"), "utf8"), "after\n");
  });
});

nodeTest("malformed batch recovery does not read a throwing edits accessor twice", async () => {
  await inTemporaryDirectory(async (directory) => {
    let reads = 0;
    const inaccessible = {
      path: "broken",
      get edits(): TargetedEdit[] {
        reads++;
        throw new Error("inaccessible edits");
      },
    };
    const result = await replaceTextInFiles(
      { files: [{ path: "other", edits: [{ oldText: "a", newText: "b" }] }, inaccessible] },
      directory,
    );
    assert.match(result.details.error ?? "", /inaccessible edits/);
    assert.equal(reads, 1);
    assert.deepEqual(
      result.details.files.map((file) => [file.status, file.editsRequested]),
      [
        ["unattempted", 1],
        ["unattempted", 0],
      ],
    );
    assert.deepEqual(result.details.modifiedFiles, []);
  });
});

nodeTest("progress callback failures still report files already committed", async () => {
  await inTemporaryDirectory(async (directory) => {
    await assertFailure(
      writeFiles(
        {
          files: [
            { path: "first.txt", content: "first\n", mode: "create" },
            { path: "last.txt", content: "last\n", mode: "create" },
          ],
        },
        directory,
        undefined,
        (progress) => {
          if (progress.startsWith("Completed")) {
            throw new Error("progress consumer failed");
          }
        },
      ),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /Completed: first\.txt\n/);
        assert.match(error.message, /Failed or uncertain: none\n/);
        assert.match(error.message, /Unattempted: last\.txt\n/);
        return true;
      },
    );
    assert.equal(await readFile(join(directory, "first.txt"), "utf8"), "first\n");
    await assert.rejects(lstat(join(directory, "last.txt")), /ENOENT/);
  });
});

nodeTest(
  "a claimed but unverified nested create is not reported as completed",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "first.txt"), "old\n");
      const originalLink = nodeFs.promises.link;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              await originalLink(source, target);
              if (filePath(target).endsWith("shared/a.txt")) {
                await writeFile(target, "external\n");
              }
            },
          );
        },
        async () => {
          await assertFailure(
            writeFiles(
              {
                files: [
                  { path: "first.txt", content: "new\n", mode: "replace" },
                  { path: "shared/a.txt", content: "A\n", mode: "create" },
                  { path: "shared/b.txt", content: "B\n", mode: "create" },
                  { path: "last.txt", content: "last\n", mode: "create" },
                ],
              },
              directory,
            ),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /after 1 verified path change/);
              assert.match(error.message, /Partial create publication retained 1 file/);
              assert.match(error.message, /Completed: first\.txt\n/);
              assert.match(error.message, /Failed or uncertain: shared\/a\.txt, shared\/b\.txt\n/);
              assert.match(error.message, /Unattempted: last\.txt\n/);
              return true;
            },
          );
        },
      );
      assert.equal(await readFile(join(directory, "first.txt"), "utf8"), "new\n");
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "external\n");
      await assert.rejects(lstat(join(directory, "last.txt")), /ENOENT/);
    });
  },
);

for (const boundary of [
  { method: "stat", closes: 1, bytes: "" },
  { method: "close", closes: 2, bytes: "created\n" },
] as const) {
  nodeTest(
    `nested fallback closes its descriptor and retains uncertainty after first ${boundary.method} failure`,
    { skip: process.platform === "android" },
    async () => {
      await inTemporaryDirectory(async (directory) => {
        const target = join(await realpath(directory), "missing", "file");
        const originalLink = nodeFs.promises.link;
        const originalOpen = nodeFs.promises.open;
        let closes = 0;
        let closed = false;
        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "link",
              async (...args: Readonly<Parameters<typeof originalLink>>) => {
                if (filePath(args[1]) === target) {
                  throw Object.assign(new Error("forced link failure"), { code: "EPERM" });
                }
                return originalLink(...args);
              },
            );
            mock.method(
              nodeFs.promises,
              "open",
              async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                const handle = await originalOpen(...args);
                if (filePath(args[0]) !== target || args[1] !== "wx") {
                  return handle;
                }
                if (boundary.method === "stat") {
                  mock.method(
                    handle,
                    "stat",
                    async () => {
                      throw new Error("forced first stat failure");
                    },
                    { times: 1 },
                  );
                }
                const close = handle.close.bind(handle);
                mock.method(handle, "close", async () => {
                  closes += 1;
                  if (boundary.method === "close" && closes === 1) {
                    throw new Error("forced first close failure");
                  }
                  await close();
                  closed = true;
                });
                return handle;
              },
            );
          },
          async (module) => {
            const result = await module.writeFiles(
              { files: [{ path: "missing/file", content: "created\n", mode: "create" }] },
              directory,
            );
            assert.match(
              result.details.error ?? "",
              new RegExp(`forced first ${boundary.method} failure`),
            );
            assert.deepEqual(result.details.modifiedFiles, []);
            assert.equal(
              result.details.error?.split("\n").find((line) => line.startsWith("Uncertain paths:")),
              `Uncertain paths: ${target}`,
            );
            assert.deepEqual(
              result.details.files.map(({ path, status }) => ({ path, status })),
              [{ path: join(directory, "missing", "file"), status: "uncertain" }],
            );
          },
        );
        assert.equal(closes, boundary.closes);
        assert.equal(closed, true);
        assert.equal(await readFile(target, "utf8"), boundary.bytes);
      });
    },
  );
}

nodeTest("nested create staging failures are detected before earlier batch writes", async () => {
  await inTemporaryDirectory(async (directory) => {
    const sentinel = join(directory, "sentinel.txt");
    await writeFile(sentinel, "old\n");

    const result = await writeFiles(
      {
        files: [
          { path: "sentinel.txt", content: "new\n", mode: "replace" },
          { path: "ready/child.txt", content: "ready\n", mode: "create" },
          {
            path: `missing/${"x".repeat(300)}.txt`,
            content: "content\n",
            mode: "create",
          },
        ],
      },
      directory,
    );
    assert.match(result.details.error ?? "", /could not be prepared|ENAMETOOLONG/);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["unattempted", "unattempted", "failed"],
    );
    assert.equal(await readFile(sentinel, "utf8"), "old\n");
    assert.deepEqual(await readdir(directory), ["sentinel.txt"]);
  });
});

nodeTest("sibling creates reject alias-spelled missing roots before publication", async (t) => {
  await inTemporaryDirectory(async (directory) => {
    const probe = join(directory, "probe");
    let caseInsensitive = false;
    try {
      await mkdir(probe);
      const { statSync } = await import("node:fs");
      caseInsensitive = statSync(probe).ino === statSync(join(directory, "PROBE")).ino;
      await rm(probe, { recursive: true });
    } catch {
      await rm(probe, { recursive: true, force: true });
    }
    if (!caseInsensitive) {
      t.skip("Requires a case-insensitive filesystem");
      return;
    }

    await assertFailure(
      () =>
        writeFiles(
          {
            files: [
              { path: "Shared/a.txt", content: "A\n", mode: "create" },
              { path: "shared/b.txt", content: "B\n", mode: "create" },
            ],
          },
          directory,
        ),
      /alias spellings/,
    );
    await assert.rejects(() => readFile(join(directory, "shared/a.txt"), "utf8"), /ENOENT/);
    await assert.rejects(() => readFile(join(directory, "Shared/b.txt"), "utf8"), /ENOENT/);
  });
});

nodeTest(
  "multi-file batch commits valid files when another file fails content matching",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "a.ts"), "const a = 1;\n");
      await writeFile(join(directory, "b.ts"), "const b = 1;\n");

      const result = await replaceTextInFiles(
        {
          files: [
            { path: "a.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] },
            { path: "b.ts", edits: [{ oldText: "missing", newText: "x" }] },
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.details.error, /Applied 1\/2 files.*Retry only the failed file/s);
      assert.match(result.details.error, /Could not find edits\[0\]\.oldText/);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(join(directory, "a.ts"))]);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "failed"],
      );
      assert.equal(await readFile(join(directory, "a.ts"), "utf8"), "const a = 2;\n");
      assert.equal(await readFile(join(directory, "b.ts"), "utf8"), "const b = 1;\n");
    });
  },
);

nodeTest(
  "ambiguous batch anchors commit valid sibling files and identify the failing file and edit",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "a.txt"), "first\n");
      await writeFile(join(directory, "b.txt"), "target\ntarget\n");

      const result = await replaceTextInFiles(
        {
          files: [
            { path: "a.txt", edits: [{ oldText: "first", newText: "FIRST" }] },
            { path: "b.txt", edits: [{ oldText: "target", newText: "changed" }] },
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.details.error, /Applied 1\/2 files.*Retry only the failed file/s);
      assert.match(result.details.error, /files\[1\].*matched 2 locations/s);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(join(directory, "a.txt"))]);
      assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "FIRST\n");
      assert.equal(await readFile(join(directory, "b.txt"), "utf8"), "target\ntarget\n");
    });
  },
);

nodeTest("multi-file batch rejects duplicate resolved paths", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "a.ts"), "x\n");
    await assertFailure(
      () =>
        replaceTextInFiles(
          {
            files: [
              { path: "a.ts", edits: [{ oldText: "x", newText: "y" }] },
              { path: "./a.ts", edits: [{ oldText: "y", newText: "z" }] },
            ],
          },
          directory,
        ),
      /same file/,
    );
  });
});

nodeTest("insert does not guess that adjacent text makes the request idempotent", () => {
  const result = applyTargetedEdits(
    'import fs from "node:fs";\nimport path from "node:path";\n',
    [
      {
        oldText: 'import fs from "node:fs";',
        newText: '\nimport path from "node:path";',
        insert: "after",
      },
    ],
    "a.ts",
  );
  assert.equal(
    result.text,
    'import fs from "node:fs";\nimport path from "node:path";\nimport path from "node:path";\n',
  );
});

nodeTest("multi-file batch rejects symlink aliases of the same file", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "a.txt"), "x\n");
    await symlink(join(directory, "a.txt"), join(directory, "alias.txt"));
    await assertFailure(
      () =>
        replaceTextInFiles(
          {
            files: [
              { path: "a.txt", edits: [{ oldText: "x", newText: "y" }] },
              { path: "alias.txt", edits: [{ oldText: "x", newText: "z" }] },
            ],
          },
          directory,
        ),
      /same file/,
    );
    assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "x\n");
  });
});

nodeTest(
  "multi-file batch rejects case-alias paths of the same file on case-insensitive volumes",
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const lower = join(directory, "a.txt");
      await writeFile(lower, "x\n");
      const upper = join(directory, "A.TXT");
      // On case-insensitive APFS, upper is the same inode; on case-sensitive FS this is a second file.
      let sameFile = false;
      try {
        const { statSync } = await import("node:fs");
        sameFile = statSync(lower).ino === statSync(upper).ino;
      } catch {
        sameFile = false;
      }
      if (!sameFile) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }

      await assertFailure(
        () =>
          replaceTextInFiles(
            {
              files: [
                { path: "a.txt", edits: [{ oldText: "x", newText: "y" }] },
                { path: "A.TXT", edits: [{ oldText: "x", newText: "z" }] },
              ],
            },
            directory,
          ),
        /same file/,
      );
      assert.equal(await readFile(lower, "utf8"), "x\n");
    });
  },
);

nodeTest(
  "multi-file batch refuses hard-linked targets during plan before any write",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const first = join(directory, "a.txt");
      const second = join(directory, "b.txt");
      const linked = join(directory, "b-link.txt");
      await writeFile(first, "one\n");
      await writeFile(second, "two\n");
      await link(second, linked);

      await assertFailure(
        () =>
          replaceTextInFiles(
            {
              files: [
                { path: "a.txt", edits: [{ oldText: "one", newText: "ONE" }] },
                { path: "b.txt", edits: [{ oldText: "two", newText: "TWO" }] },
              ],
            },
            directory,
          ),
        /hard-linked file/,
      );

      assert.equal(await readFile(first, "utf8"), "one\n");
      assert.equal(await readFile(second, "utf8"), "two\n");
    });
  },
);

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

nodeTest("insert all applies at anchors with adjacent short text", () => {
  const result = applyTargetedEdits(
    "x!\ny\nx\n",
    [{ oldText: "x", newText: "!", insert: "after", all: true }],
    "file.txt",
  );
  // short insert "!" is not treated as idempotent; both x get !
  assert.equal(result.text, "x!!\ny\nx!\n");
});

nodeTest("insert all applies even when identical text is already adjacent", () => {
  const result = applyTargetedEdits(
    "x<!--done-->\ny\nx\n",
    [{ oldText: "x", newText: "<!--done-->", insert: "after", all: true }],
    "file.txt",
  );
  assert.equal(result.text, "x<!--done--><!--done-->\ny\nx<!--done-->\n");
});

nodeTest("short insert after shared prefix is not false-already-applied", () => {
  const result = applyTargetedEdits(
    "test\n",
    [{ oldText: "tes", newText: "t", insert: "after" }],
    "file.txt",
  );
  assert.equal(result.text, "testt\n");
});

nodeTest("exact overlapping matches are ambiguous without all", () => {
  assert.throws(
    () => applyTargetedEdits("banana\n", [{ oldText: "ana", newText: "X" }], "overlap.txt"),
    /matched 2 locations/,
  );
});

nodeTest("all: true selects overlapping matches left to right, like replaceAll", () => {
  // Skipped windows must not count toward the expansion budget: 101 overlapping
  // windows would exceed it, but the 2 selected windows stay well within it.
  const large = "y".repeat(100_000);
  for (const [original, edit, text, replacements] of [
    ["banana\n", { oldText: "ana", newText: "X" }, "bXna\n", 1],
    ["a\n\n\n\nb\n", { oldText: "\n\n\n", newText: "\n\n" }, "a\n\n\nb\n", 1],
    ["def f():\n    return 1\n", { oldText: "  ", newText: "\t" }, "def f():\n\t\treturn 1\n", 2],
    ["a   \na   \na   \na   \n", { oldText: "a\na", newText: "b" }, "b\nb\n", 2],
    ["a \na \na \n", { oldText: "a\na", newText: "!", insert: "after" }, "a \na !\na \n", 1],
    [
      "x   \n".repeat(200),
      { oldText: Array.from({ length: 100 }, () => "x").join("\n"), newText: large },
      `${large}\n${large}\n`,
      2,
    ],
  ] as const) {
    const result = applyTargetedEdits(original, [{ ...edit, all: true }], "overlap.txt");
    assert.equal(result.text, text);
    assert.equal(result.matches[0]?.replacements, replacements);
  }
});

nodeTest(
  "multi-file batch rejects create aliases through symlink parents before any write",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const real = join(directory, "real");
      const alias = join(directory, "alias");
      await mkdir(real);
      await symlink(real, alias);

      await assertFailure(
        () =>
          writeFiles(
            {
              files: [
                { path: join(real, "new.txt"), content: "first\n", mode: "create" },
                { path: join(alias, "new.txt"), content: "second\n", mode: "create" },
              ],
            },
            directory,
          ),
        /same file/,
      );

      await assert.rejects(() => readFile(join(real, "new.txt"), "utf8"), /ENOENT/);
    });
  },
);

nodeTest(
  "multi-file batch rejects Unicode case-fold aliases of the same missing path",
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const plain = join(directory, "s");
      const longS = join(directory, "ſ");
      let aliases = false;
      try {
        await writeFile(plain, "probe\n");
        const { statSync } = await import("node:fs");
        aliases = statSync(plain).ino === statSync(longS).ino;
        await unlink(plain);
      } catch {
        try {
          await unlink(plain);
        } catch {
          /* ignore */
        }
      }
      if (!aliases) {
        t.skip("Requires a filesystem that aliases these Unicode spellings");
        return;
      }

      await assertFailure(
        () =>
          writeFiles(
            {
              files: [
                { path: plain, content: "first\n", mode: "create" },
                { path: longS, content: "second\n", mode: "create" },
              ],
            },
            directory,
          ),
        /same file/,
      );
      await assert.rejects(() => readFile(plain, "utf8"), /ENOENT/);
    });
  },
);

nodeTest(
  "Linux keeps distinct NFC and NFD missing paths",
  { skip: process.platform !== "linux" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const nfc = "é.txt";
      const nfd = "é.txt";
      await writeFiles(
        {
          files: [
            { path: nfc, content: "NFC\n", mode: "create" },
            { path: nfd, content: "NFD\n", mode: "create" },
          ],
        },
        directory,
      );
      assert.equal(await readFile(join(directory, nfc), "utf8"), "NFC\n");
      assert.equal(await readFile(join(directory, nfd), "utf8"), "NFD\n");
    });
  },
);

nodeTest("multi-file batch rejects uppercase/lowercase sharp-S aliases", async (t) => {
  await inTemporaryDirectory(async (directory) => {
    const upper = join(directory, "ẞ.txt");
    const lower = join(directory, "ß.txt");
    let aliases = false;
    try {
      await writeFile(upper, "probe\n");
      const { statSync } = await import("node:fs");
      aliases = statSync(upper).ino === statSync(lower).ino;
      await unlink(upper);
    } catch {
      try {
        await unlink(upper);
      } catch {
        /* ignore */
      }
    }
    if (!aliases) {
      t.skip("Requires a filesystem that aliases these Unicode spellings");
      return;
    }

    await assertFailure(
      () =>
        writeFiles(
          {
            files: [
              { path: upper, content: "upper\n", mode: "create" },
              { path: lower, content: "lower\n", mode: "create" },
            ],
          },
          directory,
        ),
      /same file/,
    );
    await assert.rejects(() => readFile(upper, "utf8"), /ENOENT/);
  });
});

nodeTest("exact match wins in mixed-line-ending files", () => {
  const result = applyTargetedEdits(
    "A\nB\n---\r\nA\r\nB\r\n",
    [{ oldText: "A\nB\n", newText: "X\n" }],
    "mixed.txt",
  );
  assert.equal(result.text, "X\n---\r\nA\r\nB\r\n");
  assert.equal(result.matches[0]?.strategy, "exact");
});

nodeTest(
  "Windows case aliases for a missing file are rejected before acquiring Pi's queue",
  { timeout: 5000 },
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      // Exercise Pi's Windows queue comparison with two missing paths on the local filesystem.
      const platform = t.mock.property(process, "platform", "win32");
      try {
        const result = await writeFiles(
          {
            files: [
              { path: "new.txt", content: "first\n", mode: "create" },
              { path: "NEW.TXT", content: "second\n", mode: "create" },
            ],
          },
          directory,
        );
        assert.match(result.details.error ?? "", /same file/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["unattempted", "unattempted"],
        );
        await assert.rejects(readFile(join(directory, "new.txt"), "utf8"), { code: "ENOENT" });
        await assert.rejects(readFile(join(directory, "NEW.TXT"), "utf8"), { code: "ENOENT" });
      } finally {
        platform.mock.restore();
      }
    });
  },
);

nodeTest("multi-file batch rejects case-alias creates of the same missing path", async (t) => {
  await inTemporaryDirectory(async (directory) => {
    // On case-sensitive volumes this creates two different paths; skip if both can coexist.
    const lower = join(directory, "new.txt");
    const upper = join(directory, "NEW.TXT");
    let caseInsensitive = false;
    try {
      await writeFile(lower, "probe\n");
      const { statSync } = await import("node:fs");
      caseInsensitive = statSync(lower).ino === statSync(upper).ino;
      await unlink(lower);
    } catch {
      caseInsensitive = false;
      try {
        await unlink(lower);
      } catch {
        /* ignore */
      }
    }
    if (!caseInsensitive) {
      t.skip("Requires a case-insensitive filesystem");
      return;
    }

    await assertFailure(
      () =>
        writeFiles(
          {
            files: [
              { path: "new.txt", content: "first\n", mode: "create" },
              { path: "NEW.TXT", content: "second\n", mode: "create" },
            ],
          },
          directory,
        ),
      /same file/,
    );
    await assert.rejects(() => readFile(lower, "utf8"), /ENOENT/);
  });
});

nodeTest(
  "multi-file batch rejects create under an existing file parent before any write",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const first = join(directory, "first.txt");
      const blocker = join(directory, "blocker");
      await writeFile(first, "old\n");
      await writeFile(blocker, "file\n");

      await assertFailure(
        () =>
          writeFiles(
            {
              files: [
                { path: "first.txt", content: "new\n", mode: "replace" },
                { path: "blocker/child.txt", content: "child\n", mode: "create" },
              ],
            },
            directory,
          ),
        /not a directory/,
      );

      assert.equal(await readFile(first, "utf8"), "old\n");
    });
  },
);

nodeTest(
  "multi-file batch rejects a path nested under another batch target before any write",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const first = join(directory, "first.txt");
      await writeFile(first, "old\n");

      await assertFailure(
        () =>
          writeFiles(
            {
              files: [
                { path: "first.txt", content: "new\n", mode: "replace" },
                { path: "parent", content: "file\n", mode: "create" },
                { path: "parent/child.txt", content: "child\n", mode: "create" },
              ],
            },
            directory,
          ),
        /nested under/,
      );

      assert.equal(await readFile(first, "utf8"), "old\n");
      await assert.rejects(() => readFile(join(directory, "parent"), "utf8"), /ENOENT/);
    });
  },
);

nodeTest("ancestor conflict detection cannot be bypassed by a locale-sort interloper", async () => {
  await inTemporaryDirectory(async (directory) => {
    await assertFailure(
      () =>
        writeFiles(
          {
            files: [
              { path: "a", content: "file\n", mode: "create" },
              { path: "a-", content: "other\n", mode: "create" },
              { path: "a/x", content: "child\n", mode: "create" },
            ],
          },
          directory,
        ),
      /nested under/,
    );
    await Promise.all(
      ["a", "a-", "a/x"].map((path) =>
        assert.rejects(() => readFile(join(directory, path), "utf8"), /ENOENT/),
      ),
    );
  });
});

nodeTest("multi-file batch rejects dangling parent symlinks during plan", async () => {
  await inTemporaryDirectory(async (directory) => {
    await symlink(join(directory, "missing-dir"), join(directory, "dangling"));
    await assertFailure(
      () =>
        writeFiles(
          {
            files: [
              { path: "first.txt", content: "written\n", mode: "create" },
              { path: "dangling/child.txt", content: "child\n", mode: "create" },
            ],
          },
          directory,
        ),
      /dangling symbolic link/,
    );
    await assert.rejects(() => readFile(join(directory, "first.txt"), "utf8"), /ENOENT/);
  });
});

nodeTest("planned create stays bound to its canonical parent if an alias changes", async () => {
  await inTemporaryDirectory(async (directory) => {
    const dir1 = join(directory, "dir1");
    const dir2 = join(directory, "dir2");
    const alias = join(directory, "alias");
    await mkdir(dir1);
    await mkdir(dir2);
    await symlink(dir1, alias);

    const inputPath = join(alias, "child.txt");
    const plan = await planNewFile(inputPath);
    await unlink(alias);
    await symlink(dir2, alias);
    await publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan);

    assert.equal(await readFile(join(dir1, "child.txt"), "utf8"), "created\n");
    await assert.rejects(() => readFile(join(dir2, "child.txt"), "utf8"), /ENOENT/);
  });
});

nodeTest("direct create honors an abort from the final publish hook", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "target.txt");
    const plan = await planNewFile(target);
    const controller = new AbortController();

    await assert.rejects(
      publishNewFile(target, Buffer.from("created\n"), controller.signal, plan, {
        beforeFilePublish: () => controller.abort(),
      }),
      /Operation aborted before file content was committed/,
    );
    await assert.rejects(readFile(target), /ENOENT/);
  });
});

nodeTest("direct create cleanup leaves a swapped-in temporary file untouched", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "target.txt");
    const victim = join(directory, "victim.txt");
    const plan = await planNewFile(target);
    await writeFile(victim, "KEEP\n");
    let temporary = "";
    let saved = "";

    await assert.rejects(
      publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
        beforeFilePublish: async (paths) => {
          temporary = paths.temporary;
          assert.equal((await stat(dirname(temporary))).mode & 0o077, 0);
          saved = `${temporary}.saved`;
          await rename(temporary, saved);
          await rename(victim, temporary);
        },
      }),
      /Temporary create file changed before commit.*Cleanup was incomplete.*changed identity/s,
    );

    await assert.rejects(readFile(target), /ENOENT/);
    assert.equal(await readFile(temporary, "utf8"), "KEEP\n");
    assert.equal(await readFile(saved, "utf8"), "created\n");
    await unlink(temporary);
    await unlink(saved);
  });
});

nodeTest("direct create rejects a replaced parent immediately before publication", async () => {
  await inTemporaryDirectory(async (directory) => {
    const parent = join(directory, "parent");
    const moved = join(directory, "moved");
    const target = join(parent, "target.txt");
    await mkdir(parent);
    const plan = await planNewFile(target);

    await assert.rejects(
      publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
        beforeFilePublish: async ({ temporary }) => {
          const temporaryDirectoryName = basename(dirname(temporary));
          await rename(parent, moved);
          await mkdir(parent);
          await mkdir(dirname(temporary), { mode: 0o700 });
          await rename(join(moved, temporaryDirectoryName, basename(temporary)), temporary);
        },
      }),
      /(?:Create parent changed after planning|Temporary create file changed before commit)/,
    );

    await assert.rejects(readFile(target), /ENOENT/);
    await assert.rejects(readFile(join(moved, "target.txt")), /ENOENT/);
  });
});

nodeTest(
  "planned nested create never replaces a directory appearing at final reservation",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "missing", "child.txt");
      const plan = await planNewFile(target);
      let appearedStats: Awaited<ReturnType<typeof lstat>> | undefined;

      await assert.rejects(
        publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
          beforeRootReserve: async ({ target: publishRoot }) => {
            await mkdir(publishRoot);
            appearedStats = await lstat(publishRoot);
          },
        }),
        /Create parent changed after planning/,
      );

      const current = await lstat(join(directory, "missing"));
      assert.equal(current.ino, appearedStats?.ino);
      assert.deepEqual(await readdir(join(directory, "missing")), []);
      assert.equal(
        (await readdir(directory)).some((name) => name.startsWith(".pi-apply-edits-")),
        false,
      );
    });
  },
);

nodeTest(
  "planned nested create preserves an entry appearing inside its reserved root",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const firstPlan = await planNewFile(join(directory, "shared", "a.txt"));
      const secondPlan = await planNewFile(join(directory, "shared", "b.txt"));
      const prepared = await preparePlannedNestedFiles(
        [
          { plan: firstPlan, bytes: Buffer.from("A\n") },
          { plan: secondPlan, bytes: Buffer.from("B\n") },
        ],
        undefined,
        {
          afterRootReserve: async ({ target: publishRoot }) => {
            await writeFile(join(publishRoot, "b.txt"), "EXTERNAL\n");
          },
        },
      );

      await assert.rejects(
        publishPreparedNestedFiles(prepared),
        /File appeared before create.*Partial create publication retained 1 file.*private staging remains/s,
      );

      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/b.txt"), "utf8"), "EXTERNAL\n");
      assert.equal(await readFile(join(prepared.staging, "a.txt"), "utf8"), "A\n");
      assert.equal(prepared.discardAttempted, true);
      await discardPreparedNestedFiles(prepared);
      await discardPreparedNestedFiles(prepared);
      assert.equal(await readFile(join(prepared.staging, "a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      await rm(join(directory, "shared"), { recursive: true });
      await rm(prepared.container, { recursive: true });
    });
  },
);

nodeTest("planned nested create rejects staged content tampering", async () => {
  await inTemporaryDirectory(async (directory) => {
    const inputPath = join(directory, "missing", "nested", "child.txt");
    const plan = await planNewFile(inputPath);
    let staging = "";

    await assert.rejects(
      publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
        beforeDirectoryCommit: async (paths) => {
          staging = paths.staging;
          await writeFile(join(staging, "nested", "child.txt"), "tampered\n");
        },
      }),
      /Staged create file changed before publish/,
    );
    await assert.rejects(readFile(inputPath, "utf8"), /ENOENT/);
    await rm(staging, { recursive: true });
  });
});

nodeTest("planned nested cleanup leaves a swapped-in directory untouched", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "missing", "child.txt");
    const victim = join(directory, "victim");
    await mkdir(victim);
    await writeFile(join(victim, "important.txt"), "KEEP\n");
    const plan = await planNewFile(target);
    let staging = "";
    let displaced = "";

    await assert.rejects(
      publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
        beforeDirectoryPublish: async (paths) => {
          staging = paths.staging;
          displaced = `${staging}.saved`;
          await rename(staging, displaced);
          await rename(victim, staging);
        },
      }),
      /Staged create entry changed.*Cleanup was incomplete/s,
    );

    assert.equal(await readFile(join(staging, "important.txt"), "utf8"), "KEEP\n");
    assert.equal(await readFile(join(displaced, "child.txt"), "utf8"), "created\n");
    await assert.rejects(readFile(target), /ENOENT/);
    await rm(staging, { recursive: true });
    await rm(displaced, { recursive: true });
  });
});

nodeTest("planned nested create revalidates its ancestor at final root reservation", async () => {
  await inTemporaryDirectory(async (directory) => {
    const ancestor = join(directory, "ancestor");
    const moved = join(directory, "moved");
    const target = join(ancestor, "missing", "child.txt");
    await mkdir(ancestor);
    const plan = await planNewFile(target);

    await assert.rejects(
      publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
        beforeRootReserve: async () => {
          await rename(ancestor, moved);
          await mkdir(ancestor);
        },
      }),
      /Create parent changed after planning.*Cleanup was incomplete/s,
    );

    await assert.rejects(readFile(target), /ENOENT/);
    await assert.rejects(readFile(join(moved, "missing", "child.txt")), /ENOENT/);
    await rm(moved, { recursive: true });
  });
});

nodeTest("planned nested create preserves inherited setgid directory mode", async () => {
  await inTemporaryDirectory(async (directory) => {
    const parent = join(directory, "setgid-parent");
    const target = join(parent, "missing", "child.txt");
    await mkdir(parent);
    await chmod(parent, 0o2775);
    const plan = await planNewFile(target);

    await publishNewFile(target, Buffer.from("created\n"), undefined, plan);

    assert.equal((await stat(join(parent, "missing"))).mode & 0o2000, 0o2000);
  });
});

nodeTest(
  "planned nested create rejects a replaced ancestor immediately before commit",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const parent = join(directory, "parent");
      const moved = join(directory, "moved");
      const target = join(parent, "missing", "child.txt");
      await mkdir(parent);
      const plan = await planNewFile(target);

      await assert.rejects(
        publishNewFile(target, Buffer.from("created\n"), undefined, plan, {
          beforeDirectoryCommit: async () => {
            await rename(parent, moved);
            await mkdir(parent);
          },
        }),
        /Create parent changed after planning/,
      );

      await assert.rejects(readFile(target), /ENOENT/);
      await assert.rejects(readFile(join(moved, "missing", "child.txt")), /ENOENT/);
    });
  },
);

nodeTest("planned nested create honors an abort from the final commit hook", async () => {
  await inTemporaryDirectory(async (directory) => {
    const inputPath = join(directory, "missing", "child.txt");
    const plan = await planNewFile(inputPath);
    const controller = new AbortController();

    await assert.rejects(
      publishNewFile(inputPath, Buffer.from("created\n"), controller.signal, plan, {
        beforeDirectoryCommit: () => controller.abort(),
      }),
      /Operation aborted before file content was committed/,
    );
    await assert.rejects(readFile(inputPath), /ENOENT/);
  });
});

nodeTest(
  "nested discard is idempotent and later prepared groups can still be cleaned",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const firstPlan = await planNewFile(join(directory, "first", "child.txt"));
      const secondPlan = await planNewFile(join(directory, "second", "child.txt"));
      const controller = new AbortController();
      const first = await preparePlannedNestedFiles(
        [{ plan: firstPlan, bytes: Buffer.from("first\n") }],
        undefined,
        { beforeDirectoryCommit: () => controller.abort() },
      );
      const second = await preparePlannedNestedFiles([
        { plan: secondPlan, bytes: Buffer.from("second\n") },
      ]);

      await assert.rejects(
        publishPreparedNestedFiles(first, controller.signal),
        /Operation aborted before file content was committed/,
      );
      await discardPreparedNestedFiles(first);
      await discardPreparedNestedFiles(second);

      assert.equal(first.discardAttempted, true);
      assert.equal(second.discardAttempted, true);
      await assert.rejects(lstat(first.container), /ENOENT/);
      await assert.rejects(lstat(second.container), /ENOENT/);
    });
  },
);

nodeTest(
  "nested discard leaves the container untouched when cleanupBlocked names a path",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const plan = await planNewFile(join(directory, "missing", "child.txt"));
      const prepared = await preparePlannedNestedFiles([{ plan, bytes: Buffer.from("staged\n") }]);
      // As in v1.1.0, the public field holds the path whose ownership blocks cleanup.
      prepared.cleanupBlocked = prepared.staging;

      await assert.rejects(discardPreparedNestedFiles(prepared), {
        message: `Staging cleanup was skipped because ${prepared.staging} is not owned by this user; the staging container was left untouched at ${prepared.container}`,
      });
      assert.equal(prepared.discardAttempted, true);
      // Clearing the block does not turn a previous failed attempt into cleanup authority.
      prepared.cleanupBlocked = undefined;
      await discardPreparedNestedFiles(prepared);
      await discardPreparedNestedFiles(prepared);
      assert.equal(await readFile(join(prepared.staging, "child.txt"), "utf8"), "staged\n");
    });
  },
);

nodeTest(
  "nested owner honors explicit resets of writable cleanup compatibility flags",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const plan = await planNewFile(join(directory, "missing", "child.txt"));
      const entries = [{ plan, bytes: Buffer.from("staged\n") }];
      const hooks = {};
      const prepared = await preparePlannedNestedFiles(entries, undefined, hooks);
      assert.equal(prepared.entries, entries);
      assert.equal(prepared.firstPlan, plan);
      assert.equal(prepared.hooks, hooks);
      prepared.published = true;
      await discardPreparedNestedFiles(prepared);
      assert.equal(prepared.discardAttempted, false);
      assert.equal(await readFile(join(prepared.staging, "child.txt"), "utf8"), "staged\n");
      prepared.published = false;
      prepared.discardAttempted = true;
      await discardPreparedNestedFiles(prepared);
      assert.equal(prepared.discardAttempted, true);
      assert.equal(await readFile(join(prepared.staging, "child.txt"), "utf8"), "staged\n");
      prepared.discardAttempted = false;
      await discardPreparedNestedFiles(prepared);
      assert.equal(prepared.discardAttempted, true);
      await assert.rejects(lstat(prepared.container), /ENOENT/);
    });
  },
);

nodeTest("planned nested create rejects staged symbolic links", async () => {
  await inTemporaryDirectory(async (directory) => {
    const inputPath = join(directory, "missing", "nested", "child.txt");
    const outside = join(directory, "outside.txt");
    await writeFile(outside, "outside\n");
    const plan = await planNewFile(inputPath);
    let staging = "";

    await assert.rejects(
      publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
        beforeDirectoryPublish: async (paths) => {
          staging = paths.staging;
          const staged = join(staging, "nested", "child.txt");
          await unlink(staged);
          await symlink(outside, staged);
        },
      }),
      /(?:contains a symbolic link|Staged create entry changed)/,
    );
    assert.equal(await readFile(outside, "utf8"), "outside\n");
    await assert.rejects(readFile(inputPath, "utf8"), /ENOENT/);
    await rm(staging, { recursive: true });
  });
});

nodeTest(
  "planned nested create never follows a parent symlink appearing after validation",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const outside = join(directory, "outside");
      const gate = join(directory, "gate");
      const inputPath = join(gate, "sub", "child.txt");
      await mkdir(outside);
      const plan = await planNewFile(inputPath);

      await assert.rejects(
        () =>
          publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
            beforeDirectoryPublish: async () => symlink(outside, gate),
          }),
        /Create parent changed after planning/,
      );

      await assert.rejects(() => readFile(join(outside, "sub", "child.txt"), "utf8"), /ENOENT/);
      assert.equal((await lstat(gate)).isSymbolicLink(), true);
      assert.equal(
        (await readdir(directory)).some((name) => name.startsWith(".pi-apply-edits-")),
        false,
      );
    });
  },
);

nodeTest("ancestor replacement leaves displaced private staging for inspection", async () => {
  await inTemporaryDirectory(async (directory) => {
    const ancestor = join(directory, "ancestor");
    const movedAncestor = join(directory, "moved-ancestor");
    const inputPath = join(ancestor, "missing", "child.txt");
    await mkdir(ancestor);
    const plan = await planNewFile(inputPath);
    let staging = "";

    await assert.rejects(
      () =>
        publishNewFile(inputPath, Buffer.from("created\n"), undefined, plan, {
          beforeDirectoryPublish: async (paths) => {
            staging = paths.staging;
            await rename(ancestor, movedAncestor);
            await mkdir(ancestor);
          },
        }),
      /Create parent changed after planning.*Cleanup was incomplete/s,
    );

    const movedContainer = join(movedAncestor, basename(dirname(staging)));
    const movedStaging = join(movedContainer, basename(staging));
    assert.equal(await readFile(join(movedStaging, "child.txt"), "utf8"), "created\n");
    await assert.rejects(readFile(inputPath), /ENOENT/);
    await rm(movedContainer, { recursive: true });
  });
});

nodeTest("concurrent single creates through symlink-parent aliases serialize", async () => {
  await inTemporaryDirectory(async (directory) => {
    const real = join(directory, "real");
    const alias = join(directory, "alias");
    await mkdir(real);
    await symlink(real, alias);

    const results = await Promise.all([
      writeFiles(
        { files: [{ path: join(real, "child.txt"), content: "first\n", mode: "create" }] },
        directory,
      ),
      writeFiles(
        { files: [{ path: join(alias, "child.txt"), content: "second\n", mode: "replace" }] },
        directory,
      ),
    ]);
    assert.equal(results.length, 2);
    assert.equal(await readFile(join(real, "child.txt"), "utf8"), "second\n");
  });
});

nodeTest("long valid basenames do not overflow temporary names", async () => {
  await inTemporaryDirectory(async (directory) => {
    const existing = "x".repeat(240);
    const created = "y".repeat(240);
    await writeFile(join(directory, existing), "before\n");

    await writeFiles(
      { files: [{ path: existing, content: "after\n", mode: "replace" }] },
      directory,
    );
    await writeFiles(
      { files: [{ path: created, content: "created\n", mode: "create" }] },
      directory,
    );

    assert.equal(await readFile(join(directory, existing), "utf8"), "after\n");
    assert.equal(await readFile(join(directory, created), "utf8"), "created\n");
  });
});

nodeTest("multi-file batch rejects unwritable target directories during plan", async () => {
  await inTemporaryDirectory(async (directory) => {
    const first = join(directory, "first.txt");
    const lockedDir = join(directory, "locked");
    const second = join(lockedDir, "second.txt");
    await writeFile(first, "old\n");
    await mkdir(lockedDir);
    await writeFile(second, "second\n");
    await chmod(lockedDir, 0o555);

    try {
      await assertFailure(
        () =>
          writeFiles(
            {
              files: [
                { path: "first.txt", content: "new\n", mode: "replace" },
                { path: "locked/second.txt", content: "changed\n", mode: "replace" },
              ],
            },
            directory,
          ),
        /Directory must be writable/,
      );
      assert.equal(await readFile(first, "utf8"), "old\n");
      assert.equal(await readFile(second, "utf8"), "second\n");
    } finally {
      await chmod(lockedDir, 0o755);
    }
  });
});

nodeTest(
  "create rejects a target entry swapped for a symbolic link after publication",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const input = join(directory, "target.txt");
      const saved = join(directory, "saved.txt");
      const originalLstat = nodeFs.promises.lstat;
      let target = "";
      let armed = false;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              if (armed && filePath(path) === target) {
                armed = false;
                await rename(target, saved);
                await symlink(saved, target);
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          target = plan.targetPath;
          await assert.rejects(
            () =>
              module.publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
                beforeFilePublish() {
                  armed = true;
                },
              }),
            /changed during publication/,
          );
        },
      );

      assert.equal((await lstat(input)).isSymbolicLink(), true);
      assert.equal(await readFile(saved, "utf8"), "created\n");
    });
  },
);

nodeTest(
  "exclusive create keeps an unidentified visible target uncertain and cleans its private source",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(await realpath(directory), "file");
      const originalLink = nodeFs.promises.link;
      const originalOpen = nodeFs.promises.open;
      const failure = new Error("first target descriptor stat failed");
      let fallbackStarted = false;
      let statFailed = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              if (filePath(args[1]) === target) {
                fallbackStarted = true;
                throw Object.assign(new Error("forced link refusal"), { code: "EPERM" });
              }
              return originalLink(...args);
            },
          );
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const handle = await originalOpen(...args);
              if (fallbackStarted && filePath(args[0]) === target && args[1] === "wx") {
                mock.method(handle, "stat", async () => {
                  statFailed = true;
                  throw failure;
                });
              }
              return handle;
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "created\n", mode: "create" }] },
            directory,
          );
          assert.match(result.details.error ?? "", /first target descriptor stat failed/);
          assert.deepEqual(result.details.modifiedFiles, []);
          assert.deepEqual(
            result.details.files.map((file) => ({
              path: file.path,
              status: file.status,
              editsApplied: file.editsApplied,
            })),
            [{ path: join(directory, "file"), status: "uncertain", editsApplied: 0 }],
          );
        },
      );

      assert(fallbackStarted);
      assert(statFailed);
      assert.equal((await readFile(target)).length, 0);
      assert.deepEqual(await readdir(directory), ["file"]);
    });
  },
);

nodeTest(
  "create reports an uncertain commit when the parent moves after exclusive open",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const parent = join(directory, "parent");
      await mkdir(parent);
      const input = join(parent, "target.txt");
      const moved = join(directory, "moved");
      const originalStat = nodeFs.promises.stat;
      let ancestor = "";
      let armed = false;
      let checks = 0;

      await withRacingFileSystem(
        (mock) => {
          mock.method(nodeFs.promises, "link", async () => {
            throw Object.assign(new Error("forced"), { code: "EPERM" });
          });
          mock.method(
            nodeFs.promises,
            "stat",
            async (...args: Readonly<Parameters<typeof originalStat>>) => {
              const [path] = args;
              if (armed && filePath(path) === ancestor && ++checks === 3) {
                await rename(ancestor, moved);
                await mkdir(ancestor);
              }
              return originalStat(...args);
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          ancestor = plan.ancestorPath;
          await assert.rejects(
            () =>
              module.publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
                beforeFilePublish() {
                  armed = true;
                },
              }),
            /Commit status is uncertain/,
          );
        },
      );

      assert.equal((await readFile(join(moved, "target.txt"))).length, 0);
    });
  },
);

nodeTest(
  "replacement rejects a parent alias swapped during target validation",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const original = join(directory, "original");
      const other = join(directory, "other");
      const alias = join(directory, "alias");
      await mkdir(original);
      await mkdir(other);
      await writeFile(join(original, "file.txt"), "before\n");
      await writeFile(join(other, "file.txt"), "outside\n");
      await symlink(original, alias);

      const originalOpen = nodeFs.promises.open;
      let actual = "";
      let armed = false;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const [path] = args;
              if (armed && filePath(path) === actual) {
                armed = false;
                await unlink(alias);
                await symlink(other, alias);
              }
              return originalOpen(...args);
            },
          );
        },
        async (module) => {
          const snapshot = await module.captureSnapshot(join(alias, "file.txt"));
          assert.ok(snapshot);
          actual = snapshot.actualPath;
          await assert.rejects(
            () =>
              module.publishReplacement(snapshot, Buffer.from("after\n"), undefined, {
                beforeRename() {
                  armed = true;
                },
              }),
            /File path changed before commit/,
          );
        },
      );

      assert.equal(await readFile(join(original, "file.txt"), "utf8"), "before\n");
      assert.equal(await readFile(join(other, "file.txt"), "utf8"), "outside\n");
    });
  },
);

nodeTest(
  "nested create cleanup never follows a swapped directory entry to an unrelated path",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await mkdir(join(directory, "victim"));
      const victim = await realpath(join(directory, "victim"));
      const input = join(directory, "missing", "sub", "child.txt");
      const originalMkdir = nodeFs.promises.mkdir;
      const originalLstat = nodeFs.promises.lstat;
      let publishRoot = "";
      let subdirectory = "";
      let phase = "idle";

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              const [path] = args;
              const mkdirResult = await originalMkdir(...args);
              if (phase === "armed" && filePath(path) === subdirectory) {
                // Replace the just-claimed entry with a link to an unrelated directory.
                await rename(subdirectory, `${subdirectory}.saved`);
                await symlink(victim, subdirectory);
                phase = "move-root";
              }
              return mkdirResult;
            },
          );
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              // Then invalidate the reserved root, so the revalidation guarding it fails and
              // the cleanup branch for the new directory runs.
              if (phase === "move-root" && filePath(path) === publishRoot) {
                phase = "done";
                await rename(publishRoot, `${publishRoot}.moved`);
                await mkdir(publishRoot);
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          await assert.rejects(
            () =>
              module.publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
                afterRootReserve({ target }) {
                  publishRoot = target;
                  subdirectory = join(target, "sub");
                  phase = "armed";
                },
              }),
            /changed identity/,
          );
        },
      );

      // Following the swapped entry would have published into the unrelated directory, or
      // deleted it during cleanup.
      assert.equal((await lstat(victim)).isDirectory(), true);
      assert.deepEqual(await readdir(victim), []);
    });
  },
);

nodeTest(
  "create reports an uncertain commit when the parent moves right after linking",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const parent = join(directory, "parent");
      await mkdir(parent);
      const input = join(parent, "target.txt");
      const moved = join(directory, "moved");
      const originalLink = nodeFs.promises.link;
      let target = "";
      let armed = false;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [, to] = args;
              await originalLink(...args);
              if (armed && filePath(to) === target) {
                armed = false;
                await rename(parent, moved);
              }
              return;
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          target = plan.targetPath;
          await assert.rejects(
            () =>
              module.publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
                beforeFilePublish() {
                  armed = true;
                },
              }),
            /Commit status is uncertain; nothing was rolled back/,
          );
        },
      );

      // Both hard links survive under the moved parent, and they are the same inode.
      assert.equal(await readFile(join(moved, "target.txt"), "utf8"), "created\n");
      const survivors = (await readdir(moved, { recursive: true, withFileTypes: true })).filter(
        (entry) => entry.isFile(),
      );
      assert.equal(survivors.length, 2);
      const inodes = new Set(
        await Promise.all(
          survivors.map(async (entry) =>
            (await stat(join(entry.parentPath, entry.name), { bigint: true })).ino.toString(),
          ),
        ),
      );
      assert.equal(inodes.size, 1);
    });
  },
);

// Mixed case is covered because the Pi key for a create is the exact-case path. A folded key
// would name a different queue than the realpath-derived key an edit takes after publication.
for (const relative of ["missing/target.txt", "Missing/Target.txt"]) {
  nodeTest(
    `a rewrite of ${relative} while it is being created waits for the create to finish`,
    async () => {
      await inTemporaryDirectory(async (directory) => {
        const originalRm = nodeFs.promises.rm;
        let heldOnce = false;
        const linked: PromiseWithResolvers<void> = Promise.withResolvers();
        const held: PromiseWithResolvers<void> = Promise.withResolvers();

        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "rm",
              async (...args: Readonly<Parameters<typeof originalRm>>) => {
                const [path] = args;
                // Hold the staged copy so the published target stays at two links, widening the
                // window in which a concurrent rewrite could observe a transient hard link.
                if (!heldOnce && filePath(path).includes(".tmpdir")) {
                  heldOnce = true;
                  linked.resolve();
                  await held.promise;
                }
                return originalRm(...args);
              },
            );
          },
          async (module) => {
            const create = module.writeFiles(
              { files: [{ path: relative, content: "created\n", mode: "create" }] },
              directory,
            );
            await linked.promise;
            let rewriteSettled = false;
            const settle = <T>(value: T) => {
              rewriteSettled = true;
              return value;
            };
            const rewrite = module
              .writeFiles(
                { files: [{ path: relative, content: "rewritten\n", mode: "replace" }] },
                directory,
              )
              .then(settle, (error: unknown) => {
                settle(undefined);
                throw error;
              });
            await delay(50);
            assert.equal(rewriteSettled, false, "the rewrite must wait for the create lock");
            held.resolve();
            await create;
            await rewrite;
          },
        );

        assert.equal(await readFile(join(directory, relative), "utf8"), "rewritten\n");
      });
    },
  );
}

nodeTest(
  "a rewrite that resolves a path before it is created still completes",
  { skip: process.platform === "android" },
  async () => {
    // Pi canonicalizes each lock key with realpath when the lock is taken, so a create must
    // never hold two keys that name the same file once it exists. This is the window that
    // would expose it: the rewrite resolves its key while the target is still missing.
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const beforeLink: PromiseWithResolvers<void> = Promise.withResolvers();
      const released: PromiseWithResolvers<void> = Promise.withResolvers();
      let holding = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [, to] = args;
              if (!holding && filePath(to).endsWith("Target.txt")) {
                holding = true;
                beforeLink.resolve();
                await released.promise;
              }
              return originalLink(...args);
            },
          );
        },
        async (module) => {
          const create = module.writeFiles(
            { files: [{ path: "Target.txt", content: "created\n", mode: "create" }] },
            directory,
          );
          await beforeLink.promise;
          const rewrite = module.writeFiles(
            { files: [{ path: "Target.txt", content: "rewritten\n", mode: "replace" }] },
            directory,
          );
          await delay(100);
          released.resolve();
          await create;

          const outcome = await Promise.race([
            rewrite.then(
              () => "settled",
              (error: unknown) => {
                assert(error instanceof Error);
                return `rejected: ${error.message}`;
              },
            ),
            delay(2000, "timeout", { ref: false }),
          ]);
          assert.equal(outcome, "settled");
          assert.equal(await readFile(join(directory, "Target.txt"), "utf8"), "rewritten\n");
        },
      );
    });
  },
);

nodeTest(
  "an unverifiable create claims nothing about what remains on disk",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const input = join(directory, "target.txt");
      const originalLink = nodeFs.promises.link;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [, to] = args;
              await originalLink(...args);
              // Remove the freshly published name, so only the temporary link survives.
              if (filePath(to).endsWith("target.txt")) {
                await unlink(to);
              }
              return;
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          let caught: unknown;
          try {
            await module.publishNewFile(input, Buffer.from("created\n"), undefined, plan);
          } catch (error) {
            caught = error;
          }
          // Assert outside assert.rejects, which would accept a failing assertion as a
          // rejection and pass regardless of the message.
          assert.ok(caught instanceof Error, "expected the create to report a failure");
          assert(caught instanceof Error);
          assert.match(caught.message, /Commit status is uncertain; nothing was rolled back/);
          assert.doesNotMatch(caught.message, /two hard links|were retained/);
        },
      );
    });
  },
);

nodeTest(
  "concurrent creates under one missing root serialize instead of racing the claim",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      // Both creates must claim the same missing root. Without a lock that survives the root
      // coming into existence, one wins the exclusive mkdir and the other fails closed.
      await Promise.all([
        writeFiles(
          { files: [{ path: "shared/a.txt", content: "A\n", mode: "create" }] },
          directory,
        ),
        writeFiles(
          { files: [{ path: "shared/b.txt", content: "B\n", mode: "create" }] },
          directory,
        ),
      ]);
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/b.txt"), "utf8"), "B\n");
    });
  },
);

nodeTest("concurrent creates three deep under one missing root all publish", async () => {
  await inTemporaryDirectory(async (directory) => {
    await Promise.all([
      writeFiles({ files: [{ path: "r/x/a.txt", content: "A\n", mode: "create" }] }, directory),
      writeFiles({ files: [{ path: "r/y/b.txt", content: "B\n", mode: "create" }] }, directory),
      writeFiles({ files: [{ path: "r/z/c.txt", content: "C\n", mode: "create" }] }, directory),
    ]);
    assert.equal(await readFile(join(directory, "r/x/a.txt"), "utf8"), "A\n");
    assert.equal(await readFile(join(directory, "r/y/b.txt"), "utf8"), "B\n");
    assert.equal(await readFile(join(directory, "r/z/c.txt"), "utf8"), "C\n");
  });
});

nodeTest(
  "concurrent creates of one path spelled two ways do not both claim it",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      // Two create-only requests cannot both claim one native target.
      const outcomes = await Promise.all([
        writeFiles(
          { files: [{ path: "case/Target.txt", content: "A\n", mode: "create" }] },
          directory,
        ),
        writeFiles(
          { files: [{ path: "case/target.txt", content: "B\n", mode: "create" }] },
          directory,
        ),
      ]);
      assert.equal(outcomes.filter((outcome) => outcome.details.error === undefined).length, 1);
      assert.match(
        outcomes.find((outcome) => outcome.details.error !== undefined)?.details.error ?? "",
        /File now exists/,
      );
      const entries = await readdir(join(directory, "case"));
      assert.equal(entries.length, 1);
      const [entry] = entries;
      assert(entry !== undefined);
      assert.match(await readFile(join(directory, "case", entry), "utf8"), /^[AB]\n$/);
    });
  },
);

nodeTest(
  "a newly claimed directory owned by another user is never adopted for publication or cleanup",
  { skip: typeof process.geteuid !== "function" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const input = join(directory, "missing", "sub", "child.txt");
      const originalLstat = nodeFs.promises.lstat;
      let publishRoot = "";
      let armed = false;

      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              const stats = await originalLstat(...args);
              if (!armed || filePath(path) !== publishRoot) {
                return stats;
              }
              armed = false;
              // Stand in for a cross-user rename swap in the mkdir-to-lstat gap. Only uid is
              // changed: the name and inode still look internally consistent, so main adopts
              // the entry, publishes into it, and records it for cleanup.
              return new Proxy(stats, {
                get(target, property, receiver) {
                  if (property === "uid") {
                    return typeof target.uid === "bigint" ? target.uid + 1n : target.uid + 1;
                  }
                  const value: unknown = Reflect.get(target, property, receiver);
                  return value;
                },
              });
            },
          );
        },
        async (module) => {
          const plan = await module.planNewFile(input);
          await assert.rejects(
            () =>
              module.publishNewFile(input, Buffer.from("created\n"), undefined, plan, {
                beforeRootReserve({ target }) {
                  publishRoot = target;
                  armed = true;
                },
              }),
            /owner changed.*left untouched/,
          );
        },
      );

      assert.equal((await lstat(publishRoot)).isDirectory(), true);
      assert.deepEqual(await readdir(publishRoot), []);
    });
  },
);

nodeTest(
  "a batch rejects a dangling alias before its lock can collapse onto the target",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const alias = join(directory, "a");
      const target = join(directory, "b");
      await symlink("b", alias);
      const canonicalDirectory = await realpath(directory);
      const queueAlias = join(canonicalDirectory, "a");
      const originalRealpath = nodeFs.promises.realpath;
      let aliasFailed = false;
      let targetFailed = false;
      let injected = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "realpath",
            async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
              const [path] = args;
              const value = filePath(path);
              // Both entries must first be classified as distinct missing targets. When Pi later
              // resolves the first queue key, make the dangling alias resolve onto the second.
              // Main then acquires that queue twice and waits on itself.
              if (!injected && aliasFailed && targetFailed && value === queueAlias) {
                await writeFile(target, "external\n");
                injected = true;
              }
              try {
                return await originalRealpath(...args);
              } catch (error) {
                if (value === alias || value === queueAlias) {
                  aliasFailed = true;
                }
                if (value === target || value === join(canonicalDirectory, "b")) {
                  targetFailed = true;
                }
                throw error;
              }
            },
          );
        },
        async (module) => {
          const operation = module.writeFiles(
            {
              files: [
                { path: "a", content: "one\n", mode: "replace" },
                { path: "b", content: "two\n", mode: "replace" },
              ],
            },
            directory,
          );
          const outcome = await Promise.race([
            operation.then((result) =>
              result.details.error !== undefined ? `failed: ${result.details.error}` : "settled",
            ),
            delay(1000, "timeout", { ref: false }),
          ]);
          assert.match(outcome, /^failed: .*Cannot mutate dangling symbolic link/);
          assert.equal(injected, false, "the operation must reject before Pi acquires a queue key");
        },
      );

      await assert.rejects(lstat(target), /ENOENT/);
    });
  },
);

nodeTest("successful inserts retain exact separators without warnings", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "imports.ts");
    await writeFile(target, 'import fs from "node:fs";\n');
    const result = await replaceTextInFiles(
      {
        files: [
          {
            path: target,
            edits: [
              {
                oldText: 'import fs from "node:fs";',
                newText: '\nimport path from "node:path";',
                insert: "after",
              },
            ],
          },
        ],
      },
      directory,
    );
    assert.deepEqual(singleDetails(result.details).warnings, []);
    assert.doesNotMatch(result.summary, /Warning:/);
    assert.equal(
      await readFile(target, "utf8"),
      'import fs from "node:fs";\nimport path from "node:path";\n',
    );
  });
});

nodeTest(
  "a batch rejects a dangling ancestor before its lock can collapse onto the target",
  async () => {
    await inTemporaryDirectory(async (unresolved) => {
      // Exercise identical discovery/queue spellings on macOS too (/tmp is a symlink).
      const directory = await realpath(unresolved);
      const aliasParent = join(directory, "a");
      const targetParent = join(directory, "b");
      const alias = join(aliasParent, "child.txt");
      const target = join(targetParent, "child.txt");
      await symlink("b", aliasParent);
      const canonicalDirectory = await realpath(directory);
      const queueAlias = join(canonicalDirectory, "a", "child.txt");
      const originalRealpath = nodeFs.promises.realpath;
      let aliasFailed = false;
      let targetFailed = false;
      let injected = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "realpath",
            async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
              const [path] = args;
              const value = filePath(path);
              if (!injected && aliasFailed && targetFailed && value === queueAlias) {
                await mkdir(targetParent);
                await writeFile(target, "external\n");
                injected = true;
              }
              try {
                return await originalRealpath(...args);
              } catch (error) {
                if (value === alias || value === queueAlias) {
                  aliasFailed = true;
                }
                if (value === target || value === join(canonicalDirectory, "b", "child.txt")) {
                  targetFailed = true;
                }
                throw error;
              }
            },
          );
        },
        async (module) => {
          const operation = module.writeFiles(
            {
              files: [
                { path: "a/child.txt", content: "one\n", mode: "replace" },
                { path: "b/child.txt", content: "two\n", mode: "replace" },
              ],
            },
            directory,
          );
          const outcome = await Promise.race([
            operation.then((result) =>
              result.details.error !== undefined ? `failed: ${result.details.error}` : "settled",
            ),
            delay(1000, "timeout", { ref: false }),
          ]);
          assert.match(outcome, /^failed: .*Cannot mutate dangling symbolic link/);
          assert.equal(injected, false, "the operation must reject before Pi acquires a queue key");
        },
      );

      await assert.rejects(lstat(targetParent), /ENOENT/);
    });
  },
);

nodeTest("local create locks stay stable as missing ancestors are published", async () => {
  await inTemporaryDirectory(async (directory) => {
    const canonicalDirectory = await realpath(directory);
    const root = join(canonicalDirectory, "r");
    const shiftedRoot = join(root, "y");
    await writeFile(join(directory, "sentinel.txt"), "old\n");
    const originalMkdir = nodeFs.promises.mkdir;
    const rootReached: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseRoot: PromiseWithResolvers<void> = Promise.withResolvers();
    const shiftedReached: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseShifted: PromiseWithResolvers<void> = Promise.withResolvers();
    let heldRoot = false;
    let heldShifted = false;

    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "mkdir",
          async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
            const [path] = args;
            const value = filePath(path);
            if (value === root && !heldRoot) {
              heldRoot = true;
              rootReached.resolve();
              await releaseRoot.promise;
            } else if (value === shiftedRoot && !heldShifted) {
              heldShifted = true;
              shiftedReached.resolve();
              await releaseShifted.promise;
            }
            return originalMkdir(...args);
          },
        );
      },
      async (module) => {
        let first: Promise<unknown> | undefined;
        let batch: Promise<unknown> | undefined;
        let later: Promise<unknown> | undefined;
        try {
          first = module.writeFiles(
            { files: [{ path: "r/x/a.txt", content: "A\n", mode: "create" }] },
            directory,
          );
          await withTimeout(rootReached.promise, "first create reaching r");

          batch = module.writeFiles(
            {
              files: [
                { path: "sentinel.txt", content: "new\n", mode: "replace" },
                { path: "r/y/b.txt", content: "B\n", mode: "create" },
              ],
            },
            directory,
          );
          await delay(50);
          releaseRoot.resolve();
          await withTimeout(first, "first create finishing");
          await withTimeout(shiftedReached.promise, "batch reaching r/y");

          let laterSettled = false;
          later = module
            .writeFiles(
              { files: [{ path: "r/y/c.txt", content: "C\n", mode: "create" }] },
              directory,
            )
            .finally(() => {
              laterSettled = true;
            });
          await delay(50);
          assert.equal(
            laterSettled,
            false,
            "the later create bypassed the batch's stale root lock",
          );
          releaseShifted.resolve();
          await withTimeout(batch, "batch finishing");
          await withTimeout(later, "later create finishing");
        } finally {
          releaseRoot.resolve();
          releaseShifted.resolve();
          await Promise.allSettled([first, batch, later].filter((item) => item !== undefined));
        }
      },
    );

    assert.equal(await readFile(join(directory, "sentinel.txt"), "utf8"), "new\n");
    assert.equal(await readFile(join(root, "y/b.txt"), "utf8"), "B\n");
    assert.equal(await readFile(join(root, "y/c.txt"), "utf8"), "C\n");
  });
});

nodeTest(
  "whole-path folding dedupes a batch when an ancestor appears with different case",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonicalDirectory = await realpath(directory);
      const root = join(canonicalDirectory, "R");
      const upperTarget = join(root, "b.txt");
      const originalMkdir = nodeFs.promises.mkdir;
      const originalRealpath = nodeFs.promises.realpath;
      const rootReached: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseRoot: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseUpperDiscovery: PromiseWithResolvers<void> = Promise.withResolvers();
      let heldRoot = false;
      let heldUpperDiscovery = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              const [path] = args;
              if (filePath(path) === root && !heldRoot) {
                heldRoot = true;
                rootReached.resolve();
                await releaseRoot.promise;
              }
              return originalMkdir(...args);
            },
          );
          mock.method(
            nodeFs.promises,
            "realpath",
            async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
              const [path] = args;
              if (filePath(path) === upperTarget && !heldUpperDiscovery) {
                heldUpperDiscovery = true;
                await releaseUpperDiscovery.promise;
              }
              return originalRealpath(...args);
            },
          );
        },
        async (module) => {
          let rootCreate: Promise<unknown> | undefined;
          let batchOutcome: Promise<string> | undefined;
          try {
            rootCreate = module.writeFiles(
              { files: [{ path: "R/x/a.txt", content: "A\n", mode: "create" }] },
              canonicalDirectory,
            );
            await withTimeout(rootReached.promise, "root reservation");

            // Lowercase discovery completes while R is absent. Uppercase discovery waits
            // until R exists and realpath returns that spelling. Suffix-only folding assigned
            // different target keys; whole-path folding rejects them as the same file.
            batchOutcome = module
              .writeFiles(
                {
                  files: [
                    { path: "r/b.txt", content: "one\n", mode: "create" },
                    { path: "R/b.txt", content: "two\n", mode: "create" },
                  ],
                },
                canonicalDirectory,
              )
              .then((result) =>
                result.details.error !== undefined
                  ? `failed: ${result.details.error}`
                  : "fulfilled",
              );
            await delay(50);
            releaseRoot.resolve();
            await withTimeout(rootCreate, "root create finishing");

            releaseUpperDiscovery.resolve();
            const outcome = await withTimeout(batchOutcome, "batch duplicate rejection", 1000);
            assert.match(outcome, /^failed: .*refers to the same file/);
          } finally {
            releaseRoot.resolve();
            releaseUpperDiscovery.resolve();
            await Promise.allSettled([rootCreate, batchOutcome]);
          }
        },
      );
    });
  },
);

nodeTest(
  "batch dedupe stays stable when a missing target appears between discoveries",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonicalDirectory = await realpath(directory);
      const root = join(canonicalDirectory, "R");
      const target = join(root, "B.txt");
      await mkdir(root);
      const originalRealpath = nodeFs.promises.realpath;
      const secondDiscoveryReached: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseSecondDiscovery: PromiseWithResolvers<void> = Promise.withResolvers();
      let targetCalls = 0;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "realpath",
            async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
              const [path] = args;
              if (filePath(path) === target && ++targetCalls === 2) {
                secondDiscoveryReached.resolve();
                await releaseSecondDiscovery.promise;
              }
              return originalRealpath(...args);
            },
          );
        },
        async (module) => {
          let batch: Promise<string> | undefined;
          try {
            batch = module
              .writeFiles(
                {
                  files: [
                    { path: "R/B.txt", content: "one\n", mode: "create" },
                    { path: "R/B.txt", content: "two\n", mode: "create" },
                  ],
                },
                canonicalDirectory,
              )
              .then((result) =>
                result.details.error !== undefined
                  ? `failed: ${result.details.error}`
                  : "fulfilled",
              );
            await withTimeout(secondDiscoveryReached.promise, "second target discovery");
            // An external writer can publish while this call's discovery is held.
            await writeFile(target, "outside\n");
            releaseSecondDiscovery.resolve();
            const outcome = await withTimeout(batch, "batch duplicate rejection");
            assert.match(outcome, /^failed: .*refers to the same file/);
          } finally {
            releaseSecondDiscovery.resolve();
          }
        },
      );

      assert.equal(await readFile(target, "utf8"), "outside\n");
    });
  },
);

nodeTest(
  "whole-path folding keeps APFS-distinct i and dotless-i paths separate",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await mkdir(join(directory, "i"));
      await mkdir(join(directory, "ı"));
      assert.deepEqual(new Set(await readdir(directory)), new Set(["i", "ı"]));
      await writeFiles(
        {
          files: [
            { path: "i/new", content: "one\n", mode: "create" },
            { path: "ı/new/child", content: "two\n", mode: "create" },
          ],
        },
        directory,
      );
      assert.equal(await readFile(join(directory, "i/new"), "utf8"), "one\n");
      assert.equal(await readFile(join(directory, "ı/new/child"), "utf8"), "two\n");
    });
  },
);

nodeTest("an already-aborted batch does no filesystem key discovery", async () => {
  let filesystemCalls = 0;
  const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
  await withRacingEditing(
    (mock) => {
      for (const name of ["realpath", "lstat"] as const) {
        mock.method(nodeFs.promises, name, async () => {
          filesystemCalls++;
          throw missing();
        });
      }
    },
    async (module) => {
      const files = Array.from({ length: 64 }, (_, file) => ({
        path: [`u${file}`, ...Array.from({ length: 256 }, () => "x"), "f"].join("/"),
        content: "x",
        mode: "create" as const,
      }));
      const controller = new AbortController();
      controller.abort();
      await assertFailure(
        module.writeFiles({ files }, "/e", controller.signal),
        /Operation aborted/,
      );
    },
  );
  assert.equal(filesystemCalls, 0);
});

nodeTest(
  "near-limit replacement is rejected during planning before staging",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonicalDirectory = await realpath(directory);
      let relative = "";
      while (Buffer.byteLength(join(canonicalDirectory, relative, "f")) < 900) {
        relative = relative.length > 0 ? `${relative}/x` : "x";
      }
      relative += "/f";

      const result = await writeFiles(
        { files: [{ path: relative, content: "ok\n", mode: "create" }] },
        canonicalDirectory,
      );
      const warnings = singleDetails(result.details).warnings;
      assert.doesNotMatch(warnings.join("\n"), /cleanup was incomplete/);
      assert.equal((await stat(join(canonicalDirectory, relative))).nlink, 1);

      await assertFailure(
        writeFiles(
          { files: [{ path: relative, content: "next\n", mode: "replace" }] },
          canonicalDirectory,
        ),
        /planned staging and cleanup.*supported 991 bytes.*PATH_MAX 1024.*No changes were written/s,
      );
      assert.equal(await readFile(join(canonicalDirectory, relative), "utf8"), "ok\n");
      assert.deepEqual(
        (await readdir(canonicalDirectory)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "batch rejects a near-limit create before an earlier planned write",
  { skip: process.platform !== "darwin" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonicalDirectory = await realpath(directory);
      let ancestor = canonicalDirectory;
      let remaining = 953 - Buffer.byteLength(ancestor);
      if (remaining % 2 === 1) {
        ancestor = join(ancestor, "xx");
        remaining -= 3;
      }
      while (remaining > 256) {
        ancestor = join(ancestor, "x");
        remaining -= 2;
      }
      ancestor = join(ancestor, "x".repeat(remaining - 1));
      assert.equal(Buffer.byteLength(ancestor), 953);
      await mkdir(ancestor, { recursive: true });

      const ordinary = join(canonicalDirectory, "ordinary");
      const deepTarget = join(ancestor, "a", "f");
      await writeFile(ordinary, "old\n");
      await assertFailure(
        writeFiles(
          {
            files: [
              { path: ordinary, content: "new\n", mode: "replace" },
              { path: deepTarget, content: "deep\n", mode: "create" },
            ],
          },
          canonicalDirectory,
        ),
        /planned staging and cleanup.*No changes were written/s,
      );
      assert.equal(await readFile(ordinary, "utf8"), "old\n");
      await assert.rejects(lstat(deepTarget), /ENOENT/);
      assert.deepEqual(
        (await readdir(ancestor)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest("nested create reports staging disappearance during cleanup quarantine", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalRename = nodeFs.promises.rename;
    const originalRm = nodeFs.promises.rm;
    let retainedContainer = "";
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            const [source, target] = args;
            if (basename(filePath(source)) === "publish" && basename(filePath(target)) === "q") {
              retainedContainer = dirname(filePath(source));
              await originalRm(source, { recursive: true });
            }
            return originalRename(source, target);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/child.txt", content: "created\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /private staging cleanup was incomplete: Staged create cleanup changed during quarantine/,
        );
      },
    );

    assert.equal(await readFile(join(directory, "missing/child.txt"), "utf8"), "created\n");
    assert(retainedContainer.length > 0);
    assert.deepEqual(await readdir(retainedContainer), ["q"]);
    await rm(retainedContainer, { recursive: true });
  });
});

nodeTest("non-empty staged container fails cleanup at its original path", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalRename = nodeFs.promises.rename;
    const originalRmdir = nodeFs.promises.rmdir;
    let container = "";
    const inject = async (path: string) => {
      if (container.length > 0) {
        return;
      }
      container = path;
      await writeFile(join(path, "concurrent"), "keep\n");
    };
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            const [source, target] = args;
            if (
              basename(filePath(source)).endsWith(".tmpdir") &&
              basename(filePath(target)).endsWith(".tmpdir")
            ) {
              await inject(filePath(source));
            }
            return originalRename(source, target);
          },
        );
        mock.method(
          nodeFs.promises,
          "rmdir",
          async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
            const [path] = args;
            if (
              !basename(dirname(filePath(path))).endsWith(".tmpdir") &&
              basename(filePath(path)).endsWith(".tmpdir")
            ) {
              await inject(filePath(path));
            }
            return originalRmdir(...args);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/file", content: "ok\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(warnings.join("\n"), /container remains at.*(?:ENOTEMPTY|not empty)/is);
      },
    );
    assert(container.length > 0);
    assert.equal(await readFile(join(container, "concurrent"), "utf8"), "keep\n");
    assert.equal(await readFile(join(directory, "missing", "file"), "utf8"), "ok\n");
  });
});

nodeTest("staging quarantine ENOENT reports an uncertain location", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalRename = nodeFs.promises.rename;
    const escaped = join(directory, "escaped-staging");
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            const [source, target] = args;
            if (basename(filePath(source)) === "publish" && basename(filePath(target)) === "q") {
              await originalRename(source, escaped);
            }
            return originalRename(source, target);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /location is uncertain.*published target may remain linked to private staging/,
        );
        assert.doesNotMatch(warnings.join("\n"), /private state was preserved at/);
      },
    );

    assert.equal((await stat(join(escaped, "file"))).isFile(), true);
    assert.equal(
      (await stat(join(directory, "missing/file"))).nlink,
      process.platform === "android" ? 1 : 2,
    );
  });
});

nodeTest(
  "owner-rejected initial private directories never enter cleanup state",
  { skip: typeof process.geteuid !== "function" },
  async (t) => {
    async function verifyRejectedOwner(
      flow: "nested" | "replacement" | "direct-create" | "entry-delete" | "content-move",
    ): Promise<void> {
      await inTemporaryDirectory(async (directory) => {
        const originalMkdir = nodeFs.promises.mkdir;
        const originalLstat = nodeFs.promises.lstat;
        const patchFlow = flow === "entry-delete" || flow === "content-move";
        const usesSource = flow === "replacement" || patchFlow;
        let privateDirectory = "";
        let spoofed = false;
        let publishing = false;
        if (usesSource) {
          await writeFile(join(directory, "f.txt"), "old\n");
        }
        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "mkdir",
              async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
                const [path] = args;
                const mkdirResult = await originalMkdir(...args);
                const name = basename(filePath(path));
                if (
                  privateDirectory.length === 0 &&
                  (!patchFlow || publishing) &&
                  name.startsWith(".pi-apply-edits-") &&
                  name.endsWith(".tmpdir")
                ) {
                  privateDirectory = filePath(path);
                }
                return mkdirResult;
              },
            );
            mock.method(
              nodeFs.promises,
              "lstat",
              async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                const [path] = args;
                const stats = await originalLstat(...args);
                if (
                  !spoofed &&
                  privateDirectory.length > 0 &&
                  filePath(path) === privateDirectory
                ) {
                  spoofed = true;
                  return new Proxy(stats, {
                    get(target, property, receiver) {
                      if (property === "uid") {
                        return typeof target.uid === "bigint" ? target.uid + 1n : target.uid + 1;
                      }
                      const value: unknown = Reflect.get(target, property, receiver);
                      return value;
                    },
                  });
                }
                return stats;
              },
            );
          },
          async (module) => {
            const pathByFlow = {
              nested: "missing/file",
              replacement: "f.txt",
              "direct-create": "new.txt",
              "entry-delete": "f.txt",
              "content-move": "f.txt",
            };
            const path = pathByFlow[flow];
            const patchBody =
              flow === "entry-delete"
                ? "*** Delete File: f.txt\n"
                : "*** Update File: f.txt\n*** Move to: moved.txt\n-old\n+new\n";
            const result = patchFlow
              ? await module.applyPatchToFiles(
                  `*** Begin Patch\n${patchBody}*** End Patch\n`,
                  directory,
                  false,
                  undefined,
                  (summary) => {
                    // Move planning has its own private probes; reject only publication staging.
                    if (summary.startsWith("Publishing ")) {
                      publishing = true;
                    }
                  },
                )
              : await module.writeFiles(
                  {
                    files: [
                      {
                        path,
                        content: "new\n",
                        mode: flow === "replacement" ? "replace" : "create",
                      },
                    ],
                  },
                  directory,
                );
            assert.match(result.details.error ?? "", /owner changed.*left untouched/, flow);
            assert.deepEqual(result.details.modifiedFiles, [], flow);
            assert.deepEqual(
              result.details.files.map((file) => file.status),
              ["failed"],
              flow,
            );
          },
        );

        assert(spoofed, flow);
        assert.equal((await lstat(privateDirectory)).isDirectory(), true, flow);
        const sourceContents = await Promise.all(
          usesSource ? [readFile(join(directory, "f.txt"), "utf8")] : [],
        );
        assert.deepEqual(sourceContents, usesSource ? ["old\n"] : [], flow);
        const expectedEntries = usesSource
          ? [basename(privateDirectory), "f.txt"]
          : [basename(privateDirectory)];
        assert.deepEqual((await readdir(directory)).sort(), expectedEntries.sort(), flow);
      });
    }
    for (const flow of [
      "nested",
      "replacement",
      "direct-create",
      "entry-delete",
      "content-move",
    ] as const) {
      await t.test(flow, async () => {
        await verifyRejectedOwner(flow);
      });
    }
  },
);

nodeTest("nested create warns when staging disappears before quarantine precheck", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalLstat = nodeFs.promises.lstat;
    const originalRename = nodeFs.promises.rename;
    const escaped = join(directory, "escaped-staging");
    let stagingChecks = 0;
    let moved = false;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            const [path] = args;
            if (basename(filePath(path)) === "publish" && ++stagingChecks === 6) {
              await originalRename(path, escaped);
              moved = true;
            }
            return originalLstat(...args);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /private staging cleanup was incomplete.*location is uncertain.*may remain linked/s,
        );
      },
    );

    assert(moved);
    const expectedLinks = process.platform === "android" ? 1 : 2;
    assert.equal((await stat(join(directory, "missing/file"))).nlink, expectedLinks);
    assert.equal((await stat(join(escaped, "file"))).nlink, expectedLinks);
  });
});

nodeTest(
  "owner-rejected entries inside the container block container cleanup entirely",
  { skip: typeof process.geteuid !== "function" },
  async () => {
    async function verifyRejectedEntry(rejectedName: string): Promise<void> {
      await inTemporaryDirectory(async (directory) => {
        const originalLstat = nodeFs.promises.lstat;
        let rejectedPath = "";
        let rejectedIdentity: { dev: bigint; ino: bigint } | undefined;
        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "lstat",
              async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                const [path] = args;
                const stats = await originalLstat(...args);
                if (rejectedPath.length === 0 && basename(filePath(path)) === rejectedName) {
                  rejectedPath = filePath(path);
                  if (typeof stats.dev !== "bigint" || typeof stats.ino !== "bigint") {
                    throw new Error(
                      "Owner-rejection fixture requires bigint filesystem identities",
                    );
                  }
                  rejectedIdentity = { dev: stats.dev, ino: stats.ino };
                  return new Proxy(stats, {
                    get(target, property, receiver) {
                      if (property === "uid") {
                        return typeof target.uid === "bigint" ? target.uid + 1n : target.uid + 1;
                      }
                      const value: unknown = Reflect.get(target, property, receiver);
                      return value;
                    },
                  });
                }
                return stats;
              },
            );
          },
          async (module) => {
            await assertFailure(
              module.writeFiles(
                { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
                directory,
              ),
              /owner changed.*left untouched.*container was left untouched/s,
              rejectedName,
            );
          },
        );

        const current = await lstat(rejectedPath, { bigint: true });
        assert(rejectedIdentity);
        assert.equal(current.dev, rejectedIdentity.dev, rejectedName);
        assert.equal(current.ino, rejectedIdentity.ino, rejectedName);
      });
    }
    for (const rejectedName of ["q", "publish"]) {
      await verifyRejectedEntry(rejectedName);
    }
  },
);

nodeTest(
  "unplanned create leaves a rejected temporary directory in place without moving parents",
  { skip: typeof process.geteuid !== "function" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLstat = nodeFs.promises.lstat;
      let rejectedPath = "";
      let rejectedIdentity: { dev: bigint; ino: bigint } | undefined;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              const stats = await originalLstat(...args);
              const name = basename(filePath(path));
              if (
                rejectedPath.length === 0 &&
                name.startsWith(".pi-apply-edits-") &&
                name.endsWith(".tmpdir")
              ) {
                rejectedPath = filePath(path);
                if (typeof stats.dev !== "bigint" || typeof stats.ino !== "bigint") {
                  throw new Error("Owner-rejection fixture requires bigint filesystem identities");
                }
                rejectedIdentity = { dev: stats.dev, ino: stats.ino };
                return new Proxy(stats, {
                  get(target, property, receiver) {
                    if (property === "uid") {
                      return typeof target.uid === "bigint" ? target.uid + 1n : target.uid + 1;
                    }
                    const value: unknown = Reflect.get(target, property, receiver);
                    return value;
                  },
                });
              }
              return stats;
            },
          );
        },
        async (module) => {
          await assert.rejects(
            module.publishNewFile(join(directory, "new-parent", "file"), Buffer.from("x\n")),
            /owner changed.*left untouched/,
          );
        },
      );

      const current = await lstat(rejectedPath, { bigint: true });
      assert(rejectedIdentity);
      assert.equal(current.dev, rejectedIdentity.dev);
      assert.equal(current.ino, rejectedIdentity.ino);
    });
  },
);

nodeTest(
  "partial publication reports a moved staging tree as uncertain",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-staging");
      let movedStaging = "";
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              await originalLink(source, target);
              if (movedStaging.length === 0 && filePath(source).includes(".tmpdir/publish/")) {
                movedStaging = dirname(filePath(source));
                await originalRename(movedStaging, escaped);
              }
              return;
            },
          );
        },
        async (module) => {
          await assertFailure(
            module.writeFiles(
              { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
              directory,
            ),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /location is uncertain.*may remain linked/s);
              assert.doesNotMatch(error.message, /private staging remains at/);
              return true;
            },
          );
        },
      );

      assert(movedStaging.length > 0);
      assert.equal((await stat(join(escaped, "file"))).nlink, 2);
    });
  },
);

nodeTest("staged container disappearance before cleanup returns a warning", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalLstat = nodeFs.promises.lstat;
    const originalRename = nodeFs.promises.rename;
    const escaped = join(directory, "escaped-container");
    const checks = new Map<string, number>();
    let moved = false;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            const [path] = args;
            const name = basename(filePath(path));
            if (name.startsWith(".pi-apply-edits-") && name.endsWith(".tmpdir")) {
              const count = (checks.get(filePath(path)) ?? 0) + 1;
              checks.set(filePath(path), count);
              if (!moved && count === 3) {
                await originalRename(path, escaped);
                moved = true;
              }
            }
            return originalLstat(...args);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/file", content: "ok\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /container disappeared before cleanup.*location is uncertain.*may remain outside.*may not be empty/s,
        );
      },
    );
    assert(moved);
    assert.equal((await stat(escaped)).isDirectory(), true);
  });
});

nodeTest(
  "direct create warns when its temporary link escapes before unlink",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-temporary-link");
      let moved = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                !moved &&
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "entry"
              ) {
                await originalRename(source, escaped);
                moved = true;
              }
              return originalRename(source, target);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "secret\n", mode: "create" }] },
            directory,
          );
          const warnings = singleDetails(result.details).warnings;
          assert.match(
            warnings.join("\n"),
            /temporary link is no longer at.*may remain hard-linked/s,
          );
        },
      );

      assert(moved);
      const target = await stat(join(directory, "file"));
      assert.equal(target.nlink, 2);
      assert.equal(target.ino, (await stat(escaped)).ino);
    });
  },
);

nodeTest("replacement warns when the recovery link escapes before unlink", async () => {
  await inTemporaryDirectory(async (directory) => {
    const target = join(directory, "file");
    const escaped = join(directory, "escaped-recovery");
    await writeFile(target, "old\n");

    const snapshot = await captureSnapshot(target);
    assert(snapshot);
    const warnings = await publishReplacement(snapshot, Buffer.from("new\n"), undefined, {
      beforeRecoveryCleanup: async ({ recovery }) => {
        await rename(recovery, escaped);
      },
    });
    assert.match(
      warnings.join("\n"),
      /recovery link is no longer at.*previous content may remain elsewhere/s,
    );
    assert.equal(await readFile(target, "utf8"), "new\n");
    assert.equal(await readFile(escaped, "utf8"), "old\n");
  });
});

nodeTest(
  "partial publication does not claim absence when staging cannot be inspected",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalLstat = nodeFs.promises.lstat;
      let linkCalls = 0;
      let publicationFailed = false;
      let staging = "";
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              linkCalls += 1;
              staging ||= dirname(filePath(source));
              if (linkCalls === 2) {
                publicationFailed = true;
                throw Object.assign(new Error("injected publication failure"), { code: "EIO" });
              }
              return originalLink(source, target);
            },
          );
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              if (publicationFailed && basename(filePath(path)) === "publish") {
                throw Object.assign(new Error("injected staging inspection failure"), {
                  code: "EACCES",
                });
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          await assertFailure(
            module.writeFiles(
              {
                files: [
                  { path: "missing/a", content: "a\n", mode: "create" },
                  { path: "missing/b", content: "b\n", mode: "create" },
                ],
              },
              directory,
            ),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /could not be verified at.*may remain linked/s);
              assert.doesNotMatch(error.message, /no longer at its recorded path/);
              return true;
            },
          );
        },
      );
      assert((await lstat(staging)).isDirectory());
    });
  },
);

nodeTest("staged container disappearance during rmdir returns a warning", async () => {
  await inTemporaryDirectory(async (directory) => {
    const originalRename = nodeFs.promises.rename;
    const originalRmdir = nodeFs.promises.rmdir;
    const escaped = join(directory, "escaped-container");
    let moved = false;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "rmdir",
          async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
            const [path] = args;
            if (
              !moved &&
              !basename(dirname(filePath(path))).endsWith(".tmpdir") &&
              basename(filePath(path)).endsWith(".tmpdir")
            ) {
              await originalRename(path, escaped);
              moved = true;
            }
            return originalRmdir(...args);
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          { files: [{ path: "missing/file", content: "ok\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /container disappeared during cleanup.*location is uncertain.*may remain outside.*may not be empty/s,
        );
      },
    );
    assert(moved);
    assert.equal((await stat(escaped)).isDirectory(), true);
  });
});

nodeTest(
  "direct create warns when its temporary link escapes after quarantine",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-temporary-link");
      let moved = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              await originalRename(source, target);
              if (
                !moved &&
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "entry"
              ) {
                moved = true;
                await originalRename(target, escaped);
              }
              return;
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "secret\n", mode: "create" }] },
            directory,
          );
          const warnings = singleDetails(result.details).warnings;
          assert.match(
            warnings.join("\n"),
            /temporary link is no longer at.*may remain hard-linked/s,
          );
        },
      );
      assert(moved);
      assert.equal((await stat(join(directory, "file"))).ino, (await stat(escaped)).ino);
    });
  },
);

nodeTest(
  "staged create cleanup reports an escape after its quarantine rename",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-staging");
      let moved = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              await originalRename(source, target);
              if (
                !moved &&
                basename(filePath(source)) === "publish" &&
                basename(filePath(target)) === "q"
              ) {
                moved = true;
                await originalRename(target, escaped);
              }
              return;
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "missing/file", content: "secret\n", mode: "create" }] },
            directory,
          );
          const warnings = singleDetails(result.details).warnings;
          assert.match(
            warnings.join("\n"),
            /changed during quarantine.*location is uncertain.*may remain linked/s,
          );
        },
      );
      assert(moved);
      assert.equal(
        (await stat(join(directory, "missing", "file"))).ino,
        (await stat(join(escaped, "file"))).ino,
      );
    });
  },
);

nodeTest(
  "non-empty temporary directory fails cleanup in place instead of being moved",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const originalRmdir = nodeFs.promises.rmdir;
      let injectedDirectory = "";
      const inject = async (path: string) => {
        if (injectedDirectory.length > 0) {
          return;
        }
        injectedDirectory = path;
        await writeFile(join(path, "concurrent"), "keep\n");
      };
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                !basename(dirname(filePath(source))).endsWith(".tmpdir") &&
                basename(filePath(source)).endsWith(".tmpdir") &&
                basename(filePath(target)) === "entry"
              ) {
                await inject(filePath(source));
              }
              return originalRename(source, target);
            },
          );
          mock.method(
            nodeFs.promises,
            "rmdir",
            async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
              const [path] = args;
              if (
                !basename(dirname(filePath(path))).endsWith(".tmpdir") &&
                basename(filePath(path)).endsWith(".tmpdir")
              ) {
                await inject(filePath(path));
              }
              return originalRmdir(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "ok\n", mode: "create" }] },
            directory,
          );
          const warnings = singleDetails(result.details).warnings;
          assert.match(
            warnings.join("\n"),
            /temporary directory remains.*(?:ENOTEMPTY|not empty)/is,
          );
        },
      );
      assert(injectedDirectory.length > 0);
      assert.equal(await readFile(join(injectedDirectory, "concurrent"), "utf8"), "keep\n");
      assert.equal(await readFile(join(directory, "file"), "utf8"), "ok\n");
    });
  },
);

nodeTest(
  "nested create whose rollback cleanup would exceed the budget is rejected during planning",
  {
    skip:
      process.platform !== "darwin" &&
      process.platform !== "linux" &&
      process.platform !== "android",
  },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const limit = process.platform === "darwin" ? 1024 : 4096;
      const base = await realpath(directory);
      // Long missing root keeps the staged copy of the tree well under the budget while the
      // target itself stays legal; only the rollback quarantine beside the target overflows.
      const root = "r".repeat(255);
      const desiredParent = limit - 33 - 10;
      let remaining = desiredParent - Buffer.byteLength(join(base, root));
      const segments: string[] = [root];
      while (remaining > 0) {
        const length = Math.min(200, remaining - 1 > 0 ? remaining - 1 : 1);
        segments.push("d".repeat(length));
        remaining -= length + 1;
      }
      const target = join(base, ...segments, "f");
      assert(Buffer.byteLength(target) <= limit - 33);
      assert(Buffer.byteLength(dirname(target)) + 67 > limit - 33);

      await assertFailure(
        writeFiles({ files: [{ path: target, content: "x\n", mode: "create" }] }, base),
        /planned staging and cleanup.*No changes were written/s,
      );
      await assert.rejects(lstat(join(base, root)), /ENOENT/);
      assert.deepEqual(
        (await readdir(base)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "near-limit direct create is rejected during planning on supported POSIX platforms",
  {
    skip:
      process.platform !== "darwin" &&
      process.platform !== "linux" &&
      process.platform !== "android",
  },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const limit = process.platform === "darwin" ? 1024 : 4096;
      const desiredLength = limit - 75;
      let ancestor = await realpath(directory);
      let remaining = desiredLength - Buffer.byteLength(ancestor);
      if (remaining % 2 === 1) {
        ancestor = join(ancestor, "xx");
        remaining -= 3;
      }
      while (remaining > 256) {
        ancestor = join(ancestor, "x");
        remaining -= 2;
      }
      ancestor = join(ancestor, "x".repeat(remaining - 1));
      assert.equal(Buffer.byteLength(ancestor), desiredLength);
      await mkdir(ancestor, { recursive: true });
      const target = join(ancestor, "f");

      await assertFailure(
        writeFiles({ files: [{ path: target, content: "secret\n", mode: "create" }] }, directory),
        new RegExp(
          `planned staging and cleanup.*safety margin below PATH_MAX ${limit}.*No changes were written`,
          "s",
        ),
      );
      await assert.rejects(lstat(target), /ENOENT/);
      assert.deepEqual(
        (await readdir(ancestor)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "replacement failure discloses an unverifiable recovery link",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const originalLstat = nodeFs.promises.lstat;
      let failed = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                basename(filePath(source)) === "replacement" &&
                basename(filePath(target)) === "file"
              ) {
                failed = true;
                throw Object.assign(new Error("forced commit failure"), { code: "EACCES" });
              }
              return originalRename(source, target);
            },
          );
          mock.method(
            nodeFs.promises,
            "lstat",
            async (...args: Readonly<Parameters<typeof originalLstat>>) => {
              const [path] = args;
              if (failed && basename(filePath(path)).endsWith(".tmp")) {
                throw Object.assign(new Error("forced verification failure"), { code: "EACCES" });
              }
              return originalLstat(...args);
            },
          );
        },
        async (module) => {
          await writeFile(join(directory, "file"), "before\n");
          await assertFailure(
            module.writeFiles(
              { files: [{ path: "file", content: "after\n", mode: "replace" }] },
              directory,
            ),
            /the pre-edit recovery link's cleanup failed and its final state is unknown; it may remain at .* or elsewhere, possibly hard-linked to the target, or only leftover temporary directories may remain/s,
          );
        },
      );
      assert(failed);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "before\n");
    });
  },
);

nodeTest(
  "successful create discloses an unverifiable temporary link",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalMkdir = nodeFs.promises.mkdir;
      let published = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              await originalLink(source, target);
              if (
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "file"
              ) {
                published = true;
              }
              return;
            },
          );
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              const [path] = args;
              if (published && basename(filePath(path)).endsWith(".tmpdir")) {
                throw Object.assign(new Error("forced quarantine failure"), { code: "EACCES" });
              }
              return originalMkdir(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "secret\n", mode: "create" }] },
            directory,
          );
          const warnings = singleDetails(result.details).warnings;
          assert.match(
            warnings.join("\n"),
            /temporary link's cleanup failed and its final state is unknown; it may remain at .* or elsewhere, possibly hard-linked to the created file, or only leftover temporary directories may remain/s,
          );
        },
      );
      assert(published);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "secret\n");
      assert.equal((await stat(join(directory, "file"))).nlink, 2);
    });
  },
);

nodeTest(
  "post-unlink quarantine failure reports unknown state, not a retained link",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalRmdir = nodeFs.promises.rmdir;
      let published = false;
      let forced = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              await originalLink(source, target);
              if (
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "file"
              ) {
                published = true;
              }
              return;
            },
          );
          mock.method(
            nodeFs.promises,
            "rmdir",
            async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
              const [path] = args;
              // The entry is already verified, quarantined, and unlinked; only the empty
              // quarantine directory removal fails. The warning must not claim the link remains.
              if (published && !forced && basename(filePath(path)).endsWith(".tmpdir")) {
                forced = true;
                throw Object.assign(new Error("forced quarantine directory failure"), {
                  code: "EACCES",
                });
              }
              return originalRmdir(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "file", content: "secret\n", mode: "create" }] },
            directory,
          );
          const warnings = singleDetails(result.details).warnings;
          assert.match(
            warnings.join("\n"),
            /temporary link's cleanup failed and its final state is unknown.*or only leftover temporary directories may remain/s,
          );
        },
      );
      assert(forced);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "secret\n");
      // The temporary link really was removed; only directories linger. nlink must be 1.
      assert.equal((await stat(join(directory, "file"))).nlink, 1);
    });
  },
);

nodeTest("create succeeds when realpath is unavailable for every ancestor", async () => {
  await inTemporaryDirectory(async (unresolved) => {
    // Resolve first: the walk crosses every ancestor, and a real symlink like /var would
    // correctly fail the dangling-link check before the root terminator is reached.
    const directory = await realpath(unresolved);
    const originalRealpath = nodeFs.promises.realpath;
    let walked = false;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "realpath",
          async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
            const [path] = args;
            // Fail every ancestor during key discovery so the walk reaches the root terminator;
            // later callers (planning, Pi's queue) see the real filesystem again.
            if (!walked) {
              if (dirname(filePath(path)) === filePath(path)) {
                walked = true;
              }
              throw Object.assign(new Error("forced missing"), { code: "ENOENT" });
            }
            return originalRealpath(...args);
          },
        );
      },
      async (module) => {
        // Forces mutationQueueKeys onto its root-terminator branch: every ancestor, including
        // the filesystem root, reports missing, so the exact resolved path is the queue key.
        const result = await module.writeFiles(
          { files: [{ path: "sub/file.txt", content: "rooted\n", mode: "create" }] },
          directory,
        );
        assert.equal(singleDetails(result.details).operation, "create");
      },
    );
    assert(walked);
    assert.equal(await readFile(join(directory, "sub", "file.txt"), "utf8"), "rooted\n");
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.startsWith(".pi-apply-edits-")),
      [],
    );
  });
});

nodeTest("batch ancestor rejection survives realpath loss on every ancestor", async () => {
  await inTemporaryDirectory(async (unresolved) => {
    const directory = await realpath(unresolved);
    const originalRealpath = nodeFs.promises.realpath;
    let rootMisses = 0;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "realpath",
          async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
            const [path] = args;
            // Both batch entries must walk to the root terminator, so keep failing until the
            // second walk arrives there; the corrupted-key regression only shows on that branch.
            if (rootMisses < 2) {
              if (dirname(filePath(path)) === filePath(path)) {
                rootMisses += 1;
              }
              throw Object.assign(new Error("forced missing"), { code: "ENOENT" });
            }
            return originalRealpath(...args);
          },
        );
      },
      async (module) => {
        await assertFailure(
          module.writeFiles(
            {
              files: [
                { path: "a", content: "parent\n", mode: "create" },
                { path: join("a", "b"), content: "child\n", mode: "create" },
              ],
            },
            directory,
          ),
          /is nested under files\[0\].*cannot target a path and one of its ancestors/s,
        );
      },
    );
    assert.equal(rootMisses, 2);
    await assert.rejects(lstat(join(directory, "a")), /ENOENT/);
  });
});

for (const linkCode of ["EIO", "EACCES"]) {
  nodeTest(
    `${linkCode === "EIO" ? "create failure" : "exclusive-create fallback success"} discloses an unverifiable temporary file`,
    { skip: process.platform === "android" },
    async () => {
      await inTemporaryDirectory(async (directory) => {
        const originalLink = nodeFs.promises.link;
        const originalLstat = nodeFs.promises.lstat;
        let failed = false;
        await withRacingFileSystem(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "link",
              async (...args: Readonly<Parameters<typeof originalLink>>) => {
                const [source] = args;
                if (basename(filePath(source)) === "create") {
                  failed = true;
                  throw Object.assign(new Error("forced link failure"), { code: linkCode });
                }
                return originalLink(...args);
              },
            );
            mock.method(
              nodeFs.promises,
              "lstat",
              async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                const [path] = args;
                if (failed && basename(filePath(path)) === "create") {
                  throw Object.assign(new Error("forced verification failure"), { code: "EACCES" });
                }
                return originalLstat(...args);
              },
            );
          },
          async () => {
            const operation = writeFiles(
              { files: [{ path: "file", content: "secret\n", mode: "create" }] },
              directory,
            );
            if (linkCode === "EIO") {
              // Exhaustive link-error variants reject EIO without publishing, or verify the EACCES fallback below.
              // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
              await assertFailure(
                operation,
                /the temporary create file's cleanup failed and its final state is unknown; it may remain at .* or elsewhere, or only leftover temporary directories may remain/s,
              );
              // Exhaustive link-error variants must leave no target when EIO prevents publication.
              // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
              await assert.rejects(lstat(join(directory, "file")), /ENOENT/);
            } else {
              const result = await operation;
              // Exhaustive link-error variants verify the exclusive-write fallback's published bytes.
              // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
              assert.equal(await readFile(join(directory, "file"), "utf8"), "secret\n");
              // Exhaustive link-error variants must disclose the fallback publication mechanism.
              // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
              assert.match(result.summary, /used exclusive write publication/);
              // Exhaustive link-error variants must disclose uncertain temporary-link cleanup.
              // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
              assert.match(
                result.summary,
                /temporary link's cleanup failed and its final state is unknown/,
              );
            }
          },
        );
        assert(failed);
      });
    },
  );
}

nodeTest("create failure discloses an escaped temporary file", async () => {
  await inTemporaryDirectory(async (directory) => {
    const escaped = join(directory, "escaped-temporary");

    await assert.rejects(
      publishNewFile(join(directory, "file"), Buffer.from("secret\n"), undefined, undefined, {
        beforeFilePublish: async ({ temporary }) => {
          await rename(temporary, escaped);
        },
      }),
      /temporary create file is no longer at.*content may remain elsewhere/s,
    );
    assert.equal(await readFile(escaped, "utf8"), "secret\n");
    await assert.rejects(lstat(join(directory, "file")), /ENOENT/);
  });
});

nodeTest(
  "replacement failure discloses an escaped recovery link",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "file");
      const escaped = join(directory, "escaped-recovery");
      await writeFile(target, "old\n");

      const snapshot = await captureSnapshot(target);
      assert(snapshot);
      const controller = new AbortController();
      await assert.rejects(
        publishReplacement(snapshot, Buffer.from("new\n"), controller.signal, {
          beforeRename: async () => {
            const recoveryName = (await readdir(directory)).find((name) => name.endsWith(".tmp"));
            assert(recoveryName !== undefined && recoveryName.length > 0);
            await rename(join(directory, recoveryName), escaped);
            controller.abort();
          },
        }),
        /recovery link is no longer at.*target may remain hard-linked/s,
      );
      assert.equal(await readFile(target, "utf8"), "old\n");
      assert.equal((await stat(target)).nlink, 2);
      assert.equal((await stat(target)).ino, (await stat(escaped)).ino);
    });
  },
);

nodeTest(
  "batch failure preserves warnings from completed files",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-temporary-link");
      const controller = new AbortController();
      let moved = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                !moved &&
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "entry"
              ) {
                await originalRename(source, escaped);
                moved = true;
                controller.abort();
              }
              return originalRename(source, target);
            },
          );
        },
        async (module) => {
          await assertFailure(
            module.writeFiles(
              {
                files: [
                  { path: "first", content: "secret\n", mode: "create" },
                  { path: "second", content: "second\n", mode: "create" },
                ],
              },
              directory,
              controller.signal,
            ),
            /Earlier warnings from completed files:.*may remain hard-linked/s,
          );
        },
      );
      assert(moved);
      assert.equal((await stat(join(directory, "first"))).ino, (await stat(escaped)).ino);
    });
  },
);

nodeTest(
  "summary deduplicates repeated warnings so unique ones stay visible",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          writeFile(join(directory, `existing-${index}`), "a"),
        ),
      );
      const canonicalDirectory = await realpath(directory);
      const directorySyncFailure = "forced directory fsync failure";
      const originalOpen = nodeFs.promises.open;
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-temporary-link");
      let moved = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const [path] = args;
              const handle = await originalOpen(...args);
              if (filePath(path) === canonicalDirectory) {
                mock.method(handle, "sync", async () => {
                  throw Object.assign(new Error(directorySyncFailure), { code: "EIO" });
                });
              }
              return handle;
            },
          );
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                !moved &&
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "entry"
              ) {
                await originalRename(source, escaped);
                moved = true;
              }
              return originalRename(source, target);
            },
          );
        },
        async (module) => {
          const files: Array<WriteFilesRequest["files"][number]> = Array.from(
            { length: 4 },
            (_, index) => ({
              path: `existing-${index}`,
              content: "ab",
              mode: "replace",
            }),
          );
          files.push({ path: "created", content: "secret\n", mode: "create" });
          const result = await module.writeFiles({ files }, directory);
          assert("files" in result.details);
          const repeatedWarnings = result.details.files
            .flatMap((file) => file.warnings)
            .filter((warning) => warning.includes(directorySyncFailure));
          assert.equal(repeatedWarnings.length, files.length);
          assert.equal(new Set(repeatedWarnings).size, 1);
          assert.equal(result.summary.split(directorySyncFailure).length - 1, 1);
          assert.match(result.summary, /may remain hard-linked/);
          assert.doesNotMatch(result.summary, / more\b/);
        },
      );
      assert(moved);
    });
  },
);

nodeTest(
  "multi-file planning failures commit valid files and report every failing file together",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await Promise.all([
        writeFile(join(directory, "ok.txt"), "before\n"),
        writeFile(join(directory, "bad-1.txt"), "actual one\n"),
        writeFile(join(directory, "bad-2.txt"), "actual two\n"),
      ]);
      const result = await replaceTextInFiles(
        {
          files: [
            { path: "ok.txt", edits: [{ oldText: "before", newText: "after" }] },
            { path: "bad-1.txt", edits: [{ oldText: "missing one", newText: "x" }] },
            { path: "bad-2.txt", edits: [{ oldText: "missing two", newText: "y" }] },
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.details.error, /Applied 1\/3 files \(ok\.txt\); 2 files failed/);
      assert.match(result.details.error, /files\[1\]: Could not find edits\[0\]\.oldText/);
      assert.match(result.details.error, /files\[2\]: Could not find edits\[0\]\.oldText/);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(join(directory, "ok.txt"))]);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "failed", "failed"],
      );
      assert.equal(await readFile(join(directory, "ok.txt"), "utf8"), "after\n");
      assert.equal(await readFile(join(directory, "bad-1.txt"), "utf8"), "actual one\n");
      assert.equal(await readFile(join(directory, "bad-2.txt"), "utf8"), "actual two\n");
    });
  },
);

nodeTest(
  "indent-normalized matching works on 250 KB files with multi-line blocks without skipping",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "medium.ts");
      const rows = Array.from({ length: 25 }, (_, index) => `const line_${index} = ${index};`);
      const actual = rows.map((row) => `    ${row}`).join("\n");
      const padding = ("// filler ".padEnd(100, "x") + "\n").repeat(2_500);
      await writeFile(path, `${padding}${actual}\n`);
      const result = await replaceTextInFiles(
        {
          files: [
            { path, edits: [{ oldText: rows.join("\n"), newText: "const replaced = true;" }] },
          ],
        },
        directory,
      );
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(result.details.files[0]?.matches[0]?.strategy, "indent-normalized");
      assert.equal(await readFile(path, "utf8"), `${padding}    const replaced = true;\n`);
    });
  },
);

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
