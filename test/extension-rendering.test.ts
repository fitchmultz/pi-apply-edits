import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { createEditingTools } from "../src/tools.ts";
import { harness, renderContext } from "./extension-harness.ts";
import { EXPAND_HINT, fixtureTheme, resultCard } from "./extension-visual.ts";

nodeTest("result cards refresh in-place receipt edits, key hints, and progress", async (t) => {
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
  const theme = fixtureTheme(session);
  const options = { expanded: true, isPartial: false };
  const lastComponent = write.renderResult(result, options, theme, renderContext(ctx.cwd));
  const context = { ...renderContext(ctx.cwd), lastComponent };
  const lines = lastComponent.render(100);
  assert.match(lines.join(""), /\+before/);
  file.diff = "@@ -1 +1 @@\n+after\n";
  const updated = write.renderResult(result, options, theme, context);
  assert.match(updated.render(100).join(""), /\+after/);
  const collapsed = write.renderResult(result, { ...options, expanded: false }, theme, {
    ...context,
    keyHint: () => "Alt-V",
  });
  assert.match(collapsed.render(100).join(""), /Alt-V/);
  const progress = write.renderResult(
    { content: [], details: undefined },
    { ...options, isPartial: true },
    theme,
    context,
  );
  assert.match(progress.render(100).join(""), /Planning changes/);
  assert.match(write.renderResult(result, options, theme, context).render(100).join(""), /\+after/);
});

nodeTest("a collapsed card names the expand key when expanding shows more", async (t) => {
  const { tools, session } = await harness(t);
  const directory = session.extensionRunner.createContext().cwd;
  const write = tools.get("write_files");
  const replace = tools.get("replace_text");
  assert(write);
  assert(replace);
  const ctx = session.extensionRunner.createToolContext(
    "hint",
    session.extensionRunner.createContext().signal,
  );
  const theme = fixtureTheme(session);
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
    const theme = fixtureTheme(session);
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

nodeTest(
  "failed cards explain an empty result using the receipt error or a fallback",
  async (t) => {
    const { tools, session } = await harness(t);
    const replace = tools.get("replace_text");
    assert(replace);
    const theme = fixtureTheme(session);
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
  const theme = fixtureTheme(session);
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
  const theme = fixtureTheme(session);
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

nodeTest("collapsed cards defer reading diffs until expansion", async (t) => {
  const { tools, session } = await harness(t);
  const render = tools.get("replace_text")?.renderResult;
  assert(render);
  const theme = fixtureTheme(session);
  const { cwd } = session.extensionRunner.createContext();
  let expanded = false;
  const result = {
    content: [{ type: "text" as const, text: "Updated 1 file (+1/-0): a.txt." }],
    details: {
      files: [
        {
          path: "a.txt",
          operation: "edit",
          status: "applied",
          addedLines: 1,
          deletedLines: 0,
          get diff() {
            assert(expanded, "Collapsed cards do not inspect potentially large diffs");
            return "@@ -1 +1 @@\n+hello\n";
          },
        },
      ],
    },
  };
  const context = renderContext(cwd);
  const lastComponent = render(result, { expanded, isPartial: false }, theme, context);
  const collapsed = render(result, { expanded, isPartial: false }, theme, {
    ...context,
    lastComponent,
  });
  assert.doesNotMatch(collapsed.render(120).join("\n"), /\+hello/u);
  expanded = true;
  assert.match(
    render(result, { expanded, isPartial: false }, theme, { ...context, lastComponent })
      .render(120)
      .join("\n"),
    /\+hello/u,
  );
});

nodeTest("a live theme change redraws an otherwise unchanged card", async (t) => {
  const { tools, session } = await harness(t);
  const render = tools.get("replace_text")?.renderResult;
  assert(render);
  const theme = fixtureTheme(session);
  let colors = { ...theme.colors };
  let tag = "old";
  const liveTheme = new Proxy(theme, {
    get(target, prop, receiver): unknown {
      if (prop === "colors") {
        return colors;
      }
      if (prop === "fg") {
        return (_color: string, value: string) => `<${tag}:${value}>`;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const result = { content: [{ type: "text" as const, text: "Updated the file" }], details: {} };
  const context = renderContext(session.extensionRunner.createContext().cwd, false, false);
  const options = { expanded: false, isPartial: false };
  const lastComponent = render(result, options, liveTheme, context);
  assert.match(lastComponent.render(120).join("\n"), /<old:✓ Updated the file>/u);
  colors = { ...colors };
  tag = "new";
  const redraw = render(result, options, liveTheme, { ...context, lastComponent });
  assert.match(redraw.render(120).join("\n"), /<new:✓ Updated the file>/u);
});

nodeTest(
  "expanded cards colorize headline totals, mute unsettled file counts, and handle missing count labels",
  async (t) => {
    const { tools, session } = await harness(t);
    const replace = tools.get("replace_text");
    assert(replace?.renderResult);
    const theme = fixtureTheme(session);
    const cwd = session.extensionRunner.createContext().cwd;

    // expanded card headline diff totals match collapsed colorization.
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

    // non-preview unsettled statuses render counts in "muted", preview stays colored.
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

    // missing counts.label renders prefix + text cleanly without prepending counts,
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
    const theme = fixtureTheme(session);
    const cwd = session.extensionRunner.createContext().cwd;

    // skip empty/whitespace-only leading text blocks.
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

    // whitespace-only partial message falls back to "Planning changes…".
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

    // failed/uncertain files are reflected consistently even when isError and details.error are absent,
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
    const errorLines = Array.from({ length: 11 }, (_, i) => `line ${i + 1}`);
    const failedFileMultiline = {
      content: [{ type: "text" as const, text: errorLines.join("\n") }],
      details: { files: [{ path: "a.txt", operation: "edit", status: "failed" }] },
      isError: false,
    };
    assert.equal(
      resultCard(replace, failedFileMultiline, { expanded: false, theme, cwd }),
      `✗ ${errorLines.slice(0, 10).join("\n")}\n${EXPAND_HINT}`,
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

    // empty file.path normalizes to "unknown path".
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
