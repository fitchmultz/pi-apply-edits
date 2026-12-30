import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import nodeFs, { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os, { homedir, tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import { test as nodeTest } from "node:test";
import nodeUtil, { promisify } from "node:util";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  truncateHead,
  type AgentToolResult,
  type BuildSystemPromptOptions,
  type CustomEntry,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import editingExtension from "../extensions/apply-edits.ts";
import { createEditingCallTracker, createEditingTools, EDITING_TOOL_NAMES } from "../src/tools.ts";
import {
  abbreviateHomePath,
  displayToolPath,
  sanitizeTerminalText,
} from "../src/tool-rendering.ts";
import { toolResult } from "../src/tool-results.ts";
import {
  maySupportExistingFileReplacement,
  supportsExistingFileReplacement,
} from "../src/file-system.ts";
import { harness } from "./extension-harness.ts";

type StartOptions = Readonly<Pick<BuildSystemPromptOptions, "cwd">>;
type TriggerStartEmitter = (
  trigger: Readonly<{ messageType: "user"; prompt: string }>,
  options: StartOptions,
) => Promise<unknown>;

async function emitBeforeAgentStart(emit: TriggerStartEmitter, cwd: string) {
  const options = {
    cwd,
    selectedTools: [],
  } satisfies BuildSystemPromptOptions;
  await emit({ messageType: "user", prompt: "fixture" }, options);
}

function renderContext(cwd: string, isError = false, expanded = true) {
  return {
    args: { files: [], input: "" },
    toolCallId: "render-fixture",
    cwd,
    state: undefined,
    lastComponent: undefined,
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded,
    showImages: false,
    isError,
    durationMs: undefined,
    outputPad: 1,
    keyText: () => "",
    keyHint: (keybinding: string, description: string) => `${keybinding} ${description}`,
    invalidate() {
      // There is no live TUI to invalidate in this rendered-output fixture.
    },
  };
}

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

const patch = (path: string, before = "before", after = "after") =>
  `*** Begin Patch\n*** Update File: ${path}\n@@\n-${before}\n+${after}\n*** End Patch`;

nodeTest(
  "registers exactly three focused tools with constrained sampling and no legacy alias",
  async (t) => {
    const { tools, session } = await harness(t);
    assert.deepEqual([...tools.keys()], EDITING_TOOL_NAMES);
    const catalog = session.getAllTools();
    for (const tool of tools.values()) {
      assert.ok(tool.outputSchema);
      assert.deepEqual(
        catalog.find(({ name }) => name === tool.name)?.outputSchema,
        tool.outputSchema,
      );
      assert.equal(tool.executionMode, "parallel");
      assert.partialDeepStrictEqual(tool.parameters, { additionalProperties: false });
      assert.equal("freeform" in tool, false);
      assert(!JSON.stringify(tool.parameters).includes('"retry"'));
    }
    const patchTool = tools.get("apply_patch");
    assert(patchTool);
    assert.equal(
      patchTool.constrainedSampling === false ? false : patchTool.constrainedSampling?.type,
      "grammar",
    );
    assert.partialDeepStrictEqual(patchTool.parameters, { required: ["input"] });
    for (const name of ["replace_text", "write_files"]) {
      assert.deepEqual(tools.get(name)?.constrainedSampling, {
        type: "json_schema",
        strict: "prefer",
      });
    }
  },
);

nodeTest(
  "startup respects active selection, keep-builtins, and custom writer ownership",
  async (t) => {
    const normal = await harness(t);
    await normal.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    const supported = await supportsExistingFileReplacement();
    assert.deepEqual(
      normal.state.active,
      supported
        ? ["read", ...EDITING_TOOL_NAMES]
        : ["read", "edit", "write", ...EDITING_TOOL_NAMES],
    );
    const selected = await harness(t, ["edit", "write"]);
    await selected.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    assert.deepEqual(selected.state.active, ["edit", "write"]);
    const flagged = await harness(t, undefined, true);
    await flagged.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    assert(flagged.state.active.includes("write"));
    const custom = await harness(t);
    custom.sources.set("write", {
      path: "remote",
      source: "remote",
      scope: "temporary",
      origin: "top-level",
    });
    await custom.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    assert(custom.state.active.includes("write"));
    for (const ownerSource of [
      "git:github.com/fitchmultz/pi-change-working-dir@v0.5.0",
      "npm:pi-change-working-dir@0.6.0",
      "npm:@fitchmultz/pi-change-working-dir@0.6.1",
    ]) {
      const wrapped = await harness(t);
      wrapped.sources.set("write", {
        path: "cwd",
        source: ownerSource,
        scope: "user",
        origin: "top-level",
      });
      await wrapped.session.extensionRunner.emit({ type: "session_start", reason: "new" });
      assert.equal(wrapped.state.active.includes("write"), !supported);
    }
    const foreignScoped = await harness(t);
    foreignScoped.sources.set("write", {
      path: "cwd",
      source: "npm:@other/pi-change-working-dir@1.0.0",
      scope: "user",
      origin: "top-level",
    });
    await foreignScoped.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    assert(foreignScoped.state.active.includes("write"));
    const collision = await harness(t, ["edit", "write", "apply_patch"]);
    const registered = collision.tools.get("apply_patch");
    assert(registered);
    collision.tools.set("apply_patch", { ...registered, parameters: {} });
    await collision.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    assert.deepEqual(collision.state.active, ["edit", "write", "apply_patch"]);
  },
);

nodeTest(
  "editing guidance skips hidden and foreign tools and leaves base rules intact",
  async (t) => {
    const fixture = await harness(t);
    const registered = fixture.tools.get("apply_patch");
    assert(registered);
    fixture.tools.set("apply_patch", { ...registered, parameters: {} });
    const runner = fixture.session.extensionRunner;
    const options = {
      cwd: runner.createContext().cwd,
      selectedTools: [...EDITING_TOOL_NAMES],
      hiddenTools: ["write_files"],
      toolGuidelines: { apply_patch: ["foreign rule"], replace_text: ["existing rule"] },
    };
    for (const prompt of ["first", "second"]) {
      const { systemPromptOptions } = await runner.emitBeforeAgentStart(
        { messageType: "user", prompt },
        options,
      );
      const { toolGuidelines } = systemPromptOptions;
      assert.deepEqual(toolGuidelines.apply_patch, ["foreign rule"]);
      assert.equal(toolGuidelines.write_files, undefined);
      assert.deepEqual(toolGuidelines.replace_text, [
        "Use replace_text for repeats or ranges. Preview only when needed.",
        "existing rule",
      ]);
    }
    assert.deepEqual(options.toolGuidelines.replace_text, ["existing rule"]);
  },
);

nodeTest("environment opt-in and later manual selection survive the first turn", async (t) => {
  const previous = process.env.PI_APPLY_EDITS_KEEP_BUILTINS;
  process.env.PI_APPLY_EDITS_KEEP_BUILTINS = " YES ";
  try {
    const fixture = await harness(t);
    await fixture.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    assert(fixture.state.active.includes("edit"));
    assert(fixture.state.active.includes("write"));
  } finally {
    if (previous === undefined) {
      delete process.env.PI_APPLY_EDITS_KEEP_BUILTINS;
    } else {
      process.env.PI_APPLY_EDITS_KEEP_BUILTINS = previous;
    }
  }
  const fixture = await harness(t);
  const runner = fixture.session.extensionRunner;
  const emit: TriggerStartEmitter = runner.emitBeforeAgentStart.bind(runner);
  await emitBeforeAgentStart(emit, runner.createContext().cwd);
  fixture.state.active = ["read", "write"];
  await emitBeforeAgentStart(emit, runner.createContext().cwd);
  assert.deepEqual(fixture.state.active, ["read", "write"]);
});

nodeTest(
  "before_agent_start re-suppresses mid-session built-in edit/write re-activation idempotently",
  { skip: !maySupportExistingFileReplacement() },
  async (t) => {
    const fixture = await harness(t);
    const runner = fixture.session.extensionRunner;
    const { cwd } = runner.createContext();
    await runner.emit({ type: "session_start", reason: "new" });
    assert.deepEqual(fixture.state.active, ["read", ...EDITING_TOOL_NAMES]);

    fixture.state.active = ["read", "edit", "write", ...EDITING_TOOL_NAMES];
    const reactivated = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "turn 2" },
      { cwd, selectedTools: [...fixture.state.active] },
    );
    assert.deepEqual(fixture.state.active, ["read", ...EDITING_TOOL_NAMES]);
    // The runner emits a snapshot. Editing it would override later live selections in Pi.
    assert.deepEqual(reactivated.systemPromptOptions.selectedTools, [
      "read",
      "edit",
      "write",
      ...EDITING_TOOL_NAMES,
    ]);

    const activeBefore = fixture.state.active;
    const promptReactivated = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "turn 3" },
      { cwd, selectedTools: ["read", "edit", "write", "replace_text"] },
    );
    assert.equal(fixture.state.active, activeBefore);
    assert.deepEqual(promptReactivated.systemPromptOptions.selectedTools, [
      "read",
      "edit",
      "write",
      "replace_text",
    ]);
    assert.match(
      promptReactivated.systemPromptOptions.toolGuidelines.apply_patch?.[0] ?? "",
      /Use apply_patch.*replace_text.*write_files/,
    );
  },
);

nodeTest(
  "same-turn writer reactivation blocks only Pi writers while owned editing tools are active",
  { skip: !maySupportExistingFileReplacement() },
  async (t) => {
    const fixture = await harness(t);
    const runner = fixture.session.extensionRunner;
    const { cwd } = runner.createContext();
    await emitBeforeAgentStart(runner.emitBeforeAgentStart.bind(runner), cwd);
    assert.deepEqual(fixture.state.active, ["read", ...EDITING_TOOL_NAMES]);

    // A later peer can re-enable the writers after our before_agent_start handler has run.
    fixture.state.active = ["read", "edit", "write", ...EDITING_TOOL_NAMES];
    const callWriter = (toolName: string) =>
      runner.emitToolCall({ type: "tool_call", toolCallId: toolName, toolName, input: {} });
    for (const name of ["edit", "write"]) {
      const result = await callWriter(name);
      assert.equal(result?.block, true);
      assert.match(result.reason ?? "", /Apply Edits/);
    }
    fixture.sources.set("write", {
      path: "remote",
      source: "remote",
      scope: "temporary",
      origin: "top-level",
    });
    assert.equal(await callWriter("write"), undefined);
    fixture.state.active = ["read", "edit", "write"];
    assert.equal(await callWriter("edit"), undefined);

    const flagged = await harness(t, undefined, true);
    const flaggedRunner = flagged.session.extensionRunner;
    await flaggedRunner.emit({ type: "session_start", reason: "new" });
    assert.equal(
      await flaggedRunner.emitToolCall({
        type: "tool_call",
        toolName: "edit",
        toolCallId: "flagged",
        input: {},
      }),
      undefined,
    );
  },
);

nodeTest(
  "preparation expands leading ~, binds literal paths, and leaves optional-null validation to the host",
  () => {
    const [apply, , write] = createEditingTools(() => "/root");
    const prepareApply = apply.prepareArguments;
    const prepareWrite = write.prepareArguments;
    assert(prepareApply);
    assert(prepareWrite);
    const input = patch("@ literal file", "*** Update File: body", "*** Move to: body");
    assert.deepEqual(prepareApply({ input }), {
      input: input.replace("File: @ literal file", "File: /root/@ literal file"),
    });
    const raw = {
      files: [
        { path: "~", content: String.raw`C:\new\file\n`, mode: "create", preserveFormatting: null },
        { path: "./~", content: "literal\n", mode: "create", preserveFormatting: null },
      ],
      preview: null,
    };
    assert.deepEqual(prepareWrite(raw), {
      ...raw,
      files: [
        { ...raw.files[0], path: homedir() },
        { ...raw.files[1], path: "/root/./~" },
      ],
    });
    assert.equal(raw.files[0]?.path, "~");
    assert.throws(() => prepareWrite({ path: "x", content: "y" }), /files must be an array/);
  },
);

nodeTest(
  "structured preparation repairs JSON strings and single objects with indexed errors",
  () => {
    const [, replace, write] = createEditingTools(() => "/work");
    const prepareReplace = replace.prepareArguments;
    const prepareWrite = write.prepareArguments;
    assert(prepareReplace && prepareWrite);
    const preparedReplace = prepareReplace({
      files: JSON.stringify([
        { path: "one", edits: JSON.stringify({ oldText: "a", newText: "b", all: "true" }) },
      ]),
    });
    assert.partialDeepStrictEqual(preparedReplace, {
      files: [
        {
          path: "/work/one",
          edits: [{ oldText: "a", newText: "b", all: "true" }],
        },
      ],
    });
    const preparedWrite = prepareWrite({
      files: { path: "new", content: "x", mode: "create", preserveFormatting: "false" },
      preview: "true",
    });
    assert.partialDeepStrictEqual(preparedWrite, {
      files: [
        {
          path: "/work/new",
          content: "x",
          mode: "create",
          preserveFormatting: "false",
        },
      ],
      preview: true,
    });
    assert.throws(
      () =>
        prepareReplace({
          files: [
            { path: "ok", edits: [{ oldText: "a", newText: "b" }] },
            { path: "bad", edits: [{ oldText: 1, newText: "b" }] },
          ],
        }),
      /files\[1\]: edits\[0\]: Each edit needs string oldText and newText fields/,
    );
    assert.throws(
      () =>
        prepareReplace({
          files: [{ path: "bad", edits: [{ oldText: "a", newText: "b", insert: 1 }] }],
        }),
      /files\[0\]: edits\[0\]: insert must be a string/,
    );
    assert.throws(
      () =>
        prepareWrite({
          files: [
            { path: "ok", content: "a", mode: "create" },
            { path: "bad", content: "b", mode: "invalid" },
          ],
        }),
      /files\[1\]: mode must be "create" or "replace"/,
    );
    assert.throws(() => prepareReplace({ files: "not json" }), /files must be an array/);
    assert.throws(
      () => prepareReplace({ files: [{ path: "bad", edits: "not json" }] }),
      /files\[0\]: edits must be an array/,
    );
    assert.throws(
      () =>
        prepareReplace({
          files: ["ok", ""].map((path) => ({ path, edits: [{ oldText: "a", newText: "b" }] })),
        }),
      /files\[1\]: path must be a non-empty string/,
    );
    assert.throws(
      () =>
        prepareWrite({
          files: ["ok", ""].map((path) => ({ path, content: "text", mode: "create" })),
        }),
      /files\[1\]: path must be a non-empty string/,
    );
  },
);

nodeTest("nested patch forms bind once and reject ambiguous or mistyped input", () => {
  const [apply] = createEditingTools(() => "/work");
  const prepare = apply.prepareArguments;
  assert(prepare);
  const input = patch("old", "before", "after");
  const canonical = prepare({ input });
  assert.deepEqual(prepare(input), canonical);
  assert.deepEqual(prepare({ patch: input, preview: null }), { ...canonical, preview: null });
  for (const invalid of [false, 1, [input], { patch: 1 }, { input: [input] }, { patch: null }]) {
    assert.throws(() => prepare(invalid), /input must be a patch string/);
  }
  assert.throws(() => prepare({ patch: input, input }), /both input and patch/);
  assert.throws(() => prepare({ patch: input, input: null }), /both input and patch/);
  for (const preview of [false, "false", "FALSE", "0", 0]) {
    assert.deepEqual(prepare({ patch: input, preview }), { ...canonical, preview: false });
  }
  assert.deepEqual(prepare({ patch: input, preview: undefined }), canonical);
});

nodeTest(
  "malformed patch content reaches execution and returns a structured receipt",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("invalid-patch", undefined);
    const input = "*** Begin Patch\n*** Add File: untouched\n+new\n";
    const [apply] = createEditingTools(() => ctx.cwd);
    assert(apply.prepareArguments);
    const prepared = apply.prepareArguments({ input, preview: true });
    assert.deepEqual(prepared, { input, preview: true });
    assert.deepEqual(apply.getLocalEditTargets(prepared), { paths: [], preview: true });
    const result = await apply.execute("invalid-patch", prepared, undefined, undefined, ctx);
    assert.equal(result.isError, true);
    assert.match(result.details?.error ?? "", /End Patch/);
    assert.partialDeepStrictEqual(result.details, { files: [], modifiedFiles: [], preview: true });
    assert.partialDeepStrictEqual(result.structuredContent, {
      error: result.details?.error,
      files: [],
      modifiedFiles: [],
      preview: true,
    });
    await assert.rejects(readFile(join(ctx.cwd, "untouched")), { code: "ENOENT" });

    const [noCwd] = createEditingTools(() => {
      throw new Error("cwd unavailable");
    });
    assert(noCwd.prepareArguments);
    assert.throws(() => noCwd.prepareArguments?.({ input }), /cwd unavailable/);
    const [relativeCwd] = createEditingTools(() => "invalid-cwd");
    assert(relativeCwd.prepareArguments);
    assert.throws(
      () => relativeCwd.prepareArguments?.({ input: patch("untouched") }),
      /cwd must be absolute/,
    );
  },
);

nodeTest("preview coercion protects writes even without host validation", async (t) => {
  const { session } = await harness(t);
  const ctx = session.extensionRunner.createToolContext("preview", undefined);
  const [, , write] = createEditingTools(() => ctx.cwd);
  assert(write.prepareArguments);
  const files = [{ path: "preview.txt", content: "preview", mode: "create" }];
  for (const preview of [true, "true", "TRUE", "1", 1]) {
    const args = write.prepareArguments({ files, preview });
    const result = await write.execute("preview", args, undefined, undefined, ctx);
    assert.equal(result.details?.error, undefined);
    assert.partialDeepStrictEqual(result.details, {
      preview: true,
      modifiedFiles: [],
      files: [{ status: "unattempted" }],
    });
    await assert.rejects(readFile(join(ctx.cwd, "preview.txt")), { code: "ENOENT" });
  }
});

nodeTest("raw-string apply_patch keeps its admission cwd across change_dir", async (t) => {
  const { session } = await harness(t);
  const ctx = session.extensionRunner.createToolContext("raw", undefined);
  const other = join(ctx.cwd, "other");
  await mkdir(other);
  for (const dir of [ctx.cwd, other]) {
    await writeFile(join(dir, "target"), "before\n");
  }
  let cwd = ctx.cwd;
  const getCwd = t.mock.fn(() => cwd);
  const tracker = createEditingCallTracker();
  const [apply] = createEditingTools(getCwd, tracker);
  assert(apply.prepareArguments);
  const input = patch("target");
  // A call that ends before preparation must not claim the next identical patch.
  tracker.start("cancelled", input);
  tracker.end("cancelled");
  tracker.start("raw", input);
  const prepared = apply.prepareArguments(input);
  assert.equal(prepared.input, patch(join(ctx.cwd, "target")));
  cwd = other;
  // Pi validates a clone, and approval hooks can redirect a target to a relative path.
  const result = await apply.execute("raw", { input }, undefined, undefined, ctx);
  tracker.end("raw");
  assert.equal(getCwd.mock.callCount(), 1);
  assert.equal(result.details?.error, undefined);
  assert.deepEqual(result.details?.modifiedFiles, [join(ctx.cwd, "target")]);
  assert.equal(await readFile(join(ctx.cwd, "target"), "utf8"), "after\n");
  assert.equal(await readFile(join(other, "target"), "utf8"), "before\n");
});

for (const lifecycle of ["end", "clear"] as const) {
  nodeTest(`object-keyed calls do not keep abandoned admissions after ${lifecycle}`, async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("current", undefined);
    const other = join(ctx.cwd, "other");
    await mkdir(other);
    let cwd = ctx.cwd;
    const getCwd = t.mock.fn(() => cwd);
    const tracker = createEditingCallTracker();
    const [, , write] = createEditingTools(getCwd, tracker);
    assert(write.prepareArguments);
    const raw = {
      files: [{ path: "target", mode: "create" as const, content: "before switch\n" }],
    };
    tracker.start("abandoned", raw);
    if (lifecycle === "end") {
      tracker.end("abandoned");
    } else {
      tracker.clear();
    }
    tracker.start("current", raw);
    const prepared = write.prepareArguments(raw);
    assert.equal(prepared.files[0]?.path, join(ctx.cwd, "target"));
    cwd = other;
    // Validation may clone arguments, and an approval hook may redirect the path.
    const redirected = { files: raw.files };
    const result = await write.execute("current", redirected, undefined, undefined, ctx);
    assert.equal(getCwd.mock.callCount(), 1);
    assert.equal(result.details?.error, undefined);
    assert.deepEqual(result.details?.modifiedFiles, [join(ctx.cwd, "target")]);
    assert.equal(await readFile(join(ctx.cwd, "target"), "utf8"), "before switch\n");
    await assert.rejects(readFile(join(other, "target")), { code: "ENOENT" });
  });
}

nodeTest("local edit targets follow prepared paths and preview flags after approval hooks", () => {
  let cwd = "/work";
  const [apply, replace, write] = createEditingTools(() => cwd);
  assert(apply.prepareArguments && replace.prepareArguments && write.prepareArguments);
  const move = apply.prepareArguments({
    input: [
      "*** Begin Patch",
      "*** Add File: new/file",
      "+*** Delete File: body",
      "*** Update File: link/../from",
      "*** Move to: destination/to",
      "*** Delete File: /outside/old",
      "*** End Patch",
    ].join("\r\n"),
    preview: true,
  });
  const edits = replace.prepareArguments({
    files: ["one", "two"].map((path) => ({ path, edits: [{ oldText: "a", newText: "b" }] })),
  });
  const writes = write.prepareArguments({
    files: [
      { path: "~/note", mode: "create", content: "" },
      { path: "literal name ", mode: "replace", content: "" },
    ],
    preview: true,
  });
  cwd = "/elsewhere";
  const redirected = structuredClone(edits);
  assert(redirected.files[1]);
  redirected.files[1].path = "/approved/two";
  assert.deepEqual(apply.getLocalEditTargets(move), {
    paths: ["/work/new/file", "/work/link/../from", "/work/destination/to", "/outside/old"],
    preview: true,
  });
  assert.deepEqual(replace.getLocalEditTargets(redirected), {
    paths: ["/work/one", "/approved/two"],
    preview: false,
  });
  assert.deepEqual(write.getLocalEditTargets(writes), {
    paths: [join(homedir(), "note"), "/work/literal name "],
    preview: true,
  });
  assert.deepEqual(apply.getLocalEditTargets({ input: "malformed" }), {
    paths: [],
    preview: false,
  });
});

nodeTest(
  "binding, preflight, execution and display share one parse of the same patch",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("parse", undefined);
    const [apply] = createEditingTools(() => ctx.cwd);
    assert(apply.prepareArguments && apply.renderCall && apply.renderResult);
    const path = join(ctx.cwd, "parsed");
    const input = `*** Begin Patch\n*** Add File: parsed\n+${"word ".repeat(15000)}\n*** End Patch`;
    const validations = t.mock.method(String.prototype, "isWellFormed");
    const prepared = apply.prepareArguments({ input, preview: true });
    assert.equal(prepared.input, input.replace("File: parsed", `File: ${path}`));
    assert.deepEqual(apply.getLocalEditTargets(prepared), { paths: [path], preview: true });
    const result = await apply.execute("parse", prepared, undefined, undefined, ctx);
    assert.equal(result.details?.error, undefined);
    assert.deepEqual(result.details?.modifiedFiles, []);
    assert.equal(result.details.files[0]?.status, "unattempted");
    assert.match(result.details.files[0].diff, /\+word /);
    await assert.rejects(readFile(path), { code: "ENOENT" });
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const context = renderContext(ctx.cwd);
    const header = apply.renderCall({ input }, theme, context);
    assert.match(header.render(200).join(""), /parsed/);
    assert(!header.render(200).join("").includes(ctx.cwd));
    assert.equal(apply.renderCall(prepared, theme, { ...context, lastComponent: header }), header);
    assert.equal(
      validations.mock.calls.filter((call) => call.this === input || call.this === prepared.input)
        .length,
      1,
    );
    assert.deepEqual(
      apply.getLocalEditTargets({ input: prepared.input.replace(path, `${path}-other`) }).paths,
      [`${path}-other`],
    );
  },
);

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
  "preflight and execution agree on a redirected move after the directory changes",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("move", undefined);
    const source = join(ctx.cwd, "source");
    const destination = join(ctx.cwd, "approved", "destination");
    await writeFile(source, "original\n");
    let cwd = ctx.cwd;
    const [apply] = createEditingTools(() => cwd);
    assert(apply.prepareArguments);
    const prepared = apply.prepareArguments({
      input: "*** Begin Patch\n*** Update File: source\n*** Move to: proposed\n*** End Patch",
    });
    const elsewhere = join(ctx.cwd, "elsewhere");
    await mkdir(elsewhere);
    cwd = elsewhere;
    const args = { input: prepared.input.replace(join(ctx.cwd, "proposed"), destination) };
    assert.deepEqual(apply.getLocalEditTargets(args), {
      paths: [source, destination],
      preview: false,
    });
    const result = await apply.execute("move", args, undefined, undefined, ctx);
    assert.equal(result.isError, false);
    assert.equal(result.details?.error, undefined);
    assert.deepEqual(result.details?.modifiedFiles, [source, destination]);
    assert.equal(await readFile(destination, "utf8"), "original\n");
    await assert.rejects(readFile(source), /ENOENT/);
  },
);

nodeTest(
  "compaction includes partial commits while ignoring previews and uncertain paths",
  async (t) => {
    const fixture = await harness(t);
    const edited = new Set<string>();
    await fixture.session.extensionRunner.emit({
      type: "session_before_compact",
      reason: "manual",
      willRetry: false,
      branchEntries: [],
      signal: new AbortController().signal,
      preparation: {
        firstKeptEntryId: "fixture",
        isSplitTurn: true,
        tokensBefore: 0,
        settings: { enabled: true, keepRecentTokens: 0, reserveTokens: 0 },
        fileOps: { edited, read: new Set<string>(), written: new Set<string>() },
        turnPrefixMessages: [
          {
            role: "toolResult",
            toolCallId: "prefix",
            content: [],
            timestamp: 0,
            toolName: "write_files",
            isError: false,
            details: { modifiedFiles: ["/turn-prefix"] },
          },
        ],
        messagesToSummarize: [
          {
            role: "toolResult",
            toolCallId: "fixture",
            content: [],
            timestamp: 0,
            toolName: "apply_patch",
            isError: true,
            details: { modifiedFiles: ["/committed"], error: "later file failed" },
          },
          {
            role: "toolResult",
            toolCallId: "fixture",
            content: [],
            timestamp: 0,
            toolName: "replace_text",
            isError: false,
            details: { modifiedFiles: ["/preview"], preview: true },
          },
          {
            role: "toolResult",
            toolCallId: "fixture",
            content: [],
            timestamp: 0,
            toolName: "write_files",
            isError: false,
            details: { modifiedFiles: [], files: [{ path: "/uncertain", status: "uncertain" }] },
          },
          {
            role: "toolResult",
            toolCallId: "fixture",
            content: [],
            timestamp: 0,
            toolName: "unrelated",
            isError: false,
            details: { modifiedFiles: ["/unrelated"] },
          },
        ],
      },
    });
    assert.deepEqual([...edited].toSorted(), ["/committed", "/turn-prefix"]);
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
    assert.partialDeepStrictEqual(result.details?.files[0], expected);
    assert.partialDeepStrictEqual(firstStructuredFile(result.structuredContent), expected);
    assert.equal(Object.hasOwn(result.details?.files[0] ?? {}, "bytesAfter"), false);
    assert.equal(Object.hasOwn(firstStructuredFile(result.structuredContent), "bytesAfter"), false);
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

function firstStructuredFile(receipt: unknown): object {
  assert(receipt !== null && typeof receipt === "object");
  assert("files" in receipt);
  assert(Array.isArray(receipt.files));
  const file: unknown = receipt.files[0];
  assert(file !== null && typeof file === "object");
  return file;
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

const execFile = promisify(execFileCallback);

nodeTest(
  "startup loads the editing engine once and defers native addons and probes until first edit",
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-lazy-start-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(join(cwd, "sample.txt"), "before\n");
    const extensionUrl = new URL("../extensions/apply-edits.ts", import.meta.url).href;
    const engineUrl = new URL("../src/apply-edits.ts", import.meta.url).href;
    const script = `
      import childProcess from "node:child_process";
      import { registerHooks, syncBuiltinESMExports } from "node:module";
      let engineLoads = 0;
      registerHooks({
        load(url, context, nextLoad) {
          if (url === ${JSON.stringify(engineUrl)}) engineLoads++;
          return nextLoad(url, context);
        },
      });
      const dlopened = [];
      const originalDlopen = process.dlopen;
      process.dlopen = function patchedDlopen(moduleRef, filename, ...rest) {
        dlopened.push(String(filename));
        return originalDlopen.call(this, moduleRef, filename, ...rest);
      };
      const spawned = [];
      const originalExecFile = childProcess.execFile;
      childProcess.execFile = function patchedExecFile(file, ...rest) {
        spawned.push(String(file));
        return originalExecFile.call(this, file, ...rest);
      };
      syncBuiltinESMExports();

      const { default: editingExtension } = await import(${JSON.stringify(extensionUrl)});
      const tools = new Map();
      const handlers = new Map();
      let active = ["read", "edit", "write"];
      const builtinSource = { path: "builtin", source: "builtin", scope: "builtin", origin: "top-level" };
      const allTools = () => [
        { name: "read", sourceInfo: builtinSource, parameters: {} },
        { name: "edit", sourceInfo: builtinSource, parameters: {} },
        { name: "write", sourceInfo: builtinSource, parameters: {} },
        ...[...tools.values()].map((tool) => ({
          name: tool.name,
          sourceInfo: { path: "ext", source: "ext", scope: "user", origin: "top-level" },
          parameters: tool.parameters,
        })),
      ];
      editingExtension({
        registerFlag() {},
        getFlag() { return false; },
        registerTool(tool) {
          tools.set(tool.name, tool);
          active.push(tool.name);
        },
        getAllTools: allTools,
        getActiveTools: () => [...active],
        setActiveTools(next) { active = [...next]; },
        getCommands: () => [],
        events: { emit() {} },
        on(event, handler) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
      });
      const ctx = { cwd: ${JSON.stringify(cwd)}, sessionManager: {} };
      for (const handler of handlers.get("session_start") ?? []) {
        await handler({ type: "session_start", reason: "new" }, ctx);
      }
      const afterStart = {
        active: [...active],
        engineLoads,
        dlopened: [...dlopened],
        spawned: [...spawned],
      };
      const replaceTool = tools.get("replace_text");
      const firstEdit = await replaceTool.execute(
        "edit-1",
        { files: [{ path: "sample.txt", edits: [{ oldText: "before", newText: "after" }] }] },
        undefined,
        undefined,
        ctx,
      );
      const afterFirstEdit = {
        isError: firstEdit.isError === true,
        engineLoads,
        dlopened: [...dlopened],
        spawned: [...spawned],
      };
      const secondEdit = await replaceTool.execute(
        "edit-2",
        { files: [{ path: "sample.txt", edits: [{ oldText: "after", newText: "final" }] }] },
        undefined,
        undefined,
        ctx,
      );
      const afterSecondEdit = {
        isError: secondEdit.isError === true,
        engineLoads,
        dlopened: [...dlopened],
        spawned: [...spawned],
      };
      process.stdout.write(JSON.stringify({ afterStart, afterFirstEdit, afterSecondEdit }));
    `;
    const { stdout } = await execFile(process.execPath, ["--input-type=module", "-e", script]);
    const observed: unknown = JSON.parse(stdout);
    assert.partialDeepStrictEqual(observed, {
      afterStart: {
        active: ["read", ...EDITING_TOOL_NAMES],
        engineLoads: 1,
        dlopened: [],
        spawned: [],
      },
      afterFirstEdit: { isError: false, engineLoads: 1 },
      afterSecondEdit: { isError: false, engineLoads: 1 },
    });
    await t.test(
      "macOS arm64 loads native addon lazily once and spawns zero subprocesses across edits",
      { skip: process.platform !== "darwin" || process.arch !== "arm64" },
      async () => {
        assert.partialDeepStrictEqual(observed, {
          afterStart: { dlopened: [], spawned: [] },
          afterFirstEdit: { spawned: [] },
          afterSecondEdit: { spawned: [] },
        });
        assert(typeof observed === "object" && observed !== null && "afterFirstEdit" in observed);
        const first: unknown = Reflect.get(observed, "afterFirstEdit");
        const second: unknown = Reflect.get(observed, "afterSecondEdit");
        assert(
          typeof first === "object" &&
            first !== null &&
            typeof second === "object" &&
            second !== null,
        );
        const firstDlopen: unknown = Reflect.get(first, "dlopened");
        const secondDlopen: unknown = Reflect.get(second, "dlopened");
        assert(Array.isArray(firstDlopen) && Array.isArray(secondDlopen));
        assert.equal(firstDlopen.length, 1);
        assert.match(String(firstDlopen[0] ?? ""), /darwin-arm64\.node$/);
        assert.equal(secondDlopen.length, 1);
        assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "final\n");
      },
    );
  },
);

nodeTest("reload restores built-ins and re-suppresses the next session", async (t) => {
  const supported = await supportsExistingFileReplacement();
  if (!supported) {
    t.skip("Requires existing-file replacement support");
    return;
  }
  const fixture = await harness(t);
  const entries = () =>
    fixture.session.sessionManager
      .getBranch()
      .filter(
        (entry): entry is CustomEntry =>
          entry.type === "custom" && entry.customType === "apply-edits-suppressed-writers",
      );
  await fixture.session.extensionRunner.emit({ type: "session_start", reason: "new" });
  assert(!fixture.state.active.includes("edit"));
  assert(!fixture.state.active.includes("write"));
  const persisted = entries().at(-1);
  assert(persisted !== undefined);
  assert.deepEqual(persisted.data, { names: ["edit", "write"] });
  await fixture.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
  assert(fixture.state.active.includes("edit"));
  assert(fixture.state.active.includes("write"));
  assert.equal(entries().length, 1);
  await fixture.session.extensionRunner.emit({ type: "session_start", reason: "new" });
  assert(!fixture.state.active.includes("edit"));
  assert(!fixture.state.active.includes("write"));
  assert.equal(entries().length, 1);
  assert.deepEqual(entries().at(-1)?.data, { names: ["edit", "write"] });
});

nodeTest(
  "changing to keep-builtins restores suppressed and late custom writers and clears intent",
  { skip: !maySupportExistingFileReplacement() },
  async (t) => {
    const fixture = await harness(t);
    const { sessionManager, extensionRunner: runner } = fixture.session;
    await runner.emit({ type: "session_start", reason: "new" });
    assert.deepEqual(fixture.state.active, ["read", ...EDITING_TOOL_NAMES]);
    fixture.sources.set("write", {
      path: "remote",
      source: "remote",
      scope: "temporary",
      origin: "top-level",
    });
    const previous = process.env.PI_APPLY_EDITS_KEEP_BUILTINS;
    process.env.PI_APPLY_EDITS_KEEP_BUILTINS = "true";
    try {
      const { cwd } = runner.createContext();
      await emitBeforeAgentStart(runner.emitBeforeAgentStart.bind(runner), cwd);
      assert.deepEqual(fixture.state.active, ["read", ...EDITING_TOOL_NAMES, "edit", "write"]);
      assert.partialDeepStrictEqual(sessionManager.getBranch().at(-1), {
        type: "custom",
        customType: "apply-edits-suppressed-writers",
        data: { names: [] },
      });
    } finally {
      if (previous === undefined) {
        delete process.env.PI_APPLY_EDITS_KEEP_BUILTINS;
      } else {
        process.env.PI_APPLY_EDITS_KEEP_BUILTINS = previous;
      }
    }
  },
);

nodeTest(
  "reload preserves a peer's read-only selection after built-in writer suppression",
  { skip: !maySupportExistingFileReplacement() },
  async (t) => {
    const fixture = await harness(t);
    const { sessionManager, extensionRunner: runner } = fixture.session;
    await runner.emit({ type: "session_start", reason: "new" });
    assert.deepEqual(fixture.state.active, ["read", ...EDITING_TOOL_NAMES]);
    fixture.state.active = ["read"];
    await runner.emit({ type: "session_shutdown", reason: "reload" });
    assert.deepEqual(fixture.state.active, ["read"]);
    assert.partialDeepStrictEqual(sessionManager.getBranch().at(-1), {
      type: "custom",
      customType: "apply-edits-suppressed-writers",
      data: { names: ["edit", "write"] },
    });
  },
);

nodeTest(
  "a failed suppression entry append is retried once bound and then deduplicated",
  { skip: !maySupportExistingFileReplacement() },
  async (t) => {
    const fixture = await harness(t);
    const { sessionManager, extensionRunner: runner } = fixture.session;
    const originalAppend = sessionManager.appendCustomEntry.bind(sessionManager);
    let fail = true;
    const append = t.mock.method(
      sessionManager,
      "appendCustomEntry",
      (type: string, data: unknown) => {
        if (fail) {
          throw new Error("session writer unavailable");
        }
        return originalAppend(type, data);
      },
    );
    await runner.emit({ type: "session_start", reason: "new" });
    assert.deepEqual(fixture.state.active, ["read", ...EDITING_TOOL_NAMES]);
    const entry = ["apply-edits-suppressed-writers", { names: ["edit", "write"] }];
    assert.deepEqual(
      append.mock.calls.map((call) => call.arguments),
      [entry],
    );
    const { cwd } = runner.createContext();
    fail = false;
    await emitBeforeAgentStart(runner.emitBeforeAgentStart.bind(runner), cwd);
    await emitBeforeAgentStart(runner.emitBeforeAgentStart.bind(runner), cwd);
    assert.deepEqual(
      append.mock.calls.map((call) => call.arguments),
      [entry, entry],
    );
    assert.partialDeepStrictEqual(sessionManager.getBranch().at(-1), {
      type: "custom",
      customType: "apply-edits-suppressed-writers",
      data: { names: ["edit", "write"] },
    });
  },
);

nodeTest(
  "suppressed writers branch scan defers images and propagates traversal errors without retry",
  async (t) => {
    const deferred = await harness(t, ["read", ...EDITING_TOOL_NAMES]);
    deferred.session.sessionManager.appendCustomEntry("apply-edits-suppressed-writers", {
      names: ["edit", "write"],
    });
    const getBranch = t.mock.method(deferred.session.sessionManager, "getBranch");
    await deferred.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    assert.deepEqual(
      getBranch.mock.calls.map((call) => call.arguments),
      [[undefined, { images: "defer" }]],
    );
    assert.equal(getBranch.mock.calls[0]?.this, deferred.session.sessionManager);
    await deferred.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
    assert.deepEqual(deferred.state.active, ["read", ...EDITING_TOOL_NAMES, "edit", "write"]);

    const failing = await harness(t, ["read", ...EDITING_TOOL_NAMES]);
    const errors: string[] = [];
    failing.session.extensionRunner.onError((error) => {
      errors.push(`${error.event}: ${error.error}`);
    });
    const failingGetBranch = t.mock.method(failing.session.sessionManager, "getBranch", () => {
      throw new Error("branch traversal cycle");
    });
    await failing.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
    assert.deepEqual(
      failingGetBranch.mock.calls.map((call) => call.arguments),
      [[undefined, { images: "defer" }]],
    );
    assert.equal(failingGetBranch.mock.calls[0]?.this, failing.session.sessionManager);
    assert.deepEqual(errors, ["session_start: branch traversal cycle"]);
  },
);

nodeTest(
  "suppressed intent is re-adopted and late custom writer handoff respects exposure",
  async () => {
    const extensionUrl = new URL("../extensions/apply-edits.ts", import.meta.url).href;
    const script = `
    const { default: editingExtension } = await import(${JSON.stringify(extensionUrl)});
    const builtinSource = { path: "builtin", source: "builtin", scope: "builtin", origin: "top-level" };
    const extSource = { path: "ext", source: "ext", scope: "user", origin: "top-level" };
    function build(activeInitial) {
      const tools = new Map();
      const handlers = new Map();
      const appended = [];
      let active = [...activeInitial];
      const allTools = () => {
        const shadowed = new Set([...tools.values()].map((tool) => tool.name));
        return [
          ...[
            { name: "read", parameters: {} },
            { name: "edit", parameters: {} },
            { name: "write", parameters: {} },
          ]
            .filter((tool) => !shadowed.has(tool.name))
            .map((tool) => ({ ...tool, sourceInfo: builtinSource })),
          ...[...tools.values()].map((tool) => ({
            name: tool.name,
            sourceInfo: tool.sourceInfo ?? extSource,
            parameters: tool.parameters,
            exposure: tool.exposure,
          })),
        ];
      };
      editingExtension({
        registerFlag() {},
        getFlag() { return false; },
        registerTool(tool) {
          tools.set(tool.name, tool);
          active.push(tool.name);
        },
        getAllTools: allTools,
        getActiveTools: () => [...active],
        setActiveTools(next) { active = [...next]; },
        getCommands: () => [],
        events: { emit() {} },
        appendEntry(customType, data) { appended.push({ customType, data }); },
        on(event, handler) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
      });
      return {
        tools,
        handlers,
        appended,
        getActive: () => [...active],
      };
    }
    async function emit(session, event, ctx) {
      for (const handler of session.handlers.get(event.type) ?? []) {
        await handler(event, ctx);
      }
    }
    const persistedEntry = {
      type: "custom",
      customType: "apply-edits-suppressed-writers",
      data: { names: ["edit", "write"] },
    };
    const persistedCtx = { cwd: "/tmp", sessionManager: { getBranch: () => [persistedEntry] } };
    const restored = build(["read"]);
    await emit(restored, { type: "session_start", reason: "resume" }, persistedCtx);
    const restoredAfterStart = restored.getActive();
    await emit(restored, { type: "session_shutdown", reason: "reload" }, persistedCtx);
    const restoredAfterReload = restored.getActive();
    const restoredAppended = restored.appended;

    const before = {
      type: "before_agent_start",
      systemPromptOptions: { hiddenTools: [], toolGuidelines: {} },
    };
    const lateCtx = { cwd: "/tmp", sessionManager: {}, model: undefined };
    const lateGated = build(["read", "edit", "write"]);
    await emit(lateGated, { type: "session_start", reason: "new" }, lateCtx);
    lateGated.tools.set("edit", { name: "edit", parameters: {}, exposure: "codemode" });
    lateGated.tools.set("write", { name: "write", parameters: {}, exposure: "deferred" });
    await emit(lateGated, before, lateCtx);
    const afterGated = lateGated.getActive();

    const lateDirect = build(["read", "edit", "write"]);
    await emit(lateDirect, { type: "session_start", reason: "new" }, lateCtx);
    lateDirect.tools.set("edit", { name: "edit", parameters: {}, exposure: "model-only" });
    lateDirect.tools.set("write", { name: "write", parameters: {} });
    await emit(lateDirect, before, lateCtx);
    const afterDirect = lateDirect.getActive();
    process.stdout.write(JSON.stringify({
      restoredAfterStart,
      restoredAfterReload,
      restoredAppended,
      afterGated,
      afterDirect,
    }));
  `;
    const { stdout } = await execFile(process.execPath, ["--input-type=module", "-e", script]);
    const observed: unknown = JSON.parse(stdout);
    assert.partialDeepStrictEqual(observed, {
      restoredAfterStart: ["read", ...EDITING_TOOL_NAMES],
      restoredAfterReload: ["read", ...EDITING_TOOL_NAMES, "edit", "write"],
      restoredAppended: [],
      afterGated: ["read", ...EDITING_TOOL_NAMES],
      afterDirect: ["read", ...EDITING_TOOL_NAMES, "edit", "write"],
    });
  },
);

nodeTest(
  "initial and cached probe refusals restore built-in writers only in the executing session",
  { skip: !new Set(["darwin", "linux"]).has(process.platform) },
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-lazy-restore-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(join(cwd, "sample.txt"), "before\n");
    const extensionUrl = new URL("../extensions/apply-edits.ts", import.meta.url).href;
    const script = `
      import nodeFs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      if (process.platform === "darwin") {
        process.dlopen = function failingDlopen() {
          throw new Error("simulated native addon load failure");
        };
      } else {
        const originalAccess = nodeFs.promises.access;
        nodeFs.promises.access = async function failingAccess(path, ...rest) {
          if (path === "/bin/cp") {
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          }
          return originalAccess.call(this, path, ...rest);
        };
        syncBuiltinESMExports();
      }

      const { default: editingExtension } = await import(${JSON.stringify(extensionUrl)});
      function attachSession() {
        const tools = new Map();
        const handlers = new Map();
        let active = ["read", "edit", "write"];
        const builtinSource = { path: "builtin", source: "builtin", scope: "builtin", origin: "top-level" };
        const allTools = () => [
          { name: "read", sourceInfo: builtinSource, parameters: {} },
          { name: "edit", sourceInfo: builtinSource, parameters: {} },
          { name: "write", sourceInfo: builtinSource, parameters: {} },
          ...[...tools.values()].map((tool) => ({
            name: tool.name,
            sourceInfo: { path: "ext", source: "ext", scope: "user", origin: "top-level" },
            parameters: tool.parameters,
          })),
        ];
        editingExtension({
          registerFlag() {},
          getFlag() { return false; },
          registerTool(tool) {
            tools.set(tool.name, tool);
            active.push(tool.name);
          },
          getAllTools: allTools,
          getActiveTools: () => [...active],
          setActiveTools(next) { active = [...next]; },
          getCommands: () => [],
          events: { emit() {} },
          on(event, handler) {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          },
        });
        return { tools, handlers, getActive: () => [...active] };
      }

      const ctx = { cwd: ${JSON.stringify(cwd)}, sessionManager: {} };
      const first = attachSession();
      const second = attachSession();
      for (const session of [first, second]) {
        for (const handler of session.handlers.get("session_start") ?? []) {
          await handler({ type: "session_start", reason: "new" }, ctx);
        }
      }
      const firstAfterStart = first.getActive();
      const secondAfterStart = second.getActive();
      const firstResult = await first.tools.get("replace_text").execute(
        "fail-1",
        { files: [{ path: "sample.txt", edits: [{ oldText: "before", newText: "after" }] }] },
        undefined,
        undefined,
        ctx,
      );
      const firstAfterFail = first.getActive();
      const writerCalls = await Promise.all(
        (first.handlers.get("tool_call") ?? []).map((handler) =>
          handler({ type: "tool_call", toolName: "write", input: {} }, ctx),
        ),
      );

      // A cached refusal belongs to the second session only when it runs its own edit.
      const secondAfterFirstFail = second.getActive();
      const secondResult = await second.tools.get("replace_text").execute(
        "fail-2",
        { files: [{ path: "sample.txt", edits: [{ oldText: "before", newText: "after" }] }] },
        undefined,
        undefined,
        ctx,
      );
      const secondAfterFail = second.getActive();
      process.stdout.write(JSON.stringify({
        firstAfterStart,
        firstIsError: firstResult.isError === true,
        firstAfterFail,
        restoredWriterAllowed: writerCalls.length === 1 && writerCalls[0] === undefined,
        secondAfterStart,
        secondAfterFirstFail,
        secondIsError: secondResult.isError === true,
        secondAfterFail,
      }));
    `;
    const { stdout } = await execFile(process.execPath, ["--input-type=module", "-e", script]);
    const observed: unknown = JSON.parse(stdout);
    assert.partialDeepStrictEqual(observed, {
      firstAfterStart: ["read", ...EDITING_TOOL_NAMES],
      firstIsError: true,
      firstAfterFail: ["read", ...EDITING_TOOL_NAMES, "edit", "write"],
      restoredWriterAllowed: true,
      secondAfterStart: ["read", ...EDITING_TOOL_NAMES],
      secondAfterFirstFail: ["read", ...EDITING_TOOL_NAMES],
      secondIsError: true,
      secondAfterFail: ["read", ...EDITING_TOOL_NAMES, "edit", "write"],
    });
    assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "before\n");
  },
);

nodeTest(
  "failed restore persist-clear retries on later suppress and read-only restore defers built-ins",
  { skip: !new Set(["darwin", "linux"]).has(process.platform) },
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-restore-retry-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(join(cwd, "sample.txt"), "before\n");
    const extensionUrl = new URL("../extensions/apply-edits.ts", import.meta.url).href;
    const script = `
      import nodeFs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      if (process.platform === "darwin") {
        process.dlopen = function failingDlopen() {
          throw new Error("simulated native addon load failure");
        };
      } else {
        const originalAccess = nodeFs.promises.access;
        nodeFs.promises.access = async function failingAccess(path, ...rest) {
          if (path === "/bin/cp") {
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          }
          return originalAccess.call(this, path, ...rest);
        };
        syncBuiltinESMExports();
      }

      const { default: editingExtension } = await import(${JSON.stringify(extensionUrl)});
      const builtinSource = { path: "builtin", source: "builtin", scope: "builtin", origin: "top-level" };
      const extSource = { path: "ext", source: "ext", scope: "user", origin: "top-level" };
      function attachSession(initialActive = ["read", "edit", "write"], sharedBranch = []) {
        const tools = new Map();
        const handlers = new Map();
        const attempts = [];
        const persisted = [];
        let failAppend = false;
        let active = [...initialActive];
        const allTools = () => {
          const shadowed = new Set([...tools.values()].map((tool) => tool.name));
          return [
            ...[
              { name: "read", parameters: {} },
              { name: "edit", parameters: {} },
              { name: "write", parameters: {} },
            ]
              .filter((tool) => !shadowed.has(tool.name))
              .map((tool) => ({ ...tool, sourceInfo: builtinSource })),
            ...[...tools.values()].map((tool) => ({
              name: tool.name,
              sourceInfo: tool.sourceInfo ?? extSource,
              parameters: tool.parameters,
              exposure: tool.exposure,
            })),
          ];
        };
        editingExtension({
          registerFlag() {},
          getFlag() { return false; },
          registerTool(tool) {
            tools.set(tool.name, tool);
            if (!active.includes(tool.name) && initialActive.includes("edit")) {
              active.push(tool.name);
            }
          },
          getAllTools: allTools,
          getActiveTools: () => [...active],
          setActiveTools(next) { active = [...next]; },
          getCommands: () => [],
          events: { emit() {} },
          appendEntry(customType, data) {
            attempts.push({ customType, data });
            if (failAppend) {
              throw new Error("transient append failure");
            }
            const entry = { type: "custom", customType, data };
            persisted.push({ customType, data });
            sharedBranch.push(entry);
          },
          on(event, handler) {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          },
        });
        return {
          tools,
          handlers,
          attempts,
          persisted,
          setFailAppend(next) { failAppend = next; },
          getActive: () => [...active],
          setActive(next) { active = [...next]; },
        };
      }
      async function emit(session, event, ctx) {
        const results = [];
        for (const handler of session.handlers.get(event.type) ?? []) {
          results.push(await handler(event, ctx));
        }
        return results;
      }

      const ctx = { cwd: ${JSON.stringify(cwd)}, sessionManager: {}, model: undefined };
      const before = {
        type: "before_agent_start",
        systemPromptOptions: { hiddenTools: [], toolGuidelines: {} },
      };

      // Case 1 (L11-HE-01): failed persist([]) during restore(true) retries on next suppress().
      const retrySession = attachSession();
      await emit(retrySession, { type: "session_start", reason: "new" }, ctx);
      retrySession.setFailAppend(true);
      await retrySession.tools.get("replace_text").execute(
        "retry-fail",
        { files: [{ path: "sample.txt", edits: [{ oldText: "before", newText: "after" }] }] },
        undefined,
        undefined,
        ctx,
      );
      const retryActiveAfterFail = retrySession.getActive();
      const retryPersistedBeforeRecover = [...retrySession.persisted];
      retrySession.setFailAppend(false);
      await emit(retrySession, before, ctx);
      await emit(retrySession, before, ctx);

      // Case 2 (L11-HE-03): restore(true) in read-only session defers writers without injecting them,
      // retains persisted suppression until restored, and clears it once an owned editing tool returns.
      const roSession = attachSession();
      await emit(roSession, { type: "session_start", reason: "new" }, ctx);
      roSession.setActive(["read"]);
      await roSession.tools.get("replace_text").execute(
        "ro-fail",
        { files: [{ path: "sample.txt", edits: [{ oldText: "before", newText: "after" }] }] },
        undefined,
        undefined,
        ctx,
      );
      const roActiveAfterFail = roSession.getActive();
      const roPersistedAfterFail = [...roSession.persisted];
      const roToolCallCheck = await emit(
        roSession,
        { type: "tool_call", toolCallId: "w", toolName: "write", input: {} },
        ctx,
      );
      await emit(roSession, before, ctx);
      const roActiveStillReadOnly = roSession.getActive();
      roSession.setActive(["read", "replace_text"]);
      await emit(roSession, before, ctx);
      const roActiveAfterReturn = roSession.getActive();
      const roPersistedAfterReturn = [...roSession.persisted];
      roSession.setActive(["read", "replace_text", "write"]);
      await emit(roSession, before, ctx);
      const roActiveAfterManualTrim = roSession.getActive();

      // Case 3 (reload in read-only mode): reload preserves persisted suppression until replace_text returns.
      const reloadBranch = [];
      const reloadCtx = {
        cwd: ${JSON.stringify(cwd)},
        sessionManager: { getBranch: () => reloadBranch },
        model: undefined,
      };
      const beforeReload = attachSession(["read", "edit", "write"], reloadBranch);
      await emit(beforeReload, { type: "session_start", reason: "new" }, reloadCtx);
      beforeReload.setActive(["read"]);
      await beforeReload.tools.get("replace_text").execute(
        "reload-ro-fail",
        { files: [{ path: "sample.txt", edits: [{ oldText: "before", newText: "after" }] }] },
        undefined,
        undefined,
        reloadCtx,
      );
      await emit(beforeReload, { type: "session_shutdown", reason: "reload" }, reloadCtx);
      const reloadActiveAfterShutdown = beforeReload.getActive();
      const afterReload = attachSession(["read"], reloadBranch);
      await emit(afterReload, { type: "session_start", reason: "resume" }, reloadCtx);
      const reloadActiveAfterStart = afterReload.getActive();
      afterReload.setActive(["read", "replace_text"]);
      await emit(afterReload, before, reloadCtx);
      const reloadActiveAfterReturn = afterReload.getActive();
      const reloadBranchData = reloadBranch.map((entry) => entry.data);

      // Case 4 (deferred custom-slot handoff): a declarable custom writer replacing a deferred
      // suppressed edit slot is reactivated alongside eligible built-ins when editing returns,
      // while a non-declarable custom writer stays inactive.
      const customDeferred = attachSession();
      await emit(customDeferred, { type: "session_start", reason: "new" }, ctx);
      customDeferred.setActive(["read"]);
      await customDeferred.tools.get("replace_text").execute(
        "custom-ro-fail",
        { files: [{ path: "sample.txt", edits: [{ oldText: "before", newText: "after" }] }] },
        undefined,
        undefined,
        ctx,
      );
      customDeferred.tools.set("edit", { name: "edit", parameters: {}, exposure: "direct" });
      customDeferred.setActive(["read", "replace_text"]);
      await emit(customDeferred, before, ctx);
      const customDeferredActive = customDeferred.getActive();

      const gatedDeferred = attachSession();
      await emit(gatedDeferred, { type: "session_start", reason: "new" }, ctx);
      gatedDeferred.setActive(["read"]);
      await gatedDeferred.tools.get("replace_text").execute(
        "gated-ro-fail",
        { files: [{ path: "sample.txt", edits: [{ oldText: "before", newText: "after" }] }] },
        undefined,
        undefined,
        ctx,
      );
      gatedDeferred.tools.set("edit", { name: "edit", parameters: {}, exposure: "codemode" });
      gatedDeferred.setActive(["read", "replace_text"]);
      await emit(gatedDeferred, before, ctx);
      const gatedDeferredActive = gatedDeferred.getActive();

      const customReloadBranch = [];
      const customReloadCtx = {
        cwd: ${JSON.stringify(cwd)},
        sessionManager: { getBranch: () => customReloadBranch },
        model: undefined,
      };
      const beforeCustomReload = attachSession(["read", "edit", "write"], customReloadBranch);
      await emit(beforeCustomReload, { type: "session_start", reason: "new" }, customReloadCtx);
      beforeCustomReload.setActive(["read"]);
      await beforeCustomReload.tools.get("replace_text").execute(
        "custom-reload-fail",
        { files: [{ path: "sample.txt", edits: [{ oldText: "before", newText: "after" }] }] },
        undefined,
        undefined,
        customReloadCtx,
      );
      await emit(beforeCustomReload, { type: "session_shutdown", reason: "reload" }, customReloadCtx);
      const afterCustomReload = attachSession(["read"], customReloadBranch);
      afterCustomReload.tools.set("edit", { name: "edit", parameters: {}, exposure: "direct" });
      await emit(afterCustomReload, { type: "session_start", reason: "resume" }, customReloadCtx);
      afterCustomReload.setActive(["read", "replace_text"]);
      await emit(afterCustomReload, before, customReloadCtx);
      const customReloadActiveAfterReturn = afterCustomReload.getActive();

      process.stdout.write(JSON.stringify({
        retryActiveAfterFail,
        retryPersistedBeforeRecover,
        retryAttempts: retrySession.attempts,
        retryPersisted: retrySession.persisted,
        roActiveAfterFail,
        roPersistedAfterFail,
        roWriterAllowed: roToolCallCheck.every((entry) => entry === undefined),
        roActiveStillReadOnly,
        roActiveAfterReturn,
        roPersistedAfterReturn,
        roActiveAfterManualTrim,
        reloadActiveAfterShutdown,
        reloadActiveAfterStart,
        reloadActiveAfterReturn,
        reloadBranchData,
        customDeferredActive,
        gatedDeferredActive,
        customReloadActiveAfterReturn,
      }));
    `;
    const { stdout } = await execFile(process.execPath, ["--input-type=module", "-e", script]);
    const observed: unknown = JSON.parse(stdout);
    const suppressedEntry = {
      customType: "apply-edits-suppressed-writers",
      data: { names: ["edit", "write"] },
    };
    const pendingRestoreEntry = {
      customType: "apply-edits-suppressed-writers",
      data: { names: ["edit", "write"], restorePending: true },
    };
    const clearedEntry = {
      customType: "apply-edits-suppressed-writers",
      data: { names: [] },
    };
    assert.partialDeepStrictEqual(observed, {
      retryActiveAfterFail: ["read", ...EDITING_TOOL_NAMES, "edit", "write"],
      retryPersistedBeforeRecover: [suppressedEntry],
      retryAttempts: [suppressedEntry, clearedEntry, clearedEntry],
      retryPersisted: [suppressedEntry, clearedEntry],
      roActiveAfterFail: ["read"],
      roPersistedAfterFail: [suppressedEntry, pendingRestoreEntry],
      roWriterAllowed: true,
      roActiveStillReadOnly: ["read"],
      roActiveAfterReturn: ["read", "replace_text", "edit", "write"],
      roPersistedAfterReturn: [suppressedEntry, pendingRestoreEntry, clearedEntry],
      roActiveAfterManualTrim: ["read", "replace_text", "write"],
      reloadActiveAfterShutdown: ["read"],
      reloadActiveAfterStart: ["read"],
      reloadActiveAfterReturn: ["read", "replace_text", "edit", "write"],
      reloadBranchData: [
        { names: ["edit", "write"] },
        { names: ["edit", "write"], restorePending: true },
        { names: [] },
      ],
      customDeferredActive: ["read", "replace_text", "write", "edit"],
      gatedDeferredActive: ["read", "replace_text", "write"],
      customReloadActiveAfterReturn: ["read", "replace_text", "write", "edit"],
    });
  },
);

nodeTest(
  "session_shutdown clears nativeContext so prepareArguments refuses stale cwd",
  async (t) => {
    const fixture = await harness(t);
    const runner = fixture.session.extensionRunner;
    const replace = fixture.tools.get("replace_text");
    assert(replace?.prepareArguments);
    await runner.emit({ type: "session_start", reason: "new" });
    const beforeShutdown = replace.prepareArguments({
      files: [{ path: "target.txt", edits: [{ oldText: "a", newText: "b" }] }],
    });
    assert.partialDeepStrictEqual(beforeShutdown, {
      files: [{ path: join(runner.createContext().cwd, "target.txt") }],
    });
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    assert.throws(
      () =>
        replace.prepareArguments?.({
          files: [{ path: "target.txt", edits: [{ oldText: "a", newText: "b" }] }],
        }),
      /Editing session context is not initialized/,
    );
    await runner.emit({ type: "session_start", reason: "new" });
    assert.partialDeepStrictEqual(
      replace.prepareArguments({
        files: [{ path: "target.txt", edits: [{ oldText: "a", newText: "b" }] }],
      }),
      { files: [{ path: join(runner.createContext().cwd, "target.txt") }] },
    );
  },
);

nodeTest(
  "editing guidance treats codemode-exposed grep as visible only when codemode is active, grep is not hidden, and callers allow tools",
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-codemode-grep-")));
    const state = { active: ["read", "codemode", ...EDITING_TOOL_NAMES] };
    let grepExposure: "codemode" | "direct" | "hidden" | "model-only" = "codemode";
    let grepCallers: readonly string[] | undefined;
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    runtime.registerProvider("offline-test", {
      api: "openai-completions",
      apiKey: "unused-offline-key",
      baseUrl: "http://127.0.0.1:1",
      models: [
        {
          id: "gemini-4-neon",
          name: "gemini-4-neon",
          reasoning: false,
          input: ["text"],
          contextWindow: 200_000,
          maxTokens: 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });
    const gemini = runtime.getModel("offline-test", "gemini-4-neon");
    assert(gemini);
    const builtinSource = {
      path: "builtin",
      source: "builtin",
      scope: "builtin" as const,
      origin: "top-level" as const,
    };
    const loader = new DefaultResourceLoader({
      cwd: root,
      agentDir: join(root, "agent"),
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        (pi) => {
          const getAllTools = pi.getAllTools.bind(pi);
          t.mock.method(pi, "getAllTools", () => [
            ...getAllTools().filter((item) => item.name !== "grep" && item.name !== "codemode"),
            {
              name: "grep",
              description: "Search files",
              parameters: {},
              exposure: grepExposure,
              ...(grepCallers === undefined ? {} : { callers: grepCallers }),
              sourceInfo: builtinSource,
            },
            {
              name: "codemode",
              description: "Run JS",
              parameters: {},
              exposure: "direct" as const,
              sourceInfo: builtinSource,
            },
          ]);
          t.mock.method(pi, "getActiveTools", () => state.active);
          t.mock.method(pi, "setActiveTools", (next: readonly string[]) => {
            state.active = [...next];
          });
          editingExtension(pi);
        },
      ],
    });
    await loader.reload({ resolveProjectTrust: async () => false });
    const { session } = await createAgentSession({
      cwd: root,
      agentDir: join(root, "agent"),
      model: gemini,
      resourceLoader: loader,
      modelRuntime: runtime,
      settingsManager: settings,
      sessionManager: SessionManager.inMemory(root),
    });
    t.after(async () => {
      session.dispose();
      await rm(root, { recursive: true, force: true });
    });

    const runner = session.extensionRunner;
    const { cwd } = runner.createContext();
    const run = async (active: readonly string[], hiddenTools: readonly string[] = []) => {
      state.active = [...active];
      const { systemPromptOptions } = await runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "edit" },
        { cwd, selectedTools: [...active], hiddenTools: [...hiddenTools] },
      );
      return systemPromptOptions.toolGuidelines.apply_patch?.[0] ?? "";
    };

    assert.match(await run(["read", "codemode", ...EDITING_TOOL_NAMES]), /grep context/);
    assert.doesNotMatch(
      await run(["read", "codemode", ...EDITING_TOOL_NAMES], ["grep"]),
      /grep context/,
    );
    assert.doesNotMatch(
      await run(["read", "codemode", ...EDITING_TOOL_NAMES], ["codemode"]),
      /grep context/,
    );
    assert.doesNotMatch(await run(["read", ...EDITING_TOOL_NAMES]), /grep context/);
    grepCallers = ["model"];
    assert.doesNotMatch(await run(["read", "codemode", ...EDITING_TOOL_NAMES]), /grep context/);
    grepCallers = [];
    assert.doesNotMatch(await run(["read", "codemode", ...EDITING_TOOL_NAMES]), /grep context/);
    grepCallers = ["model", "tools"];
    assert.match(await run(["read", "codemode", ...EDITING_TOOL_NAMES]), /grep context/);
    grepExposure = "direct";
    assert.match(await run(["read", "codemode", ...EDITING_TOOL_NAMES]), /grep context/);
    grepCallers = undefined;
    assert.doesNotMatch(await run(["read", "codemode", ...EDITING_TOOL_NAMES]), /grep context/);
    grepCallers = ["tools"];
    grepExposure = "hidden";
    assert.doesNotMatch(await run(["read", "codemode", ...EDITING_TOOL_NAMES]), /grep context/);
    grepExposure = "model-only";
    assert.doesNotMatch(await run(["read", "codemode", ...EDITING_TOOL_NAMES]), /grep context/);
  },
);

nodeTest(
  "isDirectoryOwner deduplicates candidate directories and memoizes manifest reads per instance",
  async (t) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-dir-owner-")));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const manifestPath = join(dir, "package.json");
    await writeFile(manifestPath, JSON.stringify({ name: "@fitchmultz/pi-change-working-dir" }));
    let manifestReads = 0;
    const originalReadFileSync = nodeFs.readFileSync.bind(nodeFs);
    t.mock.method(
      nodeFs,
      "readFileSync",
      (...args: Readonly<Parameters<typeof nodeFs.readFileSync>>) => {
        if (String(args[0]) === manifestPath) {
          manifestReads++;
        }
        return originalReadFileSync(...args);
      },
    );
    syncBuiltinESMExports();
    const wrappedSource = {
      path: join(dir, "index.js"),
      baseDir: dir,
      source: "local",
      scope: "user" as const,
      origin: "top-level" as const,
    };
    try {
      const first = await harness(t, ["read", "edit", "write", ...EDITING_TOOL_NAMES], false, dir);
      first.sources.set("edit", wrappedSource);
      first.sources.set("write", wrappedSource);
      const firstRunner = first.session.extensionRunner;
      await firstRunner.emit({ type: "session_start", reason: "new" });
      await emitBeforeAgentStart(firstRunner.emitBeforeAgentStart.bind(firstRunner), dir);
      await firstRunner.emitToolCall({
        type: "tool_call",
        toolCallId: "1",
        toolName: "edit",
        input: {},
      });
      assert.equal(manifestReads, 1);

      const second = await harness(t, ["read", "edit", "write", ...EDITING_TOOL_NAMES], false, dir);
      second.sources.set("edit", wrappedSource);
      second.sources.set("write", wrappedSource);
      await second.session.extensionRunner.emit({ type: "session_start", reason: "new" });
      assert.equal(manifestReads, 2);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);

nodeTest(
  "tracker.start evicts duplicate toolCallId entries and fallback queue recovers cwd across structuredClone",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("tracker", undefined);
    const other = join(ctx.cwd, "other");
    await mkdir(other);
    for (const dir of [ctx.cwd, other]) {
      await writeFile(join(dir, "a.txt"), "before\n");
      await writeFile(join(dir, "target.txt"), "before\n");
    }
    let cwd = ctx.cwd;
    const getCwd = t.mock.fn(() => cwd);
    const tracker = createEditingCallTracker();
    const [apply, , write] = createEditingTools(getCwd, tracker);
    assert(apply.prepareArguments && write.prepareArguments);

    // L11-HE-06: duplicate toolCallId registration evicts the stale queue entry.
    const rawA = patch("a.txt");
    const rawB = patch("b.txt");
    tracker.start("dup", rawA);
    tracker.start("dup", rawB);
    tracker.start("real-a", rawA);
    apply.prepareArguments(rawA);
    cwd = other;
    const dupResult = await apply.execute("real-a", { input: rawA }, undefined, undefined, ctx);
    tracker.end("real-a");
    tracker.end("dup");
    assert.equal(dupResult.details?.error, undefined);
    assert.deepEqual(dupResult.details?.modifiedFiles, [join(ctx.cwd, "a.txt")]);
    assert.equal(await readFile(join(ctx.cwd, "a.txt"), "utf8"), "after\n");
    assert.equal(await readFile(join(other, "a.txt"), "utf8"), "before\n");

    // L11-HE-07: fallback queue recovers pinned cwd across structuredClone when an earlier identical
    // call aborts before preparation, including when Pi drops optional nulls during validation.
    cwd = ctx.cwd;
    const callsBeforeFallback = getCwd.mock.callCount();
    const sameInput = patch("target.txt");
    tracker.start("aborted-early", sameInput);
    tracker.start("survivor", sameInput);
    const prepared = apply.prepareArguments(sameInput);
    tracker.end("aborted-early");
    cwd = other;
    const cloned = structuredClone(prepared);
    const survivorResult = await apply.execute("survivor", cloned, undefined, undefined, ctx);
    tracker.end("survivor");
    assert.equal(getCwd.mock.callCount(), callsBeforeFallback + 1);
    assert.equal(survivorResult.details?.error, undefined);
    assert.deepEqual(survivorResult.details?.modifiedFiles, [join(ctx.cwd, "target.txt")]);
    assert.equal(await readFile(join(ctx.cwd, "target.txt"), "utf8"), "after\n");
    assert.equal(await readFile(join(other, "target.txt"), "utf8"), "before\n");

    await writeFile(join(ctx.cwd, "null-target.txt"), "before\n");
    await writeFile(join(other, "null-target.txt"), "before\n");
    cwd = ctx.cwd;
    const callsBeforeNullFallback = getCwd.mock.callCount();
    const rawWithNull = { input: patch("null-target.txt"), preview: null };
    tracker.start("aborted-null", rawWithNull);
    tracker.start("survivor-null", rawWithNull);
    const preparedWithNull = apply.prepareArguments(rawWithNull);
    assert.equal(Reflect.get(preparedWithNull, "preview"), null);
    tracker.end("aborted-null");
    cwd = other;
    // Pi drops optional null fields during validation, passing a cloned object without `preview`.
    const validatedWithoutNull = { input: preparedWithNull.input };
    const nullSurvivorResult = await apply.execute(
      "survivor-null",
      validatedWithoutNull,
      undefined,
      undefined,
      ctx,
    );
    tracker.end("survivor-null");
    assert.equal(getCwd.mock.callCount(), callsBeforeNullFallback + 1);
    assert.equal(nullSurvivorResult.details?.error, undefined);
    assert.deepEqual(nullSurvivorResult.details?.modifiedFiles, [join(ctx.cwd, "null-target.txt")]);
    assert.equal(await readFile(join(ctx.cwd, "null-target.txt"), "utf8"), "after\n");
    assert.equal(await readFile(join(other, "null-target.txt"), "utf8"), "before\n");

    // Normal callCwds hit discards its fallback entry so a later unrelated call does not consume it.
    await writeFile(join(ctx.cwd, "clean.txt"), "before\n");
    await writeFile(join(other, "clean.txt"), "before\n");
    cwd = ctx.cwd;
    const cleanInput = patch("clean.txt");
    tracker.start("normal-1", cleanInput);
    tracker.start("normal-2", cleanInput);
    const preparedNormal = apply.prepareArguments(cleanInput);
    const normalRes = await apply.execute(
      "normal-1",
      structuredClone(preparedNormal),
      undefined,
      undefined,
      ctx,
    );
    tracker.end("normal-1");
    tracker.end("normal-2");
    assert.equal(normalRes.details?.error, undefined);
    assert.deepEqual(normalRes.details?.modifiedFiles, [join(ctx.cwd, "clean.txt")]);

    // Ending all siblings in an ambiguous group evicts the fallback entry so a later call in a new
    // cwd never inherits the ended group's stale cwd; unrelated in-flight calls cannot steal it either.
    await writeFile(join(ctx.cwd, "ended.txt"), "before\n");
    await writeFile(join(other, "ended.txt"), "before\n");
    cwd = ctx.cwd;
    const endedInput = patch("ended.txt");
    tracker.start("ended-1", endedInput);
    tracker.start("ended-2", endedInput);
    const endedPrepared = apply.prepareArguments(endedInput);
    tracker.end("ended-1");
    cwd = other;
    // Unrelated call cannot steal ended-2's live fallback entry.
    const callsBeforeOutsider = getCwd.mock.callCount();
    const outsiderRes = await apply.execute(
      "outsider",
      { input: endedInput },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(outsiderRes.details?.error, undefined);
    assert.equal(getCwd.mock.callCount(), callsBeforeOutsider + 1);
    assert.deepEqual(outsiderRes.details?.modifiedFiles, [join(other, "ended.txt")]);
    // Now end the remaining sibling without executing it, then run a later call with identical args.
    tracker.end("ended-2");
    await writeFile(join(other, "ended.txt"), "before\n");
    const callsBeforeLater = getCwd.mock.callCount();
    const laterRes = await apply.execute(
      "later-call",
      structuredClone(endedPrepared),
      undefined,
      undefined,
      ctx,
    );
    assert.equal(laterRes.details?.error, undefined);
    assert.equal(getCwd.mock.callCount(), callsBeforeLater + 1);
    assert.equal(await readFile(join(ctx.cwd, "ended.txt"), "utf8"), "after\n");

    // Bounded eviction keeps fallback queue capped at 64 entries.
    cwd = ctx.cwd;
    const firstAmbiguous = {
      files: [{ path: "evict-0.txt", mode: "create" as const, content: "x\n" }],
    };
    tracker.start("ev-0-a", firstAmbiguous);
    tracker.start("ev-0-b", firstAmbiguous);
    const firstPrepared = write.prepareArguments(firstAmbiguous);
    tracker.end("ev-0-a");
    for (let i = 1; i <= 65; i++) {
      const raw = { files: [{ path: `evict-${i}.txt`, mode: "create" as const, content: "x\n" }] };
      tracker.start(`ev-${i}-a`, raw);
      tracker.start(`ev-${i}-b`, raw);
      write.prepareArguments(raw);
      tracker.end(`ev-${i}-a`);
    }
    cwd = other;
    const callsBeforeEvicted = getCwd.mock.callCount();
    const evictedRes = await write.execute(
      "ev-0-b",
      {
        files: [{ path: firstPrepared.files[0]?.path ?? "", mode: "create", content: "x\n" }],
      },
      undefined,
      undefined,
      ctx,
    );
    tracker.clear();
    assert.equal(evictedRes.details?.error, undefined);
    assert.equal(getCwd.mock.callCount(), callsBeforeEvicted + 1);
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
