import assert from "node:assert/strict";
import { mkdtempDisposable, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type SourceInfo,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import editingExtension from "../extensions/apply-edits.ts";
import { EDITING_TOOL_NAMES } from "../src/tools.ts";

export interface ExtensionHarness {
  readonly state: { active: string[] };
  readonly tools: Map<string, ToolDefinition<TSchema, unknown, unknown>>;
  readonly sources: Map<string, SourceInfo>;
  readonly session: AgentSession;
}

/** Dispose sessions before their working directory, even when setup fails. */
export async function sessionWorkspace(
  t: TestContext,
  prefix: string,
): Promise<{
  readonly root: string;
  readonly cleanup: AsyncDisposableStack;
}> {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const { path: root } = cleanup.use(
    await mkdtempDisposable(join(await realpath(tmpdir()), prefix)),
  );
  return { root, cleanup };
}

/** A real SDK session with the editing extension; only tool selection and provenance are mocked. */
export async function harness(
  t: TestContext,
  active: readonly string[] = ["read", "edit", "write", ...EDITING_TOOL_NAMES],
  flag = false,
  workspace?: Awaited<ReturnType<typeof sessionWorkspace>>,
): Promise<ExtensionHarness> {
  const { root, cleanup } = workspace ?? (await sessionWorkspace(t, "pi-edit-extension-"));
  const sources = new Map<string, SourceInfo>();
  const tools = new Map<string, ToolDefinition<TSchema, unknown, unknown>>();
  const state = { active: [...active] };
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
        // Mock selection/provenance only. Contexts, registration, dispatch and SDK shapes are real.
        const getAllTools = pi.getAllTools.bind(pi);
        t.mock.method(pi, "getAllTools", () =>
          getAllTools().map((item) =>
            Object.assign({}, item, {
              parameters: tools.get(item.name)?.parameters ?? item.parameters,
              sourceInfo: sources.get(item.name) ?? item.sourceInfo,
            }),
          ),
        );
        t.mock.method(pi, "getActiveTools", () => state.active);
        t.mock.method(pi, "setActiveTools", (value: readonly string[]) => {
          state.active = [...value];
        });
        t.mock.method(pi, "getFlag", () => flag);
        editingExtension(pi);
      },
    ],
  });
  await loader.reload({ resolveProjectTrust: async () => false });
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd: root,
    agentDir: join(root, "agent"),
    resourceLoader: loader,
    modelRuntime: runtime,
    settingsManager: settings,
    sessionManager: SessionManager.inMemory(root),
  });
  cleanup.defer(() => session.dispose());
  for (const registered of session.extensionRunner.getAllRegisteredTools()) {
    tools.set(registered.definition.name, registered.definition);
  }
  return { state, tools, sources, session };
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

export function firstStructuredFile(receipt: unknown): object {
  assert(receipt !== null && typeof receipt === "object");
  assert("files" in receipt);
  assert(Array.isArray(receipt.files));
  const file: unknown = receipt.files[0];
  assert(file !== null && typeof file === "object");
  return file;
}
