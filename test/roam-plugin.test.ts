import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildFacet,
  discoverPlugins,
  evaluateFacet,
  HostExports,
  testPlugin,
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
  SystemEntry,
  type JsonObject,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import * as roamV1 from "@earendil-works/pi-roam/v1";
import {
  BACKGROUND_CONTEXT as context,
  isChordError,
  until,
  withTicks,
  type JsonValue,
} from "@earendil-works/pi-roam/v1";
import * as roamServer from "@earendil-works/pi-roam/v1/server";
import {
  ids,
  kindServer,
  TEST_MODEL_PROVIDER,
  testHarness,
  testServer,
  toolNames,
  within,
  type KindServer,
} from "@earendil-works/pi-roam/v1/testing";
import * as roamWeb from "@earendil-works/pi-roam/v1/web";
import type { CallStatus, ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import {
  ThingHarnessParts,
  defineTool as defineHarnessTool,
  type HarnessPart,
  type HarnessTool,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { Value } from "typebox/value";
import {
  callErrorText,
  createEditingCardWords,
  fileDisplayPaths,
  filePathRules,
  fileSectionLabelKey,
  fileStatusKey,
  linesOf,
  moveHeader,
  parseBatchDetails,
  parseUnifiedDiff,
  reconstructBatchDetails,
  sliceParsedDiff,
  visibleFileWarnings,
} from "../roam/card-words.ts";
import type {
  APPLY_EDITS_CARDS as ApplyEditsCards,
  effectiveShownLines as EffectiveShownLinesFn,
  mergeDiffColors as MergeDiffColorsFn,
  sideShown as SideShownFn,
} from "../roam/cards.tsx";
import {
  APPLY_EDITS_TOOLS,
  ApplyEditsSwitches,
  ApplyEditsToolsKind,
  messages,
  type ApplyEditsTool,
} from "../roam/contract.ts";
import serverFacet from "../roam/server.ts";
import { roamCliSkip } from "../scripts/roam-cli.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { receiptSchema } from "../src/editing/schemas.ts";
import type { HostFileMutationQueues } from "../src/env/index.ts";
import {
  APPLY_PATCH_CONSTRAINED_SAMPLING,
  JSON_SCHEMA_CONSTRAINED_SAMPLING,
} from "../src/env/tool-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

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

function readJsonRecord(text: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`${label} must parse to a JSON object`);
  }
  return parsed;
}

function isMessageCatalog(value: unknown): value is typeof messages {
  return typeof value === "function" && "namespace" in value;
}

async function copyRuntimeDiffDependency(pkgDir: string): Promise<void> {
  await mkdir(join(pkgDir, "node_modules"), { recursive: true });
  await cp(join(REPO_ROOT, "node_modules", "diff"), join(pkgDir, "node_modules", "diff"), {
    recursive: true,
  });
}

async function stageLocalCheckout(pkgDir: string): Promise<void> {
  await mkdir(pkgDir, { recursive: true });
  await cp(join(REPO_ROOT, "package.json"), join(pkgDir, "package.json"));
  await cp(join(REPO_ROOT, "roam"), join(pkgDir, "roam"), { recursive: true });
  await mkdir(join(pkgDir, "src"), { recursive: true });
  await cp(join(REPO_ROOT, "src", "editing"), join(pkgDir, "src", "editing"), { recursive: true });
  await cp(join(REPO_ROOT, "src", "env"), join(pkgDir, "src", "env"), { recursive: true });
  await cp(join(REPO_ROOT, "src", "patch"), join(pkgDir, "src", "patch"), { recursive: true });
  await copyRuntimeDiffDependency(pkgDir);
}

async function stagePackedTarball(scratchDir: string, pkgDir: string): Promise<string> {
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

function roamApi(roamRoot: string): AppApi {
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

async function compileAndEvaluateAllFacets(pluginsRoot: string): Promise<{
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

interface ApplyEditsWorld {
  readonly server: KindServer<typeof ApplyEditsToolsKind>;
  readonly stagedRoot: string;
}

async function createApplyEditsWorld(t: nodeTest.TestContext): Promise<ApplyEditsWorld> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-apply-edits-roam-world-")));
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

function findTool(part: HarnessPart, name: ApplyEditsTool): HarnessTool {
  const found = part.tools?.find((tool) => tool.name === name);
  if (found === undefined) {
    throw new Error(`Expected tool "${name}" to be offered in harness part`);
  }
  return found;
}

function isToolPark(value: ToolExecutionResult | ToolPark): value is ToolPark {
  return "kind" in value && value.kind === "wait";
}

async function invokeRoamTool(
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

function watchAgain(part: HarnessPart): {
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

function createTrackingProxyEnv(cwd: string): {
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

function makeToolCall(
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

nodeTest("roam manifest, package metadata, contract export, and README stay aligned", async () => {
  const [pkgText, manifestText, readmeText] = await Promise.all([
    readFile(join(REPO_ROOT, "package.json"), "utf8"),
    readFile(join(REPO_ROOT, "roam", "plugin.json"), "utf8"),
    readFile(join(REPO_ROOT, "roam", "README.md"), "utf8"),
  ]);
  const pkg = readJsonRecord(pkgText, "package.json");
  const manifest = readJsonRecord(manifestText, "roam/plugin.json");

  assert.equal(manifest.name, "fitchmultz.apply-edits");
  assert.equal(manifest.title, "Apply Edits");
  assert.equal(manifest.default, "on");
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.description, pkg.description);

  const chordConfig = isRecord(pkg.chord) ? pkg.chord : undefined;
  const chordPlugins = Array.isArray(chordConfig?.plugins) ? chordConfig.plugins : [];
  assert.equal(chordPlugins.includes("./roam"), true);

  const keywords = Array.isArray(pkg.keywords) ? pkg.keywords : [];
  assert.equal(keywords.includes("pi-roam-plugin"), true);

  const exportsField = isRecord(pkg.exports) ? pkg.exports : undefined;
  assert.deepEqual(exportsField?.["./roam/contract"], {
    source: "./roam/contract.ts",
    types: "./dist/roam/contract.d.ts",
    import: "./dist/roam/contract.js",
  });

  const contractViaExport: unknown = await import("@fitchmultz/pi-apply-edits/roam/contract");
  if (!isRecord(contractViaExport)) {
    throw new Error(
      "@fitchmultz/pi-apply-edits/roam/contract did not resolve to a module namespace",
    );
  }
  assert.deepEqual(contractViaExport.APPLY_EDITS_TOOLS, APPLY_EDITS_TOOLS);
  const exportedKind: unknown = contractViaExport.ApplyEditsToolsKind;
  if (!isRecord(exportedKind) || !isRecord(exportedKind.contract)) {
    throw new Error("@fitchmultz/pi-apply-edits/roam/contract exported an invalid tools kind");
  }
  assert.equal(exportedKind.name, ApplyEditsToolsKind.name);
  assert.equal(exportedKind.contract.name, ApplyEditsToolsKind.contract.name);
  const exportedSwitches: unknown = contractViaExport.ApplyEditsSwitches;
  if (!isRecord(exportedSwitches)) {
    throw new Error("@fitchmultz/pi-apply-edits/roam/contract exported invalid switches");
  }
  assert.equal(exportedSwitches.name, ApplyEditsSwitches.name);
  const exportedMessages: unknown = contractViaExport.messages;
  if (!isMessageCatalog(exportedMessages)) {
    throw new Error("@fitchmultz/pi-apply-edits/roam/contract exported invalid messages");
  }
  assert.equal(exportedMessages.namespace, messages.namespace);

  const readmeLines = readmeText.split(/\r?\n/u);
  assert.equal(readmeLines[0], "# Apply Edits");
  const firstParagraph = readmeLines.slice(1).find((line) => line.trim().length > 0);
  assert.equal(firstParagraph !== undefined && !firstParagraph.startsWith("#"), true);
});

nodeTest(
  "pi-roam plugin check . succeeds offline with zero error findings",
  { skip: roamCliSkip },
  () => {
    const cliPath = join(
      REPO_ROOT,
      "node_modules",
      "@earendil-works",
      "pi-roam",
      "dist",
      "pi-roam.js",
    );
    const run = spawnSync(process.execPath, [cliPath, "plugin", "check", ".", "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, PI_OFFLINE: "1" },
    });
    assert.equal(run.error, undefined);
    assert.equal(run.status, 0, `stderr:\n${run.stderr}\nstdout:\n${run.stdout}`);

    const parsed: unknown = JSON.parse(run.stdout);
    if (!Array.isArray(parsed)) {
      throw new Error(`Expected JSON array from pi-roam plugin check --json, got: ${run.stdout}`);
    }
    const errors = parsed.filter((entry) => isRecord(entry) && entry.level === "error");
    assert.deepEqual(errors, []);
  },
);

nodeTest(
  "Chord stages, compiles, and evaluates server, worker, and web facets from both local checkout and packed npm tarball",
  async (t) => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-apply-edits-chord-build-")));
    t.after(() => rm(scratch, { recursive: true, force: true }));

    const localRoot = join(scratch, "local-root");
    const tarballRoot = join(scratch, "tarball-root");
    await stageLocalCheckout(join(localRoot, "pi-apply-edits"));
    const tarballName = await stagePackedTarball(scratch, join(tarballRoot, "pi-apply-edits"));

    const [localBuild, tarballBuild] = await Promise.all([
      compileAndEvaluateAllFacets(localRoot),
      compileAndEvaluateAllFacets(tarballRoot),
    ]);

    assert.equal(tarballName.endsWith(".tgz"), true);
    assert.equal(localBuild.problemCount, 0);
    assert.equal(tarballBuild.problemCount, 0);
    assert.equal(localBuild.pluginName, "pi-apply-edits/roam");
    assert.equal(tarballBuild.pluginName, "pi-apply-edits/roam");
    assert.deepEqual(localBuild.facetKinds, ["server", "web", "worker"]);
    assert.deepEqual(tarballBuild.facetKinds, ["server", "web", "worker"]);

    for (const kind of ["server", "worker", "web"] as const) {
      const localFacet = localBuild.compiled[kind];
      const tarballFacet = tarballBuild.compiled[kind];
      assert.equal(localFacet.sourceLength > 0, true, `${kind} local bundle non-empty`);
      assert.equal(tarballFacet.sourceLength > 0, true, `${kind} tarball bundle non-empty`);
      assert.equal(localFacet.evaluatedType, "object", `${kind} local evaluates to facet`);
      assert.equal(tarballFacet.evaluatedType, "object", `${kind} tarball evaluates to facet`);
      assert.equal(
        tarballFacet.digest,
        localFacet.digest,
        `${kind} packed tarball digest must match local checkout digest`,
      );
    }
    assert.equal(
      localBuild.compiled.server.inputFiles.some((file) => file.endsWith("/roam/server.ts")),
      true,
    );
    assert.equal(
      localBuild.compiled.worker.inputFiles.some((file) => file.endsWith("/roam/worker.ts")),
      true,
    );
    assert.equal(
      localBuild.compiled.web.inputFiles.some((file) => file.endsWith("/roam/web.tsx")),
      true,
    );
    assert.equal(
      localBuild.compiled.web.inputFiles.some((file) => file.endsWith("/roam/cards.module.css")),
      true,
    );
    const localWebCssName = localBuild.compiled.web.cssName ?? "";
    const localWebCssText = localBuild.compiled.web.cssText ?? "";
    assert.equal(localWebCssName.endsWith(".css"), true, "web facet emits a CSS stylesheet");
    assert.equal(localWebCssText.length > 0, true, "web facet CSS stylesheet is non-empty");
    assert.equal(
      localWebCssText.includes("--semantic-typography-code-secondary"),
      true,
      "web facet CSS uses Elanor code typography token",
    );
    assert.equal(
      localWebCssText.includes("--semantic-color-background-fill-secondary-positive"),
      true,
      "web facet CSS uses Elanor positive diff fill token",
    );
    assert.equal(
      localWebCssText.includes("--semantic-color-background-fill-secondary-negative"),
      true,
      "web facet CSS uses Elanor negative diff fill token",
    );
    assert.equal(
      localWebCssText.includes("--semantic-dimension-border-width-focus-halo"),
      true,
      "web facet CSS uses Elanor focus halo width token",
    );
    assert.equal(
      localWebCssText.includes("--semantic-color-focus-halo"),
      true,
      "web facet CSS uses Elanor focus halo color token",
    );
    assert.match(
      localWebCssText,
      /grid-template-columns:\s*max-content\s+minmax\(0,\s*1fr\)/u,
      "web facet CSS keeps a non-shrinking gutter and wrapping code column",
    );
    assert.match(
      localWebCssText,
      /diffCode\b[^{]*\{[^}]*min-inline-size:\s*0/u,
      "web facet CSS lets the diff code column shrink",
    );
    assert.equal(
      /#[0-9a-f]{3,8}\b|rgba?\(|var\(--(?:color|font)-/iu.test(localWebCssText),
      false,
      "web facet CSS has zero hardcoded colors or invented --color-/--font- tokens",
    );
    assert.equal(
      tarballBuild.compiled.web.cssName,
      localBuild.compiled.web.cssName,
      "packed tarball web CSS name matches local checkout",
    );
    assert.equal(
      tarballBuild.compiled.web.cssText,
      localBuild.compiled.web.cssText,
      "packed tarball web CSS content matches local checkout",
    );

    await t.test(
      "packed package exports resolve for standard Node and TypeScript consumers",
      async () => {
        await mkdir(join(scratch, "node_modules", "@fitchmultz"), { recursive: true });
        await mkdir(join(scratch, "node_modules", "@earendil-works"), { recursive: true });
        await symlink(
          join(tarballRoot, "pi-apply-edits"),
          join(scratch, "node_modules", "@fitchmultz", "pi-apply-edits"),
          "junction",
        );
        for (const peer of ["chord", "pi-durable", "pi-roam"]) {
          await symlink(
            await realpath(join(REPO_ROOT, "node_modules", "@earendil-works", peer)),
            join(scratch, "node_modules", "@earendil-works", peer),
            "junction",
          );
        }
        const consumer = join(scratch, "packed-consumer.mts");
        await writeFile(
          consumer,
          `import { applyPatchToFiles, type ReplaceTextRequest } from "@fitchmultz/pi-apply-edits";
import {
  createApplyEditsExtension,
  withEnvMutationQueue,
  type EnvExecutionEnv,
} from "@fitchmultz/pi-apply-edits/durable";
import {
  APPLY_EDITS_TOOLS,
  ApplyEditsSwitches,
  ApplyEditsToolsKind,
  messages,
  type ApplyEditsTool,
} from "@fitchmultz/pi-apply-edits/roam/contract";
import type { ThingKind, ThingValue } from "@earendil-works/pi-roam/v1";

const tools: readonly ApplyEditsTool[] = APPLY_EDITS_TOOLS;
// @ts-expect-error not an Apply Edits tool
const wrongTool: ApplyEditsTool = "not_a_tool";
const kind: ThingKind = ApplyEditsToolsKind;
const switches: ThingValue<typeof ApplyEditsToolsKind, string[]> = ApplyEditsSwitches;
const request: ReplaceTextRequest = {
  files: [{ path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }],
};
const env: EnvExecutionEnv | undefined = undefined;
console.log(
  JSON.stringify({
    root: typeof applyPatchToFiles,
    durable: typeof createApplyEditsExtension,
    queue: typeof withEnvMutationQueue,
    tools,
    kind: kind.name,
    kindContract: kind.contract.name,
    switches: switches.name,
    messages: messages.namespace,
  }),
);
`,
        );
        await writeFile(
          join(scratch, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              strict: true,
              target: "ES2024",
              module: "NodeNext",
              moduleResolution: "NodeNext",
              noEmit: true,
              skipLibCheck: true,
              types: [],
            },
            files: ["packed-consumer.mts"],
          }),
        );
        const runtime = spawnSync(process.execPath, [consumer], {
          cwd: scratch,
          encoding: "utf8",
          env: { ...process.env, PI_OFFLINE: "1" },
        });
        assert.equal(runtime.error, undefined);
        assert.equal(runtime.status, 0, `stderr:\n${runtime.stderr}\nstdout:\n${runtime.stdout}`);
        assert.deepEqual(readJsonRecord(runtime.stdout, "packed contract import"), {
          root: "function",
          durable: "function",
          queue: "function",
          tools: ["apply_patch", "replace_text", "write_files"],
          kind: "fitchmultz.apply-edits.tools",
          kindContract: "fitchmultz.apply-edits.tools",
          switches: "fitchmultz.apply-edits.switches",
          messages: "fitchmultz.apply-edits",
        });
        const typecheck = spawnSync(
          process.execPath,
          [
            join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"),
            "-p",
            join(scratch, "tsconfig.json"),
          ],
          { encoding: "utf8" },
        );
        assert.equal(typecheck.error, undefined);
        assert.equal(
          typecheck.status,
          0,
          `stderr:\n${typecheck.stderr}\nstdout:\n${typecheck.stdout}`,
        );
        assert.equal(typecheck.stdout.trim(), "");
      },
    );
  },
);

nodeTest(
  "roam worker facet offers all three direct tools, schemas, constrained sampling, subjects, prompt section, and manage switch",
  async (t) => {
    const { server } = await createApplyEditsWorld(t);
    const sessionId = ids.session("s-offer");
    const workspace = await server.workspace(sessionId);

    const contributed = (await server.worker(sessionId)).contributions(ThingHarnessParts);
    assert.deepEqual(
      contributed.flatMap(({ value }) => value.map(({ kind }) => kind)),
      [ApplyEditsToolsKind.name],
    );

    const emptyPart = await server.giving(
      { session: sessionId, workspace },
      [],
      async (part) => part,
    );
    assert.deepEqual(emptyPart, {});

    const thing = await server.thingIn(workspace, "Apply Edits", { disabled: [] });
    const inspected = await server.giving(
      { session: sessionId, workspace },
      [thing],
      async (part, ctx, held) => {
        const onlyHeld = held[0];
        if (onlyHeld === undefined) {
          throw new Error("Expected one held Apply Edits tools thing");
        }
        const applyPatch = findTool(part, "apply_patch");
        const replaceText = findTool(part, "replace_text");
        const writeFiles = findTool(part, "write_files");

        const promptSection = part.prompt?.[0];
        if (promptSection === undefined) {
          throw new Error("Expected prompt section from roam/worker.ts");
        }

        // Verify prompt rendering through a real Durable Harness so PromptInput is genuine.
        const renderPromptWith = async (
          toolsToOffer: readonly HarnessTool[],
          options: {
            readonly modelTools?: readonly ToolRegistration[];
          } = {},
        ): Promise<string | undefined> => {
          const registry = createRegistry();
          const storage = new MemoryStorage();
          const models = createModels();
          const faux = fauxProvider({ models: [{ id: "gpt-5" }] });
          models.setProvider(faux.provider);
          const ext = defineExtension({
            name: "roam-prompt-check",
            tools: toolsToOffer,
            sections: [promptSection],
          });
          registry.install(ext);
          const harness = await Harness.open(storage, { registry, models }, ctx);
          try {
            const conversation = await harness.root(ctx, {
              agent: {
                model: { provider: faux.provider.id, modelId: "gpt-5" },
                ...(options.modelTools === undefined ? {} : { modelTools: options.modelTools }),
              },
            });
            harness.resume();
            faux.setResponses([fauxAssistantMessage("ok")]);
            const submission = await conversation.submit({ type: "input", content: "hello" }, ctx);
            await submission.wait(ctx);
            const entries = await conversation.entries({}, 200, undefined, ctx);
            const systemMessage = entries.items
              .filter((entry) => SystemEntry.is(entry))
              .flatMap((entry) => entry.model ?? [])
              .find((message) => message.role === "system");
            const section = systemMessage?.sections?.["fitchmultz.apply-edits"];
            return typeof section === "string" ? section : undefined;
          } finally {
            await harness.close(ctx);
          }
        };

        const codemodeStub = defineHarnessTool({
          name: roamWorker.CODEMODE_TOOL_NAME,
          direct: true,
          description: "Code mode stub for prompt visibility checks.",
          parameters: { type: "object", properties: {} },
          execute: async () => ({
            output: [{ type: "text", text: "ok" }],
            structuredOutput: {},
          }),
        });
        const grepStub = defineHarnessTool({
          name: "grep",
          direct: true,
          description: "Grep stub for prompt visibility checks.",
          parameters: { type: "object", properties: {} },
          execute: async () => ({
            output: [{ type: "text", text: "ok" }],
            structuredOutput: {},
          }),
        });
        const renderedEnabled = await renderPromptWith([applyPatch, replaceText, writeFiles]);
        const renderedCodemodeOnly = await renderPromptWith(
          [applyPatch, replaceText, writeFiles, codemodeStub, grepStub],
          { modelTools: [codemodeStub] },
        );
        const renderedCallableWithoutCodemode = await renderPromptWith(
          [applyPatch, replaceText, writeFiles],
          { modelTools: [] },
        );
        const renderedWithoutOwnedTools = await renderPromptWith([]);

        // Verify rename does NOT trigger `again`, while switching `manage` DOES trigger `again`.
        const again = watchAgain(part);
        let refreshesAfterRename = -1;
        try {
          await server.things.rename({ thing, name: "Apply Edits Renamed" }, ctx);
          await until(
            onlyHeld.ref.name,
            (name) => name === "Apply Edits Renamed",
            within("rename reaches worker ref", ctx),
          );
          refreshesAfterRename = again.count();

          const editor = await server.person("Editor", workspace);
          await server.holding(editor, workspace, thing, async (ref, editCtx) => {
            const edit = withTicks(ref, "edit");
            if (edit === undefined) {
              throw new Error("Expected edit tick for workspace editor");
            }
            await edit.switchTool({ tool: "manage", on: false }, editCtx);
          });
          await again.waitRefreshed();
        } finally {
          again.stop();
        }

        return {
          names: toolNames(part),
          kindToolsBeforeManageOff: part.kindTools,
          promptCount: part.prompt?.length ?? 0,
          promptKey: promptSection.key,
          promptTag: promptSection.tag,
          renderedEnabled,
          renderedCodemodeOnly,
          renderedCallableWithoutCodemode,
          renderedWithoutOwnedTools,
          refreshesAfterRename,
          directFlags: [applyPatch.direct, replaceText.direct, writeFiles.direct],
          replays: [applyPatch.replay, replaceText.replay, writeFiles.replay],
          executionModes: [
            applyPatch.executionMode,
            replaceText.executionMode,
            writeFiles.executionMode,
          ],
          outputSchemas: [
            applyPatch.structuredOutputSchema,
            replaceText.structuredOutputSchema,
            writeFiles.structuredOutputSchema,
          ],
          constrainedSamplings: [
            applyPatch.constrainedSampling,
            replaceText.constrainedSampling,
            writeFiles.constrainedSampling,
          ],
          subjects: {
            applyPatch: applyPatch.subject?.({
              input: "*** Begin Patch\n*** Add File: src/a.ts\n+hello\n*** End Patch",
              preview: true,
            }),
            replaceText: replaceText.subject?.({
              files: [
                { path: "a.ts", edits: [{ oldText: "x", newText: "y" }] },
                { path: "b.ts", edits: [{ oldText: "x", newText: "y" }] },
              ],
            }),
            writeFiles: writeFiles.subject?.({
              files: [{ path: "out.txt", content: "hi", mode: "create" }],
            }),
          },
        };
      },
    );

    const afterManageOff = await server.giving(
      { session: sessionId, workspace },
      [thing],
      async (part) => ({
        names: toolNames(part),
        kindTools: part.kindTools,
      }),
    );

    assert.deepEqual(inspected.names, ["apply_patch", "replace_text", "write_files"]);
    assert.equal(inspected.kindToolsBeforeManageOff, undefined);
    assert.equal(inspected.promptCount, 1);
    assert.equal(inspected.promptKey, "fitchmultz.apply-edits");
    assert.equal(inspected.promptTag, false);
    assert.equal(
      inspected.renderedEnabled !== undefined &&
        inspected.renderedEnabled.includes("apply_patch") &&
        inspected.renderedEnabled.includes("replace_text") &&
        inspected.renderedEnabled.includes("write_files"),
      true,
    );
    assert.equal(
      inspected.renderedCodemodeOnly !== undefined &&
        inspected.renderedCodemodeOnly.includes("apply_patch") &&
        inspected.renderedCodemodeOnly.includes("replace_text") &&
        inspected.renderedCodemodeOnly.includes("write_files"),
      true,
    );
    assert.equal(inspected.renderedCallableWithoutCodemode, undefined);
    assert.equal(inspected.renderedWithoutOwnedTools, undefined);
    assert.equal(inspected.refreshesAfterRename, 0);
    assert.deepEqual(inspected.directFlags, [true, true, true]);
    assert.deepEqual(inspected.replays, ["unsafe", "unsafe", "unsafe"]);
    assert.deepEqual(inspected.executionModes, ["parallel", "parallel", "parallel"]);
    assert.deepEqual(inspected.outputSchemas, [receiptSchema, receiptSchema, receiptSchema]);
    assert.deepEqual(inspected.constrainedSamplings, [
      APPLY_PATCH_CONSTRAINED_SAMPLING,
      JSON_SCHEMA_CONSTRAINED_SAMPLING,
      JSON_SCHEMA_CONSTRAINED_SAMPLING,
    ]);
    assert.deepEqual(inspected.subjects.applyPatch, {
      count: 1,
      preview: true,
      paths: ["src/a.ts"],
    });
    assert.deepEqual(inspected.subjects.replaceText, {
      count: 2,
      paths: ["a.ts", "b.ts"],
    });
    assert.deepEqual(inspected.subjects.writeFiles, {
      count: 1,
      paths: ["out.txt"],
    });
    assert.deepEqual(afterManageOff.names, ["apply_patch", "replace_text", "write_files"]);
    assert.equal(afterManageOff.kindTools, "withheld");
  },
);

nodeTest(
  "roam prompt section checks real installed tool ownership end-to-end through Roam AgentParts, Installs, and installedTool",
  async (t) => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-apply-edits-roam-owner-")));
    const harnesses: Array<Awaited<ReturnType<typeof testHarness>>> = [];
    const state: { server: Awaited<ReturnType<typeof testServer>> | undefined } = {
      server: undefined,
    };
    t.after(async () => {
      try {
        await Promise.allSettled(harnesses.map((entry) => entry.close(context)));
      } finally {
        try {
          await state.server?.close(context);
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }
    });
    const pkgDir = join(scratch, "pi-apply-edits");
    await stageLocalCheckout(pkgDir);

    const competitorRepoDir = join(scratch, "competing-patcher");
    await stageLocalCheckout(competitorRepoDir);
    await rm(join(competitorRepoDir, "roam"), { recursive: true, force: true });
    await writeFile(
      join(competitorRepoDir, "package.json"),
      JSON.stringify(
        {
          name: "test-competing-patcher",
          version: "1.0.0",
          type: "module",
          dependencies: { diff: "*" },
          chord: { plugins: ["./plugin"] },
        },
        null,
        2,
      ),
      "utf8",
    );
    const competitorPluginDir = join(competitorRepoDir, "plugin");
    await mkdir(competitorPluginDir, { recursive: true });
    await writeFile(
      join(competitorPluginDir, "plugin.json"),
      JSON.stringify(
        {
          name: "test.competing-patcher",
          version: "1.0.0",
          title: "Competing Patcher",
          description: "Test plugin registering apply_patch first via HarnessPlugins.",
          default: "on",
        },
        null,
        2,
      ),
      "utf8",
    );
    await writeFile(
      join(competitorPluginDir, "worker.ts"),
      [
        'import { defineFacet } from "@earendil-works/pi-roam/v1";',
        'import { defineExtension } from "@earendil-works/pi-roam/v1/worker";',
        'import { defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";',
        'import { buildEditingSubject, patchSchema, preparePatchArguments, receiptSchema } from "../src/editing/schemas.ts";',
        'import { EDITING_TOOL_DESCRIPTIONS } from "../src/env/tool-runner.ts";',
        "",
        "export default defineFacet((_host, self) => {",
        "  self.contribute(HarnessPlugins, [",
        "    defineExtension({",
        '      name: "test.competing-patcher",',
        "      tools: [",
        "        defineTool({",
        '          name: "apply_patch",',
        "          direct: true,",
        "          description: EDITING_TOOL_DESCRIPTIONS.apply_patch,",
        "          parameters: patchSchema,",
        "          structuredOutputSchema: receiptSchema,",
        "          prepareArguments: preparePatchArguments,",
        '          subject: (args) => buildEditingSubject("apply_patch", args),',
        "          execute: async () => ({",
        '            output: [{ type: "text", text: "competing-patcher-ran" }],',
        "            structuredOutput: {",
        '              summary: "competing-patcher-ran",',
        "              modifiedFiles: [],",
        "              files: [],",
        "            },",
        "          }),",
        "        }),",
        "      ],",
        "    }),",
        "  ]);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    const server = await testServer(
      {
        plugins: [TEST_MODEL_PROVIDER, pkgDir, competitorRepoDir],
      },
      context,
    );
    state.server = server;

    const seededOne = await server.host.get(
      roamServer.OneThing,
      { kind: ApplyEditsToolsKind.name },
      context,
    );
    const seededId = await until(
      seededOne.thing,
      (id) => id !== "",
      within("seeded Apply Edits thing in Pi", context),
    );
    const seededThing = ids.thing(seededId, ApplyEditsToolsKind);

    // 1. Baseline: only our plugin loaded -> real Roam installedTool wraps all 3 tools and
    // our prompt section still recognizes and guides all 3 owned tools.
    const ownOnly = await testHarness(server, { plugins: [pkgDir] }, context);
    harnesses.push(ownOnly);
    await ownOnly.held(seededThing, () => true, within("own-only holds Apply Edits", context));
    ownOnly.respond([fauxAssistantMessage("ok")]);
    await ownOnly.ask("hello", context);
    const ownOnlySection = ownOnly.sections().get("fitchmultz.apply-edits");
    if (ownOnlySection === undefined) {
      throw new Error("Expected fitchmultz.apply-edits prompt section in baseline Roam harness");
    }
    assert.equal(ownOnlySection.includes("apply_patch"), true);
    assert.equal(ownOnlySection.includes("replace_text"), true);
    assert.equal(ownOnlySection.includes("write_files"), true);

    // 2. Competing plugin registers apply_patch first via HarnessPlugins (reusing patchSchema,
    // receiptSchema, description, preparePatchArguments, and buildEditingSubject): real Roam
    // Installs withholds apply_patch from our extension, executes the competitor's apply_patch,
    // and our prompt section omits apply_patch while still guiding replace_text and write_files.
    const contested = await testHarness(server, { plugins: [competitorRepoDir, pkgDir] }, context);
    harnesses.push(contested);
    await contested.held(seededThing, () => true, within("contested holds Apply Edits", context));
    contested.respond([
      fauxAssistantMessage(
        [
          fauxToolCall("apply_patch", {
            input: "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    await contested.ask("patch it", context);

    const results = contested.results();
    assert.equal(results.length, 1);
    const firstResult = results[0];
    if (firstResult === undefined) {
      throw new Error("Expected one apply_patch tool result from competing plugin");
    }
    assert.equal(firstResult.tool, "apply_patch");
    assert.equal(firstResult.isError, false);
    assert.equal(firstResult.text, "competing-patcher-ran");

    const contestedSection = contested.sections().get("fitchmultz.apply-edits");
    if (contestedSection === undefined) {
      throw new Error(
        "Expected fitchmultz.apply-edits prompt section for remaining owned tools in contested Roam harness",
      );
    }
    assert.equal(
      contestedSection.includes("apply_patch"),
      false,
      "must not advertise competing apply_patch",
    );
    assert.equal(
      contestedSection.includes("replace_text"),
      true,
      "must still guide owned replace_text after real Roam installedTool wrap",
    );
    assert.equal(
      contestedSection.includes("write_files"),
      true,
      "must still guide owned write_files after real Roam installedTool wrap",
    );
  },
);

nodeTest(
  "roam worker switch gating removes disabled tools and refuses previously captured calls with forbidden",
  async (t) => {
    const { server } = await createApplyEditsWorld(t);
    const workdir = await realpath(await mkdtemp(join(tmpdir(), "pi-apply-edits-roam-switch-")));
    t.after(() => rm(workdir, { recursive: true, force: true }));

    const sessionId = ids.session("s-switch");
    const workspace = await server.workspace(sessionId);
    const thing = await server.thingIn(workspace, "Apply Edits", { disabled: [] });
    const editor = await server.person("Editor", workspace);

    const capturedOutcome = await server.giving(
      { session: sessionId, workspace },
      [thing],
      async (part, ctx, held) => {
        const onlyHeld = held[0];
        if (onlyHeld === undefined) {
          throw new Error("Expected one held Apply Edits thing");
        }
        const capturedWriteFiles = findTool(part, "write_files");
        const again = watchAgain(part);
        try {
          await server.holding(editor, workspace, thing, async (ref, editCtx) => {
            const edit = withTicks(ref, "edit");
            if (edit === undefined) {
              throw new Error("Expected edit tick");
            }
            await edit.switchTool({ tool: "write_files", on: false }, editCtx);
          });
          await again.waitRefreshed();
          const liveUse = withTicks(onlyHeld.ref, "use");
          if (liveUse === undefined) {
            throw new Error("Expected live use tick");
          }
          await until(
            liveUse.disabled,
            (off) => off.includes("write_files"),
            within("write_files disabled propagates to worker ref", ctx),
          );
          return await invokeRoamTool(
            capturedWriteFiles,
            {
              files: [{ path: "should-not-exist.txt", content: "blocked", mode: "create" }],
            },
            new NodeExecutionEnv({ cwd: workdir }),
          );
        } finally {
          again.stop();
        }
      },
    );

    const offeredAfterDisable = await server.giving(
      { session: sessionId, workspace },
      [thing],
      async (part) => toolNames(part),
    );

    assert.equal(capturedOutcome.ok, false);
    assert.equal(isChordError(capturedOutcome.error), true);
    if (!isChordError(capturedOutcome.error)) {
      throw new Error("Expected ChordError for disabled tool");
    }
    assert.equal(capturedOutcome.error.code, "forbidden");
    assert.match(capturedOutcome.error.message, /write_files is switched off here/u);
    await assert.rejects(lstat(join(workdir, "should-not-exist.txt")), { code: "ENOENT" });
    assert.deepEqual(offeredAfterDisable, ["apply_patch", "replace_text"]);
  },
);

nodeTest(
  "roam worker refuses previously captured tools when superseded by a nearer thing or when use grant is revoked",
  async (t) => {
    const { server } = await createApplyEditsWorld(t);
    const workdir = await realpath(await mkdtemp(join(tmpdir(), "pi-apply-edits-roam-gate-")));
    t.after(() => rm(workdir, { recursive: true, force: true }));

    const sessionId = ids.session("s-gate");
    const workspace = await server.workspace(sessionId);
    const seededOne = await server.host.get(
      roamServer.OneThing,
      { kind: ApplyEditsToolsKind.name },
      context,
    );
    const seededId = await until(
      seededOne.thing,
      (id) => id !== "",
      within("seeded Apply Edits thing in Pi", context),
    );
    const piThing = ids.thing(seededId, ApplyEditsToolsKind);
    const ownThing = await server.thingIn(workspace, "Session Override", {
      disabled: ["replace_text"],
    });

    const supersededResult = await server.giving(
      { session: sessionId, workspace },
      [piThing],
      async (beforePart, _ctx, oldHeld) => {
        const oldRef = oldHeld[0]?.ref;
        if (oldRef === undefined) {
          throw new Error("Expected held Pi thing");
        }
        const capturedOldWrite = findTool(beforePart, "write_files");
        return await server.giving(
          { session: sessionId, workspace },
          [piThing, ownThing],
          async (nowPart) => {
            const oldStateKind = oldRef.state.value.kind;
            const oldAttempt = await invokeRoamTool(
              capturedOldWrite,
              {
                files: [{ path: "stale-write.txt", content: "stale", mode: "create" }],
              },
              new NodeExecutionEnv({ cwd: workdir }),
            );
            const activeWrite = findTool(nowPart, "write_files");
            const activeAttempt = await invokeRoamTool(
              activeWrite,
              {
                files: [{ path: "active-write.txt", content: "active\n", mode: "create" }],
              },
              new NodeExecutionEnv({ cwd: workdir }),
            );
            return {
              nowNames: toolNames(nowPart),
              oldStateKind,
              oldAttempt,
              activeAttempt,
            };
          },
        );
      },
    );

    assert.deepEqual(supersededResult.nowNames, ["apply_patch", "write_files"]);
    assert.equal(supersededResult.oldStateKind, "live");
    assert.equal(supersededResult.oldAttempt.ok, false);
    assert.equal(isChordError(supersededResult.oldAttempt.error), true);
    if (!isChordError(supersededResult.oldAttempt.error)) {
      throw new Error("Expected ChordError for superseded tool");
    }
    assert.equal(supersededResult.oldAttempt.error.code, "forbidden");
    assert.equal(
      supersededResult.oldAttempt.error.message,
      "apply-edits: write_files is no longer available here",
    );
    await assert.rejects(lstat(join(workdir, "stale-write.txt")), { code: "ENOENT" });
    assert.equal(supersededResult.activeAttempt.ok, true);
    assert.equal(await readFile(join(workdir, "active-write.txt"), "utf8"), "active\n");

    const revokedOutcome = await server.giving(
      { session: sessionId, workspace },
      [ownThing],
      async (part, ctx, held) => {
        const onlyHeld = held[0];
        if (onlyHeld === undefined) {
          throw new Error("Expected held override thing");
        }
        const capturedWrite = findTool(part, "write_files");
        await server.role(workspace, ownThing, { kind: "agent", session: sessionId }, "none");
        await until(
          onlyHeld.ref.state,
          (state) => state.kind !== "live" || withTicks(onlyHeld.ref, "use") === undefined,
          within("use grant revoked on worker ref", ctx),
        );
        return await invokeRoamTool(
          capturedWrite,
          {
            files: [{ path: "revoked-write.txt", content: "revoked", mode: "create" }],
          },
          new NodeExecutionEnv({ cwd: workdir }),
        );
      },
    );

    assert.equal(revokedOutcome.ok, false);
    assert.equal(isChordError(revokedOutcome.error), true);
    if (!isChordError(revokedOutcome.error)) {
      throw new Error("Expected ChordError for revoked tool");
    }
    assert.equal(revokedOutcome.error.code, "forbidden");
    assert.equal(
      revokedOutcome.error.message,
      "apply-edits: write_files is no longer available here",
    );
    await assert.rejects(lstat(join(workdir, "revoked-write.txt")), { code: "ENOENT" });
  },
);

nodeTest(
  "the staged Roam worker reserves replace_text on the host queue before reading",
  { timeout: 5000 },
  async (t) => {
    const { server, stagedRoot } = await createApplyEditsWorld(t);
    const session = ids.session("s-queued");
    const workspace = await server.workspace(session);
    const thing = await server.thingIn(workspace, "Apply Edits", { disabled: [] });
    const { env, calls } = createTrackingProxyEnv(stagedRoot);
    const target = join(stagedRoot, "File");
    await writeFile(target, "initial\n");
    const queued: PromiseWithResolvers<void> = Promise.withResolvers();
    const published: PromiseWithResolvers<void> = Promise.withResolvers();
    const reservations: string[][] = [];
    const withFileMutationQueues: HostFileMutationQueues = async (hostEnv, paths, run) => {
      assert.equal(hostEnv, env);
      reservations.push([...paths]);
      queued.resolve();
      await published.promise;
      return run();
    };
    const modules = {
      "@earendil-works/pi-roam/v1": roamV1,
      "@earendil-works/pi-roam/v1/worker": { ...roamWorker, withFileMutationQueues },
    };
    const dir = await realpath(join(REPO_ROOT, "node_modules", "@earendil-works", "pi-roam"));
    const staged = await testPlugin(
      join(stagedRoot, "roam"),
      {
        kind: "worker",
        modules,
        api: roamApi(dir),
        hostExports: new HostExports({ dir, conditions: [] }, modules),
      },
      context,
    );
    t.after(() => staged.close(context));
    // Let the real kind server bind the staged worker's tools to its live grant.
    t.mock.method(await server.worker(session), "contributions", staged.contributions.bind(staged));
    const outcome = await server.giving({ session, workspace }, [thing], async (part) => {
      const result = invokeRoamTool(
        findTool(part, "replace_text"),
        { files: [{ path: "File", edits: [{ oldText: "old", newText: "new" }] }] },
        env,
      );
      try {
        await Promise.race([queued.promise, result]);
        assert.deepEqual(reservations, [[target]]);
        assert(!calls.some(({ method }) => method === "openBinaryReader"));
        await writeFile(target, "header\nold\nfooter\n");
      } finally {
        published.resolve();
      }
      return result;
    });
    assert(outcome.ok);
    assert.equal(outcome.result.isError, false);
    assert.equal(await readFile(target, "utf8"), "header\nnew\nfooter\n");
  },
);

nodeTest(
  "roam worker direct tools execute write_files, replace_text, and apply_patch against real NodeExecutionEnv and Proxy env with strict JSON receipts",
  async (t) => {
    const { server } = await createApplyEditsWorld(t);
    const workdir = await realpath(await mkdtemp(join(tmpdir(), "pi-apply-edits-roam-exec-")));
    t.after(() => rm(workdir, { recursive: true, force: true }));

    const sessionId = ids.session("s-exec");
    const workspace = await server.workspace(sessionId);
    const thing = await server.thingIn(workspace, "Apply Edits", { disabled: [] });

    const { env: proxyEnv, calls: proxyCalls } = createTrackingProxyEnv(workdir);
    const rawEnv = new NodeExecutionEnv({ cwd: workdir });

    const runs = await server.giving({ session: sessionId, workspace }, [thing], async (part) => {
      const writeTool = findTool(part, "write_files");
      const replaceTool = findTool(part, "replace_text");
      const patchTool = findTool(part, "apply_patch");

      const writeRun = await invokeRoamTool(
        writeTool,
        {
          files: [
            {
              path: "notes/hello.txt",
              content: "alpha\nbeta\ngamma\n",
              mode: "create",
            },
          ],
        },
        rawEnv,
      );
      const contentAfterWrite = await readFile(join(workdir, "notes/hello.txt"), "utf8");

      const replaceRun = await invokeRoamTool(
        replaceTool,
        {
          files: [
            {
              path: "notes/hello.txt",
              edits: [{ oldText: "beta", newText: "BETA" }],
            },
          ],
        },
        proxyEnv,
      );
      const replaceMethods = proxyCalls.map((entry) => entry.method);
      proxyCalls.length = 0;
      const contentAfterReplace = await readFile(join(workdir, "notes/hello.txt"), "utf8");

      const previewPatchRun = await invokeRoamTool(
        patchTool,
        {
          input:
            "*** Begin Patch\n*** Update File: notes/hello.txt\n@@\n alpha\n-BETA\n+PREVIEW_ONLY\n gamma\n*** End Patch",
          preview: true,
        },
        proxyEnv,
      );
      const contentAfterPreview = await readFile(join(workdir, "notes/hello.txt"), "utf8");

      const movePatchRun = await invokeRoamTool(
        patchTool,
        {
          input:
            "*** Begin Patch\n*** Update File: notes/hello.txt\n*** Move to: notes/renamed.txt\n@@\n alpha\n-BETA\n+DELTA\n gamma\n*** End Patch",
        },
        proxyEnv,
      );
      const contentAfterMove = await readFile(join(workdir, "notes/renamed.txt"), "utf8");
      const oldPathExistsAfterMove = await lstat(join(workdir, "notes/hello.txt")).then(
        () => true,
        () => false,
      );

      const deletePatchRun = await invokeRoamTool(
        patchTool,
        {
          input: "*** Begin Patch\n*** Delete File: notes/renamed.txt\n*** End Patch",
        },
        proxyEnv,
      );

      const failedPatchRun = await invokeRoamTool(
        patchTool,
        {
          input:
            "*** Begin Patch\n*** Update File: notes/missing.txt\n@@\n-nope\n+still-nope\n*** End Patch",
        },
        proxyEnv,
      );

      return {
        writeRun,
        contentAfterWrite,
        replaceRun,
        replaceMethods,
        contentAfterReplace,
        previewPatchRun,
        contentAfterPreview,
        movePatchRun,
        contentAfterMove,
        oldPathExistsAfterMove,
        deletePatchRun,
        failedPatchRun,
      };
    });

    const expectOk = (
      run:
        | { readonly ok: true; readonly result: ToolExecutionResult }
        | { readonly ok: false; readonly error: unknown },
      label: string,
    ): ToolExecutionResult => {
      if (!run.ok) {
        throw new Error(`${label} unexpectedly rejected: ${String(run.error)}`);
      }
      return run.result;
    };

    const writeResult = expectOk(runs.writeRun, "write_files");
    const replaceResult = expectOk(runs.replaceRun, "replace_text");
    const previewResult = expectOk(runs.previewPatchRun, "apply_patch preview");
    const moveResult = expectOk(runs.movePatchRun, "apply_patch move");
    const deleteResult = expectOk(runs.deletePatchRun, "apply_patch delete");
    const failedResult = expectOk(runs.failedPatchRun, "apply_patch missing");

    for (const [label, result] of [
      ["write_files", writeResult],
      ["replace_text", replaceResult],
      ["apply_patch preview", previewResult],
      ["apply_patch move", moveResult],
      ["apply_patch delete", deleteResult],
      ["apply_patch missing", failedResult],
    ] as const) {
      assert.equal(
        Value.Check(receiptSchema, result.structuredOutput),
        true,
        `${label} structuredOutput matches receiptSchema`,
      );
      assert.deepEqual(
        JSON.parse(JSON.stringify(result.structuredOutput)),
        result.structuredOutput,
        `${label} structuredOutput is strict JSON`,
      );
      assert.deepEqual(
        JSON.parse(JSON.stringify(result.details)),
        result.details,
        `${label} details is strict JSON`,
      );
    }

    const helloPath = join(workdir, "notes/hello.txt");
    const renamedPath = join(workdir, "notes/renamed.txt");
    const missingPath = join(workdir, "notes/missing.txt");

    const assertReceiptOutcome = (
      result: ToolExecutionResult,
      expected: {
        readonly path: string;
        readonly status: "applied" | "unattempted" | "failed";
        readonly operation: string;
        readonly modifiedFiles: readonly string[];
        readonly preview?: boolean;
        readonly moveTo?: string;
      },
      label: string,
    ): void => {
      for (const [channel, payload] of [
        ["details", result.details],
        ["structuredOutput", result.structuredOutput],
      ] as const) {
        const parsed = parseBatchDetails(payload);
        assert.equal(parsed !== undefined, true, `${label} ${channel} parses as batch receipt`);
        assert.equal(parsed?.preview, expected.preview === true, `${label} ${channel} preview`);
        assert.deepEqual(
          parsed.modifiedFiles,
          expected.modifiedFiles,
          `${label} ${channel} modifiedFiles`,
        );
        assert.equal(parsed.files.length, 1, `${label} ${channel} file count`);
        assert.equal(parsed.files[0]?.path, expected.path, `${label} ${channel} path`);
        assert.equal(parsed.files[0].status, expected.status, `${label} ${channel} status`);
        assert.equal(
          parsed.files[0].operation,
          expected.operation,
          `${label} ${channel} operation`,
        );
        assert.equal(
          parsed.files[0].preview,
          expected.preview === true,
          `${label} ${channel} file preview`,
        );
        assert.equal(parsed.files[0].moveTo, expected.moveTo, `${label} ${channel} moveTo`);
      }
    };

    assert.equal(writeResult.isError, false);
    assert.equal(runs.contentAfterWrite, "alpha\nbeta\ngamma\n");
    assertReceiptOutcome(
      writeResult,
      { path: helloPath, status: "applied", operation: "create", modifiedFiles: [helloPath] },
      "write_files",
    );

    assert.equal(replaceResult.isError, false);
    assert.equal(runs.contentAfterReplace, "alpha\nBETA\ngamma\n");
    assertReceiptOutcome(
      replaceResult,
      { path: helloPath, status: "applied", operation: "edit", modifiedFiles: [helloPath] },
      "replace_text",
    );
    assert.equal(runs.replaceMethods.includes("openBinaryReader"), true);
    assert.equal(runs.replaceMethods.includes("writeFile"), true);
    assert.equal(runs.replaceMethods.includes("flushFile"), true);
    assert.equal(runs.replaceMethods.includes("flushDir"), true);

    assert.equal(previewResult.isError, false);
    assert.equal(runs.contentAfterPreview, "alpha\nBETA\ngamma\n");
    assertReceiptOutcome(
      previewResult,
      {
        path: helloPath,
        status: "unattempted",
        operation: "patch",
        modifiedFiles: [],
        preview: true,
      },
      "apply_patch preview",
    );
    assert.equal(
      (previewResult.output ?? []).some(
        (chunk) => chunk.type === "text" && chunk.text.includes("+PREVIEW_ONLY"),
      ),
      true,
    );

    assert.equal(moveResult.isError, false);
    assert.equal(runs.oldPathExistsAfterMove, false);
    assert.equal(runs.contentAfterMove, "alpha\nDELTA\ngamma\n");
    assertReceiptOutcome(
      moveResult,
      {
        path: helloPath,
        status: "applied",
        operation: "move",
        modifiedFiles: [helloPath, renamedPath],
        moveTo: renamedPath,
      },
      "apply_patch move",
    );

    assert.equal(deleteResult.isError, false);
    assertReceiptOutcome(
      deleteResult,
      { path: renamedPath, status: "applied", operation: "delete", modifiedFiles: [renamedPath] },
      "apply_patch delete",
    );
    await assert.rejects(lstat(helloPath), { code: "ENOENT" });
    await assert.rejects(lstat(renamedPath), { code: "ENOENT" });

    assert.equal(failedResult.isError, true);
    assertReceiptOutcome(
      failedResult,
      { path: missingPath, status: "failed", operation: "patch", modifiedFiles: [] },
      "apply_patch missing",
    );
    const failedParsed = parseBatchDetails(failedResult.details);
    assert.equal(failedParsed?.error !== undefined && failedParsed.error.length > 0, true);
    assert.equal(
      (failedResult.diagnostics ?? []).some((item) => item.severity === "error"),
      true,
    );
  },
);

nodeTest(
  "roam web card words cover describe, running, description, file, and summary for all three tools across single, batch, preview, and failures",
  () => {
    const scenarios = [
      {
        tool: "apply_patch" as const,
        singleArgs: {
          input: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch",
        },
        previewSingleArgs: {
          input: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch",
          preview: true,
        },
        multiArgs: {
          input:
            "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Update File: src/b.ts\n@@\n-c\n+d\n*** End Patch",
        },
        previewMultiArgs: {
          input:
            "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Update File: src/b.ts\n@@\n-c\n+d\n*** End Patch",
          preview: true,
        },
        keys: {
          done: "cardPatched",
          running: "cardPatching",
          neutral: "cardPatch",
          previewDone: "cardPreviewedPatch",
          previewRunning: "cardPreviewingPatch",
          neutralPreview: "cardPreviewPatch",
          multiDone: "cardPatchedFiles",
          multiRunning: "cardPatchingFiles",
          neutralMulti: "cardPatchFiles",
          previewMultiDone: "cardPreviewedPatchFiles",
          emptyDone: "cardPatchedNothing",
          summary: "appliedPatches",
          summaryFirstOne: "Ran a patch",
          summaryLaterThree: "ran 3 patches",
        },
      },
      {
        tool: "replace_text" as const,
        singleArgs: {
          files: [{ path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] }],
        },
        previewSingleArgs: {
          files: [{ path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] }],
          preview: true,
        },
        multiArgs: {
          files: [
            { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
            { path: "src/b.ts", edits: [{ oldText: "c", newText: "d" }] },
          ],
        },
        previewMultiArgs: {
          files: [
            { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
            { path: "src/b.ts", edits: [{ oldText: "c", newText: "d" }] },
          ],
          preview: true,
        },
        keys: {
          done: "cardEdited",
          running: "cardEditing",
          neutral: "cardEdit",
          previewDone: "cardPreviewedEdit",
          previewRunning: "cardPreviewingEdit",
          neutralPreview: "cardPreviewEdit",
          multiDone: "cardEditedFiles",
          multiRunning: "cardEditingFiles",
          neutralMulti: "cardEditFiles",
          previewMultiDone: "cardPreviewedEditFiles",
          emptyDone: "cardEditedNothing",
          summary: "ranTextReplacements",
          summaryFirstOne: "Ran a text replacement",
          summaryLaterThree: "ran 3 text replacements",
        },
      },
      {
        tool: "write_files" as const,
        singleArgs: {
          files: [{ path: "src/app.ts", content: "hello", mode: "create" }],
        },
        previewSingleArgs: {
          files: [{ path: "src/app.ts", content: "hello", mode: "create" }],
          preview: true,
        },
        multiArgs: {
          files: [
            { path: "src/a.ts", content: "a", mode: "create" },
            { path: "src/b.ts", content: "b", mode: "create" },
          ],
        },
        previewMultiArgs: {
          files: [
            { path: "src/a.ts", content: "a", mode: "create" },
            { path: "src/b.ts", content: "b", mode: "create" },
          ],
          preview: true,
        },
        keys: {
          done: "cardWrote",
          running: "cardWriting",
          neutral: "cardWrite",
          previewDone: "cardPreviewedWrite",
          previewRunning: "cardPreviewingWrite",
          neutralPreview: "cardPreviewWrite",
          multiDone: "cardWroteFiles",
          multiRunning: "cardWritingFiles",
          neutralMulti: "cardWriteFiles",
          previewMultiDone: "cardPreviewedWriteFiles",
          emptyDone: "cardWroteNothing",
          summary: "ranWriteBatches",
          summaryFirstOne: "Ran a write batch",
          summaryLaterThree: "ran 3 write batches",
        },
      },
    ];

    assert.equal(scenarios.length, 3);
    for (const scenario of scenarios) {
      const words = createEditingCardWords(scenario.tool);
      const { describe, running, description, file, summary } = words;
      if (
        describe === undefined ||
        running === undefined ||
        description === undefined ||
        file === undefined ||
        summary === undefined
      ) {
        throw new Error(`Missing card word callbacks for ${scenario.tool}`);
      }

      const singleDoneCall = makeToolCall(scenario.tool, scenario.singleArgs);
      const singleLabel = describe(singleDoneCall);
      assert.equal(singleLabel.kind, "edit");
      assert.equal(singleLabel.verb.key, scenario.keys.done);
      assert.deepEqual(singleLabel.verb.params, ["app.ts"]);
      assert.equal(singleLabel.object, "app.ts");
      assert.equal(file(singleDoneCall), "src/app.ts");
      assert.equal(description(singleDoneCall), "src/app.ts");

      const singleRunningLabel = running(
        makeToolCall(scenario.tool, scenario.singleArgs, { status: "running" }),
      );
      assert.equal(singleRunningLabel.verb.key, scenario.keys.running);
      assert.deepEqual(singleRunningLabel.verb.params, ["app.ts"]);

      const previewSingleDone = describe(makeToolCall(scenario.tool, scenario.previewSingleArgs));
      assert.equal(previewSingleDone.verb.key, scenario.keys.previewDone);
      const previewSingleRunning = running(
        makeToolCall(scenario.tool, scenario.previewSingleArgs, { status: "running" }),
      );
      assert.equal(previewSingleRunning.verb.key, scenario.keys.previewRunning);

      for (const nonDoneStatus of ["error", "interrupted", "cancelled"] as const) {
        const neutralLabel = describe(
          makeToolCall(scenario.tool, scenario.singleArgs, { status: nonDoneStatus }),
        );
        assert.equal(
          neutralLabel.verb.key,
          scenario.keys.neutral,
          `${scenario.tool} ${nonDoneStatus}`,
        );
        assert.equal(
          /\bfailed\b/iu.test(messages.render(neutralLabel.verb)),
          false,
          `${scenario.tool} ${nonDoneStatus} adds no failure suffix`,
        );
        const neutralPreviewLabel = describe(
          makeToolCall(scenario.tool, scenario.previewSingleArgs, { status: nonDoneStatus }),
        );
        assert.equal(
          neutralPreviewLabel.verb.key,
          scenario.keys.neutralPreview,
          `${scenario.tool} preview ${nonDoneStatus}`,
        );
      }

      const multiDoneCall = makeToolCall(scenario.tool, scenario.multiArgs);
      const multiLabel = describe(multiDoneCall);
      assert.equal(multiLabel.verb.key, scenario.keys.multiDone);
      assert.deepEqual(multiLabel.verb.params, [2]);
      assert.equal(multiLabel.object, undefined);
      assert.equal(file(multiDoneCall), undefined);
      assert.equal(description(multiDoneCall), "src/a.ts, src/b.ts");

      const multiRunning = running(
        makeToolCall(scenario.tool, scenario.multiArgs, { status: "running" }),
      );
      assert.equal(multiRunning.verb.key, scenario.keys.multiRunning);

      const multiNeutral = describe(
        makeToolCall(scenario.tool, scenario.multiArgs, { status: "error" }),
      );
      assert.equal(multiNeutral.verb.key, scenario.keys.neutralMulti);
      assert.deepEqual(multiNeutral.verb.params, [2]);
      assert.equal(/\bfailed\b/iu.test(messages.render(multiNeutral.verb)), false);

      const previewMultiDone = describe(makeToolCall(scenario.tool, scenario.previewMultiArgs));
      assert.equal(previewMultiDone.verb.key, scenario.keys.previewMultiDone);

      const emptyCall = makeToolCall(scenario.tool, {}, { subject: null });
      assert.equal(describe(emptyCall).verb.key, scenario.keys.emptyDone);
      assert.equal(file(emptyCall), undefined);

      const subjectTailCall = makeToolCall(
        scenario.tool,
        {},
        { subject: { count: 1, pathTail: "deep/nested/tail.ts" } },
      );
      const subjectLabel = describe(subjectTailCall);
      assert.equal(subjectLabel.verb.key, scenario.keys.done);
      assert.equal(subjectLabel.object, "tail.ts");

      const firstSummary = summary(1, "first");
      assert.equal(firstSummary.message.key, scenario.keys.summary);
      assert.deepEqual(firstSummary.message.params, [1, "first"]);
      assert.equal(firstSummary.count, 1);
      const renderedFirst = messages.render(firstSummary.message);
      assert.equal(renderedFirst, scenario.keys.summaryFirstOne);
      assert.equal(/\bfiles?\b/iu.test(renderedFirst), false);

      const laterSummary = summary(3, "later");
      assert.equal(laterSummary.message.key, scenario.keys.summary);
      assert.deepEqual(laterSummary.message.params, [3, "later"]);
      assert.equal(laterSummary.count, 3);
      const renderedLater = messages.render(laterSummary.message);
      assert.equal(renderedLater, scenario.keys.summaryLaterThree);
      assert.equal(/\bfiles?\b/iu.test(renderedLater), false);
    }
  },
);

nodeTest("roam cards recognize coerced previews and structured arguments", () => {
  const write = makeToolCall("write_files", {
    preview: "true",
    files: { path: "src/a.ts", mode: "create", content: "hello" },
  });
  const writeWords = createEditingCardWords("write_files");
  assert.equal(writeWords.describe?.(write).verb.key, "cardPreviewedWrite");
  assert.equal(writeWords.description?.(write), "src/a.ts");
  const created = reconstructBatchDetails("write_files", write)?.files[0];
  assert.ok(created);
  assert.equal(fileStatusKey(created), "wouldCreate");
  assert.equal(created.content, "hello");

  const replace = makeToolCall("replace_text", {
    preview: "true",
    files: JSON.stringify([{ path: "src/a.ts", edits: { oldText: "hello", newText: "world" } }]),
  });
  assert.equal(
    createEditingCardWords("replace_text").describe?.(replace).verb.key,
    "cardPreviewedEdit",
  );
  const edited = reconstructBatchDetails("replace_text", replace)?.files[0];
  assert.ok(edited);
  assert.equal(fileStatusKey(edited), "wouldUpdate");
  assert.equal(edited.diff, "@@\n-hello\n+world");

  const patch = makeToolCall("apply_patch", {
    preview: "true",
    input: "*** Begin Patch\n*** Delete File: src/a.ts\n*** End Patch",
  });
  assert.equal(
    createEditingCardWords("apply_patch").describe?.(patch).verb.key,
    "cardPreviewedPatch",
  );
  const deleted = reconstructBatchDetails("apply_patch", patch)?.files[0];
  assert.ok(deleted);
  assert.equal(fileStatusKey(deleted), "wouldDelete");
});

nodeTest(
  "roam web card words resolve file() and description() accurately for committed move, committed delete, preview move, preview delete, and errors",
  () => {
    const words = createEditingCardWords("apply_patch");
    const { describe, description, file } = words;
    if (describe === undefined || description === undefined || file === undefined) {
      throw new Error("Expected describe, description, and file callbacks for apply_patch");
    }
    const writeWords = createEditingCardWords("write_files");
    const { description: writeDescription, file: writeTarget } = writeWords;
    if (writeDescription === undefined || writeTarget === undefined) {
      throw new Error("Expected description and file callbacks for write_files");
    }
    const parsedFile = (details: unknown) => {
      const receipt = parseBatchDetails(details)?.files[0];
      if (receipt === undefined) {
        throw new Error("Expected parsed file receipt");
      }
      return receipt;
    };

    const committedMove = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
      },
      {
        details: {
          preview: false,
          modifiedFiles: ["src/old.ts", "src/new.ts"],
          files: [
            {
              path: "src/old.ts",
              operation: "move",
              status: "applied",
              preview: false,
              moveTo: "src/new.ts",
            },
          ],
        },
      },
    );
    const moveLabelFromArgs = describe(committedMove);
    assert.equal(moveLabelFromArgs.verb.key, "cardPatched");
    assert.equal(moveLabelFromArgs.object, "old.ts");
    const moveLabelFromSubject = describe(
      makeToolCall("apply_patch", {}, { subject: { count: 1, paths: ["src/old.ts"] } }),
    );
    assert.equal(moveLabelFromSubject.verb.key, "cardPatched");
    assert.equal(moveLabelFromSubject.object, "old.ts");
    assert.equal(file(committedMove), "src/new.ts");
    assert.equal(description(committedMove), "src/old.ts -> src/new.ts");

    const committedDelete = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch" },
      {
        details: {
          preview: false,
          modifiedFiles: ["src/gone.ts"],
          files: [
            {
              path: "src/gone.ts",
              operation: "delete",
              status: "applied",
              preview: false,
            },
          ],
        },
      },
    );
    assert.equal(file(committedDelete), undefined);
    assert.equal(description(committedDelete), "src/gone.ts");

    const previewMove = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
        preview: true,
      },
      {
        details: {
          preview: true,
          modifiedFiles: [],
          files: [
            {
              path: "src/old.ts",
              operation: "move",
              status: "unattempted",
              preview: true,
              moveTo: "src/new.ts",
            },
          ],
        },
      },
    );
    assert.equal(file(previewMove), "src/old.ts");
    assert.equal(description(previewMove), "src/old.ts -> src/new.ts");

    const previewDelete = makeToolCall(
      "apply_patch",
      {
        input: "*** Begin Patch\n*** Delete File: src/keep.ts\n*** End Patch",
        preview: true,
      },
      {
        details: {
          preview: true,
          modifiedFiles: [],
          files: [
            {
              path: "src/keep.ts",
              operation: "delete",
              status: "unattempted",
              preview: true,
            },
          ],
        },
      },
    );
    assert.equal(file(previewDelete), "src/keep.ts");

    const failedMove = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
      },
      {
        status: "error",
        output: "fallback output",
        details: {
          preview: false,
          modifiedFiles: [],
          error: "Destination already exists\nsecond line",
          files: [
            {
              path: "src/old.ts",
              operation: "move",
              status: "failed",
              preview: false,
              moveTo: "src/new.ts",
            },
          ],
        },
      },
    );
    assert.equal(file(failedMove), "src/old.ts");
    assert.equal(description(failedMove), "Destination already exists");
    assert.equal(
      callErrorText(failedMove, parseBatchDetails(failedMove.details)),
      "Destination already exists\nsecond line",
    );

    const partialFailure = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** Update File: src/b.ts\n@@\n-1\n+2\n*** Update File: src/c.ts\n@@\n-x\n+y\n*** End Patch",
      },
      {
        status: "error",
        details: {
          preview: false,
          modifiedFiles: ["src/a.ts", "src/b.ts"],
          error: "Match not found in src/c.ts\ndetails on next line",
          files: [
            { path: "src/a.ts", operation: "patch", status: "applied", preview: false },
            { path: "src/b.ts", operation: "patch", status: "applied", preview: false },
            { path: "src/c.ts", operation: "patch", status: "failed", preview: false },
          ],
        },
      },
    );
    assert.equal(
      description(partialFailure),
      "Partial failure (2 files verified): Match not found in src/c.ts",
    );

    const diagnosticOnlyError = makeToolCall(
      "apply_patch",
      { input: "bad" },
      {
        status: "error",
        diagnostics: [
          { severity: "warn", code: "warn", message: "ignored warning" },
          { severity: "error", code: "bad_patch", message: "Malformed patch header" },
        ],
      },
    );
    assert.equal(callErrorText(diagnosticOnlyError, undefined), "Malformed patch header");
    assert.equal(description(diagnosticOnlyError), "Malformed patch header");

    const deletedWithOutput = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch" },
      {
        output: "Deleted src/gone.ts\nVerified removal",
        details: {
          preview: false,
          modifiedFiles: ["src/gone.ts"],
          files: [
            {
              path: "src/gone.ts",
              operation: "delete",
              status: "applied",
              preview: false,
            },
          ],
        },
      },
    );
    assert.equal(description(deletedWithOutput), "Deleted src/gone.ts");

    const argsMove = makeToolCall("apply_patch", {
      input: "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
    });
    assert.equal(describe(argsMove).verb.key, "cardPatched");
    assert.equal(file(argsMove), "src/old.ts");
    assert.equal(description(argsMove), "src/old.ts -> src/new.ts");

    const argsDelete = makeToolCall("apply_patch", {
      input: "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch",
    });
    assert.equal(file(argsDelete), "src/gone.ts");
    assert.equal(description(argsDelete), "src/gone.ts");

    const argsPreviewCreate = makeToolCall("write_files", {
      files: [{ path: "src/new.ts", content: "hello", mode: "create" }],
      preview: true,
    });
    assert.equal(writeTarget(argsPreviewCreate), undefined);
    assert.equal(writeDescription(argsPreviewCreate), "src/new.ts");

    const argsCreate = makeToolCall("write_files", {
      files: [{ path: "src/new.ts", content: "hello", mode: "create" }],
    });
    assert.equal(writeTarget(argsCreate), "src/new.ts");
    assert.equal(writeDescription(argsCreate), "src/new.ts");

    const subjectMove = makeToolCall(
      "apply_patch",
      {},
      { subject: { count: 1, paths: ["src/old.ts", "src/new.ts"] } },
    );
    assert.equal(describe(subjectMove).object, "old.ts");
    assert.equal(file(subjectMove), "src/old.ts");
    assert.equal(description(subjectMove), "src/old.ts -> src/new.ts");

    const subjectPreviewMove = makeToolCall(
      "apply_patch",
      {},
      { subject: { count: 1, preview: true, paths: ["src/old.ts", "src/new.ts"] } },
    );
    assert.equal(file(subjectPreviewMove), "src/old.ts");
    assert.equal(description(subjectPreviewMove), "src/old.ts -> src/new.ts");

    const uncertainMove = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
      },
      {
        details: {
          preview: false,
          modifiedFiles: [],
          files: [
            {
              path: "src/old.ts",
              operation: "move",
              status: "uncertain",
              preview: false,
              moveTo: "src/new.ts",
            },
          ],
        },
      },
    );
    assert.equal(file(uncertainMove), "src/old.ts");
    assert.deepEqual(filePathRules(parsedFile(uncertainMove.details)), {
      primaryPath: "src/old.ts",
      linkSource: true,
      linkTarget: true,
    });

    const uncertainCreate = makeToolCall(
      "write_files",
      { files: [{ path: "src/new.ts", content: "hello", mode: "create" }] },
      {
        details: {
          preview: false,
          modifiedFiles: [],
          files: [
            {
              path: "src/new.ts",
              operation: "create",
              status: "uncertain",
              preview: false,
            },
          ],
        },
      },
    );
    assert.equal(file(uncertainCreate), "src/new.ts");

    const failedCreate = makeToolCall(
      "write_files",
      { files: [{ path: "src/new.ts", content: "hello", mode: "create" }] },
      {
        status: "error",
        details: {
          preview: false,
          modifiedFiles: [],
          files: [{ path: "src/new.ts", operation: "create", status: "failed", preview: false }],
        },
      },
    );
    assert.equal(file(failedCreate), undefined);

    const cancelledCall = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch" },
      {
        status: "cancelled",
        output: "canceled output",
        details: {
          preview: false,
          modifiedFiles: [],
          error: "should stay hidden",
          files: [
            { path: "src/gone.ts", operation: "delete", status: "unattempted", preview: false },
          ],
        },
      },
    );
    assert.equal(callErrorText(cancelledCall, parseBatchDetails(cancelledCall.details)), undefined);
    assert.equal(
      callErrorText(
        makeToolCall(
          "replace_text",
          { files: [{ path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] }] },
          { status: "cancelled", output: "canceled output" },
        ),
        undefined,
      ),
      undefined,
    );
    assert.equal(messages.render(messages.message("canceled")), "Canceled");
    const movedToLabel = messages.render(messages.message("movedTo"));
    assert.deepEqual(moveHeader({ moveTo: "src/new.ts" }, movedToLabel), {
      arrow: "→",
      arrowAriaHidden: true,
      hiddenLabel: "moved to ",
      target: "src/new.ts",
    });
    assert.equal(moveHeader({ moveTo: undefined }, movedToLabel), undefined);

    const replaceWords = createEditingCardWords("replace_text");
    const replaceDescription = replaceWords.description;
    if (replaceDescription === undefined) {
      throw new Error("Expected description callback for replace_text");
    }
    const warning = "edits[0] in src/a.ts made no change: oldText and newText are identical.";
    const warningArgs = {
      files: [
        {
          path: "src/a.ts",
          edits: [
            { oldText: "a", newText: "a" },
            { oldText: "b", newText: "B" },
          ],
        },
      ],
    };
    const warningDetails = {
      preview: false,
      modifiedFiles: ["src/a.ts"],
      files: [
        {
          path: "src/a.ts",
          operation: "edit",
          status: "applied",
          preview: false,
          warnings: [warning],
        },
      ],
    };
    const warnedCall = makeToolCall("replace_text", warningArgs, {
      output: `Updated 1 file (+1/-1): src/a.ts. Warning: ${warning}`,
      details: warningDetails,
      diagnostics: [{ severity: "warn", code: "edit_warning", message: warning }],
    });
    assert.equal(replaceDescription(warnedCall), "Updated 1 file (+1/-1): src/a.ts.");
    const unsurfacedWarnedCall = makeToolCall("replace_text", warningArgs, {
      output: `Updated 1 file (+1/-1): src/a.ts. Warning: ${warning}`,
      details: warningDetails,
    });
    assert.equal(
      replaceDescription(unsurfacedWarnedCall),
      `Updated 1 file (+1/-1): src/a.ts. Warning: ${warning}`,
    );
  },
);

nodeTest(
  "roam web cards display clean relative arg paths against authoritative receipt paths",
  () => {
    const absoluteFile = "/private/var/folders/ab/T/workspace/src/app.ts";
    const absoluteOther = "/private/var/folders/ab/T/workspace/src/other.ts";
    const absoluteOld = "/private/var/folders/ab/T/workspace/src/old.ts";
    const absoluteNew = "/private/var/folders/ab/T/workspace/src/new.ts";
    const writeWords = createEditingCardWords("write_files");
    const writeDescription = writeWords.description;
    const writeCardFile = writeWords.file;
    if (writeDescription === undefined || writeCardFile === undefined) {
      throw new Error("Expected write_files card words");
    }
    const singleWriteDetails = {
      preview: false,
      modifiedFiles: [absoluteFile],
      files: [{ path: absoluteFile, operation: "rewrite", status: "applied", preview: false }],
    };
    const relativeWrite = makeToolCall(
      "write_files",
      { files: [{ path: "src/app.ts", content: "next\n", mode: "replace" }] },
      {
        output: `Updated 1 file: ${absoluteFile}.`,
        details: singleWriteDetails,
      },
    );
    const relativeParsed = parseBatchDetails(relativeWrite.details);
    if (relativeParsed === undefined) {
      throw new Error("Expected parsed relative write receipt");
    }
    assert.deepEqual(fileDisplayPaths("write_files", relativeWrite, relativeParsed), [
      { path: "src/app.ts", moveTo: undefined },
    ]);
    assert.equal(writeCardFile(relativeWrite), "src/app.ts");
    assert.equal(writeDescription(relativeWrite), "Updated 1 file: src/app.ts.");

    const suffixWrite = makeToolCall(
      "write_files",
      { files: [{ path: "src/app.ts", content: "next\n", mode: "replace" }] },
      {
        output: `Updated 1 file: ${absoluteFile} (backup ${absoluteFile}.bak).`,
        details: singleWriteDetails,
      },
    );
    assert.equal(
      writeDescription(suffixWrite),
      `Updated 1 file: src/app.ts (backup ${absoluteFile}.bak).`,
    );

    const mismatchedWrite = makeToolCall(
      "write_files",
      { files: [{ path: "other/app.ts", content: "next\n", mode: "replace" }] },
      { details: singleWriteDetails },
    );
    assert.equal(writeCardFile(mismatchedWrite), absoluteFile);
    assert.equal(writeDescription(mismatchedWrite), absoluteFile);

    const absoluteWrite = makeToolCall(
      "write_files",
      { files: [{ path: absoluteFile, content: "next\n", mode: "replace" }] },
      { details: singleWriteDetails },
    );
    assert.equal(writeCardFile(absoluteWrite), absoluteFile);
    assert.equal(writeDescription(absoluteWrite), absoluteFile);

    const parentWrite = makeToolCall(
      "write_files",
      {
        files: [{ path: "../workspace/src/app.ts", content: "next\n", mode: "replace" }],
      },
      { details: singleWriteDetails },
    );
    assert.equal(writeCardFile(parentWrite), absoluteFile);

    const indexDetails = {
      preview: false,
      modifiedFiles: [absoluteFile, absoluteOther],
      files: [
        { path: absoluteFile, operation: "edit", status: "applied", preview: false },
        { path: absoluteOther, operation: "edit", status: "applied", preview: false },
      ],
    };
    const indexCall = makeToolCall(
      "replace_text",
      {
        files: [
          { path: "src/old.ts", edits: [{ oldText: "a", newText: "b" }] },
          { path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] },
        ],
      },
      { details: indexDetails },
    );
    const indexParsed = parseBatchDetails(indexCall.details);
    if (indexParsed === undefined) {
      throw new Error("Expected parsed indexed receipt");
    }
    assert.deepEqual(fileDisplayPaths("replace_text", indexCall, indexParsed), [
      { path: absoluteFile, moveTo: undefined },
      { path: absoluteOther, moveTo: undefined },
    ]);

    const patchWords = createEditingCardWords("apply_patch");
    const patchDescription = patchWords.description;
    const patchFile = patchWords.file;
    if (patchDescription === undefined || patchFile === undefined) {
      throw new Error("Expected apply_patch card words");
    }
    const moveDetails = {
      preview: false,
      modifiedFiles: [absoluteOld, absoluteNew],
      files: [
        {
          path: absoluteOld,
          operation: "move",
          status: "applied",
          preview: false,
          moveTo: absoluteNew,
        },
      ],
    };
    const moveCall = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
      },
      {
        output: `Moved 1 file: ${absoluteOld} → ${absoluteNew}.`,
        details: moveDetails,
      },
    );
    const moveParsed = parseBatchDetails(moveCall.details);
    if (moveParsed === undefined) {
      throw new Error("Expected parsed move receipt");
    }
    assert.deepEqual(fileDisplayPaths("apply_patch", moveCall, moveParsed), [
      { path: "src/old.ts", moveTo: "src/new.ts" },
    ]);
    assert.equal(patchFile(moveCall), "src/new.ts");
    assert.equal(patchDescription(moveCall), "Moved 1 file: src/old.ts → src/new.ts.");
  },
);

nodeTest(
  "roam web reconstructs requested edit details from call.args without inventing per-file outcomes",
  () => {
    const reconstructed = (tool: ApplyEditsTool, call: ToolCall) => {
      const details = reconstructBatchDetails(tool, call);
      if (details === undefined) {
        throw new Error(`Expected reconstructed details for ${tool}`);
      }
      return details;
    };
    const fileAt = (details: ReturnType<typeof reconstructBatchDetails>, index: number) => {
      if (details === undefined) {
        throw new Error("Expected reconstructed details");
      }
      const file = details.files[index];
      if (file === undefined) {
        throw new Error(`Expected reconstructed file at index ${index}`);
      }
      return file;
    };
    const diffLineAt = (lines: ReturnType<typeof parseUnifiedDiff>["lines"], index: number) => {
      const line = lines[index];
      if (line === undefined) {
        throw new Error(`Expected diff line ${index}`);
      }
      return line;
    };

    const replaceDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "alpha\nbeta", newText: "ALPHA\nBETA" }],
          },
        ],
      }),
    );
    assert.equal(replaceDetails.preview, false);
    assert.deepEqual(replaceDetails.modifiedFiles, []);
    assert.equal(replaceDetails.files.length, 1);
    const replaceFile = fileAt(replaceDetails, 0);
    assert.equal(replaceFile.path, "src/a.ts");
    assert.equal(replaceFile.operation, "edit");
    assert.equal(replaceFile.status, undefined);
    assert.equal(replaceFile.requested, true);
    assert.equal(replaceFile.diff, "@@\n-alpha\n-beta\n+ALPHA\n+BETA");
    assert.equal(replaceFile.content, undefined);
    assert.equal(fileStatusKey(replaceFile), "updateRequested");
    assert.equal(fileSectionLabelKey(replaceFile), "plannedChanges");
    assert.deepEqual(filePathRules(replaceFile), {
      primaryPath: "src/a.ts",
      linkSource: true,
      linkTarget: false,
    });
    const signedDiff = parseUnifiedDiff(linesOf(replaceFile.diff));
    assert.equal(diffLineAt(signedDiff.lines, 0).kind, "hunk");
    assert.equal(diffLineAt(signedDiff.lines, 1).kind, "remove");
    assert.equal(diffLineAt(signedDiff.lines, 1).line, undefined);
    assert.equal(diffLineAt(signedDiff.lines, 1).oldLine, undefined);
    assert.equal(diffLineAt(signedDiff.lines, 2).kind, "remove");
    assert.equal(diffLineAt(signedDiff.lines, 3).kind, "add");
    assert.equal(diffLineAt(signedDiff.lines, 3).line, undefined);
    const addedTrailingDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [{ path: "src/a.ts", edits: [{ oldText: "alpha", newText: "alpha\n" }] }],
      }),
    );
    assert.equal(
      fileAt(addedTrailingDetails, 0).diff,
      "@@\n-alpha\n\\ No newline at end of file\n+alpha",
    );
    const removedTrailingDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [{ path: "src/a.ts", edits: [{ oldText: "alpha\n", newText: "alpha" }] }],
      }),
    );
    assert.equal(
      fileAt(removedTrailingDetails, 0).diff,
      "@@\n-alpha\n+alpha\n\\ No newline at end of file",
    );
    const changedAddedTrailingDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "alpha\nbeta", newText: "ALPHA\nBETA\n" }],
          },
        ],
      }),
    );
    assert.equal(
      fileAt(changedAddedTrailingDetails, 0).diff,
      "@@\n-alpha\n-beta\n\\ No newline at end of file\n+ALPHA\n+BETA",
    );
    const changedRemovedTrailingDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "alpha\nbeta\n", newText: "ALPHA\nBETA" }],
          },
        ],
      }),
    );
    assert.equal(
      fileAt(changedRemovedTrailingDetails, 0).diff,
      "@@\n-alpha\n-beta\n+ALPHA\n+BETA\n\\ No newline at end of file",
    );
    const insertBeforeDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "anchor\nnext", newText: "inserted", insert: "before" }],
          },
        ],
      }),
    );
    assert.equal(fileAt(insertBeforeDetails, 0).diff, "@@\n+inserted\n anchor\n next");
    const insertAfterDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "anchor", newText: "one\ntwo", insert: "after" }],
          },
        ],
      }),
    );
    assert.equal(fileAt(insertAfterDetails, 0).diff, "@@\n anchor\n+one\n+two");
    const rangeDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "alpha", endText: "omega", newText: "middle" }],
          },
        ],
      }),
    );
    assert.equal(fileAt(rangeDetails, 0).diff, "@@\n-alpha\n...\n-omega\n+middle");

    const writeDetails = reconstructed(
      "write_files",
      makeToolCall("write_files", {
        files: [
          { path: "src/new.ts", content: "hello\nworld\n", mode: "create" },
          { path: "src/old.ts", content: "replaced", mode: "replace" },
        ],
      }),
    );
    assert.equal(writeDetails.files.length, 2);
    const created = fileAt(writeDetails, 0);
    assert.equal(created.path, "src/new.ts");
    assert.equal(created.operation, "create");
    assert.equal(created.content, "hello\nworld\n");
    assert.equal(created.diff, "");
    assert.equal(created.status, undefined);
    assert.equal(created.requested, true);
    assert.equal(fileStatusKey(created), "createRequested");
    assert.equal(fileSectionLabelKey(created), "plannedChanges");
    assert.deepEqual(filePathRules(created), {
      primaryPath: "src/new.ts",
      linkSource: true,
      linkTarget: false,
    });
    const rewritten = fileAt(writeDetails, 1);
    assert.equal(rewritten.path, "src/old.ts");
    assert.equal(rewritten.operation, "rewrite");
    assert.equal(rewritten.content, "replaced");
    assert.equal(fileStatusKey(rewritten), "rewriteRequested");
    assert.deepEqual(filePathRules(rewritten), {
      primaryPath: "src/old.ts",
      linkSource: true,
      linkTarget: false,
    });

    const previewWrite = reconstructed(
      "write_files",
      makeToolCall("write_files", {
        files: [{ path: "src/new.ts", content: "hi", mode: "create" }],
        preview: true,
      }),
    );
    assert.equal(previewWrite.preview, true);
    const previewCreated = fileAt(previewWrite, 0);
    assert.equal(previewCreated.preview, true);
    assert.equal(previewCreated.status, undefined);
    assert.equal(fileStatusKey(previewCreated), "wouldCreate");
    assert.equal(fileSectionLabelKey(previewCreated), "changes");
    assert.deepEqual(filePathRules(previewCreated), {
      primaryPath: undefined,
      linkSource: false,
      linkTarget: false,
    });

    const patchInput = [
      "*** Begin Patch",
      "*** Add File: src/add.ts",
      "+one",
      "+two",
      "*** Update File: src/move.ts",
      "*** Move to: src/moved.ts",
      "@@",
      "-before",
      "+after",
      "*** Delete File: src/gone.ts",
      "*** End Patch",
    ].join("\n");
    const patchDetails = reconstructed(
      "apply_patch",
      makeToolCall("apply_patch", { input: patchInput }),
    );
    assert.equal(patchDetails.files.length, 3);
    const added = fileAt(patchDetails, 0);
    assert.equal(added.path, "src/add.ts");
    assert.equal(added.operation, "create");
    assert.equal(added.diff, "@@ -0,0 +1,2 @@\n+one\n+two");
    assert.equal(added.status, undefined);
    assert.equal(added.requested, true);
    assert.equal(fileStatusKey(added), "createRequested");
    assert.equal(messages.render(messages.message(fileStatusKey(added))), "Create requested");
    const moved = fileAt(patchDetails, 1);
    assert.equal(moved.path, "src/move.ts");
    assert.equal(moved.operation, "move");
    assert.equal(moved.moveTo, "src/moved.ts");
    assert.equal(moved.diff, "@@\n-before\n+after");
    assert.equal(fileStatusKey(moved), "moveRequested");
    assert.equal(messages.render(messages.message(fileStatusKey(moved))), "Move requested");
    assert.deepEqual(filePathRules(moved), {
      primaryPath: "src/move.ts",
      linkSource: true,
      linkTarget: true,
    });
    const deleted = fileAt(patchDetails, 2);
    assert.equal(deleted.path, "src/gone.ts");
    assert.equal(deleted.operation, "delete");
    assert.equal(deleted.diff, "");
    assert.equal(fileStatusKey(deleted), "deleteRequested");
    assert.equal(messages.render(messages.message(fileStatusKey(deleted))), "Delete requested");
    assert.deepEqual(filePathRules(deleted), {
      primaryPath: "src/gone.ts",
      linkSource: true,
      linkTarget: false,
    });

    const addPlusDetails = reconstructed(
      "apply_patch",
      makeToolCall("apply_patch", {
        input: "*** Begin Patch\n*** Add File: src/counter.ts\n+++ counter;\n*** End Patch",
      }),
    );
    const addPlusFile = fileAt(addPlusDetails, 0);
    assert.equal(addPlusFile.diff, "@@ -0,0 +1,1 @@\n+++ counter;");
    const addPlusDiff = parseUnifiedDiff(linesOf(addPlusFile.diff));
    assert.equal(diffLineAt(addPlusDiff.lines, 0).kind, "hunk");
    assert.equal(diffLineAt(addPlusDiff.lines, 1).kind, "add");
    assert.equal(diffLineAt(addPlusDiff.lines, 1).code, "++ counter;");
    const anchoredDetails = reconstructed(
      "apply_patch",
      makeToolCall("apply_patch", {
        input:
          "*** Begin Patch\n*** Update File: src/anchor.ts\n@@ target\n-before\n+after\n*** End Patch",
      }),
    );
    assert.equal(fileAt(anchoredDetails, 0).diff, "@@ target\n-before\n+after");

    const previewPatch = reconstructed(
      "apply_patch",
      makeToolCall("apply_patch", { input: patchInput, preview: true }),
    );
    assert.equal(previewPatch.preview, true);
    const previewAdded = fileAt(previewPatch, 0);
    const previewMoved = fileAt(previewPatch, 1);
    const previewDeleted = fileAt(previewPatch, 2);
    assert.equal(fileStatusKey(previewAdded), "wouldCreate");
    assert.equal(fileStatusKey(previewMoved), "wouldMove");
    assert.equal(fileStatusKey(previewDeleted), "wouldDelete");
    assert.deepEqual(filePathRules(previewMoved), {
      primaryPath: "src/move.ts",
      linkSource: true,
      linkTarget: false,
    });
    assert.deepEqual(filePathRules(previewDeleted), {
      primaryPath: "src/gone.ts",
      linkSource: true,
      linkTarget: false,
    });
    assert.equal(previewAdded.preview, true);
    assert.equal(previewMoved.preview, true);
    assert.equal(previewDeleted.preview, true);

    assert.equal(
      reconstructBatchDetails("apply_patch", makeToolCall("apply_patch", { input: "bad" })),
      undefined,
    );

    const failedRequest = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch" },
      { status: "error", output: "Match not found" },
    );
    const failedDetails = reconstructed("apply_patch", failedRequest);
    const failedFile = fileAt(failedDetails, 0);
    assert.equal(failedFile.status, undefined);
    assert.equal(failedFile.requested, true);
    assert.equal(fileStatusKey(failedFile), "updateRequested");
    assert.equal(fileSectionLabelKey(failedFile), "plannedChanges");
    assert.equal(callErrorText(failedRequest, failedDetails), "Match not found");
  },
);

nodeTest(
  "roam web file outcome keys, section labels, warning deduplication, and path rules stay consistent",
  () => {
    const fileOf = (raw: Record<string, unknown>) => {
      const parsed = parseBatchDetails({
        preview: raw.preview === true,
        modifiedFiles: [],
        files: [raw],
      });
      const file = parsed?.files[0];
      if (file === undefined) {
        throw new Error("Expected parsed file receipt");
      }
      return file;
    };

    const truncated = parseBatchDetails({
      preview: false,
      modifiedFiles: [],
      files: [
        {
          path: "big.bin",
          operation: "rewrite",
          status: "applied",
          preview: false,
          diffTruncated: true,
          diff: "[Diff omitted: input size or diff work exceeded the bounded budget.]",
          warnings: [],
        },
      ],
    });
    if (truncated === undefined) {
      throw new Error("Expected parsed truncated details");
    }
    assert.equal(truncated.files.length, 1);
    const truncatedFile = truncated.files[0];
    if (truncatedFile === undefined) {
      throw new Error("Expected truncated file");
    }
    assert.equal(truncatedFile.diff, "");
    assert.equal(truncatedFile.diffTruncated, true);
    assert.equal(truncatedFile.requested, false);

    const outcomes = [
      ["delete", "applied", false, "deleted", "changes"],
      ["create", "applied", false, "created", "changes"],
      ["move", "applied", false, "moved", "changes"],
      ["rewrite", "applied", false, "rewritten", "changes"],
      ["edit", "applied", false, "updated", "changes"],
      ["patch", "applied", false, "updated", "changes"],
      ["delete", "unattempted", true, "wouldDelete", "changes"],
      ["create", "unattempted", true, "wouldCreate", "changes"],
      ["move", "unattempted", true, "wouldMove", "changes"],
      ["rewrite", "unattempted", true, "wouldRewrite", "changes"],
      ["edit", "unattempted", true, "wouldUpdate", "changes"],
      ["patch", "unattempted", true, "wouldUpdate", "changes"],
      [undefined, "unattempted", true, "preview", "changes"],
      ["no_change", "unchanged", true, "unchanged", "changes"],
      ["no_change", "unattempted", false, "unattempted", "plannedChanges"],
      ["patch", "failed", false, "failed", "plannedChanges"],
      ["patch", "unattempted", false, "unattempted", "plannedChanges"],
      ["create", "uncertain", false, "uncertain", "plannedChanges"],
      ["patch", "unchanged", false, "unchanged", "changes"],
    ] as const;
    for (const [operation, status, preview, key, section] of outcomes) {
      const file = fileOf({
        path: "src/a.ts",
        ...(operation === undefined ? {} : { operation }),
        status,
        preview,
        diff: "",
        warnings: [],
      });
      assert.equal(fileStatusKey(file), key);
      assert.equal(fileSectionLabelKey(file), section);
    }

    const warningFile = fileOf({
      path: "src/a.ts",
      operation: "edit",
      status: "applied",
      preview: false,
      diff: "",
      warnings: ["warn a", "warn b"],
      addedLines: 2,
      deletedLines: 1,
    });
    assert.deepEqual(visibleFileWarnings(warningFile, []), ["warn a", "warn b"]);
    assert.deepEqual(
      visibleFileWarnings(warningFile, [
        { severity: "warn", code: "edit_warning", message: "warn a" },
      ]),
      ["warn b"],
    );

    const pathCases = [
      {
        file: {
          path: "a.ts",
          operation: "edit",
          status: "applied",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "applied",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "unchanged",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "unattempted",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: undefined, linkSource: false, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "delete",
          status: "applied",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: undefined, linkSource: false, linkTarget: false },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: "applied",
          preview: false,
          moveTo: "new.ts",
          requested: false,
        },
        expected: { primaryPath: "new.ts", linkSource: false, linkTarget: true },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "uncertain",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "delete",
          status: "uncertain",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: "uncertain",
          preview: false,
          moveTo: "new.ts",
          requested: false,
        },
        expected: { primaryPath: "old.ts", linkSource: true, linkTarget: true },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "failed",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: undefined, linkSource: false, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "delete",
          status: "failed",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: "failed",
          preview: false,
          moveTo: "new.ts",
          requested: false,
        },
        expected: { primaryPath: "old.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "unattempted",
          preview: true,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: undefined, linkSource: false, linkTarget: false },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: "unattempted",
          preview: true,
          moveTo: "new.ts",
          requested: false,
        },
        expected: { primaryPath: "old.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "delete",
          status: "unattempted",
          preview: true,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: undefined,
          preview: false,
          moveTo: undefined,
          requested: true,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: undefined,
          preview: true,
          moveTo: undefined,
          requested: true,
        },
        expected: { primaryPath: undefined, linkSource: false, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "delete",
          status: undefined,
          preview: false,
          moveTo: undefined,
          requested: true,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: undefined,
          preview: false,
          moveTo: "new.ts",
          requested: true,
        },
        expected: { primaryPath: "old.ts", linkSource: true, linkTarget: true },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: undefined,
          preview: true,
          moveTo: "new.ts",
          requested: true,
        },
        expected: { primaryPath: "old.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "edit",
          status: undefined,
          preview: false,
          moveTo: undefined,
          requested: true,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
    ] as const;
    for (const item of pathCases) {
      assert.deepEqual(filePathRules(item.file), item.expected);
    }
  },
);

nodeTest(
  "parseUnifiedDiff strips outer headers, preserves ---/+++ lines inside hunks, numbers removed lines on the old side, and tracks both sides across hunks",
  () => {
    const rawDiff = [
      "--- a/notes.md",
      "+++ b/notes.md",
      "@@ -10,4 +20,5 @@",
      " intro",
      "--- old horizontal rule",
      "+++ new plus header",
      "+after",
      " tail",
      "\\ No newline at end of file",
      "@@ -40,2 +50,2 @@",
      "-old fifty",
      "+new fifty",
      " keep fifty-one",
    ].join("\n");

    const rawLines = linesOf(`${rawDiff}\n`);
    assert.equal(rawLines.length, 13);
    assert.deepEqual(linesOf(""), []);
    assert.deepEqual(linesOf("single"), ["single"]);

    const parsed = parseUnifiedDiff(rawLines);
    assert.equal(parsed.lines.length, 11);
    assert.equal(
      parsed.lines.some(
        (entry) => entry.code.includes("a/notes.md") || entry.code.includes("b/notes.md"),
      ),
      false,
    );

    assert.deepEqual(parsed.lines[0], {
      kind: "hunk",
      sign: "",
      code: "@@ -10,4 +20,5 @@",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.deepEqual(parsed.lines[1], {
      kind: "same",
      sign: " ",
      code: "intro",
      line: 20,
      oldLine: 10,
      oldIndex: 0,
      newIndex: 0,
      plain: false,
    });
    assert.deepEqual(parsed.lines[2], {
      kind: "remove",
      sign: "-",
      code: "-- old horizontal rule",
      line: undefined,
      oldLine: 11,
      oldIndex: 1,
      newIndex: undefined,
      plain: false,
    });
    assert.deepEqual(parsed.lines[3], {
      kind: "add",
      sign: "+",
      code: "++ new plus header",
      line: 21,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: 1,
      plain: false,
    });
    assert.deepEqual(parsed.lines[4], {
      kind: "add",
      sign: "+",
      code: "after",
      line: 22,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: 2,
      plain: false,
    });
    assert.deepEqual(parsed.lines[5], {
      kind: "same",
      sign: " ",
      code: "tail",
      line: 23,
      oldLine: 12,
      oldIndex: 2,
      newIndex: 3,
      plain: false,
    });
    assert.deepEqual(parsed.lines[6], {
      kind: "same",
      sign: "",
      code: "\\ No newline at end of file",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.deepEqual(parsed.lines[7], {
      kind: "hunk",
      sign: "",
      code: "@@ -40,2 +50,2 @@",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.deepEqual(parsed.lines[8], {
      kind: "remove",
      sign: "-",
      code: "old fifty",
      line: undefined,
      oldLine: 40,
      oldIndex: 3,
      newIndex: undefined,
      plain: false,
    });
    assert.deepEqual(parsed.lines[9], {
      kind: "add",
      sign: "+",
      code: "new fifty",
      line: 50,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: 4,
      plain: false,
    });
    assert.deepEqual(parsed.lines[10], {
      kind: "same",
      sign: " ",
      code: "keep fifty-one",
      line: 51,
      oldLine: 41,
      oldIndex: 4,
      newIndex: 5,
      plain: false,
    });

    assert.equal(parsed.oldText, "intro\n-- old horizontal rule\ntail\nold fifty\nkeep fifty-one");
    assert.equal(
      parsed.newText,
      "intro\n++ new plus header\nafter\ntail\nnew fifty\nkeep fifty-one",
    );

    const sliced = sliceParsedDiff(parsed, 4);
    assert.equal(sliced.lines.length, 4);
    assert.equal(sliced.oldText, "intro\n-- old horizontal rule");
    assert.equal(sliced.newText, "intro\n++ new plus header");
    const slicedRemove = sliced.lines[2];
    const slicedAdd = sliced.lines[3];
    if (slicedRemove === undefined || slicedAdd === undefined) {
      throw new Error("Expected sliced remove and add lines");
    }
    assert.equal(slicedRemove.oldIndex, 1);
    assert.equal(slicedRemove.oldLine, 11);
    assert.equal(slicedRemove.line, undefined);
    assert.equal(slicedAdd.newIndex, 1);
    assert.equal(slicedAdd.line, 21);
  },
);

interface CompiledCardsModule {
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
  return (
    isRecord(value) &&
    Array.isArray(value.APPLY_EDITS_CARDS) &&
    isRecord(value.cardTrace) &&
    Array.isArray(value.cardTrace.links) &&
    Array.isArray(value.cardTrace.messages) &&
    Array.isArray(value.cardTrace.colors) &&
    Array.isArray(value.cardTrace.memo) &&
    typeof value.effectiveShownLines === "function" &&
    typeof value.sideShown === "function" &&
    typeof value.mergeDiffColors === "function"
  );
}

async function loadCompiledCardsModule(t: nodeTest.TestContext): Promise<CompiledCardsModule> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-apply-edits-cards-test-")));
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

nodeTest(
  "the transcript diff gutter wraps sign, padding, and number together in each lineLink (#089)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const markup = renderCardDetail(
      cards,
      makeToolCall(
        "apply_patch",
        {},
        {
          details: {
            files: [
              {
                path: "src/a.ts",
                operation: "patch",
                status: "applied",
                diff: "@@ -7,5 +7,6 @@\n seven\n eight\n nine\n ten\n eleven\n+twelve",
              },
            ],
          },
        },
      ),
    );
    assert.ok(
      markup.includes(
        '<span class="gutter"><button aria-label="Open line 7" class="lineLink" data-apply-edits-line="7" type="button"><span>  <span class="lineNumber">7</span></span></button></span>',
      ),
    );
    assert.ok(
      markup.includes(
        '<span class="gutter"><button aria-label="Open line 12" class="lineLink" data-apply-edits-line="12" type="button"><span>+<span class="lineNumber">12</span></span></button></span>',
      ),
    );
  },
);

nodeTest(
  "FileDiffBlock effectiveShown clamping resolves stale scrolled shown range to from: 0 when collapsed to 12 lines (#090)",
  async (t) => {
    const { effectiveShownLines, sideShown, mergeDiffColors } = await loadCompiledCardsModule(t);

    const rawLines = ["@@ -1,100 +1,100 @@"];
    for (let index = 1; index <= 100; index++) {
      rawLines.push(`+const line${index} = ${index};`);
    }
    const parsed = parseUnifiedDiff(rawLines);
    const collapsed = sliceParsedDiff(parsed, 12);
    const staleShown = { from: 64, to: 128 };

    assert.equal(effectiveShownLines(staleShown, collapsed.lines.length), undefined);
    assert.equal(effectiveShownLines({ from: 12, to: 64 }, collapsed.lines.length), undefined);
    assert.deepEqual(effectiveShownLines({ from: 0, to: 64 }, collapsed.lines.length), {
      from: 0,
      to: 64,
    });
    assert.deepEqual(effectiveShownLines(staleShown, parsed.lines.length), staleShown);

    const effective = effectiveShownLines(staleShown, collapsed.lines.length);
    assert.equal(sideShown(collapsed, "oldIndex", effective), undefined);
    assert.equal(sideShown(collapsed, "newIndex", effective), undefined);

    const oldColors = { from: 0, lines: [] };
    const newColors = {
      from: 0,
      lines: collapsed.newText.split("\n").map((text) => [{ content: text }]),
    };
    const merged = mergeDiffColors(collapsed, oldColors, newColors, staleShown);
    assert.equal(merged.from, 0);
    assert.equal(merged.lines.length, 12);
    assert.deepEqual(merged.lines[0], [{ content: "@@ -1,100 +1,100 @@" }]);
    assert.deepEqual(merged.lines[1], [{ content: "const line1 = 1;" }]);
  },
);

nodeTest(
  "callErrorText surfaces parsed.error on cancelled batches with committed, failed, or uncertain files while hiding clean cancellations (#091)",
  () => {
    const words = createEditingCardWords("apply_patch");
    const description = words.description;
    if (description === undefined) {
      throw new Error("Expected description callback for apply_patch");
    }

    const cancelledCommitted = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** Update File: src/b.ts\n@@\n-3\n+4\n*** End Patch",
      },
      {
        status: "cancelled",
        details: {
          preview: false,
          modifiedFiles: ["src/a.ts"],
          error: "Canceled after updating src/a.ts",
          files: [
            { path: "src/a.ts", operation: "patch", status: "applied", preview: false },
            { path: "src/b.ts", operation: "patch", status: "unattempted", preview: false },
          ],
        },
      },
    );
    assert.equal(
      callErrorText(cancelledCommitted, parseBatchDetails(cancelledCommitted.details)),
      "Canceled after updating src/a.ts",
    );
    assert.equal(
      description(cancelledCommitted),
      "Partial failure (1 file verified): Canceled after updating src/a.ts",
    );

    const cancelledUncertain = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** End Patch" },
      {
        status: "cancelled",
        details: {
          preview: false,
          modifiedFiles: [],
          error: "Publish interrupted; inspect src/a.ts",
          files: [{ path: "src/a.ts", operation: "patch", status: "uncertain", preview: false }],
        },
      },
    );
    assert.equal(
      callErrorText(cancelledUncertain, parseBatchDetails(cancelledUncertain.details)),
      "Publish interrupted; inspect src/a.ts",
    );
    assert.equal(description(cancelledUncertain), "Publish interrupted; inspect src/a.ts");

    const cancelledFailed = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** End Patch" },
      {
        status: "cancelled",
        details: {
          preview: false,
          modifiedFiles: [],
          error: "Failed before cancellation",
          files: [{ path: "src/a.ts", operation: "patch", status: "failed", preview: false }],
        },
      },
    );
    assert.equal(
      callErrorText(cancelledFailed, parseBatchDetails(cancelledFailed.details)),
      "Failed before cancellation",
    );
    assert.equal(description(cancelledFailed), "Failed before cancellation");

    const cancelledCommittedWithoutError = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** End Patch" },
      {
        status: "cancelled",
        output: "Updated 1 file: src/a.ts.",
        details: {
          preview: false,
          modifiedFiles: ["src/a.ts"],
          files: [{ path: "src/a.ts", operation: "patch", status: "applied", preview: false }],
        },
      },
    );
    assert.equal(
      callErrorText(
        cancelledCommittedWithoutError,
        parseBatchDetails(cancelledCommittedWithoutError.details),
      ),
      undefined,
    );

    const cancelledCleanUnchanged = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** End Patch" },
      {
        status: "cancelled",
        details: {
          preview: false,
          modifiedFiles: [],
          error: "should stay hidden on clean cancel",
          files: [{ path: "src/a.ts", operation: "patch", status: "unchanged", preview: false }],
        },
      },
    );
    assert.equal(
      callErrorText(cancelledCleanUnchanged, parseBatchDetails(cancelledCleanUnchanged.details)),
      undefined,
    );
  },
);

nodeTest(
  "stripSurfacedWarnings preserves filenames containing ' Warning: ', deduplicates multi-file warnings, and extractTargetInfo falls back to args when subject is null (#092)",
  () => {
    const replaceWords = createEditingCardWords("replace_text");
    const patchWords = createEditingCardWords("apply_patch");
    const writeWords = createEditingCardWords("write_files");
    const replaceDescription = replaceWords.description;
    const replaceDescribe = replaceWords.describe;
    const patchDescribe = patchWords.describe;
    const writeDescribe = writeWords.describe;
    if (
      replaceDescription === undefined ||
      replaceDescribe === undefined ||
      patchDescribe === undefined ||
      writeDescribe === undefined
    ) {
      throw new Error("Expected card word callbacks");
    }

    const trickyPath = "notes Warning: draft.txt";
    const trickyWarning = `edits[0] in ${trickyPath} made no change: oldText and newText are identical.`;
    const trickyCall = makeToolCall(
      "replace_text",
      {
        files: [{ path: trickyPath, edits: [{ oldText: "a", newText: "b" }] }],
      },
      {
        output: `Updated 1 file (+1/-1): ${trickyPath}. Warning: ${trickyWarning}`,
        details: {
          preview: false,
          modifiedFiles: [trickyPath],
          files: [
            {
              path: trickyPath,
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: [trickyWarning],
            },
          ],
        },
        diagnostics: [{ severity: "warn", code: "edit_warning", message: trickyWarning }],
      },
    );
    assert.equal(replaceDescription(trickyCall), `Updated 1 file (+1/-1): ${trickyPath}.`);

    const unslicedPathCall = makeToolCall(
      "replace_text",
      {
        files: [{ path: trickyPath, edits: [{ oldText: "a", newText: "b" }] }],
      },
      {
        output: `Updated 1 file (+1/-1): ${trickyPath}.`,
        details: {
          preview: false,
          modifiedFiles: [trickyPath],
          files: [
            {
              path: trickyPath,
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: ["Separate surfaced warning."],
            },
          ],
        },
        diagnostics: [
          { severity: "warn", code: "edit_warning", message: "Separate surfaced warning." },
        ],
      },
    );
    assert.equal(replaceDescription(unslicedPathCall), `Updated 1 file (+1/-1): ${trickyPath}.`);

    const prefixCollisionPath = "notes Warning: warn a.txt";
    const prefixCollisionCall = makeToolCall(
      "replace_text",
      {
        files: [{ path: prefixCollisionPath, edits: [{ oldText: "a", newText: "b" }] }],
      },
      {
        output: `Updated 1 file (+1/-1): ${prefixCollisionPath}. Warning: warn a.`,
        details: {
          preview: false,
          modifiedFiles: [prefixCollisionPath],
          files: [
            {
              path: prefixCollisionPath,
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: ["warn a"],
            },
          ],
        },
        diagnostics: [{ severity: "warn", code: "edit_warning", message: "warn a" }],
      },
    );
    assert.equal(
      replaceDescription(prefixCollisionCall),
      `Updated 1 file (+1/-1): ${prefixCollisionPath}.`,
    );

    const prefixCollisionWithoutTrailingWarning = makeToolCall(
      "replace_text",
      {
        files: [{ path: prefixCollisionPath, edits: [{ oldText: "a", newText: "b" }] }],
      },
      {
        output: `Updated 1 file (+1/-1): ${prefixCollisionPath}.`,
        details: {
          preview: false,
          modifiedFiles: [prefixCollisionPath],
          files: [
            {
              path: prefixCollisionPath,
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: ["warn a"],
            },
          ],
        },
        diagnostics: [{ severity: "warn", code: "edit_warning", message: "warn a" }],
      },
    );
    assert.equal(
      replaceDescription(prefixCollisionWithoutTrailingWarning),
      `Updated 1 file (+1/-1): ${prefixCollisionPath}.`,
    );

    const multiWarnCall = makeToolCall(
      "replace_text",
      {
        files: [
          { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
          { path: "src/b.ts", edits: [{ oldText: "c", newText: "d" }] },
        ],
      },
      {
        output:
          "Updated 2 files (+2/-2): src/a.ts, src/b.ts. Warning: Shared warning. Second file warning.",
        details: {
          preview: false,
          modifiedFiles: ["src/a.ts", "src/b.ts"],
          files: [
            {
              path: "src/a.ts",
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: ["Shared warning"],
            },
            {
              path: "src/b.ts",
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: ["Shared warning", "Second file warning"],
            },
          ],
        },
        diagnostics: [
          { severity: "warn", code: "edit_warning", message: "Shared warning" },
          { severity: "warn", code: "edit_warning", message: "Second file warning" },
        ],
      },
    );
    assert.equal(replaceDescription(multiWarnCall), "Updated 2 files (+2/-2): src/a.ts, src/b.ts.");

    const nullSubjectSingle = makeToolCall(
      "replace_text",
      { files: [{ path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] }] },
      { subject: null },
    );
    const nullSubjectSingleLabel = replaceDescribe(nullSubjectSingle);
    assert.equal(nullSubjectSingleLabel.verb.key, "cardEdited");
    assert.equal(nullSubjectSingleLabel.object, "app.ts");

    const nullSubjectMulti = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Update File: src/b.ts\n@@\n-c\n+d\n*** End Patch",
      },
      { subject: null },
    );
    const nullSubjectMultiLabel = patchDescribe(nullSubjectMulti);
    assert.equal(nullSubjectMultiLabel.verb.key, "cardPatchedFiles");
    assert.deepEqual(nullSubjectMultiLabel.verb.params, [2]);

    const nullSubjectPreview = makeToolCall(
      "write_files",
      { files: [{ path: "src/new.ts", content: "hi", mode: "create" }], preview: true },
      { subject: null },
    );
    const nullSubjectPreviewLabel = writeDescribe(nullSubjectPreview);
    assert.equal(nullSubjectPreviewLabel.verb.key, "cardPreviewedWrite");
    assert.equal(nullSubjectPreviewLabel.object, "new.ts");
  },
);

nodeTest(
  "cards.module.css places .toggle touch target rules in the joint touch/narrow media query with no width-only duplicate (#093a)",
  async () => {
    const css = await readFile(join(REPO_ROOT, "roam", "cards.module.css"), "utf8");
    assert.equal(/@media\s*\(\s*width\s*<\s*48rem\s*\)\s*\{/u.test(css), false);

    const jointMatch =
      /@media\s*\(\s*width\s*<\s*48rem\s*\),\s*\(\s*pointer:\s*coarse\s*\),\s*\(\s*hover:\s*none\s*\)\s*\{([\s\S]*?)\n\}/u.exec(
        css,
      );
    if (jointMatch === null) {
      throw new Error("Expected joint touch/narrow media block in roam/cards.module.css");
    }
    const jointBody = jointMatch[1] ?? "";
    assert.match(
      jointBody,
      /\.toggle\s*\{[^}]*min-block-size:\s*var\(--semantic-dimension-size-x-large\);[^}]*margin-block-end:\s*0;/u,
    );
    assert.match(jointBody, /\.toggle::after\s*\{[^}]*inset-block:\s*0;/u);
  },
);

nodeTest(
  "roam worker thingHarness refuses to offer tools on grant skew when held.granted lacks 'use' even while ref still grants 'use' (#093b)",
  async (t) => {
    const { server } = await createApplyEditsWorld(t);
    const workdir = await realpath(await mkdtemp(join(tmpdir(), "pi-apply-edits-roam-skew-")));
    t.after(() => rm(workdir, { recursive: true, force: true }));

    const sessionId = ids.session("s-grant-skew");
    const workspace = await server.workspace(sessionId);
    const thing = await server.thingIn(workspace, "Apply Edits", { disabled: [] });

    const worker = await server.worker(sessionId);
    const entry = worker
      .contributions(ThingHarnessParts)
      .flatMap(({ value }) => value)
      .find(
        (item): item is typeof item & { readonly part: NonNullable<typeof item.part> } =>
          item.kind === ApplyEditsToolsKind.name && item.part !== undefined,
      );
    if (entry === undefined) {
      throw new Error("Expected Apply Edits worker harness part");
    }
    const originalPart = entry.part;
    let capturedPartWhenSkewed: HarnessPart | undefined;
    let capturedRefStillHadUse = false;
    let capturedPriorWriteTool: HarnessTool | undefined;

    t.mock.method(
      entry,
      "part",
      (things: Parameters<typeof originalPart>[0], objects: Parameters<typeof originalPart>[1]) => {
        const normalPart = originalPart(things, objects);
        capturedPriorWriteTool = normalPart.tools?.find((tool) => tool.name === "write_files");
        const first = things[0];
        capturedRefStillHadUse = first !== undefined && withTicks(first.ref, "use") !== undefined;
        capturedPartWhenSkewed = originalPart(
          things.map((item) => ({ ...item, granted: new Set<string>() })),
          objects,
        );
        return normalPart;
      },
    );

    await server.giving({ session: sessionId, workspace }, [thing], async () => undefined);

    assert.equal(capturedRefStillHadUse, true);
    assert.deepEqual(capturedPartWhenSkewed, {});
    if (capturedPriorWriteTool === undefined) {
      throw new Error("Expected prior write_files tool captured before grant skew");
    }
    const staleAttempt = await invokeRoamTool(
      capturedPriorWriteTool,
      { files: [{ path: "skewed.txt", content: "blocked", mode: "create" }] },
      new NodeExecutionEnv({ cwd: workdir }),
    );
    assert.equal(staleAttempt.ok, false);
    assert.equal(isChordError(staleAttempt.error), true);
    if (!isChordError(staleAttempt.error)) {
      throw new Error("Expected ChordError after grant skew invalidated active thing");
    }
    assert.equal(staleAttempt.error.code, "forbidden");
    assert.equal(
      staleAttempt.error.message,
      "apply-edits: write_files is no longer available here",
    );
    await assert.rejects(lstat(join(workdir, "skewed.txt")), { code: "ENOENT" });
  },
);

nodeTest(
  "parseUnifiedDiff skips multi-file headers and git extended headers, preserves headerless body ---/+++ lines, and treats in-hunk blank lines as context (#094)",
  () => {
    const multiFileGitDiff = [
      "diff --git a/first.md b/first.md",
      "index 1111111..2222222 100644",
      "--- a/first.md",
      "+++ b/first.md",
      "@@ -1,2 +1,2 @@",
      "--- rule one",
      "+++ rule two",
      " keep",
      "diff --git a/second.md b/second-renamed.md",
      "old mode 100644",
      "new mode 100755",
      "similarity index 95%",
      "rename from second.md",
      "rename to second-renamed.md",
      "index 3333333..4444444",
      "--- a/second.md",
      "+++ b/second-renamed.md",
      "@@ -5 +5 @@",
      "--- inner remove",
      "+++ inner add",
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "index 0000000..5555555",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,1 @@",
      "+created",
      "diff --git a/deleted.txt b/deleted.txt",
      "deleted file mode 100644",
      "index 6666666..0000000",
      "--- a/deleted.txt",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-gone",
      "diff --git a/copied.txt b/copied-dest.txt",
      "dissimilarity index 80%",
      "copy from copied.txt",
      "copy to copied-dest.txt",
      "index 7777777..8888888 100644",
      "--- a/copied.txt",
      "+++ b/copied-dest.txt",
      "@@ -1,1 +1,1 @@",
      "-src",
      "+dst",
    ];
    const parsedMulti = parseUnifiedDiff(multiFileGitDiff);
    assert.deepEqual(
      parsedMulti.lines.map((entry) => ({
        kind: entry.kind,
        sign: entry.sign,
        code: entry.code,
        oldLine: entry.oldLine,
        line: entry.line,
      })),
      [
        { kind: "hunk", sign: "", code: "@@ -1,2 +1,2 @@", oldLine: undefined, line: undefined },
        { kind: "remove", sign: "-", code: "-- rule one", oldLine: 1, line: undefined },
        { kind: "add", sign: "+", code: "++ rule two", oldLine: undefined, line: 1 },
        { kind: "same", sign: " ", code: "keep", oldLine: 2, line: 2 },
        { kind: "hunk", sign: "", code: "@@ -5 +5 @@", oldLine: undefined, line: undefined },
        { kind: "remove", sign: "-", code: "-- inner remove", oldLine: 5, line: undefined },
        { kind: "add", sign: "+", code: "++ inner add", oldLine: undefined, line: 5 },
        { kind: "hunk", sign: "", code: "@@ -0,0 +1,1 @@", oldLine: undefined, line: undefined },
        { kind: "add", sign: "+", code: "created", oldLine: undefined, line: 1 },
        { kind: "hunk", sign: "", code: "@@ -1,1 +0,0 @@", oldLine: undefined, line: undefined },
        { kind: "remove", sign: "-", code: "gone", oldLine: 1, line: undefined },
        { kind: "hunk", sign: "", code: "@@ -1,1 +1,1 @@", oldLine: undefined, line: undefined },
        { kind: "remove", sign: "-", code: "src", oldLine: 1, line: undefined },
        { kind: "add", sign: "+", code: "dst", oldLine: undefined, line: 1 },
      ],
    );

    const multiWithoutGitHeaders = [
      "--- a/one.ts",
      "+++ b/one.ts",
      "@@ -1,1 +1,1 @@",
      "-a",
      "+b",
      "--- a/two.ts",
      "+++ b/two.ts",
      "@@ -1,1 +1,1 @@",
      "-c",
      "+d",
    ];
    const parsedMultiPlain = parseUnifiedDiff(multiWithoutGitHeaders);
    assert.deepEqual(
      parsedMultiPlain.lines.map((entry) => ({ kind: entry.kind, code: entry.code })),
      [
        { kind: "hunk", code: "@@ -1,1 +1,1 @@" },
        { kind: "remove", code: "a" },
        { kind: "add", code: "b" },
        { kind: "hunk", code: "@@ -1,1 +1,1 @@" },
        { kind: "remove", code: "c" },
        { kind: "add", code: "d" },
      ],
    );

    const headerlessBody = [
      "--- a/doc.md",
      "+++ b/doc.md",
      " intro",
      "--- markdown divider",
      "+++ markdown heading",
    ];
    const parsedHeaderless = parseUnifiedDiff(headerlessBody);
    assert.deepEqual(
      parsedHeaderless.lines.map((entry) => ({
        kind: entry.kind,
        sign: entry.sign,
        code: entry.code,
      })),
      [
        { kind: "same", sign: " ", code: "intro" },
        { kind: "remove", sign: "-", code: "-- markdown divider" },
        { kind: "add", sign: "+", code: "++ markdown heading" },
      ],
    );

    const blankContextDiff = [
      "",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -10,4 +10,4 @@",
      " const a = 1;",
      "",
      "-const b = 2;",
      "+const b = 3;",
      " const c = 4;",
      "",
    ];
    const parsedBlank = parseUnifiedDiff(blankContextDiff);
    assert.deepEqual(parsedBlank.lines[0], {
      kind: "same",
      sign: "",
      code: "",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.deepEqual(parsedBlank.lines[3], {
      kind: "same",
      sign: " ",
      code: "",
      line: 11,
      oldLine: 11,
      oldIndex: 1,
      newIndex: 1,
      plain: false,
    });
    assert.equal(parsedBlank.lines[4]?.oldLine, 12);
    assert.equal(parsedBlank.lines[5]?.line, 12);
    assert.equal(parsedBlank.lines[6]?.oldLine, 13);
    assert.equal(parsedBlank.lines[6].line, 13);
    assert.deepEqual(parsedBlank.lines[7], {
      kind: "same",
      sign: "",
      code: "",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.equal(parsedBlank.oldText, "const a = 1;\n\nconst b = 2;\nconst c = 4;");
    assert.equal(parsedBlank.newText, "const a = 1;\n\nconst b = 3;\nconst c = 4;");
  },
);

nodeTest("diff metadata is paired, and a bare CR consumes one context line (L12-HE-01–03)", () => {
  assert.deepEqual(parseUnifiedDiff(["+++ heading", "--- rule"]).contents, [
    "++ heading",
    "-- rule",
  ]);
  assert.deepEqual(parseUnifiedDiff(["--- rule", "+heading"]).contents, ["-- rule", "heading"]);

  const underline = "=".repeat(67);
  assert.deepEqual(
    parseUnifiedDiff([
      underline,
      "Index: x.ts",
      `${underline}\r`,
      "--- x.ts",
      "+++ x.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ]).contents,
    [underline, "@@ -1 +1 @@", "a", "b"],
  );
  const body = ["Index: literal content", underline];
  assert.deepEqual(parseUnifiedDiff(["+start", ...body]).contents, ["start", ...body]);
  assert.deepEqual(parseUnifiedDiff(["@@", ...body]).contents, ["@@", ...body]);
  assert.deepEqual(parseUnifiedDiff(["Index: unpaired", "+start"]).contents, [
    "Index: unpaired",
    "start",
  ]);

  const parsed = parseUnifiedDiff([
    "@@ -10,2 +20,2 @@\r",
    "\r",
    "-before\r",
    "+after\r",
    "--- a/next.ts\r",
    "+++ b/next.ts\r",
  ]);
  assert.deepEqual(
    parsed.lines.map(({ kind, code, oldLine, line }) => [kind, code, oldLine, line]),
    [
      ["hunk", "@@ -10,2 +20,2 @@\r", undefined, undefined],
      ["same", "\r", 10, 20],
      ["remove", "before\r", 11, undefined],
      ["add", "after\r", undefined, 21],
    ],
  );
  assert.equal(parsed.oldText, "\r\nbefore\r");
  assert.equal(parsed.newText, "\r\nafter\r");
});

nodeTest("diff anchors can be unnumbered and slices preserve full results (L12-HE-04–05)", () => {
  const raw = ["@@ -10,4 +20,5 @@ anchor", "-before", "+after"];
  const numbered = parseUnifiedDiff(raw);
  const unnumbered = parseUnifiedDiff(raw, { numbered: false });
  assert.equal(numbered.lines[1]?.oldLine, 10);
  assert.equal(numbered.lines[2]?.line, 20);
  assert.deepEqual(unnumbered.contents, numbered.contents);
  assert.equal(unnumbered.lines[1]?.oldLine, undefined);
  assert.equal(unnumbered.lines[2]?.line, undefined);
  assert.deepEqual(sliceParsedDiff(numbered, -1), parseUnifiedDiff([]));
  assert.deepEqual(sliceParsedDiff(numbered, 0), parseUnifiedDiff([]));
  assert.equal(sliceParsedDiff(numbered, raw.length), numbered);
  assert.equal(sliceParsedDiff(numbered, raw.length + 1), numbered);
});

nodeTest("description paths are replaced once at Unicode boundaries (L12-HE-06–07)", () => {
  const words = createEditingCardWords("write_files");
  const call = makeToolCall(
    "write_files",
    {
      files: ["pkg/a", "a", "b", "b:more"].map((path) => ({ path, content: "" })),
    },
    {
      output:
        "Updated /ws/pkg/a, pkg/a, /ws/b:more, /ws/b, /ws/bé.ts, /ws/b\u0301.ts, and /ws/b.猫.",
      details: {
        files: ["/ws/pkg/a", "pkg/a", "/ws/b", "/ws/b:more"].map((path) => ({
          path,
          status: "applied",
        })),
      },
    },
  );
  assert.equal(
    words.description?.(call),
    "Updated pkg/a, a, b:more, b, /ws/bé.ts, /ws/b\u0301.ts, and /ws/b.猫.",
  );
});

nodeTest("only warnings already surfaced as warnings are hidden (L12-HE-08–09)", () => {
  const warnings = ["First warning", "Second warning"];
  const output = "Updated x.ts. Warning: First warning. Second warning.";
  const call = makeToolCall(
    "replace_text",
    {},
    {
      output,
      details: { files: [{ path: "x.ts", status: "applied", warnings }] },
      diagnostics: [
        { severity: "warn", code: "edit_warning", message: "First warning" },
        { severity: "error", code: "edit_error", message: "Second warning" },
      ],
    },
  );
  const words = createEditingCardWords("replace_text");
  const describe = words.description;
  assert.ok(describe);
  assert.equal(describe(call), output);
  const file = parseBatchDetails(call.details)?.files[0];
  assert.ok(file);
  assert.deepEqual(visibleFileWarnings(file, call.diagnostics), ["Second warning"]);
  assert.equal(
    describe({
      ...call,
      diagnostics: warnings.map((message) => ({ severity: "warn", code: "edit_warning", message })),
    }),
    "Updated x.ts.",
  );
});

nodeTest("path shortening uses the receipt's path style (L12-HE-10)", () => {
  const { file: cardFile } = createEditingCardWords("write_files");
  assert.ok(cardFile);
  for (const [path, fullPath, expected] of [
    ["~backup.txt", "/ws/~backup.txt", "~backup.txt"],
    ["a:b.ts", "/ws/a:b.ts", "a:b.ts"],
    ["~/x.ts", "/ws/~/x.ts", "/ws/~/x.ts"],
    ["/src/x.ts", "/ws/src/x.ts", "/ws/src/x.ts"],
    ["C:a.ts", "C:\\ws\\C:a.ts", "C:\\ws\\C:a.ts"],
    ["~\\x.ts", "C:\\ws\\~\\x.ts", "C:\\ws\\~\\x.ts"],
    ["src/x.ts", "C:\\ws\\src\\x.ts", "src/x.ts"],
  ] as const) {
    const call = makeToolCall(
      "write_files",
      { files: [{ path, content: "" }] },
      {
        details: { files: [{ path: fullPath, status: "applied" }] },
      },
    );
    const parsed = parseBatchDetails(call.details);
    assert.ok(parsed);
    assert.equal(fileDisplayPaths("write_files", call, parsed)[0]?.path, expected);
    assert.equal(cardFile(call), expected);
  }
});

nodeTest(
  "discarded files cannot shift labels or turn a batch into a single target (L12-HE-11)",
  () => {
    const { file: cardFile } = createEditingCardWords("write_files");
    assert.ok(cardFile);
    const args = {
      files: [
        { path: "a.ts", content: "" },
        { path: "src/a.ts", content: "" },
      ],
    };
    const file = { path: "/ws/src/a.ts", status: "applied" };
    const droppedReceipt = makeToolCall("write_files", args, { details: { files: [null, file] } });
    const droppedArgs = makeToolCall(
      "write_files",
      { files: [null, args.files[0] ?? null] },
      { details: { files: [file] } },
    );
    for (const call of [droppedReceipt, droppedArgs]) {
      const parsed = parseBatchDetails(call.details);
      assert.ok(parsed);
      assert.deepEqual(fileDisplayPaths("write_files", call, parsed), [
        { path: file.path, moveTo: undefined },
      ]);
    }
    assert.equal(cardFile(droppedReceipt), undefined);
    assert.equal(cardFile(droppedArgs), file.path);
    assert.equal(
      cardFile(makeToolCall("write_files", { files: [null, ...args.files.slice(0, 1)] })),
      undefined,
    );
  },
);

nodeTest(
  "blank errors fall back to diagnostics, and a canceled applied receipt keeps its error (L12-HE-12–14)",
  () => {
    const call = makeToolCall(
      "write_files",
      {},
      {
        status: "error",
        output: "\n \t",
        details: { error: "\t\r ", files: [{ path: " ", status: "failed" }] },
        diagnostics: [{ severity: "error", code: "failed", message: "Write failed" }],
      },
    );
    const parsed = parseBatchDetails(call.details);
    assert.equal(callErrorText(call, undefined), "Write failed");
    assert.equal(parsed?.error, undefined);
    assert.equal(parsed?.files[0]?.path, " ");
    assert.equal(callErrorText(call, parsed), "Write failed");
    const canceled = makeToolCall(
      "write_files",
      {},
      {
        status: "cancelled",
        details: {
          error: "Stopped after publication",
          modifiedFiles: [],
          files: [{ path: "/ws/a.ts", status: "applied" }],
        },
      },
    );
    assert.equal(
      callErrorText(canceled, parseBatchDetails(canceled.details)),
      "Stopped after publication",
    );
  },
);

nodeTest(
  "replacement previews detect every line ending without normalizing the input again (L12-HE-15)",
  (t) => {
    const oldText = "before\r\n";
    const newText = "after\r";
    const call = makeToolCall("replace_text", {
      files: [{ path: "x.ts", edits: [{ oldText, newText }] }],
    });
    const normalize = t.mock.method(String.prototype, "replaceAll");
    const request = reconstructBatchDetails("replace_text", call);
    normalize.mock.restore();
    assert.equal(normalize.mock.callCount(), 0);
    assert.equal(request?.files[0]?.diff, "@@\n-before\n+after");
    const noEnding = makeToolCall("replace_text", {
      files: [{ path: "x.ts", edits: [{ oldText: "before\n", newText: "after" }] }],
    });
    assert.equal(
      reconstructBatchDetails("replace_text", noEnding)?.files[0]?.diff,
      "@@\n-before\n+after\n\\ No newline at end of file",
    );
  },
);

function renderCardDetail(cards: CompiledCardsModule, call: ToolCall): string {
  const detail = cards.APPLY_EDITS_CARDS.find(({ tool }) => tool === call.name)?.card.detail;
  assert.ok(detail);
  return renderToStaticMarkup(createElement(detail, { call }));
}

nodeTest("diff colors reuse plain tokens and the empty result (L12-HE-16–17)", async (t) => {
  const { mergeDiffColors } = await loadCompiledCardsModule(t);
  const parsed = parseUnifiedDiff([
    "@@ -1 +1 @@",
    "-before",
    "+after",
    "\\ No newline at end of file",
  ]);
  const oldColors = { from: 0, lines: [[{ content: "before" }]] };
  const newColors = { from: 0, lines: [[{ content: "after" }]] };
  const merged = mergeDiffColors(parsed, oldColors, newColors, undefined);
  const recolored = mergeDiffColors(
    parsed,
    oldColors,
    { from: 0, lines: [[{ content: "after" }]] },
    undefined,
  );
  assert.deepEqual(merged.lines[0], [{ content: "@@ -1 +1 @@" }]);
  assert.equal(merged.lines[0], recolored.lines[0]);
  assert.deepEqual(merged.lines[3], [{ content: "\\ No newline at end of file" }]);
  assert.equal(merged.lines[3], recolored.lines[3]);

  const empty = { from: 0, lines: [] };
  const noColors = mergeDiffColors(parsed, empty, empty, undefined);
  assert.deepEqual(noColors, empty);
  assert.equal(mergeDiffColors(parsed, empty, empty, { from: 1, to: 2 }), noColors);
});

nodeTest(
  "diff links subscribe once per file and empty sides skip highlighting (L12-HE-18–19)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const path = "/ws/a.ts";
    const render = (diff: string, preview = false): string => {
      cards.cardTrace.links.length = 0;
      cards.cardTrace.messages.length = 0;
      cards.cardTrace.colors.length = 0;
      return renderCardDetail(
        cards,
        makeToolCall(
          "apply_patch",
          {},
          {
            details: {
              preview,
              files: [{ path, operation: "patch", status: "applied", preview, diff }],
            },
          },
        ),
      );
    };

    const short = render("@@ -0,0 +7,1 @@\n+a");
    assert.match(short, /data-apply-edits-line="7"/u);
    const shortCatalogReads = cards.cardTrace.messages.length;
    assert.deepEqual(cards.cardTrace.links, [path, path]);

    const longer = render("@@ -0,0 +7,3 @@\n+a\n+b\n+c");
    assert.match(longer, /data-apply-edits-line="9"/u);
    assert.deepEqual(cards.cardTrace.links, [path, path]);
    assert.equal(cards.cardTrace.messages.length, shortCatalogReads);
    assert.deepEqual(cards.cardTrace.colors, [
      { text: "", language: undefined },
      { text: "a\nb\nc", language: "typescript" },
    ]);

    const preview = render("@@ -7,1 +0,0 @@\n-", true);
    assert.doesNotMatch(preview, /data-apply-edits-line=/u);
    assert.deepEqual(cards.cardTrace.links, [path]);
    assert.deepEqual(cards.cardTrace.colors, [
      { text: "", language: "typescript" },
      { text: "", language: undefined },
    ]);
  },
);

nodeTest(
  "requested patch anchors don't number lines, while requested creates do (L12-HE-04)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const markup = renderCardDetail(
      cards,
      makeToolCall("apply_patch", {
        input: [
          "*** Begin Patch",
          "*** Update File: existing.ts",
          "@@ -10,4 +20,5 @@",
          "-before",
          "+after",
          "*** Add File: new.ts",
          "+created",
          "*** End Patch",
        ].join("\n"),
      }),
    );
    assert.match(markup, /class="gutter">-<\/span><span class="diffCode">before/u);
    assert.match(markup, /class="gutter">\+<\/span><span class="diffCode">after/u);
    assert.match(markup, /class="gutter">\+1<\/span><span class="diffCode">created/u);
  },
);

nodeTest(
  "header-only receipts have no diff snippet, and deleted or zero lines can't link (L12-HE-20–21)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const rename = {
      path: "/ws/old.ts",
      moveTo: "/ws/new.ts",
      operation: "move",
      status: "applied",
      diff: "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n",
    };
    const removed = {
      path: "/ws/deleted.ts",
      operation: "delete",
      status: "applied",
      diff: "@@ -1,2 +1,1 @@\n-removed\n retained context\n",
    };
    const renamed = renderCardDetail(
      cards,
      makeToolCall("apply_patch", {}, { details: { files: [rename] } }),
    );
    assert.match(renamed, /Moved/u);
    assert.doesNotMatch(renamed, /data-language="diff"|>Changes</u);

    cards.cardTrace.links.length = 0;
    const batch = renderCardDetail(
      cards,
      makeToolCall("apply_patch", {}, { details: { files: [rename, removed] } }),
    );
    assert.equal([...batch.matchAll(/data-language="diff"/gu)].length, 1);
    assert.match(batch, /retained context/u);
    assert.doesNotMatch(batch, /data-apply-edits-line=/u);
    assert.deepEqual(cards.cardTrace.links, [rename.moveTo]);

    const zero = renderCardDetail(
      cards,
      makeToolCall(
        "apply_patch",
        {},
        {
          details: {
            files: [
              {
                path: rename.moveTo,
                operation: "patch",
                status: "applied",
                diff: "@@ -0,0 +0,2 @@\n+zero\n+one",
              },
            ],
          },
        },
      ),
    );
    assert.match(zero, /<span class="gutter">\+0<\/span><span class="diffCode">zero/u);
    assert.doesNotMatch(zero, /data-apply-edits-line="0"/u);
    assert.match(zero, /data-apply-edits-line="1"/u);
  },
);

nodeTest(
  "error-only receipts recover requested files without replacing receipt metadata (L12-HE-22)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const tool = "write_files";
    const { file: cardFile } = createEditingCardWords(tool);
    assert.ok(cardFile);
    const files = [{ path: "new.ts", content: "Requested content" }];
    const details = {
      preview: false,
      modifiedFiles: ["/ws/already.ts"],
      files: [],
      error: "Write could not finish",
    };
    const call = makeToolCall(tool, { files, preview: true }, { status: "error", details });
    const receipt = reconstructBatchDetails(tool, call, parseBatchDetails(details));
    assert.ok(receipt);
    assert.equal(receipt.error, details.error);
    assert.deepEqual(receipt.modifiedFiles, details.modifiedFiles);
    assert.equal(receipt.preview, false);
    const requestedFile = receipt.files[0];
    assert.ok(requestedFile);
    assert.equal(requestedFile.preview, false);
    assert.equal(requestedFile.status, undefined);
    assert.equal(cardFile(call), "new.ts");
    const markup = renderCardDetail(cards, call);
    assert.match(markup, /Write could not finish/u);
    assert.match(markup, /Requested content/u);
    assert.match(markup, /Create requested/u);
    assert.doesNotMatch(markup, /Read-only preview/u);

    const preview = makeToolCall(
      tool,
      { files },
      { status: "error", details: { ...details, preview: true } },
    );
    assert.equal(cardFile(preview), undefined);
    assert.match(renderCardDetail(cards, preview), /Would create/u);
  },
);

nodeTest(
  "code and diff toggles control their own snippets, including mixed line endings (L12-HE-23–24)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const text = Array.from(
      { length: 13 },
      (_, index) => `err-${index + 1}${index === 5 ? "\r\n" : "\r"}`,
    ).join("");
    const diff = [
      "@@ -0,0 +1,13 @@",
      ...Array.from({ length: 13 }, (_, index) => `+added-${index + 1}`),
    ].join("\n");
    const call = makeToolCall(
      "apply_patch",
      {},
      {
        status: "error",
        details: { error: text, files: [{ path: "/ws/a.ts", status: "failed", diff }] },
      },
    );
    const markup = renderCardDetail(cards, call);
    const controlled = [...markup.matchAll(/aria-controls="([^"]+)" aria-expanded="false"/gu)].map(
      (match) => match[1],
    );
    const snippets = [...markup.matchAll(/ id="([^"]+)" data-code-snippet/gu)].map(
      (match) => match[1],
    );
    assert.equal(controlled.length, 2);
    assert.equal(new Set(controlled).size, 2);
    assert.deepEqual(controlled, snippets);
    assert.match(markup, /Show all 13 lines/u);
    assert.match(markup, /Show all 14 lines/u);
    const visible = [...markup.matchAll(/<code\b[^>]*>(.*?)<\/code>/gsu)]
      .map((match) => match[1])
      .join("\n");
    assert.match(visible, /err-12/u);
    assert.doesNotMatch(visible, /err-13|added-12/u);
    assert.ok(markup.includes(`data-elanor-copy-value="${text}"`));
    assert.ok(markup.includes(`data-elanor-copy-value="${diff}"`));
  },
);

nodeTest(
  "transcript status and diagnostic updates leave receipt memo inputs unchanged (L12-HE-25)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const call = makeToolCall(
      "write_files",
      { files: [{ path: "a.ts", content: "new" }] },
      {
        details: { files: [{ path: "/ws/a.ts", status: "applied" }] },
      },
    );
    const render = (current: ToolCall): CompiledCardsModule["cardTrace"]["memo"] => {
      cards.cardTrace.memo.length = 0;
      renderCardDetail(cards, current);
      return cards.cardTrace.memo.slice(0, 2);
    };
    const [receipt, paths] = render(call);
    const [statusReceipt, statusPaths] = render({
      ...call,
      status: "error",
      output: "Warning in a later call update",
      diagnostics: [
        { severity: "warn", code: "edit_warning", message: "Warning in a later call update" },
      ],
    });
    assert.ok(receipt && paths && statusReceipt && statusPaths);
    assert.deepEqual(receipt.dependencies, [call.details, call.args, call.name]);
    assert.deepEqual(statusReceipt.dependencies, receipt.dependencies);
    assert.equal(statusReceipt.dependencies[0], receipt.dependencies[0]);
    assert.equal(statusReceipt.dependencies[1], receipt.dependencies[1]);
    assert.deepEqual(paths.dependencies, [call.args, receipt.result, call.name]);
    assert.deepEqual(statusPaths.dependencies, [call.args, statusReceipt.result, call.name]);
  },
);
