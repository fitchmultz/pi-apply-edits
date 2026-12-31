import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineTool as defineDurableTool,
  Harness,
  MemoryStorage,
  type JsonObject,
  type ToolExecutionResult,
  type ToolPark,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT as context, type JsonValue } from "@earendil-works/pi-roam/v1";
import { ids, kindServer, type KindServer } from "@earendil-works/pi-roam/v1/testing";
import type { CallStatus, ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import type { HarnessPart, HarnessTool } from "@earendil-works/pi-roam/v1/worker/harness";
import type {
  APPLY_EDITS_CARDS as ApplyEditsCards,
  effectiveShownLines as EffectiveShownLinesFn,
  mergeDiffColors as MergeDiffColorsFn,
  sideShown as SideShownFn,
} from "../roam/cards.tsx";
import { createEditingCardWords } from "../roam/card-words.ts";
import { ApplyEditsToolsKind, type ApplyEditsTool } from "../roam/contract.ts";
import serverFacet from "../roam/server.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { REPO_ROOT, stageLocalCheckout } from "./roam-plugin-stage.ts";

export interface ApplyEditsWorld {
  readonly server: KindServer<typeof ApplyEditsToolsKind>;
  readonly stagedRoot: string;
}

export async function createApplyEditsWorld(t: nodeTest.TestContext): Promise<ApplyEditsWorld> {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "pi-apply-edits-roam-world-"));
  const state: { server: KindServer<typeof ApplyEditsToolsKind> | undefined } = {
    server: undefined,
  };
  t.after(async () => {
    try {
      await state.server?.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
  const pkgDir = join(scratch, "pi-apply-edits");
  await stageLocalCheckout(pkgDir);
  const server = await kindServer(
    {
      name: "fitchmultz.apply-edits",
      root: join(pkgDir, "roam"),
      server: serverFacet,
    },
    ApplyEditsToolsKind,
    context,
  );
  state.server = server;
  return { server, stagedRoot: pkgDir };
}

export function findTool(part: HarnessPart, name: ApplyEditsTool): HarnessTool {
  const found = part.tools?.find((tool) => tool.name === name);
  if (found === undefined) {
    throw new Error(`Expected tool "${name}" to be offered in harness part`);
  }
  return found;
}

function isToolPark(value: ToolExecutionResult | ToolPark): value is ToolPark {
  return "kind" in value && value.kind === "wait";
}

export async function invokeRoamTool(
  tool: HarnessTool,
  args: JsonObject,
  env: ExecutionEnv,
): Promise<
  | { readonly ok: true; readonly result: ToolExecutionResult }
  | { readonly ok: false; readonly error: unknown }
> {
  const registry = createRegistry();
  const storage = new MemoryStorage();
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "faux-roam-1" }] });
  models.setProvider(faux.provider);

  let outcome:
    | { readonly ok: true; readonly result: ToolExecutionResult }
    | { readonly ok: false; readonly error: unknown }
    | undefined;

  const probeExtension = defineExtension({
    name: "roam-tool-probe",
    tools: [
      defineDurableTool({
        name: "run_roam_tool",
        description: "Invoke a captured Roam worker tool with a genuine Durable ToolExecutionApi.",
        parameters: { type: "object", properties: {} },
        execute: async (_probeArgs, api, ctx) => {
          try {
            const executed = await tool.execute(args, api, ctx);
            if (isToolPark(executed)) {
              throw new Error(`Unexpected ToolPark returned by ${tool.name}`);
            }
            outcome = { ok: true, result: executed };
          } catch (error) {
            outcome = { ok: false, error };
          }
          return { output: [{ type: "text", text: "probed" }] };
        },
      }),
    ],
  });
  registry.install(probeExtension);

  const harness = await Harness.open(
    storage,
    {
      registry,
      models,
      env: () => env,
    },
    context,
  );
  try {
    const conversation = await harness.root(context, {
      agent: { model: { provider: faux.provider.id, modelId: "faux-roam-1" } },
    });
    harness.resume();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("run_roam_tool", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const submission = await conversation.submit({ type: "input", content: "run" }, context);
    await submission.wait(context);
  } finally {
    await harness.close(context);
  }

  if (outcome === undefined) {
    throw new Error(`Probe tool did not execute ${tool.name}`);
  }
  return outcome;
}

export function watchAgain(part: HarnessPart): {
  readonly waitRefreshed: (timeoutMs?: number) => Promise<void>;
  readonly count: () => number;
  stop: () => void;
} {
  if (part.again === undefined) {
    throw new Error("Expected harness part to provide an `again` subscription");
  }
  const first = Promise.withResolvers<undefined>();
  let refreshes = 0;
  const stop = part.again(() => {
    refreshes++;
    first.resolve(undefined);
  });
  return {
    waitRefreshed: async (timeoutMs = 5_000): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          first.promise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`Timed out after ${timeoutMs}ms waiting for harness part refresh`));
            }, timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    },
    count: () => refreshes,
    stop,
  };
}

export function createTrackingProxyEnv(cwd: string): {
  readonly env: ExecutionEnv;
  readonly calls: { readonly method: string; readonly args: readonly unknown[] }[];
} {
  const local = new NodeExecutionEnv({ cwd });
  const calls: { readonly method: string; readonly args: readonly unknown[] }[] = [];
  const env = new Proxy<ExecutionEnv>(local, {
    get(target, property, receiver): unknown {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]): unknown => {
        calls.push({ method: String(property), args });
        return Reflect.apply(value, target, args);
      };
    },
  });
  return { env, calls };
}

export function makeToolCall(
  name: ApplyEditsTool,
  args: JsonObject,
  overrides: {
    readonly status?: CallStatus;
    readonly output?: string;
    readonly details?: JsonValue;
    readonly subject?: JsonObject | null;
    readonly diagnostics?: ToolCall["diagnostics"];
  } = {},
): ToolCall {
  return {
    name,
    args: { kind: "object", value: args },
    status: overrides.status ?? "done",
    session: ids.session("cards-session"),
    toolCall: "call-1",
    output: overrides.output ?? "",
    images: [],
    diagnostics: overrides.diagnostics ?? [],
    ...(overrides.details === undefined ? {} : { details: overrides.details }),
    ...(overrides.subject === undefined ? {} : { subject: overrides.subject }),
  };
}

export interface CompiledCardsModule {
  readonly APPLY_EDITS_CARDS: typeof ApplyEditsCards;
  readonly effectiveShownLines: typeof EffectiveShownLinesFn;
  readonly sideShown: typeof SideShownFn;
  readonly mergeDiffColors: typeof MergeDiffColorsFn;
  readonly cardTrace: {
    readonly links: string[];
    readonly colors: { readonly text: string; readonly language: string | undefined }[];
  };
}

function isCompiledCardsModule(value: unknown): value is CompiledCardsModule {
  if (!isRecord(value)) {
    return false;
  }
  const trace = value["cardTrace"];
  return (
    Array.isArray(value["APPLY_EDITS_CARDS"]) &&
    isRecord(trace) &&
    Array.isArray(trace["links"]) &&
    Array.isArray(trace["colors"]) &&
    typeof value["effectiveShownLines"] === "function" &&
    typeof value["sideShown"] === "function" &&
    typeof value["mergeDiffColors"] === "function"
  );
}

export async function loadCompiledCardsModule(
  t: nodeTest.TestContext,
): Promise<CompiledCardsModule> {
  const { build: esbuild } = await import("esbuild");
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "pi-apply-edits-cards-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const externalMap = new Map<string, string>([
    ["react", import.meta.resolve("react")],
    ["react/jsx-runtime", import.meta.resolve("react/jsx-runtime")],
    ["@earendil-works/elanor-react", import.meta.resolve("@earendil-works/elanor-react")],
    ["@earendil-works/pi-roam/v1", import.meta.resolve("@earendil-works/pi-roam/v1")],
  ]);
  const outFile = join(scratch, "cards.mjs");
  await esbuild({
    stdin: {
      contents: 'export * from "./roam/cards.tsx"; export { cardTrace } from "test-card-trace";',
      resolveDir: REPO_ROOT,
    },
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    absWorkingDir: REPO_ROOT,
    plugins: [
      {
        name: "roam-cards-test-shims",
        setup(pluginBuild) {
          const cssFilter = new RegExp("\\.module\\.css$");
          const anyFilter = new RegExp(".*");
          const filesFilter = new RegExp("^@earendil-works/pi-roam/v1/web/files$");
          const webFilter = new RegExp("^@earendil-works/pi-roam/v1/web$");
          const traceFilter = new RegExp("^test-card-trace$");
          const externalFilter = new RegExp(
            "^(?:react(?:/jsx-runtime)?|@earendil-works/(?:elanor-react|pi-roam/v1))$",
          );
          pluginBuild.onResolve({ filter: cssFilter }, (args) => ({
            path: args.path,
            namespace: "css-stub",
          }));
          pluginBuild.onLoad({ filter: anyFilter, namespace: "css-stub" }, () => ({
            contents:
              "export default new Proxy({}, { get: (_target, prop) => typeof prop === 'string' ? prop : '' });",
            loader: "js",
          }));
          pluginBuild.onResolve({ filter: traceFilter }, (args) => ({
            path: args.path,
            namespace: "trace-stub",
          }));
          pluginBuild.onLoad({ filter: anyFilter, namespace: "trace-stub" }, () => ({
            contents: "export const cardTrace = { links: [], colors: [] };",
            loader: "js",
          }));
          pluginBuild.onResolve({ filter: filesFilter }, (args) => ({
            path: args.path,
            namespace: "files-stub",
          }));
          pluginBuild.onLoad({ filter: anyFilter, namespace: "files-stub" }, () => ({
            contents: [
              'import { cardTrace } from "test-card-trace";',
              "export function FileLinks({ children }) { return children; }",
              "export function useFileLink(path) { cardTrace.links.push(path); return () => {}; }",
            ].join("\n"),
            loader: "js",
          }));
          pluginBuild.onResolve({ filter: webFilter }, (args) => ({
            path: args.path,
            namespace: "web-stub",
          }));
          pluginBuild.onLoad({ filter: anyFilter, namespace: "web-stub" }, () => ({
            contents: [
              'import { createElement, Fragment } from "react";',
              'import { cardTrace } from "test-card-trace";',
              "export function useMessages(catalog) {",
              "  return { t: (key, ...params) => catalog.render(catalog.message(key, ...params)) };",
              "}",
              'export function codeLanguage() { return "typescript"; }',
              "export function useCodeColors(text, language) {",
              "  cardTrace.colors.push({ text, language });",
              "  return { from: 0, lines: [] };",
              "}",
              "export function CodeLines({ lines, line }) {",
              "  return lines.map((content, index) => createElement(Fragment, { key: index }, line(index, content)));",
              "}",
              "export function ExpandLessIcon() { return null; }",
              "export function ExpandMoreIcon() { return null; }",
            ].join("\n"),
            loader: "js",
          }));
          pluginBuild.onResolve({ filter: externalFilter }, (args) => ({
            path: externalMap.get(args.path) ?? args.path,
            external: true,
          }));
        },
      },
    ],
  });

  const loaded: unknown = await import(pathToFileURL(outFile).href);
  if (!isCompiledCardsModule(loaded)) {
    throw new Error("Compiled roam/cards.tsx did not export expected test symbols");
  }
  return loaded;
}

export function renderCardDetail(cards: CompiledCardsModule, call: ToolCall): string {
  const detail = cards.APPLY_EDITS_CARDS.find(({ tool }) => tool === call.name)?.card.detail;
  assert.ok(detail);
  return renderToStaticMarkup(createElement(detail, { call }));
}

export function getWords(
  tool: ApplyEditsTool,
): Required<ReturnType<typeof createEditingCardWords>> {
  const { describe, running, description, file, summary } = createEditingCardWords(tool);
  if (
    describe === undefined ||
    running === undefined ||
    description === undefined ||
    file === undefined ||
    summary === undefined
  ) {
    throw new Error(`Missing card word callbacks for ${tool}`);
  }
  return { describe, running, description, file, summary };
}
