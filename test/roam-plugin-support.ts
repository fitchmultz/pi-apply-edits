import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildFacet,
  discoverPlugins,
  evaluateFacet,
  HostExports,
  type AppApi,
  type BuiltScript,
} from "@earendil-works/chord/plugins";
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
import * as roamV1 from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT as context, type JsonValue } from "@earendil-works/pi-roam/v1";
import * as roamServer from "@earendil-works/pi-roam/v1/server";
import { ids, kindServer, type KindServer } from "@earendil-works/pi-roam/v1/testing";
import * as roamWeb from "@earendil-works/pi-roam/v1/web";
import type { CallStatus, ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import type { HarnessPart, HarnessTool } from "@earendil-works/pi-roam/v1/worker/harness";
import type {
  APPLY_EDITS_CARDS as ApplyEditsCards,
  effectiveShownLines as EffectiveShownLinesFn,
  mergeDiffColors as MergeDiffColorsFn,
  sideShown as SideShownFn,
} from "../roam/cards.tsx";
import { ApplyEditsToolsKind, type ApplyEditsTool, type messages } from "../roam/contract.ts";
import serverFacet from "../roam/server.ts";
import { isRecord } from "../src/editing/contracts.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "..");

const ROAM_FACET_SPECS = {
  server: {
    platform: "node",
    hostPackages: ["@earendil-works/pi-roam/v1", "@earendil-works/pi-roam/v1/server"],
  },
  worker: {
    platform: "node",
    hostPackages: ["@earendil-works/pi-roam/v1", "@earendil-works/pi-roam/v1/worker"],
  },
  web: {
    platform: "browser",
    hostPackages: [
      "@earendil-works/pi-roam/v1",
      "@earendil-works/pi-roam/v1/web",
      "@earendil-works/pi-roam/v1/web/kit",
      "react",
      "react/jsx-runtime",
      "react-dom",
      "react-dom/client",
      "@earendil-works/elanor-react",
      "marked",
      "@earendil-works/elanor-markdown/core",
      "@earendil-works/elanor-markdown/react",
      "@base-ui/react/accordion",
      "@base-ui/react/autocomplete",
      "@base-ui/react/button",
      "@base-ui/react/collapsible",
      "@base-ui/react/context-menu",
      "@base-ui/react/popover",
      "@base-ui/react/tooltip",
    ],
  },
} as const;

type FacetKind = keyof typeof ROAM_FACET_SPECS;

interface CompiledFacetSummary {
  readonly digest: string;
  readonly sourceLength: number;
  readonly cssName: string | undefined;
  readonly cssText: string | undefined;
  readonly inputFiles: readonly string[];
  readonly copiedCount: number;
  readonly evaluatedType: string;
}

export function readJsonRecord(text: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`${label} must parse to a JSON object`);
  }
  return parsed;
}

export function isMessageCatalog(value: unknown): value is typeof messages {
  return typeof value === "function" && "namespace" in value;
}

async function copyRuntimeDiffDependency(pkgDir: string): Promise<void> {
  await mkdir(join(pkgDir, "node_modules"), { recursive: true });
  await cp(join(REPO_ROOT, "node_modules", "diff"), join(pkgDir, "node_modules", "diff"), {
    recursive: true,
  });
}

export async function stageLocalCheckout(pkgDir: string): Promise<void> {
  await mkdir(pkgDir, { recursive: true });
  await cp(join(REPO_ROOT, "package.json"), join(pkgDir, "package.json"));
  await cp(join(REPO_ROOT, "roam"), join(pkgDir, "roam"), { recursive: true });
  await mkdir(join(pkgDir, "src"), { recursive: true });
  await cp(join(REPO_ROOT, "src", "editing"), join(pkgDir, "src", "editing"), { recursive: true });
  await cp(join(REPO_ROOT, "src", "env"), join(pkgDir, "src", "env"), { recursive: true });
  await cp(join(REPO_ROOT, "src", "patch"), join(pkgDir, "src", "patch"), { recursive: true });
  await copyRuntimeDiffDependency(pkgDir);
}

export async function stagePackedTarball(scratchDir: string, pkgDir: string): Promise<string> {
  const packOutput = execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--pack-destination", scratchDir],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PI_OFFLINE: "1" },
    },
  );
  const tarballName = packOutput
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .findLast((line) => line.endsWith(".tgz"));
  if (tarballName === undefined) {
    throw new Error(`npm pack did not report a tarball name:\n${packOutput}`);
  }
  const tarballPath = join(scratchDir, tarballName);
  await mkdir(pkgDir, { recursive: true });
  execFileSync("tar", ["-xzf", tarballPath, "-C", pkgDir, "--strip-components=1"], {
    encoding: "utf8",
  });
  await copyRuntimeDiffDependency(pkgDir);
  return tarballName;
}

export function roamApi(roamRoot: string): AppApi {
  return {
    name: "@earendil-works/pi-roam",
    versions: ["v1"],
    files: {
      dir: roamRoot,
      modules: [
        "server",
        "worker",
        "web",
        "web/kit",
        "testing",
        "testing/component",
        "testing/register",
      ],
      conditions: ["source"],
    },
  };
}

export async function compileAndEvaluateAllFacets(pluginsRoot: string): Promise<{
  readonly pluginName: string;
  readonly facetKinds: readonly string[];
  readonly problemCount: number;
  readonly compiled: Readonly<Record<FacetKind, CompiledFacetSummary>>;
}> {
  const roamRoot = await realpath(join(REPO_ROOT, "node_modules", "@earendil-works", "pi-roam"));
  const discovery = await discoverPlugins(
    [pluginsRoot],
    { kinds: ["server", "worker", "web"] },
    context,
  );
  const plugin = discovery.plugins[0];
  if (discovery.problems.length > 0 || discovery.plugins.length !== 1 || plugin === undefined) {
    const details = discovery.problems
      .map((problem) => `${problem.path}: ${problem.error}`)
      .join("; ");
    throw new Error(
      `Expected exactly 1 discovered plugin with 0 problems; found ${discovery.plugins.length} plugins and ${discovery.problems.length} problems (${details})`,
    );
  }

  const api = roamApi(roamRoot);
  const hostExports = new HostExports(
    { dir: roamRoot, conditions: [] },
    {
      "@earendil-works/pi-roam/v1": roamV1,
      "@earendil-works/pi-roam/v1/server": roamServer,
      "@earendil-works/pi-roam/v1/worker": roamWorker,
    },
  );
  const [reactMod, jsxRuntimeMod, elanorMod]: readonly [unknown, unknown, unknown] =
    await Promise.all([
      import("react"),
      import("react/jsx-runtime"),
      import("@earendil-works/elanor-react"),
    ]);

  const evalHostPackages: Readonly<Record<FacetKind, Readonly<Record<string, unknown>>>> = {
    server: {
      "@earendil-works/pi-roam/v1": roamV1,
      "@earendil-works/pi-roam/v1/server": roamServer,
    },
    worker: {
      "@earendil-works/pi-roam/v1": roamV1,
      "@earendil-works/pi-roam/v1/worker": roamWorker,
    },
    web: {
      "@earendil-works/pi-roam/v1": roamV1,
      "@earendil-works/pi-roam/v1/web": roamWeb,
      react: reactMod,
      "react/jsx-runtime": jsxRuntimeMod,
      "@earendil-works/elanor-react": elanorMod,
    },
  };

  const buildOne = async (kind: FacetKind): Promise<CompiledFacetSummary> => {
    const spec = ROAM_FACET_SPECS[kind];
    const built = await buildFacet(
      plugin,
      kind,
      {
        hostPackages: spec.hostPackages,
        platform: spec.platform,
        plugins: discovery.plugins,
        api,
        hostExports,
      },
      context,
    );
    if (built.kind !== "script") {
      throw new Error(`Facet "${kind}" failed to build:\n${built.errors.join("\n")}`);
    }
    const script: BuiltScript = built;
    const evaluated = evaluateFacet(script, {
      hostPackages: evalHostPackages[kind],
      plugin,
    });
    return {
      digest: script.digest,
      sourceLength: script.source.length,
      cssName: script.css?.name,
      cssText: script.css?.text,
      inputFiles: script.inputs.map((input) => input.file),
      copiedCount: script.copied.length,
      evaluatedType: typeof evaluated,
    };
  };

  const [server, worker, web] = await Promise.all([
    buildOne("server"),
    buildOne("worker"),
    buildOne("web"),
  ]);

  return {
    pluginName: plugin.name,
    facetKinds: Object.keys(plugin.facets).sort((a, b) => a.localeCompare(b)),
    problemCount: discovery.problems.length,
    compiled: { server, worker, web },
  };
}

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
    readonly messages: unknown[];
    readonly colors: { readonly text: string; readonly language: string | undefined }[];
    readonly memo: { readonly dependencies: readonly unknown[]; readonly result: unknown }[];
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
    Array.isArray(trace["messages"]) &&
    Array.isArray(trace["colors"]) &&
    Array.isArray(trace["memo"]) &&
    typeof value["effectiveShownLines"] === "function" &&
    typeof value["sideShown"] === "function" &&
    typeof value["mergeDiffColors"] === "function"
  );
}

export async function loadCompiledCardsModule(
  t: nodeTest.TestContext,
): Promise<CompiledCardsModule> {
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
          const reactFilter = new RegExp("^react$");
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
            contents: "export const cardTrace = { links: [], messages: [], colors: [], memo: [] };",
            loader: "js",
          }));
          pluginBuild.onResolve({ filter: reactFilter }, (args) =>
            args.importer === join(REPO_ROOT, "roam", "cards.tsx")
              ? { path: args.path, namespace: "react-trace" }
              : undefined,
          );
          pluginBuild.onLoad({ filter: anyFilter, namespace: "react-trace" }, () => ({
            contents: [
              'export * from "react";',
              'import { useMemo as realUseMemo } from "react";',
              'import { cardTrace } from "test-card-trace";',
              "export function useMemo(calculate, dependencies) {",
              "  const result = realUseMemo(calculate, dependencies);",
              "  cardTrace.memo.push({ dependencies, result });",
              "  return result;",
              "}",
            ].join("\n"),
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
              'import { cardTrace } from "test-card-trace";',
              "export function useMessages(catalog) {",
              "  cardTrace.messages.push(catalog);",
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
              'import { createElement, Fragment } from "react";',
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
