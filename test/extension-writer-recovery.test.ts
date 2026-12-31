import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { EDITING_TOOL_NAMES } from "../src/tools.ts";
import { beforeAgentStart, harness } from "./extension-harness.ts";
import { runtimeWorkspace } from "./runtime-support.ts";

const skip =
  process.platform !== "linux" && (process.platform !== "darwin" || process.arch !== "arm64");
const suppressed = ["read", ...EDITING_TOOL_NAMES];
const restored = [...suppressed, "edit", "write"];
const entryType = "apply-edits-suppressed-writers";

function refuseReplacement(t: TestContext): void {
  if (process.platform === "darwin") {
    const dlopen = process.dlopen.bind(process);
    t.mock.method(process, "dlopen", (...args: Parameters<typeof dlopen>) => {
      if (args[1].endsWith("/darwin-arm64.node")) {
        throw new Error("Native addon unavailable");
      }
      dlopen(...args);
    });
    return;
  }
  const access = fs.access;
  const blocked = t.mock.method(fs, "access", async (...args: Parameters<typeof access>) => {
    if (args[0] === "/bin/cp") {
      throw Object.assign(new Error("Missing /bin/cp"), { code: "ENOENT" });
    }
    return access(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    blocked.mock.restore();
    syncBuiltinESMExports();
  });
}

async function refusedEdit({ session, tools }: Awaited<ReturnType<typeof harness>>): Promise<void> {
  const replace = tools.get("replace_text");
  assert(replace);
  const ctx = session.extensionRunner.createToolContext("edit", undefined);
  const path = join(ctx.cwd, "sample.txt");
  await writeFile(path, "before\n");
  const result = await replace.execute(
    "edit",
    {
      files: [{ path, edits: [{ oldText: "before", newText: "after" }] }],
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, true);
  assert.partialDeepStrictEqual(result.details, {
    modifiedFiles: [],
    files: [{ status: "failed" }],
  });
  assert.equal(await readFile(path, "utf8"), "before\n");
}

nodeTest(
  "publication refusal restores writers only for the session that attempted an edit",
  { skip },
  async (t) => {
    refuseReplacement(t);
    const first = await harness(t);
    const second = await harness(t);
    for (const { session, state } of [first, second]) {
      await session.extensionRunner.emit({ type: "session_start", reason: "new" });
      assert.deepEqual(state.active, suppressed);
    }
    await refusedEdit(first);
    assert.deepEqual(first.state.active, restored);
    assert.equal(
      await first.session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolCallId: "write",
        toolName: "write",
        input: {},
      }),
      undefined,
    );
    assert.deepEqual(second.state.active, suppressed);
    await refusedEdit(second);
    assert.deepEqual(second.state.active, restored);
  },
);

nodeTest(
  "writer restoration retries a failed session-log clear without duplicate entries",
  { skip },
  async (t) => {
    refuseReplacement(t);
    const fixture = await harness(t);
    const { sessionManager, extensionRunner: runner } = fixture.session;
    await runner.emit({ type: "session_start", reason: "new" });
    const append = t.mock.method(sessionManager, "appendCustomEntry", () => {
      throw new Error("Session log unavailable");
    });
    await refusedEdit(fixture);
    assert.deepEqual(fixture.state.active, restored);
    assert.partialDeepStrictEqual(sessionManager.getBranch().at(-1), {
      customType: entryType,
      data: { names: ["edit", "write"] },
    });
    append.mock.restore();
    await beforeAgentStart(runner);
    await beforeAgentStart(runner);
    assert.deepEqual(
      sessionManager
        .getBranch()
        .flatMap((entry) =>
          entry.type === "custom" && entry.customType === entryType ? [entry.data] : [],
        ),
      [{ names: ["edit", "write"] }, { names: [] }],
    );
  },
);

for (const { reload, custom } of [
  { reload: false, custom: false },
  { reload: false, custom: true },
  { reload: true, custom: false },
  { reload: true, custom: true },
]) {
  nodeTest(
    `read-only refusal defers ${custom ? "only the remaining built-in writer" : "built-in writers"}${reload ? " across reload" : ""}`,
    { skip },
    async (t) => {
      refuseReplacement(t);
      const workspace = await runtimeWorkspace(t, "pi-edit-read-only-");
      let fixture = await harness(t, undefined, false, workspace);
      const { sessionManager } = fixture.session;
      let runner = fixture.session.extensionRunner;
      await runner.emit({ type: "session_start", reason: "new" });
      fixture.state.active = ["read"];
      await refusedEdit(fixture);
      assert.partialDeepStrictEqual(sessionManager.getBranch().at(-1), {
        customType: entryType,
        data: { names: ["edit", "write"], restorePending: true },
      });
      assert.equal(
        await runner.emitToolCall({
          type: "tool_call",
          toolCallId: "write",
          toolName: "write",
          input: {},
        }),
        undefined,
      );
      if (reload) {
        await runner.emit({ type: "session_shutdown", reason: "reload" });
        assert.deepEqual(fixture.state.active, ["read"]);
        fixture = await harness(t, ["read"], false, workspace, { sessionManager });
        runner = fixture.session.extensionRunner;
      }
      if (custom) {
        fixture.sources.set("edit", {
          path: "remote",
          source: "remote",
          scope: "temporary",
          origin: "top-level",
        });
      }
      if (reload) {
        await runner.emit({ type: "session_start", reason: "resume" });
      }
      await beforeAgentStart(runner);
      assert.deepEqual(fixture.state.active, ["read"]);
      fixture.state.active = ["read", "replace_text"];
      await beforeAgentStart(runner);
      assert.deepEqual(
        fixture.state.active,
        custom ? ["read", "replace_text", "write"] : ["read", "replace_text", "edit", "write"],
      );
      assert.partialDeepStrictEqual(sessionManager.getBranch().at(-1), {
        customType: entryType,
        data: { names: [] },
      });
      fixture.state.active = ["read", "replace_text", "write"];
      await beforeAgentStart(runner);
      assert.deepEqual(fixture.state.active, ["read", "replace_text", "write"]);
    },
  );
}
