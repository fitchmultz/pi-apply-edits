import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { isRecord } from "../src/editing/contracts.ts";
import { createEditingTools, EDITING_TOOL_NAMES } from "../src/tools.ts";
import { toolResult } from "../src/tool-results.ts";
import { harness, patch, renderContext } from "./extension-harness.ts";
import { runtimeWorkspace } from "./runtime-support.ts";
import { EXPAND_HINT, fixtureTheme, resultCard } from "./extension-visual.ts";

function firstStructuredFile(receipt: unknown): Readonly<Record<string, unknown>> {
  assert(isRecord(receipt));
  const files = receipt["files"];
  assert(Array.isArray(files));
  const file: unknown = files[0];
  assert(isRecord(file));
  return file;
}

nodeTest("blank tool text falls back to the structured failure summary", () => {
  const result = toolResult({
    summary: " \t\n",
    details: { error: "Nothing was written", modifiedFiles: [], files: [] },
  });
  assert.equal(result.isError, true);
  assert.match(result.structuredContent.summary, /verified committed paths/);
  assert.deepEqual(result.content, [{ type: "text", text: result.structuredContent.summary }]);
});

nodeTest(
  "bounded preview is byte-for-byte Pi truncateHead across file, line and UTF-8 boundaries",
  () => {
    const limit = 50 * 1024;
    const cases = [
      ["", ""],
      ["a", "x\n\n", "b", "two\n"],
      ["p", "x".repeat(limit - 2)],
      ["p", "x".repeat(limit - 1)],
      ["a", "🌵".repeat(12799) + "xxx🌵"],
      ["p", "row\n".repeat(2_000), "q", "tail"],
      ["a".repeat(limit + 1), "tail"],
    ];
    const previews = cases.map((parts) => {
      const files = [];
      for (let i = 0; i < parts.length; i += 2) {
        files.push({
          path: parts[i] ?? "",
          diff: parts[i + 1] ?? "",
          diffTruncated: false,
          operation: "edit" as const,
          status: "unattempted" as const,
          editsRequested: 1,
          editsApplied: 0,
          warnings: [],
          matches: [],
        });
      }
      const expected = truncateHead(
        files
          .filter((f) => f.diff !== "")
          .map((f) => `${f.path}\n${f.diff}`)
          .join("\n"),
      );
      const actual = toolResult({
        summary: "ok",
        details: { preview: true, modifiedFiles: [], files },
      });
      const suffix = expected.truncated
        ? "\n[Preview truncated. Inspect per-file generated diffs in direct details or nested receipts; diffTruncated marks omitted diffs.]"
        : "";
      return { actual: actual.content[1]?.text ?? "", expected: expected.content + suffix };
    });
    assert.deepEqual(
      previews.map((p) => p.actual),
      previews.map((p) => p.expected),
    );
  },
);

nodeTest(
  "preview rendering preserves unchanged, planned, failed, and unattempted file outcomes without writes",
  async (t) => {
    const workspace = await runtimeWorkspace(t, "pi-edit-preview-");
    const directory = workspace.root;
    const [apply, , write] = createEditingTools();
    const fixture = await harness(t, EDITING_TOOL_NAMES, false, workspace);
    const ctx = fixture.session.extensionRunner.createToolContext(
      "preview",
      fixture.session.extensionRunner.createContext().signal,
    );
    await Promise.all(
      ["same", "planned"].map((path) => writeFile(join(directory, path), "before\n")),
    );
    const mixed = await write.execute(
      "mixed-preview",
      {
        files: [
          { path: "same", content: "before\n", mode: "replace" },
          { path: "planned", content: "after\n", mode: "replace" },
        ],
        preview: true,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(mixed.isError, false);
    assert(mixed.details !== undefined);
    assert.equal(mixed.details.error, undefined);
    assert.deepEqual(
      mixed.details.files.map((file) => file.status),
      ["unchanged", "unattempted"],
    );
    const failed = await apply.execute(
      "failed-preview",
      {
        input:
          "*** Begin Patch\n*** Update File: planned\n@@\n-before\n+after\n" +
          "*** Update File: same\n@@\n-missing\n+after\n" +
          "*** Add File: unreached\n+never written\n*** End Patch",
        preview: true,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(failed.isError, true);
    assert(failed.details !== undefined);
    assert.notEqual(failed.details.error, undefined);
    assert.deepEqual(
      failed.details.files.map((file) => file.status),
      ["unattempted", "failed", "unattempted"],
    );
    assert.equal(failed.details.files[0]?.preview, true);
    assert.partialDeepStrictEqual(failed.structuredContent, {
      files: [
        { editsRequested: 1, bytesBefore: 7, bytesAfter: 6 },
        { editsRequested: 1, editsApplied: 0, bytesBefore: 7 },
        { editsRequested: 1, bytesBefore: 0, bytesAfter: 14 },
      ],
    });
    const failedFile = failed.details.files[2];
    assert(failedFile !== undefined);
    assert.equal(failedFile.preview, true);
    await mkdir(join(directory, "dir-entry"));
    const halted = await apply.execute(
      "halted-preview",
      {
        input:
          "*** Begin Patch\n*** Update File: planned\n@@\n-before\n+after\n" +
          "*** Delete File: dir-entry\n" +
          "*** Add File: unreached\n+never written\n*** End Patch",
        preview: true,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(halted.isError, true);
    assert(halted.details !== undefined);
    assert.equal(Object.hasOwn(halted.details.files[2] ?? {}, "preview"), false);
    assert.equal(halted.details.files[2]?.editsRequested, 1);
    assert.equal(Object.hasOwn(halted.details.files[2], "bytesBefore"), false);
    assert.equal(Object.hasOwn(halted.details.files[2], "bytesAfter"), false);
    const theme = fixtureTheme(fixture.session);
    const writeTool = fixture.tools.get("write_files");
    assert(writeTool);
    assert.equal(
      resultCard(writeTool, mixed, { expanded: false, theme, cwd: directory }),
      `◇ Would rewrite 1 file +1 -1: planned. No files written.\n${EXPAND_HINT}`,
    );
    const cases: readonly {
      readonly tool: typeof write | typeof apply;
      readonly result: typeof mixed;
      readonly labels: readonly string[];
      readonly forbidden: readonly string[];
    }[] = [
      {
        tool: write,
        result: mixed,
        labels: ["same (no_change; unchanged)", "planned (rewrite; planned preview) +1 -1"],
        forbidden: [],
      },
      {
        tool: apply,
        result: failed,
        labels: [
          "planned (patch; planned preview)",
          "same (patch; failed preview)",
          "unreached (create; planned preview)",
        ],
        forbidden: [],
      },
      {
        tool: apply,
        result: halted,
        labels: [
          "planned (patch; planned preview)",
          "dir-entry (delete; failed preview)",
          "unreached (create; unattempted preview)",
        ],
        forbidden: ["unreached(create;plannedpreview)"],
      },
    ];
    for (const { tool, result, labels, forbidden } of cases) {
      const details = result.details;
      assert(details !== undefined);
      assert.equal(details.preview, true);
      assert.deepEqual(details.modifiedFiles, []);
      const render = tool.renderResult;
      assert(render);
      for (const width of [120, 32]) {
        const lines = render(
          result,
          { expanded: true, isPartial: false },
          theme,
          renderContext(directory, result.isError),
        ).render(width);
        for (const line of lines) {
          assert(visibleWidth(line) <= width);
        }
        const text = stripTerminalSequences(lines.join("")).replace(/\s+/g, "");
        for (const disallowed of forbidden) {
          assert(!text.includes(disallowed), lines.join("\n"));
        }
        for (const label of labels) {
          assert(text.includes(label.replace(/\s+/g, "")), lines.join("\n"));
        }
      }
    }
    assert.equal(await readFile(join(directory, "same"), "utf8"), "before\n");
    assert.equal(await readFile(join(directory, "planned"), "utf8"), "before\n");
    assert.deepEqual((await readdir(directory)).sort(), ["dir-entry", "planned", "same"]);
  },
);

for (const name of ["replace_text", "apply_patch"]) {
  nodeTest(
    `${name} reports a committed correction once even when another file fails`,
    async (t) => {
      const { session, tools } = await harness(t);
      const ctx = session.extensionRunner.createToolContext(
        "partial",
        session.extensionRunner.createContext().signal,
      );
      const [apply, replace] = createEditingTools();
      const changed = join(ctx.cwd, "changed.txt");
      const failed = join(ctx.cwd, "failed.txt");
      await writeFile(changed, "  old\n");
      await writeFile(failed, "other\n");
      const result =
        name === "replace_text"
          ? await replace.execute(
              "partial",
              {
                files: [
                  { path: "changed.txt", edits: [{ oldText: "      old", newText: "      new" }] },
                  { path: "failed.txt", edits: [{ oldText: "absent", newText: "new" }] },
                ],
              },
              undefined,
              undefined,
              ctx,
            )
          : await apply.execute(
              "partial",
              {
                input:
                  "*** Begin Patch\n*** Update File: changed.txt\n@@\n-      old\n+      new\n" +
                  "*** Update File: failed.txt\n@@\n-absent\n+new\n*** End Patch",
              },
              undefined,
              undefined,
              ctx,
            );
      assert.equal(result.isError, true);
      const error = result.details?.error;
      assert(error !== undefined);
      assert.match(error, /^Applied 1\/2 files \(changed\.txt\).*Retry only the failed file:/);
      assert.deepEqual(result.content, [{ type: "text", text: error }]);
      const tool = tools.get(name);
      assert(tool);
      const theme = fixtureTheme(session);
      assert.match(
        resultCard(tool, result, { expanded: false, theme, cwd: ctx.cwd }),
        /^✗ Applied 1\/2 files \(changed\.txt\)/,
      );
      assert.partialDeepStrictEqual(result.structuredContent, {
        summary:
          "Editing partially failed (1 verified committed path). files[1] failed. Inspect error before retrying.",
        error,
        modifiedFiles: [changed],
        files: [
          { status: "applied", editsRequested: 1, editsApplied: 1 },
          { status: "failed", editsRequested: 1, editsApplied: 0, bytesBefore: 6 },
        ],
      });
      assert.equal(
        await readFile(changed, "utf8"),
        name === "replace_text" ? "  new\n" : "      new\n",
      );
      assert.equal(await readFile(failed, "utf8"), "other\n");
      const correction =
        name === "replace_text" ? "edits[0] used indent-normalized" : "matches[0] used whitespace";
      assert(error.includes(`changed.txt: ${correction} matching (start line 1)`), error);
      assert.equal(error.match(/used \S+ matching/g)?.length, 1);
    },
  );
}

nodeTest(
  "tools return bounded preview text, full expanded diffs, and truthful receipts",
  async (t) => {
    const workspace = await runtimeWorkspace(t, "pi-edit-tools-");
    const directory = workspace.root;
    const [apply, replace, write] = createEditingTools();
    const fixture = await harness(
      t,
      ["read", "edit", "write", ...EDITING_TOOL_NAMES],
      false,
      workspace,
    );
    const ctx = fixture.session.extensionRunner.createToolContext(
      "fixture",
      fixture.session.extensionRunner.createContext().signal,
    );
    const renderWrite = write.renderResult;
    const renderApply = apply.renderResult;
    assert(renderWrite);
    assert(renderApply);
    const body = `${`${"x".repeat(300)}\n`.repeat(200)}FINAL-LINE\n`;
    const preview = await write.execute(
      "preview",
      { files: [{ path: "new", content: body, mode: "create" }], preview: true },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(preview.details?.preview, true);
    assert.notEqual(preview.details, undefined);
    assert.deepEqual(preview.details.modifiedFiles, []);
    assert.deepEqual(await readdir(directory), []);
    assert.match(
      preview.content[1]?.type === "text" ? preview.content[1].text : "",
      /Preview truncated/,
    );
    assert.partialDeepStrictEqual(preview.structuredContent, {
      summary: "Would create 1 file (+201/-0): new. No files written.",
      preview: true,
      modifiedFiles: [],
      previewDiffTruncated: true,
    });
    assert.match(preview.details.files[0]?.diff ?? "", /FINAL-LINE/);
    const omitted = await write.execute(
      "omitted-preview",
      {
        files: [{ path: "omitted", content: "line\n".repeat(20_001), mode: "create" }],
        preview: true,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(omitted.isError, false);
    assert.partialDeepStrictEqual(omitted.structuredContent, {
      preview: true,
      modifiedFiles: [],
      previewDiffTruncated: true,
    });
    const omittedFile = firstStructuredFile(omitted.structuredContent);
    const diff = omittedFile["diff"];
    assert(typeof diff === "string");
    assert.match(diff, /Diff omitted/);
    assert.equal(omittedFile["diffTruncated"], true);
    assert.equal(Object.hasOwn(omittedFile, "addedLines"), false);
    assert.equal(Object.hasOwn(omittedFile, "deletedLines"), false);
    assert.deepEqual(await readdir(directory), []);
    const theme = fixtureTheme(fixture.session);
    const expanded = renderWrite(
      preview,
      { expanded: true, isPartial: false },
      theme,
      renderContext(directory),
    ).render(80);
    assert(expanded.some((line) => line.includes("FINAL-LINE")));
    for (const line of expanded) {
      assert(visibleWidth(line) <= 80);
    }
    const collapsed = renderWrite(
      preview,
      { expanded: false, isPartial: false },
      theme,
      renderContext(directory),
    ).render(80);
    assert(!collapsed.some((line) => line.includes("FINAL-LINE")));

    const written = await write.execute(
      "create",
      { files: [{ path: "new", content: body, mode: "create" }] },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(written.isError, false);
    assert.equal(await readFile(join(directory, "new"), "utf8"), body);
    assert.partialDeepStrictEqual(written.structuredContent, {
      summary: "Created 1 file (+201/-0): new.",
      modifiedFiles: [join(directory, "new")],
      files: [{ path: join(directory, "new"), status: "applied", addedLines: 201 }],
    });
    assert.match(written.details?.files[0]?.diff ?? "", /FINAL-LINE/);

    await writeFile(join(directory, "file"), "before\n");
    const result = await apply.execute(
      "apply",
      { input: patch("file") },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(await readFile(join(directory, "file"), "utf8"), "after\n");
    assert.deepEqual(result.details?.modifiedFiles, [join(directory, "file")]);
    assert.equal(result.details.files.at(0)?.status, "applied");
    // A result hook may mutate details; the structured receipt must not share its arrays.
    const fileReceipt = result.details.files.at(0);
    const match = fileReceipt?.matches.at(0);
    assert(fileReceipt);
    assert(match);
    const structured = JSON.stringify(result.structuredContent);
    result.details.modifiedFiles.push("hook path");
    match.lines.push(0);
    fileReceipt.warnings.push("hook warning");
    assert.equal(JSON.stringify(result.structuredContent), structured);
    assert.match(structured, /"strategy":"exact"/);
    await writeFile(join(directory, "targeted"), "before\n");
    const targeted = await replace.execute(
      "targeted",
      { files: [{ path: "targeted", edits: [{ oldText: "before", newText: "after" }] }] },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(targeted.isError, false);
    const matches = firstStructuredFile(targeted.structuredContent)["matches"];
    assert(Array.isArray(matches));
    const structuredMatch: unknown = matches[0];
    assert(isRecord(structuredMatch));
    assert.equal(Object.hasOwn(structuredMatch, "linesTruncated"), false);
    const failed = await apply.execute(
      "fail",
      { input: patch("file", "missing") },
      undefined,
      undefined,
      ctx,
    );
    assert(failed.details !== undefined);
    assert.notEqual(failed.details.error, undefined);
    assert.equal(failed.isError, true);
    assert.partialDeepStrictEqual(failed.structuredContent, {
      summary:
        "Editing failed (0 verified committed paths). files[0] failed. Inspect error before retrying.",
      error: failed.details.error,
      modifiedFiles: [],
      files: [{ path: join(directory, "file"), status: "failed" }],
    });
    assert.deepEqual(failed.details.modifiedFiles, []);
    const failureView = renderApply(
      failed,
      { expanded: false, isPartial: false },
      theme,
      renderContext(directory, true),
    )
      .render(100)
      .join("\n");
    assert.match(failureView, /✗/);
    assert.doesNotMatch(failureView, /✓/);

    const nativeRealpath = fs.realpath;
    let resolutions = 0;
    t.mock.method(fs, "realpath", async (...args: Readonly<Parameters<typeof fs.realpath>>) => {
      const [path, options] = args;
      if (path === join(directory, "file") && ++resolutions === 2) {
        throw new Error("");
      }
      return nativeRealpath(path, options);
    });
    syncBuiltinESMExports();
    try {
      // Discovery succeeds, but Pi's subsequent queue acquisition rejects with an
      // empty-message error. Error presence, not message truthiness, owns the flag.
      const queueFailure = await write.execute(
        "queue-fail",
        {
          files: [{ path: join(directory, "file"), content: "must not write", mode: "replace" }],
        },
        undefined,
        undefined,
        ctx,
      );
      assert(queueFailure.details !== undefined);
      assert.equal(queueFailure.details.error, "");
      assert.equal(queueFailure.isError, true);
      assert.deepEqual(queueFailure.details.modifiedFiles, []);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "after\n");
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);

nodeTest("details and structuredContent omit undefined fields at every level", () => {
  const result = toolResult({
    summary: "ok",
    details: {
      error: undefined,
      modifiedFiles: ["/work/file"],
      files: [
        {
          path: "/work/file",
          moveTo: undefined,
          operation: "edit",
          status: "applied",
          editsRequested: 1,
          editsApplied: 1,
          matches: [
            { index: 0, strategy: "exact", replacements: 1, lines: [1], linesTruncated: undefined },
          ],
          diff: "-before\n+after",
          diffTruncated: false,
          warnings: [],
        },
      ],
    },
  });
  for (const value of [result.details, result.structuredContent]) {
    assert.deepEqual(value, JSON.parse(JSON.stringify(value)));
  }
});

nodeTest(
  "failed receipts keep requested counts and distinguish empty from unmeasured files",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext(
      "failed",
      session.extensionRunner.createContext().signal,
    );
    const [, replace, write] = createEditingTools();
    const source = "\uFEFFfirst\n雪\n雪\n";
    const path = "source.txt";
    await writeFile(join(ctx.cwd, path), source);
    await writeFile(join(ctx.cwd, "empty"), "");
    const result = await replace.execute(
      "failed",
      {
        files: [
          {
            path,
            edits: [
              { oldText: "first", newText: "longer" },
              { oldText: "雪", newText: "changed" },
            ],
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.match(result.details?.error ?? "", /edits\[1\].oldText matched 2 locations/);
    const expected = {
      status: "failed",
      editsRequested: 2,
      editsApplied: 0,
      bytesBefore: Buffer.byteLength(source),
    };
    assert(result.details);
    for (const file of [result.details.files[0], firstStructuredFile(result.structuredContent)]) {
      assert(file);
      assert.partialDeepStrictEqual(file, expected);
      assert.equal(Object.hasOwn(file, "bytesAfter"), false);
    }
    const refused = await write.execute(
      "refused",
      {
        files: [
          { path: "empty", mode: "create", content: "not written" },
          { path: "absent", mode: "replace", content: "not written" },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.partialDeepStrictEqual(refused.details?.files[0], {
      status: "failed",
      editsRequested: 1,
      editsApplied: 0,
      bytesBefore: 0,
    });
    assert.equal(refused.details?.files[1]?.status, "failed");
    assert.equal(Object.hasOwn(refused.details.files[1], "bytesBefore"), false);
    assert.equal(Object.hasOwn(refused.details.files[1], "bytesAfter"), false);
    assert.equal(await readFile(join(ctx.cwd, path), "utf8"), source);
    assert.equal(await readFile(join(ctx.cwd, "empty"), "utf8"), "");
  },
);
