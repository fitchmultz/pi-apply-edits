import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { promisify } from "node:util";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type BuildSystemPromptOptions,
  type CustomEntry,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import editingExtension from "../extensions/apply-edits.ts";
import { createEditingCallTracker, createEditingTools, EDITING_TOOL_NAMES } from "../src/tools.ts";
import {
  maySupportExistingFileReplacement,
  supportsExistingFileReplacement,
} from "../src/file-system.ts";
import { harness, patch } from "./extension-harness.ts";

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
      assert.deepEqual(toolGuidelines["apply_patch"], ["foreign rule"]);
      assert.equal(toolGuidelines["write_files"], undefined);
      assert.deepEqual(toolGuidelines["replace_text"], [
        "Use replace_text for repeats or ranges. Preview only when needed.",
        "existing rule",
      ]);
    }
    assert.deepEqual(options.toolGuidelines.replace_text, ["existing rule"]);
  },
);

nodeTest("environment opt-in and later manual selection survive the first turn", async (t) => {
  const previous = process.env["PI_APPLY_EDITS_KEEP_BUILTINS"];
  process.env["PI_APPLY_EDITS_KEEP_BUILTINS"] = " YES ";
  try {
    const fixture = await harness(t);
    await fixture.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    assert(fixture.state.active.includes("edit"));
    assert(fixture.state.active.includes("write"));
  } finally {
    if (previous === undefined) {
      delete process.env["PI_APPLY_EDITS_KEEP_BUILTINS"];
    } else {
      process.env["PI_APPLY_EDITS_KEEP_BUILTINS"] = previous;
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
      promptReactivated.systemPromptOptions.toolGuidelines["apply_patch"]?.[0] ?? "",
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
    const previous = process.env["PI_APPLY_EDITS_KEEP_BUILTINS"];
    process.env["PI_APPLY_EDITS_KEEP_BUILTINS"] = "true";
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
        delete process.env["PI_APPLY_EDITS_KEEP_BUILTINS"];
      } else {
        process.env["PI_APPLY_EDITS_KEEP_BUILTINS"] = previous;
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

      // Case 4 (deferred publication fallback scope): publication fallback restores only suppressed
      // built-in/directory-owner writers, never activating custom replacements (which may have
      // defaultActive: false), matching test/unsupported-filesystem.test.ts.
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
      customDeferredActive: ["read", "replace_text", "write"],
      customReloadActiveAfterReturn: ["read", "replace_text", "write"],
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
      /Editing session context is stale/,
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
      return systemPromptOptions.toolGuidelines["apply_patch"]?.[0] ?? "";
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
