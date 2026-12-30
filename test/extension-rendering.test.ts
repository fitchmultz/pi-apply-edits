import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import { test as nodeTest } from "node:test";
import nodeUtil from "node:util";
import {
  initTheme,
  truncateHead,
  type AgentToolResult,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import { createEditingTools, EDITING_TOOL_NAMES } from "../src/tools.ts";
import {
  abbreviateHomePath,
  displayToolPath,
  sanitizeTerminalText,
} from "../src/tool-rendering.ts";
import { toolResult } from "../src/tool-results.ts";
import { firstStructuredFile, harness, patch, renderContext } from "./extension-harness.ts";

const EXPAND_HINT = "(app.tools.expand to expand)";

/** The result part of a tool card, drawn the way Pi calls the registered renderer. */
function resultCard(
  tool: ToolDefinition<TSchema, unknown, unknown>,
  result: Readonly<{
    content: readonly AgentToolResult<unknown>["content"][number][];
    details: unknown;
    isError?: boolean | undefined;
  }>,
  view: Readonly<{ expanded: boolean; theme: Theme; cwd: string }>,
): string {
  const render = tool.renderResult;
  assert(render);
  return render(
    { content: [...result.content], details: result.details },
    { expanded: view.expanded, isPartial: false },
    view.theme,
    renderContext(view.cwd, result.isError === true, view.expanded),
  )
    .render(200)
    .map((line) => stripTerminalSequences(line).trimEnd())
    .join("\n");
}

// Recorded on 2026-11-02. The model sent `files` as a JSON string of the array (1,075 characters;
// shortened here), `prepareArguments` refused the call, and Pi built the result itself.
const refusedCall = {
  arguments: { files: '[{"path":"a.txt","edits":[{"oldText":"a","newText":"b"}]}]' },
  result: {
    role: "toolResult",
    toolCallId: "chatcmpl-tool-af8c930205dcb6ab",
    toolName: "replace_text",
    content: [{ type: "text", text: "files must be an array" }],
    details: {},
    isError: true,
    timestamp: 1_793_587_783_724,
  },
} as const;

nodeTest(
  "result cards reuse wrapping, refresh in-place receipt edits and reset after progress",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("draw", undefined);
    const [, , write] = createEditingTools(() => ctx.cwd);
    const result = await write.execute(
      "draw",
      {
        files: [{ path: "card", mode: "create", content: "before\n" }],
        preview: true,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.details?.error, undefined);
    assert.deepEqual(result.details?.modifiedFiles, []);
    const file = result.details.files[0];
    assert(file && write.renderResult);
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const options = { expanded: true, isPartial: false };
    const lastComponent = write.renderResult(result, options, theme, renderContext(ctx.cwd));
    const context = { ...renderContext(ctx.cwd), lastComponent };
    const lines = lastComponent.render(100);
    assert.match(lines.join(""), /\+before/);
    const redraw = write.renderResult(result, options, theme, context);
    assert.equal(redraw, lastComponent);
    assert.equal(redraw.render(100), lines);
    file.diff = "@@ -1 +1 @@\n+after\n";
    const updated = write.renderResult(result, options, theme, context);
    assert.equal(updated, lastComponent);
    assert.match(updated.render(100).join(""), /\+after/);
    const collapsed = write.renderResult(result, { ...options, expanded: false }, theme, {
      ...context,
      keyHint: () => "Alt-V",
    });
    assert.equal(collapsed, lastComponent);
    assert.match(collapsed.render(100).join(""), /Alt-V/);
    const progress = write.renderResult(
      { content: [], details: undefined },
      { ...options, isPartial: true },
      theme,
      context,
    );
    assert.equal(progress, lastComponent);
    assert.match(progress.render(100).join(""), /Planning changes/);
    assert.match(
      write.renderResult(result, options, theme, context).render(100).join(""),
      /\+after/,
    );
  },
);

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
      ["path", ""],
      ["a", "one\n", "b", "two\n"],
      ["a", "x\n\n", "b", "y"],
      ["a".repeat(limit + 1), "tail"],
      ["a".repeat(limit), "tail"],
      ["a", "🌵".repeat(limit)],
      ...[-2, -1, 0, 1, 2].flatMap((offset) => [
        ["p", "x".repeat(limit - 2 + offset)],
        ["p", "x".repeat(limit - 3 + offset) + "\n", "q", "tail"],
        ["p", "🌵".repeat(12799) + "x".repeat(2 + offset)],
        ["p", "row\n".repeat(1999 + offset)],
        ["p", "row\n".repeat(1999 + offset), "q", "tail"],
        ["p", "\n".repeat(1999 + offset) + "tail"],
      ]),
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
    const directory = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-preview-")));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const [apply, , write] = createEditingTools();
    const fixture = await harness(t, EDITING_TOOL_NAMES, false, directory);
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
    initTheme("dark", false);
    const theme = fixture.session.extensionRunner.getUIContext().theme;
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
      initTheme("dark", false);
      const { theme } = session.extensionRunner.getUIContext();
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
    const directory = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-tools-")));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const [apply, replace, write] = createEditingTools();
    const fixture = await harness(
      t,
      ["read", "edit", "write", ...EDITING_TOOL_NAMES],
      false,
      directory,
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
    assert.match(JSON.stringify(preview.structuredContent), /Preview truncated/);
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
    assert("diff" in omittedFile);
    assert(typeof omittedFile.diff === "string");
    assert.match(omittedFile.diff, /Diff omitted/);
    assert("diffTruncated" in omittedFile);
    assert.equal(omittedFile.diffTruncated, true);
    assert.equal(Object.hasOwn(omittedFile, "addedLines"), false);
    assert.equal(Object.hasOwn(omittedFile, "deletedLines"), false);
    assert.deepEqual(await readdir(directory), []);
    initTheme("dark", false);
    const theme = fixture.session.extensionRunner.getUIContext().theme;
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
    const structuredFile = firstStructuredFile(targeted.structuredContent);
    assert("matches" in structuredFile);
    assert(Array.isArray(structuredFile.matches));
    const structuredMatch: unknown = structuredFile.matches[0];
    assert(structuredMatch !== null && typeof structuredMatch === "object");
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

nodeTest(
  "a call Pi refuses before execution shows the tool's header and failure line",
  async (t) => {
    const { tools, session } = await harness(t);
    const replace = tools.get(refusedCall.result.toolName);
    assert(replace);
    const renderCall = replace.renderCall;
    assert(renderCall);
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const cwd = session.extensionRunner.createContext().cwd;
    await session.extensionRunner.emit({ type: "session_start", reason: "new" });
    assert.deepEqual(replace.prepareArguments?.(refusedCall.arguments), {
      files: [{ path: join(cwd, "a.txt"), edits: [{ oldText: "a", newText: "b" }] }],
    });
    const header = renderCall(refusedCall.arguments, theme, renderContext(cwd, true, false))
      .render(200)
      .map((line) => stripTerminalSequences(line).trim())
      .join("\n");
    assert.equal(header, "replace_text a.txt");

    for (const expanded of [false, true]) {
      assert.match(
        resultCard(replace, refusedCall.result, { expanded, theme, cwd }),
        /^✗ files must be an array/,
      );
    }
  },
);

nodeTest("render headers mirror host preview coercion", async (t) => {
  const { tools, session } = await harness(t);
  const apply = tools.get("apply_patch");
  const replace = tools.get("replace_text");
  const write = tools.get("write_files");
  assert(apply && replace && write);
  const renderApply = apply.renderCall;
  const renderReplace = replace.renderCall;
  const renderWrite = write.renderCall;
  assert(renderApply && renderReplace && renderWrite);
  initTheme("dark", false);
  const { theme } = session.extensionRunner.getUIContext();
  const cwd = session.extensionRunner.createContext().cwd;
  const context = renderContext(cwd, false, false);
  const label = (render: typeof renderApply, args: unknown) =>
    stripTerminalSequences(render(args, theme, context).render(160).join("")).trim();
  const patchInput = "*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+b\n*** End Patch";
  const edits = [{ path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }];
  const files = [{ path: "a.txt", content: "x", mode: "create" }];
  assert.equal(label(renderApply, patchInput), "apply_patch a.txt");
  assert.equal(label(renderApply, { patch: patchInput }), "apply_patch a.txt");
  assert.equal(label(renderApply, { input: patchInput, patch: patchInput }), "apply_patch patch");
  for (const preview of [true, "true", "TRUE", "1", 1]) {
    assert.equal(label(renderApply, { input: patchInput, preview }), "apply_patch preview; a.txt");
    assert.equal(label(renderApply, { patch: patchInput, preview }), "apply_patch preview; a.txt");
    assert.equal(label(renderReplace, { files: edits, preview }), "replace_text preview; a.txt");
    assert.equal(label(renderWrite, { files, preview }), "write_files preview; a.txt");
  }
  for (const preview of [false, "false", "0", 0, null, undefined]) {
    assert.equal(label(renderApply, { input: patchInput, preview }), "apply_patch a.txt");
    assert.equal(label(renderReplace, { files: edits, preview }), "replace_text a.txt");
    assert.equal(label(renderWrite, { files, preview }), "write_files a.txt");
  }
});

nodeTest("a collapsed card names the expand key when expanding shows more", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-hint-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { tools, session } = await harness(t, EDITING_TOOL_NAMES, false, directory);
  const write = tools.get("write_files");
  const replace = tools.get("replace_text");
  assert(write);
  assert(replace);
  const ctx = session.extensionRunner.createToolContext(
    "hint",
    session.extensionRunner.createContext().signal,
  );
  initTheme("dark", false);
  const { theme } = session.extensionRunner.getUIContext();
  const created = await write.execute(
    "create",
    { files: [{ path: "new.txt", content: "created line\n", mode: "create" }] },
    undefined,
    undefined,
    ctx,
  );
  const failed = await replace.execute(
    "absent",
    { files: [{ path: "new.txt", edits: [{ oldText: "absent", newText: "b" }] }] },
    undefined,
    undefined,
    ctx,
  );
  for (const { tool, result, symbol, hidden } of [
    { tool: write, result: created, symbol: "✓", hidden: "+created line" },
    { tool: replace, result: failed, symbol: "✗", hidden: "new.txt (edit; failed)" },
  ]) {
    const [message] = result.content;
    assert(message?.type === "text");
    const [firstLine = ""] = message.text.split("\n");
    const headline =
      symbol === "✓"
        ? firstLine.replace("(+1/-0)", "+1 -0")
        : message.text.split("\n").slice(0, 10).join("\n");
    const collapsed = resultCard(tool, result, { expanded: false, theme, cwd: directory });
    const expanded = resultCard(tool, result, { expanded: true, theme, cwd: directory });
    assert.equal(collapsed, `${symbol} ${headline}\n${EXPAND_HINT}`);
    assert(expanded.includes(hidden), expanded);
    assert(!expanded.includes(EXPAND_HINT), expanded);
  }
});

nodeTest(
  "edit cards show one batch total and separate file counts without changing receipts",
  async (t) => {
    const { tools, session } = await harness(t);
    const replace = tools.get("replace_text");
    assert(replace);
    const ctx = session.extensionRunner.createToolContext(
      "counts",
      session.extensionRunner.createContext().signal,
    );
    const { cwd } = ctx;
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    await writeFile(join(cwd, "a"), "one\nkeep\n");
    await writeFile(join(cwd, "b"), "two\nthree\nkeep\n");
    const result = await replace.execute(
      "counts",
      {
        files: [
          { path: "a", edits: [{ oldText: "one", newText: "first\nsecond" }] },
          { path: "b", edits: [{ oldText: "two\nthree\n", newText: "" }] },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.isError, false);
    assert.deepEqual(result.content, [{ type: "text", text: "Updated 2 files (+2/-3): a, b." }]);
    assert.equal(
      resultCard(replace, result, { expanded: false, theme, cwd }),
      `✓ Updated 2 files +2 -3: a, b.\n${EXPAND_HINT}`,
    );
    const expanded = resultCard(replace, result, { expanded: true, theme, cwd });
    assert.match(expanded, /^a \(edit; applied\) \+2 -1$/m);
    assert.match(expanded, /^b \(edit; applied\) \+0 -2$/m);
    assert.equal(await readFile(join(cwd, "a"), "utf8"), "first\nsecond\nkeep\n");
    assert.equal(await readFile(join(cwd, "b"), "utf8"), "keep\n");
  },
);

nodeTest("a collapsed card has no expand hint when expanding shows nothing more", async (t) => {
  const { tools, session } = await harness(t);
  const replace = tools.get(refusedCall.result.toolName);
  assert(replace);
  initTheme("dark", false);
  const { theme } = session.extensionRunner.getUIContext();
  const cwd = session.extensionRunner.createContext().cwd;
  const collapsed = resultCard(replace, refusedCall.result, { expanded: false, theme, cwd });
  assert.equal(collapsed, "✗ files must be an array");
  assert.equal(resultCard(replace, refusedCall.result, { expanded: true, theme, cwd }), collapsed);
});

nodeTest(
  "failed cards explain an empty result using the receipt error or a fallback",
  async (t) => {
    const { tools, session } = await harness(t);
    const replace = tools.get("replace_text");
    assert(replace);
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const cwd = session.extensionRunner.createContext().cwd;
    for (const { details, isError, expected } of [
      {
        details: { error: "Refused by the filesystem\r\n" },
        isError: false,
        expected: "Refused by the filesystem",
      },
      { details: { error: " \t" }, isError: false, expected: "Editing failed" },
      { details: {}, isError: true, expected: "Editing failed" },
    ]) {
      assert.equal(
        resultCard(replace, { content: [], details, isError }, { expanded: true, theme, cwd }),
        `✗ ${expected}`,
      );
    }
  },
);

nodeTest("cards omit trailing blank rows without offering to expand", async (t) => {
  const { tools, session } = await harness(t);
  const replace = tools.get("replace_text");
  assert(replace);
  initTheme("dark", false);
  const { theme } = session.extensionRunner.getUIContext();
  const cwd = session.extensionRunner.createContext().cwd;
  const content = [{ type: "text" as const, text: "Updated the file\r\n\n" }];
  const view = { expanded: false, theme, cwd };
  assert.equal(resultCard(replace, { content, details: {} }, view), "✓ Updated the file");
  assert.equal(
    resultCard(replace, { content, details: {} }, { ...view, expanded: true }),
    "✓ Updated the file",
  );
});

nodeTest("cards show a planned diff heading only when the diff renders", async (t) => {
  const { tools, session } = await harness(t);
  const replace = tools.get("replace_text");
  assert(replace);
  initTheme("dark", false);
  const { theme } = session.extensionRunner.getUIContext();
  const cwd = session.extensionRunner.createContext().cwd;
  for (const { diff, expected } of [
    { diff: "\r\n\n", expected: "" },
    {
      diff: "@@ -1 +1 @@\n-old\n+new\n",
      expected: "\nPlanned diff (not verified applied):\n@@ -1 +1 @@\n-old\n+new",
    },
  ]) {
    assert.equal(
      resultCard(
        replace,
        {
          content: [{ type: "text", text: "Write refused" }],
          details: {
            error: "Write refused",
            files: [{ path: "file", operation: "edit", status: "failed", diff }],
          },
        },
        { expanded: true, theme, cwd },
      ),
      `✗ Write refused\nfile (edit; failed)${expected}`,
    );
  }
});

nodeTest("tool labels only abbreviate paths under an absolute non-root home", (t) => {
  const homePath = join(tmpdir(), "home");
  const cwd = join(tmpdir(), "elsewhere");
  const child = join(homePath, "file");
  let home = "";
  const mocked = t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  try {
    const { root } = parse(homePath);
    for (home of ["", "relative/home", root, `${root}${sep}`]) {
      assert.equal(displayToolPath(child, cwd), child);
    }
    for (home of [homePath, `${homePath}${sep}`, `${homePath}${sep.repeat(2)}`]) {
      assert.equal(displayToolPath(homePath, cwd), "~");
      assert.equal(displayToolPath(child, cwd), `~${sep}file`);
      const neighbor = `${homePath}-other${sep}file`;
      assert.equal(displayToolPath(neighbor, cwd), neighbor);
    }
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

nodeTest(
  "renderers sanitize control characters and survive streaming or partial details",
  async (t) => {
    const { tools, session } = await harness(t);
    const apply = tools.get("apply_patch");
    const replace = tools.get("replace_text");
    const write = tools.get("write_files");
    assert(apply && replace && write);
    assert(apply.renderCall && replace.renderCall && write.renderCall && replace.renderResult);
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const cwd = session.extensionRunner.createContext().cwd;
    const streamingContext = { ...renderContext(cwd, false, false), argsComplete: false };

    const partialHeader = replace.renderCall(
      JSON.parse('{"files":[null]}'),
      theme,
      streamingContext,
    );
    assert.equal(
      stripTerminalSequences(partialHeader.render(120).join("")).trim(),
      "replace_text …",
    );
    assert(!partialHeader.render(120).join("").includes(theme.fg("error", "…")));

    const patchStreaming = apply.renderCall(
      { input: "*** Begin Patch\n*** Update File: partial" },
      theme,
      streamingContext,
    );
    assert.equal(
      stripTerminalSequences(patchStreaming.render(120).join("")).trim(),
      "apply_patch patch",
    );
    assert(!patchStreaming.render(120).join("").includes(theme.fg("error", "patch")));

    const dirtyPatchPath = "dir/\x1b[31mevil\x07\tfile.txt";
    const dirtyPath = "dir/\x1b[31mevil\x07\rfile.txt";
    const dirtyPatchHeader = apply.renderCall(
      { input: `*** Begin Patch\n*** Add File: ${dirtyPatchPath}\n+hi\n*** End Patch` },
      theme,
      renderContext(cwd, false, false),
    );
    const dirtyWriteHeader = write.renderCall(
      { files: [{ path: dirtyPath, content: "hi", mode: "create" }] },
      theme,
      renderContext(cwd, false, false),
    );
    for (const component of [dirtyPatchHeader, dirtyWriteHeader]) {
      const rendered = stripTerminalSequences(component.render(120).join(""));
      assert(!rendered.includes("\x1b"), rendered);
      assert(!rendered.includes("\x07"), rendered);
      assert(!rendered.includes("\t"), rendered);
      assert(!rendered.includes("\r"), rendered);
      assert(rendered.includes("dir/ [31mevil file.txt"), rendered);
    }

    const partialResult = replace.renderResult(
      { content: [{ type: "text", text: "Updating \x1b[31mfile\x07…" }], details: undefined },
      { expanded: false, isPartial: true },
      theme,
      streamingContext,
    );
    const partialRendered = stripTerminalSequences(partialResult.render(120).join(""));
    assert(!partialRendered.includes("\x1b"), partialRendered);
    assert(!partialRendered.includes("\x07"), partialRendered);
    assert(partialRendered.includes("Updating  [31mfile …"), partialRendered);

    const partialFailure = resultCard(
      replace,
      { content: [{ type: "text", text: "Failed without files" }], details: { error: "boom" } },
      { expanded: true, theme, cwd },
    );
    assert.equal(partialFailure, "✗ Failed without files");

    const previewPartial = resultCard(
      replace,
      { content: [{ type: "text", text: "Preview only" }], details: { preview: true } },
      { expanded: false, theme, cwd },
    );
    assert.equal(previewPartial, "◇ Preview only");

    const warningRendered = resultCard(
      replace,
      {
        content: [{ type: "text", text: "Updated \x1b[31ma.txt\x07\nWarnings:\n- note" }],
        details: {
          files: [
            null,
            {
              path: dirtyPath,
              warnings: ["note"],
              diff: "@@\n+\x1b[31mtext\x07",
            },
          ],
        },
      },
      { expanded: true, theme, cwd },
    );
    assert(warningRendered.startsWith("⚠ Updated  [31ma.txt"), warningRendered);
    assert(warningRendered.includes("dir/ [31mevil file.txt (edit; unknown)"), warningRendered);
    assert(warningRendered.includes("+ [31mtext"), warningRendered);
    assert(!warningRendered.includes("\x1b"), warningRendered);
    assert(!warningRendered.includes("\x07"), warningRendered);
  },
);

nodeTest(
  "structured and patch headers avoid dangling separators, double ellipses, and accented unparsed fallbacks",
  async (t) => {
    const { tools, session } = await harness(t);
    const apply = tools.get("apply_patch");
    const replace = tools.get("replace_text");
    const write = tools.get("write_files");
    assert(apply?.renderCall && replace?.renderCall && write?.renderCall);
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const cwd = session.extensionRunner.createContext().cwd;
    const completeCtx = renderContext(cwd, false, false);
    const streamingCtx = { ...completeCtx, argsComplete: false };
    // Trim TUI layout padding outside ANSI reset codes, never after stripping ANSI, so any trailing
    // space rendered inside styled spans fails the assertion.
    const plain = (component: ReturnType<NonNullable<typeof replace.renderCall>>) =>
      stripTerminalSequences(
        component
          .render(160)
          .map((line) => line.trimEnd())
          .join("\n"),
      );

    // L11-HE-08: drop dangling "; " and trailing space on empty/malformed complete headers.
    assert.equal(plain(replace.renderCall({}, theme, completeCtx)), "replace_text");
    assert.equal(plain(replace.renderCall(null, theme, completeCtx)), "replace_text");
    assert.equal(plain(write.renderCall({ files: [] }, theme, completeCtx)), "write_files");
    assert.equal(
      plain(replace.renderCall({ preview: true }, theme, completeCtx)),
      "replace_text preview",
    );
    assert.equal(
      plain(write.renderCall({ files: [], preview: true }, theme, completeCtx)),
      "write_files preview",
    );
    assert.equal(plain(replace.renderCall({}, theme, streamingCtx)), "replace_text …");
    assert.equal(
      plain(replace.renderCall({ preview: true }, theme, streamingCtx)),
      "replace_text preview; …",
    );

    // L11-HE-09: avoid double ellipsis when streaming 4+ structured files without paths.
    assert.equal(
      plain(replace.renderCall({ files: [{}, {}, {}, {}] }, theme, streamingCtx)),
      "replace_text …, …, …, … 1 more",
    );
    assert.equal(
      plain(replace.renderCall({ files: [{}, {}, {}, {}], preview: true }, theme, streamingCtx)),
      "replace_text preview; …, …, …, … 1 more",
    );

    // L11-HE-10: unparsed complete apply_patch header uses "muted" styling.
    const unparsedComplete = apply.renderCall({ input: "not a valid patch" }, theme, completeCtx);
    const unparsedAnsi = unparsedComplete.render(160).join("");
    assert.equal(plain(unparsedComplete), "apply_patch patch");
    assert(unparsedAnsi.includes(theme.fg("muted", "patch")), unparsedAnsi);
    assert(!unparsedAnsi.includes(theme.fg("accent", "patch")), unparsedAnsi);
    const parsedComplete = apply.renderCall({ input: patch("ok.txt") }, theme, completeCtx);
    assert(parsedComplete.render(160).join("").includes(theme.fg("accent", "ok.txt")));
  },
);

nodeTest(
  "sanitizeTerminalText strips bidi controls and line separators across all rendered text sites",
  async (t) => {
    const bidiAndSep =
      "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u2028\u2029";
    assert.equal(sanitizeTerminalText(`a${bidiAndSep}b\x1b[31mc`), "ab [31mc");

    const { tools, session } = await harness(t);
    const apply = tools.get("apply_patch");
    const write = tools.get("write_files");
    const replace = tools.get("replace_text");
    assert(apply?.renderCall && write?.renderCall && replace?.renderResult);
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const cwd = session.extensionRunner.createContext().cwd;
    const ctx = renderContext(cwd, false, false);

    const patchHeader = stripTerminalSequences(
      apply
        .renderCall(
          {
            input: `*** Begin Patch\n*** Update File: src\u202e\u200f.txt\n*** Move to: dst\u061c\u2066\u2028.txt\n*** End Patch`,
          },
          theme,
          ctx,
        )
        .render(200)
        .join(""),
    );
    assert(patchHeader.includes("src.txt → dst.txt"), patchHeader);
    assert.doesNotMatch(patchHeader, /[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/);

    const writeHeader = stripTerminalSequences(
      write
        .renderCall(
          { files: [{ path: "safe\u200e\u2067\u2029.ts", content: "x", mode: "create" }] },
          theme,
          ctx,
        )
        .render(200)
        .join(""),
    );
    assert(writeHeader.includes("safe.ts"), writeHeader);
    assert.doesNotMatch(writeHeader, /[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/);

    const renderedResult = resultCard(
      replace,
      {
        content: [{ type: "text", text: "Updated\u202e\u200e summary\u2028line" }],
        details: {
          files: [
            {
              path: "file\u202e\u061c.ts",
              moveTo: "moved\u2066\u200f.ts",
              operation: "move\u2029",
              status: "applied\u2069",
              warnings: ["warn\u202b\u200f\u2028msg"],
              diff: "@@ -1 +1 @@\n+line\u202e\u200e\u2028text\n",
            },
          ],
        },
      },
      { expanded: true, theme, cwd },
    );
    assert.doesNotMatch(renderedResult, /[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/);
    assert(renderedResult.includes("Updated summaryline"), renderedResult);
    assert(renderedResult.includes("file.ts → moved.ts (move; applied)"), renderedResult);
    assert(renderedResult.includes("Warning: warnmsg"), renderedResult);
    assert(renderedResult.includes("+linetext"), renderedResult);
  },
);

nodeTest(
  "collapsed cards avoid reading file.diff and check theme/colors outside deep equality",
  async (t) => {
    const { tools, session } = await harness(t);
    const replace = tools.get("replace_text");
    assert(replace?.renderResult);
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const cwd = session.extensionRunner.createContext().cwd;

    let diffReads = 0;
    const file = {
      path: "a.txt",
      operation: "edit",
      status: "applied",
      addedLines: 1,
      deletedLines: 0,
      get diff() {
        diffReads++;
        return "@@ -1 +1 @@\n+hello\n";
      },
    };
    const result = {
      content: [{ type: "text" as const, text: "Updated 1 file (+1/-0): a.txt." }],
      details: { files: [file] },
    };
    const deepEqualCalls: Array<{ readonly a: unknown; readonly b: unknown }> = [];
    const originalDeepStrictEqual = nodeUtil.isDeepStrictEqual.bind(nodeUtil);
    t.mock.method(nodeUtil, "isDeepStrictEqual", (a: unknown, b: unknown) => {
      deepEqualCalls.push({ a, b });
      return originalDeepStrictEqual(a, b);
    });
    syncBuiltinESMExports();
    try {
      const collapsed = replace.renderResult(
        result,
        { expanded: false, isPartial: false },
        theme,
        renderContext(cwd, false, false),
      );
      assert.equal(diffReads, 0);
      const linesBefore = collapsed.render(120);
      const redraw = replace.renderResult(result, { expanded: false, isPartial: false }, theme, {
        ...renderContext(cwd, false, false),
        lastComponent: collapsed,
      });
      assert.equal(redraw, collapsed);
      assert.equal(redraw.render(120), linesBefore);
      assert.equal(diffReads, 0);
      assert.equal(deepEqualCalls.length, 1);
      const compared = deepEqualCalls[0]?.a;
      assert(typeof compared === "object" && compared !== null);
      assert.equal(Object.hasOwn(compared, "theme"), false);
      assert.equal(Object.hasOwn(compared, "colors"), false);
      const receiptObj: unknown = Reflect.get(compared, "receipt");
      assert(typeof receiptObj === "object" && receiptObj !== null);
      const filesVal: unknown = Reflect.get(receiptObj, "files");
      assert(Array.isArray(filesVal));
      const firstFile: unknown = filesVal[0];
      assert(typeof firstFile === "object" && firstFile !== null);
      assert.equal(Object.hasOwn(firstFile, "diff"), false);

      // Mutating a plain file.diff in place while collapsed does not invalidate the cached render.
      const mutableFile = {
        path: "a.txt",
        operation: "edit",
        status: "applied",
        addedLines: 1,
        deletedLines: 0,
        diff: "@@ -1 +1 @@\n+first\n",
      };
      const mutableResult = {
        content: [{ type: "text" as const, text: "Updated 1 file (+1/-0): a.txt." }],
        details: { files: [mutableFile] },
      };
      const firstMutable = replace.renderResult(
        mutableResult,
        { expanded: false, isPartial: false },
        theme,
        renderContext(cwd, false, false),
      );
      const cachedMutableLines = firstMutable.render(120);
      mutableFile.diff = "@@ -1 +1 @@\n+second\n";
      const secondMutable = replace.renderResult(
        mutableResult,
        { expanded: false, isPartial: false },
        theme,
        { ...renderContext(cwd, false, false), lastComponent: firstMutable },
      );
      assert.equal(secondMutable, firstMutable);
      assert.equal(secondMutable.render(120), cachedMutableLines);

      const expanded = replace.renderResult(result, { expanded: true, isPartial: false }, theme, {
        ...renderContext(cwd, false, true),
        lastComponent: collapsed,
      });
      assert.equal(diffReads, 1);
      assert.match(stripTerminalSequences(expanded.render(120).join("\n")), /\+hello/);

      // Changing theme.colors on the same theme proxy short-circuits before isDeepStrictEqual and redraws.
      let activeColors = { ...theme.colors };
      let fgTag = "v1";
      const liveThemeProxy = new Proxy(theme, {
        get(target, prop, receiver): unknown {
          if (prop === "colors") {
            return activeColors;
          }
          if (prop === "fg") {
            return (_color: string, text: string) => `<${fgTag}:${text}>`;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const beforeSwap = replace.renderResult(
        result,
        { expanded: false, isPartial: false },
        liveThemeProxy,
        renderContext(cwd, false, false),
      );
      assert.match(beforeSwap.render(120).join("\n"), /<v1:✓ Updated 1 file /);
      const callsBeforeSwap = deepEqualCalls.length;
      activeColors = { ...theme.colors };
      fgTag = "v2";
      const afterSwap = replace.renderResult(
        result,
        { expanded: false, isPartial: false },
        liveThemeProxy,
        { ...renderContext(cwd, false, false), lastComponent: beforeSwap },
      );
      assert.equal(afterSwap, beforeSwap);
      assert.equal(deepEqualCalls.length, callsBeforeSwap);
      assert.match(afterSwap.render(120).join("\n"), /<v2:✓ Updated 1 file /);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);

nodeTest(
  "expanded cards colorize headline totals, mute unsettled file counts, and handle missing count labels",
  async (t) => {
    const { tools, session } = await harness(t);
    const replace = tools.get("replace_text");
    assert(replace?.renderResult);
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const cwd = session.extensionRunner.createContext().cwd;

    // L11-HE-14: expanded card headline diff totals match collapsed colorization.
    const appliedResult = {
      content: [{ type: "text" as const, text: "Updated 1 file (+3/-1): a.txt." }],
      details: {
        files: [
          {
            path: "a.txt",
            operation: "edit",
            status: "applied",
            addedLines: 3,
            deletedLines: 1,
            diff: "@@ -1 +1 @@\n-old\n+new\n",
          },
        ],
      },
    };
    const expandedAnsi = replace
      .renderResult(appliedResult, { expanded: true, isPartial: false }, theme, renderContext(cwd))
      .render(200)
      .join("\n");
    const [headlineAnsi = ""] = expandedAnsi.split("\n");
    assert.equal(stripTerminalSequences(headlineAnsi).trimEnd(), "✓ Updated 1 file +3 -1: a.txt.");
    assert(headlineAnsi.includes(theme.fg("toolDiffAdded", "+3")), headlineAnsi);
    assert(headlineAnsi.includes(theme.fg("toolDiffRemoved", "-1")), headlineAnsi);

    // L11-HE-13: non-preview unsettled statuses render counts in "muted", preview stays colored.
    for (const status of ["failed", "unattempted", "uncertain"] as const) {
      const unsettledAnsi = replace
        .renderResult(
          {
            content: [{ type: "text", text: "Partial failure" }],
            details: {
              error: "failed",
              files: [
                {
                  path: "a.txt",
                  operation: "edit",
                  status,
                  addedLines: 3,
                  deletedLines: 1,
                  diff: "",
                },
              ],
            },
          },
          { expanded: true, isPartial: false },
          theme,
          renderContext(cwd, true, true),
        )
        .render(200)
        .join("\n");
      assert(unsettledAnsi.includes(theme.fg("muted", "+3 -1")), `${status}: ${unsettledAnsi}`);
      assert(
        !unsettledAnsi.includes(theme.fg("toolDiffAdded", "+3")),
        `${status}: ${unsettledAnsi}`,
      );
      assert(
        !unsettledAnsi.includes(theme.fg("toolDiffRemoved", "-1")),
        `${status}: ${unsettledAnsi}`,
      );
    }
    const previewAnsi = replace
      .renderResult(
        {
          content: [{ type: "text", text: "Would edit 1 file (+3/-1): a.txt. No files written." }],
          details: {
            preview: true,
            files: [
              {
                path: "a.txt",
                operation: "edit",
                status: "unattempted",
                preview: true,
                addedLines: 3,
                deletedLines: 1,
                diff: "",
              },
            ],
          },
        },
        { expanded: true, isPartial: false },
        theme,
        renderContext(cwd, false, true),
      )
      .render(200)
      .join("\n");
    assert(previewAnsi.includes(theme.fg("toolDiffAdded", "+3")), previewAnsi);
    assert(previewAnsi.includes(theme.fg("toolDiffRemoved", "-1")), previewAnsi);

    // L11-HE-15: missing counts.label renders prefix + text cleanly without prepending counts,
    // and filenames containing (+N/-M) after ": " are never corrupted into +N -M.
    const noLabelResult = {
      content: [{ type: "text" as const, text: "Custom hook summary without counts" }],
      details: {
        files: [
          { path: "a.txt", operation: "edit", status: "applied", addedLines: 2, deletedLines: 1 },
        ],
      },
    };
    assert.equal(
      resultCard(replace, noLabelResult, { expanded: false, theme, cwd }),
      `✓ Custom hook summary without counts\n${EXPAND_HINT}`,
    );
    assert.equal(
      resultCard(replace, noLabelResult, { expanded: true, theme, cwd }).split("\n")[0],
      "✓ Custom hook summary without counts",
    );

    const filenameWithCounts = {
      content: [{ type: "text" as const, text: "Updated 1 file: report (+2/-1).txt" }],
      details: {
        files: [
          {
            path: "report (+2/-1).txt",
            operation: "edit",
            status: "applied",
            addedLines: 2,
            deletedLines: 1,
          },
        ],
      },
    };
    assert.equal(
      resultCard(replace, filenameWithCounts, { expanded: false, theme, cwd }),
      `✓ Updated 1 file: report (+2/-1).txt\n${EXPAND_HINT}`,
    );
    assert.equal(
      resultCard(replace, filenameWithCounts, { expanded: true, theme, cwd }).split("\n")[0],
      "✓ Updated 1 file: report (+2/-1).txt",
    );
    const headerAndFilenameCounts = {
      content: [{ type: "text" as const, text: "Updated 1 file (+2/-1): report (+2/-1).txt." }],
      details: filenameWithCounts.details,
    };
    assert.equal(
      resultCard(replace, headerAndFilenameCounts, { expanded: true, theme, cwd }).split("\n")[0],
      "✓ Updated 1 file +2 -1: report (+2/-1).txt.",
    );
  },
);

nodeTest(
  "renderer skips blank leading text blocks, falls back on blank partials, reflects file failures/uncertainties, and normalizes empty paths",
  async (t) => {
    const { tools, session } = await harness(t);
    const replace = tools.get("replace_text");
    assert(replace?.renderResult);
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const cwd = session.extensionRunner.createContext().cwd;

    // L11-HE-16: skip empty/whitespace-only leading text blocks.
    assert.equal(
      resultCard(
        replace,
        {
          content: [
            { type: "text", text: "  \t\r\n" },
            { type: "text", text: "Updated 1 file: a.txt" },
          ],
          details: {},
        },
        { expanded: false, theme, cwd },
      ),
      "✓ Updated 1 file: a.txt",
    );

    // L11-HE-17: whitespace-only partial message falls back to "Planning changes…".
    const blankPartial = stripTerminalSequences(
      replace
        .renderResult(
          { content: [{ type: "text", text: "   \t\r\n" }], details: undefined },
          { expanded: false, isPartial: true },
          theme,
          { ...renderContext(cwd, false, false), argsComplete: false },
        )
        .render(120)
        .join(""),
    ).trim();
    assert.equal(blankPartial, "Planning changes…");

    // L11-HE-18: failed/uncertain files are reflected consistently even when isError and details.error are absent,
    // including the empty-message fallback ("Editing failed") and 10-line collapsed error summary limit.
    const failedFileOnly = {
      content: [{ type: "text" as const, text: "Hook cleared error flag" }],
      details: { files: [{ path: "a.txt", operation: "edit", status: "failed" }] },
      isError: false,
    };
    assert.match(
      resultCard(replace, failedFileOnly, { expanded: false, theme, cwd }),
      /^✗ Hook cleared error flag/,
    );
    assert.match(
      resultCard(replace, failedFileOnly, { expanded: true, theme, cwd }),
      /^✗ Hook cleared error flag/,
    );
    const failedFileBlankMessage = {
      content: [],
      details: { files: [{ path: "a.txt", operation: "edit", status: "failed" }] },
      isError: false,
    };
    assert.equal(
      resultCard(replace, failedFileBlankMessage, { expanded: false, theme, cwd }),
      `✗ Editing failed\n${EXPAND_HINT}`,
    );
    assert.equal(
      resultCard(replace, failedFileBlankMessage, { expanded: true, theme, cwd }).split("\n")[0],
      "✗ Editing failed",
    );
    const failedFileMultiline = {
      content: [{ type: "text" as const, text: "line 1\nline 2\nline 3\nline 4" }],
      details: { files: [{ path: "a.txt", operation: "edit", status: "failed" }] },
      isError: false,
    };
    assert.equal(
      resultCard(replace, failedFileMultiline, { expanded: false, theme, cwd }),
      `✗ line 1\nline 2\nline 3\nline 4\n${EXPAND_HINT}`,
    );
    const uncertainFileOnly = {
      content: [{ type: "text" as const, text: "Hook cleared uncertain error" }],
      details: { files: [{ path: "a.txt", operation: "move", status: "uncertain" }] },
      isError: false,
    };
    assert.match(
      resultCard(replace, uncertainFileOnly, { expanded: false, theme, cwd }),
      /^⚠ Hook cleared uncertain error/,
    );
    assert.match(
      resultCard(replace, uncertainFileOnly, { expanded: true, theme, cwd }),
      /^⚠ Hook cleared uncertain error/,
    );

    // L11-HE-19: empty file.path normalizes to "unknown path".
    const emptyPathCard = resultCard(
      replace,
      {
        content: [{ type: "text", text: "Failed" }],
        details: { files: [{ path: "", operation: "edit", status: "failed" }] },
        isError: true,
      },
      { expanded: true, theme, cwd },
    );
    assert(emptyPathCard.includes("unknown path (edit; failed)"), emptyPathCard);
  },
);

nodeTest(
  "abbreviateHomePath matches win32 home case-insensitively and POSIX case-sensitively",
  () => {
    assert.equal(abbreviateHomePath("c:\\users\\alice", "C:\\Users\\Alice", "win32"), "~");
    assert.equal(
      abbreviateHomePath("c:\\users\\alice\\Repo\\File.ts", "C:\\Users\\Alice\\", "win32"),
      "~\\Repo\\File.ts",
    );
    assert.equal(
      abbreviateHomePath("C:/USERS/ALICE/Repo/File.ts", "C:\\Users\\Alice", "win32"),
      "~\\Repo/File.ts",
    );
    assert.equal(
      abbreviateHomePath("c:\\users\\alice-other\\file.ts", "C:\\Users\\Alice", "win32"),
      "c:\\users\\alice-other\\file.ts",
    );
    assert.equal(abbreviateHomePath("c:\\file.ts", "C:\\", "win32"), "c:\\file.ts");
    assert.equal(
      abbreviateHomePath("/Users/ALICE/file.ts", "/Users/alice", "darwin"),
      "/Users/ALICE/file.ts",
    );
    assert.equal(abbreviateHomePath("/Users/alice/file.ts", "/Users/alice", "darwin"), "~/file.ts");
  },
);
