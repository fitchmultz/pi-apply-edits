import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { contentText } from "@earendil-works/pi-ai";
import {
  isToolCallEventType,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import applyEditsExtension from "../extensions/apply-edits.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { createEditingTools, type WriteFilesParameters } from "../src/tools.ts";
import {
  changeDirExtensionPath,
  collectToolUpdates,
  createOfflineSession,
  forbidNetwork,
  patch,
  runtimeWorkspace,
  scriptCalls,
  toolCall,
  toolResultsById,
} from "./runtime-support.ts";

async function runExecutionDirectoryAdmission(
  t: TestContext,
  mode: "normal" | "bare",
): Promise<void> {
  const { root, cleanup } = await runtimeWorkspace(t, "pi-apply-edits-admission-");
  const cwd = join(root, "anchor");
  const a = join(root, "a");
  const b = join(root, "b");
  const network = forbidNetwork(t);
  const processCwd = process.cwd();
  await Promise.all(
    [cwd, a, b].map(async (dir) => {
      await mkdir(dir);
      await writeFile(join(dir, "same.txt"), "before\n");
    }),
  );
  const manager = SessionManager.inMemory(cwd);
  let ownerReply: unknown = { cwd: a };
  const ownerQueries: unknown[] = [];
  const seen = new Map<string, WriteFilesParameters>();
  const entered: { promise: Promise<void>; resolve: () => void } = Promise.withResolvers();
  const release: { promise: Promise<void>; resolve: () => void } = Promise.withResolvers();
  t.after(() => release.resolve());
  let starts = 0;
  const errors: unknown[] = [];
  const { session } = await createOfflineSession({
    cwd,
    agentDir: join(root, "agent"),
    cleanup,
    modelId: "scripted",
    thinkingLevel: "off",
    sessionManager: manager,
    extensionFactories: [
      (pi) => {
        // Load policy before the editor: admission cannot depend on hook ordering.
        pi.on("session_start", () => {
          starts++;
        });
        pi.on("tool_call", async (event) => {
          if (!isToolCallEventType<"write_files", WriteFilesParameters>("write_files", event)) {
            return;
          }
          seen.set(event.toolCallId, structuredClone(event.input));
          if (event.toolCallId === "admitted") {
            entered.resolve();
            await release.promise;
          }
        });
        pi.events.on("pi-change-working-dir:resolve-execution-cwd", (data) => {
          assert(isRecord(data));
          ownerQueries.push({ sessionManager: data["sessionManager"], cwd: data["cwd"] });
          if (data["sessionManager"] === manager) {
            Object.assign(data, { result: ownerReply });
          }
        });
      },
      applyEditsExtension,
    ],
  });
  const prepare = session.getToolDefinition("write_files")?.prepareArguments;
  assert(prepare);
  const args = { files: [{ path: "same.txt", content: "after\n", mode: "replace" }] };
  assert.throws(() => prepare(args), /not initialized/);
  if (mode === "normal") {
    for (const invalid of [null, [], 42]) {
      assert.throws(() => prepare(invalid), /files must be an array/);
    }
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        errors.push(error);
      },
    });
    assert.partialDeepStrictEqual(prepare(args), { files: [{ path: join(a, "same.txt") }] });
    ownerQueries.length = 0;
  }

  scriptCalls(session, [
    [toolCall("admitted", args)],
    [
      toolCall("preview-batch", {
        preview: true,
        files: [
          { path: "same.txt", content: "preview\n", mode: "replace" },
          { path: "./~", content: "literal tilde\n", mode: "create" },
        ],
      }),
    ],
    [
      toolCall("apply-batch", {
        files: [
          { path: "same.txt", content: "B after\n", mode: "replace" },
          { path: "@literal\u00a0file.txt", content: "literal path\n", mode: "create" },
        ],
      }),
    ],
  ]);
  const running = session.prompt("Run the offline admission flow.");
  await entered.promise;
  assert.equal(seen.get("admitted")?.files[0]?.path, join(a, "same.txt"));
  assert.equal(await readFile(join(a, "same.txt"), "utf8"), "before\n");
  ownerReply = { cwd: b };
  release.resolve();
  await running;
  await session.waitForIdle();
  assert.equal(starts, mode === "normal" ? 1 : 0);
  const query = { sessionManager: manager, cwd };
  assert.deepEqual(ownerQueries, [query, query, query]);
  assert.equal(seen.get("preview-batch")?.files.at(0)?.path, join(b, "same.txt"));
  assert.equal(seen.get("preview-batch")?.files.at(1)?.path, `${b}/./~`);
  assert.equal(seen.get("apply-batch")?.files.at(1)?.path, join(b, "@literal\u00a0file.txt"));
  const results = session.messages.filter((message) => message.role === "toolResult");
  assert.equal(results.length, 3);
  for (const result of results) {
    assert.equal(result.isError, false, contentText(result.content));
  }
  assert.equal(await readFile(join(cwd, "same.txt"), "utf8"), "before\n");
  assert.equal(await readFile(join(a, "same.txt"), "utf8"), "after\n");
  assert.equal(await readFile(join(b, "same.txt"), "utf8"), "B after\n");
  assert.equal(await readFile(join(b, "@literal\u00a0file.txt"), "utf8"), "literal path\n");
  await assert.rejects(readFile(join(b, "~")), /ENOENT/);
  // Native preparation operates on a clone, not the model's transcript arguments.
  assert.equal(args.files[0]?.path, "same.txt");
  assert.equal(process.cwd(), processCwd);

  if (mode === "normal") {
    ownerReply = { cwd: b, error: "Selected directory is unavailable" };
    assert.throws(() => prepare(args), /Selected directory is unavailable/);
    for (const invalid of [
      null,
      [],
      {},
      { cwd: "" },
      { cwd: "relative" },
      { cwd: 42 },
      { cwd: `${b}\0` },
      { cwd: b, error: false },
    ]) {
      ownerReply = invalid;
      assert.throws(() => prepare(args), /invalid execution directory/);
    }
    ownerReply = undefined;
    assert.partialDeepStrictEqual(prepare(args), { files: [{ path: join(cwd, "same.txt") }] });
  }
  ownerReply = { cwd: b };
  if (mode === "bare") {
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        errors.push(error);
      },
    });
  }
  await session.reload();
  assert.throws(() => prepare(args), /stale/);
  const prepareReloaded = session.getToolDefinition("write_files")?.prepareArguments;
  assert(prepareReloaded);
  assert.partialDeepStrictEqual(prepareReloaded(args), {
    files: [{ path: join(b, "same.txt") }],
  });
  session.dispose();
  assert.throws(() => prepareReloaded(args), /stale/);
  assert.deepEqual(errors, []);
  assert.equal(network.callCount(), 0);
}

for (const [label, mode] of [
  ["normal sessions", "normal"],
  ["bare SDK prompts", "bare"],
] as const) {
  nodeTest(`execution directory is bound before policy in ${label}`, { timeout: 30_000 }, (t) =>
    runExecutionDirectoryAdmission(t, mode),
  );
}

// Exercise real SourceInfo from both package and direct-file loading, including tool exclusion.
interface ProvenanceCase {
  readonly scenario:
    | "legacy"
    | "legacy-scoped"
    | "excluded"
    | "excluded-collision"
    | "direct"
    | "disabled"
    | "unrelated";
  readonly rejected: boolean;
  readonly hasCwdCommand: boolean;
  readonly hasChangeDirTool: boolean;
}

const PROVENANCE_CASES: readonly ProvenanceCase[] = [
  { scenario: "legacy", rejected: true, hasCwdCommand: true, hasChangeDirTool: true },
  { scenario: "legacy-scoped", rejected: true, hasCwdCommand: true, hasChangeDirTool: true },
  { scenario: "excluded", rejected: true, hasCwdCommand: true, hasChangeDirTool: false },
  { scenario: "excluded-collision", rejected: true, hasCwdCommand: true, hasChangeDirTool: false },
  { scenario: "direct", rejected: true, hasCwdCommand: true, hasChangeDirTool: true },
  { scenario: "disabled", rejected: false, hasCwdCommand: false, hasChangeDirTool: false },
  { scenario: "unrelated", rejected: false, hasCwdCommand: true, hasChangeDirTool: true },
];

for (const entry of PROVENANCE_CASES) {
  nodeTest(`directory-owner provenance: ${entry.scenario}`, { timeout: 30_000 }, async (t) => {
    const { root, cleanup } = await runtimeWorkspace(t, "pi-apply-edits-owner-");
    const network = forbidNetwork(t);
    // The unrelated fixture deliberately shares the directory basename and tool/command names.
    const packageDir = join(root, "pi-change-working-dir");
    await mkdir(packageDir);
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-change-working-dir" }));
    let fixtureName = "pi-change-working-dir";
    if (entry.scenario === "unrelated") {
      fixtureName = "unrelated-fixture";
    } else if (entry.scenario === "legacy-scoped") {
      fixtureName = "@fitchmultz/pi-change-working-dir";
    }
    await writeFile(
      join(packageDir, "package.json"),
      JSON.stringify({
        name: fixtureName,
        type: "module",
        pi: { extensions: ["./index.ts"] },
      }),
    );
    await writeFile(
      join(packageDir, "index.ts"),
      `export default pi => {
        pi.registerTool({ name: "change_dir", label: "fixture", description: "fixture",
          parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) });
        pi.registerCommand("cwd", { description: "fixture", handler: async () => {} });
      };`,
    );
    let packages: (string | { source: string; extensions: string[] })[] = [packageDir];
    if (entry.scenario === "direct") {
      packages = [];
    } else if (entry.scenario === "disabled") {
      packages = [{ source: packageDir, extensions: [] }];
    }
    let api: ExtensionAPI | undefined;
    const { session } = await createOfflineSession({
      cwd: root,
      agentDir: join(root, "agent"),
      cleanup,
      settings: SettingsManager.inMemory({ packages }),
      noExtensions: false,
      additionalExtensionPaths: entry.scenario === "direct" ? [join(packageDir, "index.ts")] : [],
      ...(entry.scenario.startsWith("excluded") ? { excludeTools: ["change_dir"] } : {}),
      extensionFactories: [
        (pi) => {
          api = pi;
          if (entry.scenario === "excluded-collision") {
            pi.registerCommand("cwd", { handler: async () => {} });
          }
        },
        applyEditsExtension,
      ],
    });
    await session.bindExtensions({ mode: "print", onError: (error) => assert.fail(error.error) });
    assert(api);
    const prepare = session.getToolDefinition("write_files")?.prepareArguments;
    assert(prepare);
    const args = { files: [{ path: "fixture.txt", content: "content", mode: "create" }] };
    if (entry.rejected) {
      assert.throws(() => prepare(args), /Update pi-change-working-dir and restart Pi/);
    } else {
      assert.partialDeepStrictEqual(prepare(args), {
        files: [{ path: join(root, "fixture.txt") }],
      });
    }
    assert.equal(
      api.getCommands().some((command) => /^cwd(?::\d+)?$/.test(command.name)),
      entry.hasCwdCommand,
    );
    assert.equal(
      api.getAllTools().some((tool) => tool.name === "change_dir"),
      entry.hasChangeDirTool,
    );
    assert.equal(network.callCount(), 0);
  });
}

nodeTest(
  "active change_dir directory governs summaries, diffs, tilde expansion, and direct execute calls",
  { timeout: 30_000 },
  async (t) => {
    const { root, cleanup } = await runtimeWorkspace(t, "pi-apply-edits-cwd-");
    const workspace = join(root, "workspace");
    const pkgA = join(workspace, "packages", "pkg-a");
    const outside = join(root, "outside");
    const home = join(root, "home");
    const previousHome = process.env["HOME"];
    process.env["HOME"] = home;
    t.after(() => {
      if (previousHome === undefined) {
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = previousHome;
      }
    });
    const network = forbidNetwork(t);
    await Promise.all([
      mkdir(pkgA, { recursive: true }),
      mkdir(outside, { recursive: true }),
      mkdir(home, { recursive: true }),
    ]);
    const { session } = await createOfflineSession({
      cwd: workspace,
      agentDir: join(root, "agent"),
      cleanup,
      modelId: "scripted",
      thinkingLevel: "off",
      additionalExtensionPaths: [changeDirExtensionPath()],
      extensionFactories: [applyEditsExtension],
    });
    const errors: unknown[] = [];
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        errors.push(error);
      },
    });
    const updatesByCall = collectToolUpdates(session);

    scriptCalls(session, [
      [
        toolCall("cd-sub", { path: "packages/pkg-a" }, "change_dir"),
        toolCall("sub-write", {
          files: [{ path: "hello.ts", content: "export const v = 1;\n", mode: "create" }],
        }),
        toolCall(
          "sub-replace",
          {
            files: [{ path: "hello.ts", edits: [{ oldText: "v = 1", newText: "v = 2" }] }],
          },
          "replace_text",
        ),
        toolCall(
          "sub-patch",
          { input: patch("hello.ts", "export const v = 2;", "export const v = 3;") },
          "apply_patch",
        ),
        toolCall(
          "sub-missing",
          { files: [{ path: "missing.ts", edits: [{ oldText: "a", newText: "b" }] }] },
          "replace_text",
        ),
      ],
      [
        toolCall("cd-outside", { path: outside }, "change_dir"),
        toolCall("home-write", {
          files: [{ path: "~/home-probe.ts", content: "export const h = 1;\n", mode: "create" }],
        }),
        toolCall(
          "home-replace",
          {
            files: [{ path: "~/home-probe.ts", edits: [{ oldText: "h = 1", newText: "h = 2" }] }],
          },
          "replace_text",
        ),
        toolCall(
          "home-patch",
          { input: patch("~/home-probe.ts", "export const h = 2;", "export const h = 3;") },
          "apply_patch",
        ),
        toolCall(
          "outside-tilde",
          { files: [{ path: "~/foo.ts", edits: [{ oldText: "a", newText: "b" }] }] },
          "replace_text",
        ),
      ],
    ]);

    await session.prompt("Verify change_dir execution directory handling.");
    await session.waitForIdle();
    assert.deepEqual(errors, []);

    const results = toolResultsById(session);
    const subWrite = results.get("sub-write");
    const subReplace = results.get("sub-replace");
    const subPatch = results.get("sub-patch");
    const subMissing = results.get("sub-missing");
    const outsideTilde = results.get("outside-tilde");
    assert(subWrite && subReplace && subPatch && subMissing && outsideTilde);

    assert.equal(contentText(subWrite.content), "Created 1 file (+1/-0): hello.ts.");
    assert.equal(contentText(subReplace.content), "Updated 1 file (+1/-1): hello.ts.");
    assert.equal(contentText(subPatch.content), "Updated 1 file (+1/-1): hello.ts.");
    for (const id of ["sub-write", "sub-replace", "sub-patch"]) {
      const callUpdates = updatesByCall.get(id) ?? [];
      assert(callUpdates.length > 0, id);
      for (const update of callUpdates) {
        assert(update.includes("hello.ts"), update);
        assert(!update.includes("packages/pkg-a/hello.ts"), update);
      }
    }
    for (const message of [subWrite, subReplace, subPatch]) {
      assert(isRecord(message.details) && Array.isArray(message.details["files"]));
      const firstFile: unknown = message.details["files"][0];
      assert(isRecord(firstFile) && typeof firstFile["diff"] === "string");
      assert.match(firstFile["diff"], /^--- hello\.ts\n\+\+\+ hello\.ts\n/);
    }
    assert.equal(subMissing.isError, true);
    assert.match(contentText(subMissing.content), /Cannot edit missing file missing\.ts\./);
    assert.doesNotMatch(contentText(subMissing.content), /packages\/pkg-a\/missing\.ts/);

    for (const id of ["home-write", "home-replace", "home-patch"]) {
      const entry = results.get(id);
      assert(entry);
      assert.equal(entry.isError, false, contentText(entry.content));
    }
    assert.equal(await readFile(join(home, "home-probe.ts"), "utf8"), "export const h = 3;\n");
    await assert.rejects(readFile(join(outside, "~", "home-probe.ts")), /ENOENT/);
    await assert.rejects(readFile(join(workspace, "~", "home-probe.ts")), /ENOENT/);

    assert.equal(outsideTilde.isError, true);
    assert.equal(
      contentText(outsideTilde.content),
      `files[0]: Cannot edit missing file ${join(home, "foo.ts")}. Use write_files with mode: "create" to create it.`,
    );

    const toolCtx: ExtensionToolContext = session.extensionRunner.createToolContext(
      "direct",
      undefined,
    );
    assert.equal(toolCtx.cwd, workspace);
    const writeDef = session.getToolDefinition("write_files");
    const replaceDef = session.getToolDefinition("replace_text");
    const patchDef = session.getToolDefinition("apply_patch");
    assert(writeDef && replaceDef && patchDef);

    const directWrite = await writeDef.execute(
      "direct-write",
      { files: [{ path: "direct.ts", content: "const d = 1;\n", mode: "create" }] },
      undefined,
      undefined,
      toolCtx,
    );
    assert.equal(directWrite.isError, false);
    assert.equal(contentText(directWrite.content), "Created 1 file (+1/-0): direct.ts.");

    const directReplace = await replaceDef.execute(
      "direct-replace",
      { files: [{ path: "direct.ts", edits: [{ oldText: "d = 1", newText: "d = 2" }] }] },
      undefined,
      undefined,
      toolCtx,
    );
    assert.equal(directReplace.isError, false);
    assert.equal(contentText(directReplace.content), "Updated 1 file (+1/-1): direct.ts.");

    const directPatch = await patchDef.execute(
      "direct-patch",
      { input: patch("direct.ts", "const d = 2;", "const d = 3;") },
      undefined,
      undefined,
      toolCtx,
    );
    assert.equal(directPatch.isError, false);
    assert.equal(contentText(directPatch.content), "Updated 1 file (+1/-1): direct.ts.");
    assert.equal(await readFile(join(outside, "direct.ts"), "utf8"), "const d = 3;\n");
    await assert.rejects(readFile(join(workspace, "direct.ts")), /ENOENT/);

    let standaloneQueries = 0;
    let standaloneCwd = pkgA;
    const [, , standaloneWrite] = createEditingTools(() => {
      standaloneQueries++;
      return standaloneCwd;
    });
    assert(standaloneWrite.prepareArguments);
    const preparedStandalone = standaloneWrite.prepareArguments({
      files: [{ path: "admitted.ts", content: "const a = 1;\n", mode: "create" }],
    });
    standaloneCwd = outside;
    const standaloneResult = await standaloneWrite.execute(
      "standalone-admitted",
      preparedStandalone,
      undefined,
      undefined,
      toolCtx,
    );
    assert.equal(standaloneQueries, 1);
    assert.equal(standaloneResult.isError, false);
    assert.equal(contentText(standaloneResult.content), "Created 1 file (+1/-0): admitted.ts.");
    assert.equal(await readFile(join(pkgA, "admitted.ts"), "utf8"), "const a = 1;\n");

    await rm(outside, { recursive: true, force: true });
    await assert.rejects(
      writeDef.execute(
        "direct-deleted-cwd",
        { files: [{ path: "after-delete.ts", content: "nope\n", mode: "create" }] },
        undefined,
        undefined,
        toolCtx,
      ),
      /Working directory unavailable/,
    );
    await assert.rejects(readFile(join(workspace, "after-delete.ts")), /ENOENT/);
    assert.equal(network.callCount(), 0);
  },
);
