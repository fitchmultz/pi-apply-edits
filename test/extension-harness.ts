import { join } from "node:path";
import type { TestContext } from "node:test";
import type {
  AgentSession,
  BuildSystemPromptOptions,
  SessionManager,
  SourceInfo,
  ToolDefinition,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import editingExtension from "../extensions/apply-edits.ts";
import { EDITING_TOOL_NAMES } from "../src/tools.ts";
import {
  createOfflineSession,
  runtimeWorkspace,
  type RuntimeWorkspace,
} from "./runtime-support.ts";

export interface ExtensionHarness {
  readonly state: { active: string[] };
  readonly tools: Map<string, ToolDefinition<TSchema, unknown, unknown>>;
  readonly sources: Map<string, SourceInfo>;
  readonly exposures: Map<string, ToolInfo["exposure"]>;
  readonly session: AgentSession;
}

/** A real SDK session with the editing extension; only tool selection and provenance are mocked. */
export async function harness(
  t: TestContext,
  active: readonly string[] = ["read", "edit", "write", ...EDITING_TOOL_NAMES],
  flag = false,
  workspace?: RuntimeWorkspace,
  configure?: Readonly<{
    catalog?: (tools: readonly ToolInfo[]) => ToolInfo[];
    modelId?: string;
    sessionManager?: SessionManager;
  }>,
): Promise<ExtensionHarness> {
  const { root, cleanup } = workspace ?? (await runtimeWorkspace(t, "pi-edit-extension-"));
  const sources = new Map<string, SourceInfo>();
  const exposures = new Map<string, ToolInfo["exposure"]>();
  const tools = new Map<string, ToolDefinition<TSchema, unknown, unknown>>();
  const state = { active: [...active] };
  const { session } = await createOfflineSession({
    cwd: root,
    agentDir: join(root, "agent"),
    cleanup,
    ...(configure?.modelId === undefined
      ? { models: [] }
      : { models: [configure.modelId], modelId: configure.modelId }),
    ...(configure?.sessionManager === undefined
      ? {}
      : { sessionManager: configure.sessionManager }),
    extensionFactories: [
      (pi) => {
        // Mock selection/provenance only. Contexts, registration, dispatch and SDK shapes are real.
        const getAllTools = pi.getAllTools.bind(pi);
        t.mock.method(pi, "getAllTools", () => {
          const catalog = getAllTools().map((item) => {
            const exposure = exposures.get(item.name);
            return Object.assign(
              {},
              item,
              {
                parameters: tools.get(item.name)?.parameters ?? item.parameters,
                sourceInfo: sources.get(item.name) ?? item.sourceInfo,
              },
              exposure === undefined ? {} : { exposure },
            );
          });
          return configure?.catalog?.(catalog) ?? catalog;
        });
        t.mock.method(pi, "getActiveTools", () => state.active);
        t.mock.method(pi, "setActiveTools", (value: readonly string[]) => {
          state.active = [...value];
        });
        t.mock.method(pi, "getFlag", () => flag);
        editingExtension(pi);
      },
    ],
  });
  for (const registered of session.extensionRunner.getAllRegisteredTools()) {
    tools.set(registered.definition.name, registered.definition);
  }
  return { state, tools, sources, exposures, session };
}

export function beforeAgentStart(
  runner: AgentSession["extensionRunner"],
  options: Partial<BuildSystemPromptOptions> = {},
): ReturnType<AgentSession["extensionRunner"]["emitBeforeAgentStart"]> {
  return runner.emitBeforeAgentStart(
    { messageType: "user", prompt: "edit" },
    { cwd: runner.createContext().cwd, selectedTools: [], ...options },
  );
}

type RenderContext = Parameters<
  NonNullable<ToolDefinition<TSchema, unknown, unknown>["renderResult"]>
>[3] & {
  args: { files: never[]; input: string };
};

export function renderContext(cwd: string, isError = false, expanded = true): RenderContext {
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

export const patch = (path: string, before = "before", after = "after"): string =>
  `*** Begin Patch\n*** Update File: ${path}\n@@\n-${before}\n+${after}\n*** End Patch`;
