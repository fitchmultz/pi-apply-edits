import assert from "node:assert/strict";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import type { CustomEntry } from "@earendil-works/pi-coding-agent";
import { EDITING_TOOL_NAMES } from "../src/tools.ts";
import { maySupportExistingFileReplacement } from "../src/file-system.ts";
import { beforeAgentStart, harness } from "./extension-harness.ts";

nodeTest(
  "startup respects active selection, keep-builtins, and custom writer ownership",
  async (t) => {
    const normal = await harness(t);
    await normal.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    const supported = maySupportExistingFileReplacement();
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
  await beforeAgentStart(runner);
  fixture.state.active = ["read", "write"];
  await beforeAgentStart(runner);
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

    const activeBefore = [...fixture.state.active];
    const promptReactivated = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "turn 3" },
      { cwd, selectedTools: ["read", "edit", "write", "replace_text"] },
    );
    assert.deepEqual(fixture.state.active, activeBefore);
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
    await beforeAgentStart(runner);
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
  "reload restores built-ins and re-suppresses the next session",
  { skip: !maySupportExistingFileReplacement() },
  async (t) => {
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
  },
);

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
      await beforeAgentStart(runner);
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
    t.mock.method(sessionManager, "appendCustomEntry", (type: string, data: unknown) => {
      if (fail) {
        throw new Error("session writer unavailable");
      }
      return originalAppend(type, data);
    });
    await runner.emit({ type: "session_start", reason: "new" });
    assert.deepEqual(fixture.state.active, ["read", ...EDITING_TOOL_NAMES]);
    const entries = () =>
      sessionManager
        .getBranch()
        .filter(
          (entry) =>
            entry.type === "custom" && entry.customType === "apply-edits-suppressed-writers",
        );
    assert.deepEqual(entries(), []);
    fail = false;
    await beforeAgentStart(runner);
    await beforeAgentStart(runner);
    assert.equal(entries().length, 1);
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
    assert.deepEqual(errors, ["session_start: branch traversal cycle"]);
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
  "only declarable replacement writers inherit suppressed slots",
  { skip: !maySupportExistingFileReplacement() },
  async (t) => {
    for (const { edit, write, expected } of [
      { edit: "codemode", write: "deferred", expected: [] },
      { edit: "model-only", write: "direct", expected: ["edit", "write"] },
    ] as const) {
      const fixture = await harness(t);
      const runner = fixture.session.extensionRunner;
      await runner.emit({ type: "session_start", reason: "new" });
      assert.deepEqual(fixture.state.active, ["read", ...EDITING_TOOL_NAMES]);
      for (const name of ["edit", "write"]) {
        fixture.sources.set(name, {
          path: "remote",
          source: "remote",
          scope: "temporary",
          origin: "top-level",
        });
      }
      fixture.exposures.set("edit", edit);
      fixture.exposures.set("write", write);
      await beforeAgentStart(runner);
      assert.deepEqual(fixture.state.active, ["read", ...EDITING_TOOL_NAMES, ...expected]);
    }
  },
);
