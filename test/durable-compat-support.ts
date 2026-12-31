import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode";
import {
  createRegistry,
  Harness,
  MemoryStorage,
  SystemEntry,
  ToolResultEntry,
  type Conversation,
  type EntryRecord,
  type Extension,
  type JsonObject,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { isRecord } from "../src/editing/contracts.ts";

const modelIds = ["faux-1", "gemini-4-pro", "gemini-helium"];

export const done = fauxAssistantMessage("done");
export const call = (name: string, args: JsonObject): ReturnType<typeof fauxAssistantMessage> =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
export const patch = (body: string): string => `*** Begin Patch\n${body}\n*** End Patch`;
export const original = "top\nold\nbottom\n";
export const changed = "top\nnew\nbottom\n";

export interface DurableChatFixture {
  readonly root: Conversation;
  readonly harness: Harness;
  readonly env: NodeExecutionEnv;
  readonly cwd: string;
  readonly storage: MemoryStorage;
  readonly open: () => Promise<{ readonly root: Conversation; readonly harness: Harness }>;
  readonly turn: (name?: string, args?: JsonObject) => Promise<void>;
  readonly faux: ReturnType<typeof fauxProvider>;
}

export async function chat(
  t: TestContext,
  extensions: Extension[],
  options: { noEnv?: boolean; codemode?: boolean } = {},
): Promise<DurableChatFixture> {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "apply-edits-durable-"));
  const env = new NodeExecutionEnv({ cwd });
  const registry = createRegistry();
  const storage = new MemoryStorage();
  const models = createModels();
  const faux = fauxProvider({ models: modelIds.map((id) => ({ id })) });
  models.setProvider(faux.provider);
  const reports: unknown[] = [];
  let active: Harness | undefined;
  t.after(async () => {
    try {
      await active?.close(context);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
    assert.deepEqual(reports, []);
  });
  for (const extension of extensions) {
    registry.install(extension);
  }
  if (options.codemode === true) {
    const sandbox = new InlineCodemodeSandbox({ wasm: await loadQuickJSWasm() });
    registry.install(createCodemodeExtension({ sandbox }));
  }
  async function open(): Promise<{ readonly root: Conversation; readonly harness: Harness }> {
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        env: () => (options.noEnv === true ? undefined : env),
        onReport: ({ error }) => {
          reports.push(error);
        },
      },
      context,
    );
    active = harness;
    const root = await harness.root(context, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    harness.resume();
    return { root, harness };
  }
  const { root, harness } = await open();
  async function turn(name?: string, args: JsonObject = {}): Promise<void> {
    faux.setResponses(name === undefined ? [done] : [call(name, args), done]);
    const submission = await root.submit({ type: "input", content: "go" }, context);
    assert.equal((await submission.wait(context)).status, "done");
  }
  return { root, harness, env, cwd, storage, open, turn, faux };
}

type StoredMessage = NonNullable<EntryRecord["model"]>[number];
type StoredResult = Extract<StoredMessage, { role: "toolResult" }>;

export async function transcript(root: Conversation): Promise<{
  readonly system: Extract<StoredMessage, { role: "system" }>[];
  readonly results: StoredResult[];
}> {
  const entries = [...(await root.entries({}, 200, undefined, context)).items].reverse();
  const system = entries
    .filter((entry) => SystemEntry.is(entry))
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "system");
  const results = entries
    .filter((entry) => ToolResultEntry.is(entry))
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "toolResult");
  return { system, results };
}

export async function lastResult(root: Conversation): Promise<StoredResult> {
  const result = (await transcript(root)).results.at(-1);
  if (result === undefined) {
    throw new Error("No tool result committed");
  }
  return result;
}

export function scriptOutput(result: StoredResult): {
  readonly value: unknown;
  readonly calls: Record<string, unknown>[];
} {
  assert.equal(result.toolName, "codemode");
  assert.equal(result.isError, false, JSON.stringify(result.content));
  const output = result.content.at(-1);
  if (
    output?.type !== "text" ||
    !isRecord(result.details) ||
    !Array.isArray(result.details["calls"])
  ) {
    throw new Error("Missing QuickJS output or nested calls");
  }
  const value: unknown = JSON.parse(output.text);
  const calls: unknown[] = result.details["calls"];
  return {
    value,
    calls: calls.map((row) => {
      if (!isRecord(row)) {
        throw new Error("Malformed codemode call");
      }
      return row;
    }),
  };
}
