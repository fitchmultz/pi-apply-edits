import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import editingExtension from "../extensions/apply-edits.ts";
import { applyPatchToFiles, replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import {
  runWithUnsupportedFilesystemHandler,
  supportsExistingFileReplacement,
} from "../src/file-system.ts";
import { EDITING_TOOL_NAMES } from "../src/tools.ts";

// This process models a filesystem without hard links, such as FAT or exFAT. Filesystems are
// probed once per process, so every probe here observes the refusal.
mock.method(nodeFs.promises, "link", async () => {
  throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
});
syncBuiltinESMExports();

const skip =
  process.platform !== "darwin" && process.platform !== "linux"
    ? "only hard-link publication probes its filesystem"
    : !(await supportsExistingFileReplacement()) && "existing-file replacement is unavailable";

async function fixture(t: TestContext): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-no-links-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, "code.py"), "print('hello')\n");
  return path;
}

const refusal = (path: string) =>
  new RegExp(
    `^files\\[0\\]: Cannot publish .*${path}: the filesystem at .* does not support hard links, which verified publication requires\\. No changes were written\\.`,
  );

nodeTest(
  "a filesystem without hard links refuses edits and moves before staging and keeps creates",
  { skip },
  async (t) => {
    const cwd = await fixture(t);
    const stale = t.mock.fn(() => {
      throw new Error("disposed session");
    });
    const edit = await runWithUnsupportedFilesystemHandler(stale, () =>
      replaceTextInFiles(
        { files: [{ path: "code.py", edits: [{ oldText: "hello", newText: "world" }] }] },
        cwd,
      ),
    );
    assert.match(edit.details.error ?? "", refusal("code\\.py"));
    const move = await applyPatchToFiles(
      "*** Begin Patch\n*** Update File: code.py\n*** Move to: moved.py\n*** End Patch",
      cwd,
    );
    assert.match(move.details.error ?? "", refusal("moved\\.py"));
    assert.equal(stale.mock.callCount(), 1);
    const created = await writeFiles(
      {
        files: [
          { path: "one.py", content: "one\n", mode: "create" },
          { path: "lib/two.py", content: "two\n", mode: "create" },
        ],
      },
      cwd,
    );
    assert.equal(created.details.error, undefined, created.summary);
    assert.deepEqual((await readdir(cwd)).sort(), ["code.py", "lib", "one.py"]);
    assert.equal(await readFile(join(cwd, "code.py"), "utf8"), "print('hello')\n");
  },
);

for (const writer of [
  "builtin",
  "custom",
  "shared-schema",
  "shutdown",
  "owner-first",
  "owner-last",
] as const) {
  const owner = writer === "owner-first" || writer === "owner-last";
  const custom = writer === "custom" || writer === "shared-schema";
  const editor = fileURLToPath(new URL("../extensions/apply-edits.ts", import.meta.url));
  const companion = fileURLToPath(import.meta.resolve("pi-change-working-dir/index.ts"));
  const extensionPaths = owner ? [companion, editor] : [];
  if (writer === "owner-last") {
    extensionPaths.reverse();
  }
  nodeTest(
    `refused publication restores only suppressed registrations: ${writer}`,
    { skip },
    async (t) => {
      const cwd = await fixture(t);

      const settings = SettingsManager.inMemory({});
      const runtime = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsStore: new InMemoryModelsStore(),
        modelsPath: null,
        allowModelNetwork: false,
        refreshOnCreate: false,
      });

      let api: ExtensionAPI | undefined;
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir: join(cwd, "agent"),
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        additionalExtensionPaths: extensionPaths,
        extensionFactories: [
          ...(owner ? [] : [editingExtension]),
          (pi) => {
            api = pi;
          },
        ],
      });
      await loader.reload({ resolveProjectTrust: async () => false });
      assert.deepEqual(loader.getExtensions().errors, []);
      assert.deepEqual(
        loader
          .getExtensions()
          .extensions.filter((extension) => !extension.path.startsWith("<"))
          .map((extension) => extension.resolvedPath),
        extensionPaths,
      );
      const { session } = await createAgentSession({
        cwd,
        agentDir: join(cwd, "agent"),
        resourceLoader: loader,
        modelRuntime: runtime,
        settingsManager: settings,
        sessionManager: SessionManager.inMemory(cwd),
      });
      t.after(async () => {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        session.dispose();
      });
      assert(api);
      const original = session.getToolDefinition("write");
      assert(original);
      assert.equal(
        api.getAllTools().find((tool) => tool.name === "write")?.sourceInfo.source,
        "builtin",
      );
      const initiallyActive = api.getActiveTools();
      await session.bindExtensions({ mode: "print" });
      assert.deepEqual(
        api.getActiveTools(),
        initiallyActive.filter((name) => name !== "edit" && name !== "write"),
      );
      assert.equal(
        api.getAllTools().find((tool) => tool.name === "write")?.sourceInfo.source,
        owner ? "cli" : "builtin",
      );
      assert.equal(
        api
          .getAllTools()
          .find((tool) => tool.name === "write")
          ?.sourceInfo.path.endsWith("/pi-change-working-dir/index.ts"),
        owner,
      );
      if (custom) {
        api.registerTool({
          name: "write",
          label: "Unrelated writer",
          description: "Must not be activated by publication fallback",
          defaultActive: false,
          parameters:
            writer === "shared-schema" ? original.parameters : { type: "object", properties: {} },
          execute: () => assert.fail("The unrelated writer must not execute"),
        });
      }
      api.registerTool({
        name: "unrelated",
        label: "Unrelated tool",
        description: "An unrelated addition must survive fallback",
        parameters: { type: "object", properties: {} },
        execute: () => assert.fail("The unrelated tool must not execute"),
      });
      assert(!api.getActiveTools().includes("write"));
      assert(api.getActiveTools().includes("unrelated"));
      // A manual selection is kept in place, not re-ordered by restoration.
      api.setActiveTools([
        ...api.getActiveTools().filter((name) => name !== "read"),
        ...(custom ? ["edit"] : []),
      ]);
      const beforeRefusal = api.getActiveTools();
      const runner = session.extensionRunner;
      const replace = session.getToolDefinition("replace_text");
      assert(replace);
      const refuse = () =>
        replace.execute(
          "refused",
          { files: [{ path: "code.py", edits: [{ oldText: "hello", newText: "world" }] }] },
          undefined,
          undefined,
          runner.createToolContext("refused", runner.createContext().signal),
        );
      if (writer === "shutdown") {
        await runner.emit({ type: "session_shutdown", reason: "quit" });
      }
      const result = await refuse();
      assert.equal(result.isError, true);
      const details: unknown = result.details;
      assert(typeof details === "object" && details !== null && "error" in details);
      assert.equal(typeof details.error, "string");
      assert.match(String(details.error), refusal("code\\.py"));
      assert.partialDeepStrictEqual(result.details, {
        modifiedFiles: [],
        files: [{ path: join(cwd, "code.py"), status: "failed" }],
      });
      const expectedAfterRefusal =
        writer === "builtin" || owner ? [...beforeRefusal, "edit", "write"] : beforeRefusal;
      assert.deepEqual(api.getActiveTools(), expectedAfterRefusal);
      const nextTurn = await runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "next turn after filesystem fallback" },
        { cwd, selectedTools: api.getActiveTools() },
      );
      assert.deepEqual(api.getActiveTools(), expectedAfterRefusal);
      assert.deepEqual(nextTurn.systemPromptOptions.selectedTools, expectedAfterRefusal);
      api.setActiveTools([...EDITING_TOOL_NAMES, "unrelated"]);
      const manuallySelected = api.getActiveTools();
      assert.equal((await refuse()).isError, true);
      assert.deepEqual(api.getActiveTools(), manuallySelected);
      assert.equal(await readFile(join(cwd, "code.py"), "utf8"), "print('hello')\n");
    },
  );
}

nodeTest(
  "a stale prompt never restores built-in writers that were not active at startup",
  { skip },
  async (t) => {
    const cwd = await fixture(t);
    const settings = SettingsManager.inMemory({});
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    let capturedApi: ExtensionAPI | undefined;
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: join(cwd, "agent"),
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        (pi) => {
          capturedApi = pi;
          editingExtension(pi);
        },
      ],
    });
    await loader.reload({ resolveProjectTrust: async () => false });
    const { session } = await createAgentSession({
      cwd,
      agentDir: join(cwd, "agent"),
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: settings,
      modelRuntime: runtime,
    });
    t.after(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    });
    const api = capturedApi;
    assert(api);
    api.setActiveTools(["read", ...EDITING_TOOL_NAMES]);
    const runner = session.extensionRunner;
    const prompt = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "prompt snapshot includes inactive built-ins" },
      { cwd, selectedTools: ["read", "edit", "write", ...EDITING_TOOL_NAMES] },
    );
    assert.deepEqual(api.getActiveTools(), ["read", ...EDITING_TOOL_NAMES]);
    assert.deepEqual(prompt.systemPromptOptions.selectedTools, [
      "read",
      "edit",
      "write",
      ...EDITING_TOOL_NAMES,
    ]);
    const replace = session.getToolDefinition("replace_text");
    assert(replace);
    const result = await replace.execute(
      "refused",
      { files: [{ path: "code.py", edits: [{ oldText: "hello", newText: "world" }] }] },
      undefined,
      undefined,
      runner.createToolContext("refused", runner.createContext().signal),
    );
    assert.equal(result.isError, true);
    assert.deepEqual(api.getActiveTools(), ["read", ...EDITING_TOOL_NAMES]);
    // After the refusal, manually enabling a built-in writer must stay active on later turns.
    api.setActiveTools(["read", ...EDITING_TOOL_NAMES, "write"]);
    const nextTurn = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "turn after refusal with manually enabled write" },
      { cwd, selectedTools: api.getActiveTools() },
    );
    assert.deepEqual(api.getActiveTools(), ["read", ...EDITING_TOOL_NAMES, "write"]);
    assert.deepEqual(nextTurn.systemPromptOptions.selectedTools, [
      "read",
      ...EDITING_TOOL_NAMES,
      "write",
    ]);
  },
);
