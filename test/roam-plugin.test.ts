import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { HostExports, testPlugin } from "@earendil-works/chord/plugins";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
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
import { BACKGROUND_CONTEXT as context, until, withTicks } from "@earendil-works/pi-roam/v1";
import { ids, toolNames, within } from "@earendil-works/pi-roam/v1/testing";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import {
  ThingHarnessParts,
  defineTool as defineHarnessTool,
  type HarnessTool,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { Value } from "typebox/value";
import { parseBatchDetails } from "../roam/card-receipts.ts";
import { ApplyEditsToolsKind } from "../roam/contract.ts";
import { receiptSchema } from "../src/editing/schemas.ts";
import {
  APPLY_PATCH_CONSTRAINED_SAMPLING,
  JSON_SCHEMA_CONSTRAINED_SAMPLING,
} from "../src/env/tool-runner.ts";
import type { HostFileMutationQueues } from "../src/env/types.ts";
import { REPO_ROOT, roamApi } from "./roam-plugin-stage.ts";
import {
  createApplyEditsWorld,
  createTrackingProxyEnv,
  findTool,
  invokeRoamTool,
  watchAgain,
} from "./roam-plugin-support.ts";

interface ExpectedReceiptOutcome {
  readonly isError: boolean;
  readonly path: string;
  readonly status: "applied" | "unattempted" | "failed";
  readonly operation: string;
  readonly modifiedFiles: readonly string[];
  readonly preview?: boolean;
  readonly moveTo?: string;
}

function assertToolReceipt(
  run:
    | { readonly ok: true; readonly result: ToolExecutionResult }
    | { readonly ok: false; readonly error: unknown },
  expected: ExpectedReceiptOutcome,
  label: string,
): ToolExecutionResult {
  if (!run.ok) {
    throw new Error(`${label} unexpectedly rejected: ${String(run.error)}`);
  }
  const { result } = run;
  assert.equal(result.isError, expected.isError, `${label} isError`);
  assert.equal(
    Value.Check(receiptSchema, result.structuredOutput),
    true,
    `${label} structuredOutput matches receiptSchema`,
  );
  for (const [channel, payload] of [
    ["details", result.details],
    ["structuredOutput", result.structuredOutput],
  ] as const) {
    assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload, `${label} ${channel} is JSON`);
    const parsed = parseBatchDetails(payload);
    assert(parsed !== undefined, `${label} ${channel} parses as batch receipt`);
    assert.equal(parsed.preview, expected.preview === true, `${label} ${channel} preview`);
    assert.deepEqual(
      parsed.modifiedFiles,
      expected.modifiedFiles,
      `${label} ${channel} modifiedFiles`,
    );
    assert.equal(parsed.files.length, 1, `${label} ${channel} file count`);
    const file = parsed.files[0];
    assert(file !== undefined, `${label} ${channel} first file`);
    assert.equal(file.path, expected.path, `${label} ${channel} path`);
    assert.equal(file.status, expected.status, `${label} ${channel} status`);
    assert.equal(file.operation, expected.operation, `${label} ${channel} operation`);
    assert.equal(file.preview, expected.preview === true, `${label} ${channel} file preview`);
    assert.equal(file.moveTo, expected.moveTo, `${label} ${channel} moveTo`);
  }
  return result;
}

nodeTest(
  "roam worker facet offers direct tools, metadata, constrained sampling, prompt visibility, and manage switch",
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

        const renderPromptWith = async (
          toolsToOffer: readonly HarnessTool[],
          modelTools?: readonly ToolRegistration[],
        ): Promise<string | undefined> => {
          const registry = createRegistry();
          const storage = new MemoryStorage();
          const models = createModels();
          const faux = fauxProvider({ models: [{ id: "gpt-5" }] });
          models.setProvider(faux.provider);
          registry.install(
            defineExtension({
              name: "roam-prompt-check",
              tools: toolsToOffer,
              sections: [promptSection],
            }),
          );
          const harness = await Harness.open(storage, { registry, models }, ctx);
          try {
            const conversation = await harness.root(ctx, {
              agent: {
                model: { provider: faux.provider.id, modelId: "gpt-5" },
                ...(modelTools === undefined ? {} : { modelTools }),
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

        const [
          renderedEnabled,
          renderedCodemodeOnly,
          renderedCallableWithoutCodemode,
          renderedWithoutOwnedTools,
        ] = await Promise.all([
          renderPromptWith([applyPatch, replaceText, writeFiles]),
          renderPromptWith([applyPatch, replaceText, writeFiles, codemodeStub], [codemodeStub]),
          renderPromptWith([applyPatch, replaceText, writeFiles], []),
          renderPromptWith([]),
        ]);

        // Rename must not spuriously refresh; switching `manage` must refresh.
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
    for (const rendered of [inspected.renderedEnabled, inspected.renderedCodemodeOnly]) {
      assert.equal(
        rendered !== undefined &&
          rendered.includes("apply_patch") &&
          rendered.includes("replace_text") &&
          rendered.includes("write_files"),
        true,
      );
    }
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
    assert.deepEqual(inspected.subjects, {
      applyPatch: { count: 1, preview: true, paths: ["src/a.ts"] },
      replaceText: { count: 2, paths: ["a.ts", "b.ts"] },
      writeFiles: { count: 1, paths: ["out.txt"] },
    });
    assert.deepEqual(afterManageOff, {
      names: ["apply_patch", "replace_text", "write_files"],
      kindTools: "withheld",
    });
  },
);

nodeTest(
  "the staged Roam worker reserves replace_text on the host queue before reading",
  { timeout: 60_000 },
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
  "roam worker direct tools execute write_files, replace_text, and apply_patch against NodeExecutionEnv and Proxy env with strict JSON receipts",
  async (t) => {
    const { server } = await createApplyEditsWorld(t);
    const workdir = await mkdtemp(join(await realpath(tmpdir()), "pi-apply-edits-roam-exec-"));
    t.after(() => rm(workdir, { recursive: true, force: true }));

    const sessionId = ids.session("s-exec");
    const workspace = await server.workspace(sessionId);
    const thing = await server.thingIn(workspace, "Apply Edits", { disabled: [] });

    const { env: proxyEnv, calls: proxyCalls } = createTrackingProxyEnv(workdir);
    const rawEnv = new NodeExecutionEnv({ cwd: workdir });
    const helloPath = join(workdir, "notes/hello.txt");
    const renamedPath = join(workdir, "notes/renamed.txt");
    const missingPath = join(workdir, "notes/missing.txt");

    await server.giving({ session: sessionId, workspace }, [thing], async (part) => {
      const writeTool = findTool(part, "write_files");
      const replaceTool = findTool(part, "replace_text");
      const patchTool = findTool(part, "apply_patch");

      const writeRun = await invokeRoamTool(
        writeTool,
        {
          files: [{ path: "notes/hello.txt", content: "alpha\nbeta\ngamma\n", mode: "create" }],
        },
        rawEnv,
      );
      assertToolReceipt(
        writeRun,
        {
          isError: false,
          path: helloPath,
          status: "applied",
          operation: "create",
          modifiedFiles: [helloPath],
        },
        "write_files",
      );
      assert.equal(await readFile(helloPath, "utf8"), "alpha\nbeta\ngamma\n");

      const replaceRun = await invokeRoamTool(
        replaceTool,
        {
          files: [{ path: "notes/hello.txt", edits: [{ oldText: "beta", newText: "BETA" }] }],
        },
        proxyEnv,
      );
      assertToolReceipt(
        replaceRun,
        {
          isError: false,
          path: helloPath,
          status: "applied",
          operation: "edit",
          modifiedFiles: [helloPath],
        },
        "replace_text",
      );
      assert.equal(await readFile(helloPath, "utf8"), "alpha\nBETA\ngamma\n");
      const replaceMethods = new Set(proxyCalls.map((entry) => entry.method));
      for (const method of ["openBinaryReader", "writeFile", "flushFile", "flushDir"]) {
        assert.equal(replaceMethods.has(method), true, `replace_text invokes env.${method}`);
      }

      const previewRun = await invokeRoamTool(
        patchTool,
        {
          input:
            "*** Begin Patch\n*** Update File: notes/hello.txt\n@@\n alpha\n-BETA\n+PREVIEW_ONLY\n gamma\n*** End Patch",
          preview: true,
        },
        proxyEnv,
      );
      const previewResult = assertToolReceipt(
        previewRun,
        {
          isError: false,
          path: helloPath,
          status: "unattempted",
          operation: "patch",
          modifiedFiles: [],
          preview: true,
        },
        "apply_patch preview",
      );
      assert.equal(await readFile(helloPath, "utf8"), "alpha\nBETA\ngamma\n");
      assert.equal(
        (previewResult.output ?? []).some(
          (chunk) => chunk.type === "text" && chunk.text.includes("+PREVIEW_ONLY"),
        ),
        true,
      );

      const moveRun = await invokeRoamTool(
        patchTool,
        {
          input:
            "*** Begin Patch\n*** Update File: notes/hello.txt\n*** Move to: notes/renamed.txt\n@@\n alpha\n-BETA\n+DELTA\n gamma\n*** End Patch",
        },
        proxyEnv,
      );
      assertToolReceipt(
        moveRun,
        {
          isError: false,
          path: helloPath,
          status: "applied",
          operation: "move",
          modifiedFiles: [helloPath, renamedPath],
          moveTo: renamedPath,
        },
        "apply_patch move",
      );
      await assert.rejects(lstat(helloPath), { code: "ENOENT" });
      assert.equal(await readFile(renamedPath, "utf8"), "alpha\nDELTA\ngamma\n");

      const deleteRun = await invokeRoamTool(
        patchTool,
        { input: "*** Begin Patch\n*** Delete File: notes/renamed.txt\n*** End Patch" },
        proxyEnv,
      );
      assertToolReceipt(
        deleteRun,
        {
          isError: false,
          path: renamedPath,
          status: "applied",
          operation: "delete",
          modifiedFiles: [renamedPath],
        },
        "apply_patch delete",
      );
      await assert.rejects(lstat(renamedPath), { code: "ENOENT" });

      const failedRun = await invokeRoamTool(
        patchTool,
        {
          input:
            "*** Begin Patch\n*** Update File: notes/missing.txt\n@@\n-nope\n+still-nope\n*** End Patch",
        },
        proxyEnv,
      );
      const failedResult = assertToolReceipt(
        failedRun,
        {
          isError: true,
          path: missingPath,
          status: "failed",
          operation: "patch",
          modifiedFiles: [],
        },
        "apply_patch missing",
      );
      const failedParsed = parseBatchDetails(failedResult.details);
      assert.equal(failedParsed?.error !== undefined && failedParsed.error.length > 0, true);
      assert.equal(
        (failedResult.diagnostics ?? []).some((item) => item.severity === "error"),
        true,
      );
    });
  },
);
