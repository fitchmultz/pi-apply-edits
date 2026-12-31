import assert from "node:assert/strict";
import { mkdtempDisposable, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAssistantMessageEventStream,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type AssistantMessage,
  type ToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "../src/editing/contracts.ts";

export type InputValue =
  | null
  | boolean
  | number
  | string
  | readonly InputValue[]
  | { readonly [key: string]: InputValue };

export type ScriptedCall = Readonly<Omit<ToolCall, "arguments">> & {
  readonly arguments: Readonly<Record<string, InputValue>>;
};

export type ToolResultEntry = Extract<
  AgentSession["messages"][number],
  { readonly role: "toolResult" }
>;

export interface RuntimeWorkspace {
  readonly root: string;
  readonly cleanup: AsyncDisposableStack;
}

export interface OfflineSessionOptions {
  readonly cwd: string;
  readonly agentDir: string;
  readonly cleanup: AsyncDisposableStack;
  readonly runtime?: ModelRuntime;
  readonly models?: readonly string[];
  readonly modelId?: string;
  readonly settings?: SettingsManager;
  readonly sessionManager?: SessionManager;
  readonly extensionFactories?: readonly ((pi: ExtensionAPI) => void | Promise<void>)[];
  readonly additionalExtensionPaths?: readonly string[];
  readonly noExtensions?: boolean;
  readonly tools?: readonly string[];
  readonly excludeTools?: readonly string[];
  readonly thinkingLevel?: "off";
  readonly shutdownOnDispose?: boolean;
}

export interface OfflineSessionFixture {
  readonly session: AgentSession;
  readonly loader: DefaultResourceLoader;
  readonly runtime: ModelRuntime;
}

export const APPLY_EDITS_EXTENSION_PATH: string = fileURLToPath(
  new URL("../extensions/apply-edits.ts", import.meta.url),
);

export function changeDirExtensionPath(): string {
  return fileURLToPath(import.meta.resolve("pi-change-working-dir/index.ts"));
}

/** Dispose sessions before removing their working directory, even when setup fails. */
export async function runtimeWorkspace(t: TestContext, prefix: string): Promise<RuntimeWorkspace> {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const { path: root } = cleanup.use(
    await mkdtempDisposable(join(await realpath(tmpdir()), prefix)),
  );
  return { root, cleanup };
}

export async function offlineRuntime(
  models: readonly string[] = ["scripted"],
): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  if (models.length > 0) {
    runtime.registerProvider("offline-test", {
      api: "openai-completions",
      apiKey: "unused-offline-key",
      baseUrl: "http://127.0.0.1:1",
      models: models.map((id) => ({
        id,
        name: id,
        reasoning: false,
        input: ["text"],
        contextWindow: 200_000,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })),
    });
  }
  return runtime;
}

export function forbidNetwork(t: TestContext): { readonly callCount: () => number } {
  const stub = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("No network allowed");
  });
  return { callCount: () => stub.mock.callCount() };
}

export async function createOfflineSession(
  options: OfflineSessionOptions,
): Promise<OfflineSessionFixture> {
  const runtime = options.runtime ?? (await offlineRuntime(options.models));
  const model =
    options.modelId === undefined ? undefined : runtime.getModel("offline-test", options.modelId);
  if (options.modelId !== undefined) {
    assert(model);
  }
  const settings =
    options.settings ??
    SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager: settings,
    noExtensions: options.noExtensions ?? true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    ...(options.additionalExtensionPaths === undefined
      ? {}
      : { additionalExtensionPaths: [...options.additionalExtensionPaths] }),
    ...(options.extensionFactories === undefined
      ? {}
      : { extensionFactories: [...options.extensionFactories] }),
  });
  await loader.reload({ resolveProjectTrust: async () => false });
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    resourceLoader: loader,
    modelRuntime: runtime,
    settingsManager: settings,
    sessionManager: options.sessionManager ?? SessionManager.inMemory(options.cwd),
    ...(model === undefined ? {} : { model }),
    ...(options.tools === undefined ? {} : { tools: [...options.tools] }),
    ...(options.excludeTools === undefined ? {} : { excludeTools: [...options.excludeTools] }),
    ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
  });
  options.cleanup.defer(() => session.dispose());
  if (options.shutdownOnDispose === true) {
    options.cleanup.defer(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    });
  }
  return { session, loader, runtime };
}

export function toolCall(
  id: string,
  args: Readonly<Record<string, InputValue>>,
  name = "write_files",
): ScriptedCall {
  return { type: "toolCall", id, name, arguments: args };
}

export function patch(path: string, before: string, after: string): string {
  return `*** Begin Patch\n*** Update File: ${path}\n@@\n-${before}\n+${after}\n*** End Patch`;
}

export function scriptCalls(
  session: AgentSession,
  steps: readonly (readonly ScriptedCall[])[],
): void {
  const model = session.model;
  assert(model);
  let turn = 0;
  const { agent } = session;
  agent.streamFunction = () => {
    const calls = steps.at(turn++);
    const reason = calls === undefined ? "stop" : "toolUse";
    const api: unknown = model.api;
    assert(typeof api === "string");
    const message: AssistantMessage = {
      role: "assistant",
      content: calls === undefined ? [{ type: "text", text: "done" }] : [...calls],
      api,
      provider: model.provider,
      model: model.id,
      stopReason: reason,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: Date.now(),
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason, message });
    return stream;
  };
}

export function toolResultsById(session: AgentSession): Map<string, ToolResultEntry> {
  return new Map(
    session.messages
      .filter((message) => message.role === "toolResult")
      .map((message) => [message.toolCallId, message]),
  );
}

export function collectToolUpdates(session: AgentSession): Map<string, string[]> {
  const updates = new Map<string, string[]>();
  session.subscribe((event) => {
    if (event.type !== "tool_execution_update") {
      return;
    }
    const partial: unknown = event.partialResult;
    if (!isRecord(partial) || !Array.isArray(partial["content"])) {
      throw new Error("Tool update fixture requires a result with content");
    }
    const text = partial["content"]
      .map((item: unknown) => {
        if (!isRecord(item) || typeof item["text"] !== "string") {
          throw new Error("Tool update fixture requires text content");
        }
        return item["text"];
      })
      .join("");
    const list = updates.get(event.toolCallId) ?? [];
    list.push(text);
    updates.set(event.toolCallId, list);
  });
  return updates;
}
