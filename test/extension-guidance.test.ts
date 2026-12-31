import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { EDITING_TOOL_NAMES } from "../src/tools.ts";
import { beforeAgentStart, harness } from "./extension-harness.ts";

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

nodeTest("Gemini guidance mentions grep only when code mode can reach it", async (t) => {
  const active = ["read", "codemode", ...EDITING_TOOL_NAMES];
  type Exposure = "codemode" | "direct" | "hidden" | "model-only";
  type Callers = readonly ("model" | "tools")[];
  let exposure: Exposure = "codemode";
  let callers: Callers | undefined;
  const { session, state } = await harness(t, active, false, undefined, {
    modelId: "gemini-4-neon",
    catalog: (items) => [
      ...items.filter(({ name }) => name !== "grep"),
      {
        name: "grep",
        description: "Search files",
        parameters: {},
        exposure,
        ...(callers === undefined ? {} : { callers }),
        sourceInfo: { path: "builtin:grep", source: "builtin", scope: "user", origin: "top-level" },
      },
    ],
  });
  const cases: readonly {
    exposure?: Exposure;
    callers?: Callers;
    hiddenTools?: string[];
    codemode?: false;
    visible: boolean;
  }[] = [
    { visible: true },
    { hiddenTools: ["grep"], visible: false },
    { hiddenTools: ["codemode"], visible: false },
    { codemode: false, visible: false },
    { callers: ["model"], visible: false },
    { callers: [], visible: false },
    { exposure: "direct", callers: ["model", "tools"], visible: true },
    { exposure: "direct", visible: false },
    { exposure: "hidden", callers: ["tools"], visible: false },
    { exposure: "model-only", callers: ["tools"], visible: false },
  ];
  for (const fixture of cases) {
    exposure = fixture.exposure ?? "codemode";
    callers = fixture.callers;
    state.active = fixture.codemode === false ? ["read", ...EDITING_TOOL_NAMES] : [...active];
    const { systemPromptOptions } = await beforeAgentStart(session.extensionRunner, {
      selectedTools: state.active,
      hiddenTools: fixture.hiddenTools ?? [],
    });
    assert.equal(
      /grep context/u.test(systemPromptOptions.toolGuidelines["apply_patch"]?.[0] ?? ""),
      fixture.visible,
      JSON.stringify(fixture),
    );
  }
});
