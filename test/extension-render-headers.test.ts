import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { abbreviateHomePath, sanitizeTerminalText } from "../src/tool-rendering.ts";
import { harness, patch, renderContext } from "./extension-harness.ts";
import { fixtureTheme, resultCard } from "./extension-visual.ts";

nodeTest("a host refusal shows the tool header and an error without an expand hint", async (t) => {
  const { tools, session } = await harness(t);
  const replace = tools.get("replace_text");
  assert(replace?.renderCall);
  const theme = fixtureTheme(session);
  const cwd = session.extensionRunner.createContext().cwd;
  const args = { files: '[{"path":"a.txt","edits":[{"oldText":"a","newText":"b"}]}]' };
  const refused = {
    content: [{ type: "text" as const, text: "files must be an array" }],
    details: {},
    isError: true,
  };
  const header = replace.renderCall(args, theme, renderContext(cwd, true, false));
  assert.equal(stripTerminalSequences(header.render(200).join("")).trim(), "replace_text a.txt");
  for (const expanded of [false, true]) {
    assert.equal(
      resultCard(replace, refused, { expanded, theme, cwd }),
      "✗ files must be an array",
    );
  }
});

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
  const theme = fixtureTheme(session);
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
  for (const preview of [true, "TRUE", 1]) {
    assert.equal(label(renderApply, { input: patchInput, preview }), "apply_patch preview; a.txt");
    assert.equal(label(renderApply, { patch: patchInput, preview }), "apply_patch preview; a.txt");
    assert.equal(label(renderReplace, { files: edits, preview }), "replace_text preview; a.txt");
    assert.equal(label(renderWrite, { files, preview }), "write_files preview; a.txt");
  }
  for (const preview of ["false", 0, null]) {
    assert.equal(label(renderApply, { input: patchInput, preview }), "apply_patch a.txt");
    assert.equal(label(renderReplace, { files: edits, preview }), "replace_text a.txt");
    assert.equal(label(renderWrite, { files, preview }), "write_files a.txt");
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
    const theme = fixtureTheme(session);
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
    const theme = fixtureTheme(session);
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

    // drop dangling "; " and trailing space on empty/malformed complete headers.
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

    // avoid double ellipsis when streaming 4+ structured files without paths.
    assert.equal(
      plain(replace.renderCall({ files: [{}, {}, {}, {}] }, theme, streamingCtx)),
      "replace_text …, …, …, … 1 more",
    );
    assert.equal(
      plain(replace.renderCall({ files: [{}, {}, {}, {}], preview: true }, theme, streamingCtx)),
      "replace_text preview; …, …, …, … 1 more",
    );

    // unparsed complete apply_patch header uses "muted" styling.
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
    const theme = fixtureTheme(session);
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

nodeTest("only an absolute non-root home abbreviates its own path and descendants", () => {
  const home = "/Users/alice";
  const child = `${home}/file`;
  for (const localHome of ["", "relative/home", "/", "//"]) {
    assert.equal(abbreviateHomePath(child, localHome, "darwin"), child);
  }
  for (const localHome of [home, `${home}/`, `${home}//`]) {
    assert.equal(abbreviateHomePath(home, localHome, "darwin"), "~");
    assert.equal(abbreviateHomePath(child, localHome, "darwin"), "~/file");
    assert.equal(
      abbreviateHomePath(`${home}-other/file`, localHome, "darwin"),
      `${home}-other/file`,
    );
  }
});
