import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { HostExports, testPlugin } from "@earendil-works/chord/plugins";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  SystemEntry,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import * as roamV1 from "@earendil-works/pi-roam/v1";
import {
  BACKGROUND_CONTEXT as context,
  isChordError,
  until,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import * as roamServer from "@earendil-works/pi-roam/v1/server";
import {
  ids,
  TEST_MODEL_PROVIDER,
  testHarness,
  testServer,
  toolNames,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import {
  ThingHarnessParts,
  defineTool as defineHarnessTool,
  type HarnessPart,
  type HarnessTool,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { Value } from "typebox/value";
import { parseBatchDetails } from "../roam/card-receipts.ts";
import {
  APPLY_EDITS_TOOLS,
  ApplyEditsSwitches,
  ApplyEditsToolsKind,
  messages,
} from "../roam/contract.ts";
import { roamCliSkip } from "../scripts/roam-cli.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { receiptSchema } from "../src/editing/schemas.ts";
import {
  APPLY_PATCH_CONSTRAINED_SAMPLING,
  JSON_SCHEMA_CONSTRAINED_SAMPLING,
} from "../src/env/tool-runner.ts";
import type { HostFileMutationQueues } from "../src/env/types.ts";
import {
  compileAndEvaluateAllFacets,
  createApplyEditsWorld,
  createTrackingProxyEnv,
  findTool,
  invokeRoamTool,
  isMessageCatalog,
  readJsonRecord,
  REPO_ROOT,
  roamApi,
  stageLocalCheckout,
  stagePackedTarball,
  watchAgain,
} from "./roam-plugin-support.ts";

nodeTest("roam manifest, package metadata, contract export, and README stay aligned", async () => {
  const [pkgText, manifestText, readmeText] = await Promise.all([
    readFile(join(REPO_ROOT, "package.json"), "utf8"),
    readFile(join(REPO_ROOT, "roam", "plugin.json"), "utf8"),
    readFile(join(REPO_ROOT, "roam", "README.md"), "utf8"),
  ]);
  const pkg = readJsonRecord(pkgText, "package.json");
  const manifest = readJsonRecord(manifestText, "roam/plugin.json");

  assert.equal(manifest["name"], "fitchmultz.apply-edits");
  assert.equal(manifest["title"], "Apply Edits");
  assert.equal(manifest["default"], "on");
  assert.equal(manifest["version"], pkg["version"]);
  assert.equal(manifest["description"], pkg["description"]);

  const chordConfig = isRecord(pkg["chord"]) ? pkg["chord"] : undefined;
  const chordPlugins = Array.isArray(chordConfig?.["plugins"]) ? chordConfig["plugins"] : [];
  assert.equal(chordPlugins.includes("./roam"), true);

  const keywords = Array.isArray(pkg["keywords"]) ? pkg["keywords"] : [];
  assert.equal(keywords.includes("pi-roam-plugin"), true);

  const exportsField = isRecord(pkg["exports"]) ? pkg["exports"] : undefined;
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
  assert.deepEqual(contractViaExport["APPLY_EDITS_TOOLS"], APPLY_EDITS_TOOLS);
  const exportedKind: unknown = contractViaExport["ApplyEditsToolsKind"];
  if (!isRecord(exportedKind) || !isRecord(exportedKind["contract"])) {
    throw new Error("@fitchmultz/pi-apply-edits/roam/contract exported an invalid tools kind");
  }
  assert.equal(exportedKind["name"], ApplyEditsToolsKind.name);
  assert.equal(exportedKind["contract"]["name"], ApplyEditsToolsKind.contract.name);
  const exportedSwitches: unknown = contractViaExport["ApplyEditsSwitches"];
  if (!isRecord(exportedSwitches)) {
    throw new Error("@fitchmultz/pi-apply-edits/roam/contract exported invalid switches");
  }
  assert.equal(exportedSwitches["name"], ApplyEditsSwitches.name);
  const exportedMessages: unknown = contractViaExport["messages"];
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
    const errors = parsed.filter((entry) => isRecord(entry) && entry["level"] === "error");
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

        await mkdir(join(scratch, "node_modules", "@types"), { recursive: true });
        await symlink(
          await realpath(join(REPO_ROOT, "node_modules", "@types", "node")),
          join(scratch, "node_modules", "@types", "node"),
          "junction",
        );
        const strictRootConsumer = join(scratch, "packed-root-strict-consumer.mts");
        await writeFile(
          strictRootConsumer,
          `import {
  applyPatchToFiles,
  formatEditingReceipt,
  replaceTextInFiles,
  writeFiles,
  type EditingExecution,
  type ReplaceTextRequest,
  type WriteFilesRequest,
} from "@fitchmultz/pi-apply-edits";

const replaceRequest: ReplaceTextRequest = {
  files: [{ path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }],
};
const writeRequest: WriteFilesRequest = {
  files: [{ path: "b.txt", content: "hello", mode: "create" }],
};
const execution: EditingExecution | undefined = undefined;
void [
  applyPatchToFiles,
  formatEditingReceipt,
  replaceTextInFiles,
  writeFiles,
  replaceRequest,
  writeRequest,
  execution,
];
`,
        );
        await writeFile(
          join(scratch, "tsconfig.root-strict.json"),
          JSON.stringify({
            compilerOptions: {
              strict: true,
              exactOptionalPropertyTypes: true,
              target: "ES2024",
              module: "NodeNext",
              moduleResolution: "NodeNext",
              noEmit: true,
              skipLibCheck: false,
              types: ["node"],
            },
            files: ["packed-root-strict-consumer.mts"],
          }),
        );
        const strictRootTypecheck = spawnSync(
          process.execPath,
          [
            join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"),
            "-p",
            join(scratch, "tsconfig.root-strict.json"),
          ],
          { encoding: "utf8" },
        );
        assert.equal(strictRootTypecheck.error, undefined);
        assert.equal(
          strictRootTypecheck.status,
          0,
          `stderr:\n${strictRootTypecheck.stderr}\nstdout:\n${strictRootTypecheck.stdout}`,
        );
        assert.equal(strictRootTypecheck.stdout.trim(), "");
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
  { timeout: 20_000 },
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
