import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import {
  contentText,
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  isToolCallEventType,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionToolContext,
  type AgentSession,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import applyEditsExtension from "../extensions/apply-edits.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { maySupportExistingFileReplacement } from "../src/fs/support.ts";
import { createEditingTools, EDITING_TOOL_NAMES, type WriteFilesParameters } from "../src/tools.ts";

async function offlineRuntime(root: string): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({
    authPath: join(root, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(root, "models.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  runtime.registerProvider("offline-test", {
    api: "openai-completions",
    apiKey: "unused-offline-key",
    baseUrl: "http://127.0.0.1:1",
    models: [
      "scripted",
      "gpt-6.1-terra",
      "gemini-4-neon",
      "google/gemini-4-hydrogen",
      "gemini-4-helium",
      "gemini-helium",
      "google/gemini-helium",
      "gemini-live-4.1",
      "gemini-heliumx",
      "not-gemini-helium",
      "gemini-40",
      "not-gemini-4",
    ].map((id) => ({
      id,
      name: id,
      reasoning: false,
      input: ["text"],
      contextWindow: 200_000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
  });
  return runtime;
}

type InputValue =
  | null
  | boolean
  | number
  | string
  | readonly InputValue[]
  | { readonly [key: string]: InputValue };
type ScriptedCall = Readonly<Omit<ToolCall, "arguments">> & {
  readonly arguments: Readonly<Record<string, InputValue>>;
};

const call = (
  id: string,
  args: Readonly<Record<string, InputValue>>,
  name = "write_files",
): ScriptedCall => ({ type: "toolCall", id, name, arguments: args });
const patch = (path: string, before: string, after: string) =>
  `*** Begin Patch\n*** Update File: ${path}\n@@\n-${before}\n+${after}\n*** End Patch`;

function scriptCalls(session: AgentSession, steps: readonly (readonly ScriptedCall[])[]): void {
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

function registerCustomWriters(pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    for (const name of ["edit", "write"]) {
      pi.registerTool({
        name,
        label: name,
        description: `Custom ${name}`,
        parameters: { type: "object", properties: {} },
        execute: () => assert.fail("Writer should not execute"),
      });
    }
  });
}

function selectReadOnly(pi: ExtensionAPI): void {
  pi.on("before_agent_start", () => pi.setActiveTools(["read"]));
}

function suppressWritersFirst(pi: ExtensionAPI): void {
  pi.on("before_agent_start", () => {
    pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "edit" && name !== "write"));
  });
}

for (const [scenario, factories] of [
  ["editing extension alone suppresses built-in writers", [applyEditsExtension]],
  ["bare read-only, peer first", [selectReadOnly, applyEditsExtension]],
  ["bare read-only, peer last", [applyEditsExtension, selectReadOnly]],
  [
    "stale writer snapshot, then read-only",
    [suppressWritersFirst, applyEditsExtension, selectReadOnly],
  ],
  ["late writers, peer first", [registerCustomWriters, applyEditsExtension]],
  ["late writers, peer last", [applyEditsExtension, registerCustomWriters]],
  [
    "late writers and read-only, policy first",
    [selectReadOnly, applyEditsExtension, registerCustomWriters],
  ],
  [
    "late writers and read-only, policy last",
    [applyEditsExtension, registerCustomWriters, selectReadOnly],
  ],
] as const) {
  nodeTest(`writer selection: ${scenario}`, async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-peer-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const runtime = await offlineRuntime(cwd);
    const model = runtime.getModel("offline-test", "scripted");
    assert(model);
    const settings = SettingsManager.inMemory({ compaction: { enabled: false } });
    const custom = factories.includes(registerCustomWriters);
    const readOnly = factories.includes(selectReadOnly);
    const extensionOnly = factories.length === 1 && factories[0] === applyEditsExtension;
    const agentDir = join(cwd, "agent");
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      extensionFactories: [...factories],
    });
    await loader.reload({ resolveProjectTrust: async () => false });
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime: runtime,
      model,
      settingsManager: settings,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    t.after(() => session.dispose());
    const initial = session.getActiveToolNames();
    assert(
      initial.includes("edit") && initial.includes("write") && initial.includes("apply_patch"),
    );
    if (custom) {
      await session.bindExtensions({ mode: "print" });
    }
    scriptCalls(session, []);
    await session.prompt("Check writer selection.");
    await session.waitForIdle();
    let expected = initial;
    if (readOnly) {
      expected = ["read"];
    } else if (extensionOnly && maySupportExistingFileReplacement()) {
      expected = initial.filter((name) => name !== "edit" && name !== "write");
    }
    assert.deepEqual(new Set(session.getActiveToolNames()), new Set(expected));
    for (const name of custom ? ["edit", "write"] : []) {
      assert.equal(session.getToolDefinition(name)?.description, `Custom ${name}`);
    }
  });
}

nodeTest(
  "Gemini 4 receives replace_text-first guidance across model switches without changing active tools",
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-model-switch-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const runtime = await offlineRuntime(cwd);
    const openai = runtime.getModel("offline-test", "gpt-6.1-terra");
    const gemini = runtime.getModel("offline-test", "gemini-4-neon");
    assert(openai && gemini);
    const settings = SettingsManager.inMemory({ compaction: { enabled: false } });
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: join(cwd, "agent"),
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      extensionFactories: [applyEditsExtension],
    });
    await loader.reload({ resolveProjectTrust: async () => false });
    assert.deepEqual(loader.getExtensions().errors, []);
    const tools = ["grep", ...EDITING_TOOL_NAMES];
    const { session } = await createAgentSession({
      cwd,
      agentDir: join(cwd, "agent"),
      modelRuntime: runtime,
      model: openai,
      settingsManager: settings,
      resourceLoader: loader,
      tools,
      sessionManager: SessionManager.inMemory(cwd),
    });
    t.after(() => session.dispose());

    const prompts: string[] = [];
    session.subscribe((event) => {
      if (event.type === "agent_start") {
        prompts.push(session.systemPrompt);
      }
    });

    const promptFor = async (id: string, selected = tools) => {
      const model = runtime.getModel("offline-test", id);
      assert(model);
      await session.setModel(model);
      session.setActiveToolsByName(selected);
      scriptCalls(session, []);
      await session.prompt("Check prompt guidance.");
      await session.waitForIdle();
      assert.deepEqual(session.getActiveToolNames(), selected);
      const prompt = prompts.pop();
      assert(prompt !== undefined);
      return prompt;
    };
    const stripModelBlock = (prompt: string): string =>
      prompt.replace(/\n?<model>[\s\S]*?<\/model>\n?/u, "\n");
    const openaiPrompt = await promptFor(openai.id);
    const geminiPrompt = await promptFor(gemini.id);
    const openaiRule =
      "- Use apply_patch for focused edits and moves (keep a move and its edits in one section), replace_text for repeats or ranges, write_files for whole files. Preview only when needed. Raw patch text always applies immediately without preview.";
    const geminiRule =
      "- Locate edits with grep context before full reads. When sites are specified, leave related code alone even for consistency. Include distinctive text for repeats. Prefer replace_text for targeted edits, apply_patch for moves/deletes, write_files for whole files. Preview only when needed. Raw patch text always applies immediately without preview.";
    assert(openaiPrompt.split("\n").includes(openaiRule));
    assert(geminiPrompt.split("\n").includes(geminiRule));
    assert.equal(
      stripModelBlock(geminiPrompt),
      stripModelBlock(openaiPrompt).replace(openaiRule, geminiRule),
    );
    for (const id of [
      "google/gemini-4-hydrogen",
      "gemini-4-helium",
      "gemini-helium",
      "google/gemini-helium",
      "gemini-live-4.1",
    ]) {
      assert.equal(stripModelBlock(await promptFor(id)), stripModelBlock(geminiPrompt), id);
    }
    for (const id of ["gemini-40", "not-gemini-4", "gemini-heliumx", "not-gemini-helium"]) {
      assert.equal(stripModelBlock(await promptFor(id)), stripModelBlock(openaiPrompt), id);
    }
    assert.equal(await promptFor(openai.id), openaiPrompt);

    const noReplace = await promptFor(gemini.id, ["grep", "apply_patch", "write_files"]);
    assert(noReplace.includes(openaiRule.replace(" replace_text for repeats or ranges,", "")));
    assert.doesNotMatch(noReplace, /replace_text|Locate edits with grep/);
    const noWrite = await promptFor(gemini.id, ["apply_patch", "replace_text"]);
    assert.match(noWrite, /Prefer replace_text.*apply_patch for moves\/deletes/);
    assert.doesNotMatch(noWrite, /write_files|\bgrep\b/);
    const noPatch = await promptFor(gemini.id, ["replace_text"]);
    assert.match(noPatch, /Prefer replace_text.*Preview only when needed/);
    assert.match(noPatch, /Retry failed or unattempted files only/);
    assert.doesNotMatch(noPatch, /apply_patch|write_files|\bgrep\b/);
    const writeOnly = await promptFor(openai.id, ["write_files"]);
    assert.match(writeOnly, /Use write_files.*Preview only when needed/);
    assert.match(writeOnly, /Retry failed or unattempted files only/);
    assert.doesNotMatch(writeOnly, /apply_patch|replace_text/);
  },
);

// Only the provider response is scripted: loading, validation, policy, execution, and settlement are real Pi.
nodeTest(
  "native codemode scripts read full receipts and output selected fields",
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-codemode-")));
    const cwd = join(root, "project");
    await mkdir(cwd);
    await writeFile(join(cwd, "other.txt"), "other\n");
    const runtime = await offlineRuntime(root);
    const model = runtime.getModel("offline-test", "scripted");
    assert(model);
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const manager = SessionManager.create(cwd, join(root, "sessions"));
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: join(root, "agent"),
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [
        fileURLToPath(new URL("../extensions/apply-edits.ts", import.meta.url)),
      ],
      extensionFactories: [createCodemodeExtension({ models: false })],
    });
    await loader.reload({ resolveProjectTrust: async () => false });
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd,
      agentDir: join(root, "agent"),
      resourceLoader: loader,
      modelRuntime: runtime,
      model,
      tools: ["codemode", ...EDITING_TOOL_NAMES],
      sessionManager: manager,
      settingsManager: settings,
    });
    t.after(async () => {
      session.dispose();
      await rm(root, { recursive: true, force: true });
    });
    await session.bindExtensions({ mode: "print" });
    const code = String.raw`
const content = "line\n".repeat(3000) + "NESTED-TAIL\n";
const preview = await tools.write_files({ files: [{ path: "new.txt", mode: "create", content }], preview: true });
const created = await tools.write_files({ files: [{ path: "new.txt", mode: "create", content }] });
const edited = await tools.replace_text({ files: [{ path: "new.txt", edits: [{ oldText: "NESTED-TAIL", newText: "EDITED" }] }] });
const failed = await tools.replace_text({ files: [
  { path: "new.txt", edits: [{ oldText: "EDITED", newText: "PARTIAL" }] },
  { path: "other.txt", edits: [{ oldText: "absent", newText: "unused" }] },
] });
const input = "*** Begin Patch\n*** Add File: nested.txt\n+first\n*** End Patch";
const planned = await tools.apply_patch({ patch: input, preview: true });
const added = await tools.apply_patch(input);
const updated = await tools.apply_patch({ patch: "*** Begin Patch\n*** Update File: nested.txt\n@@\n+second\n*** End Patch" });
const declaration = await describeTool("write_files");
const select = ({ previewDiff, error, files, ...receipt }) => ({
  ...receipt,
  ...(error === undefined ? {} : { error: error.split("\n")[0], errorMentionsFailedFile: error.includes("files[1]: Could not find edits[0].oldText in other.txt.") }),
  ...(previewDiff === undefined ? {} : { previewShowsTail: previewDiff.includes("NESTED-TAIL") }),
  files: files.map(({ diff, ...file }) => ({
    ...file,
    addedBodyLines: diff.split("\n").filter((line) => line === "+line").length,
    changed: diff.split("\n").filter((line) => /^[-+][A-Z]/.test(line)),
  })),
});
return [...[preview, created, edited, failed].map(select), {
  planned: planned.preview,
  added: added.modifiedFiles,
  updated: updated.modifiedFiles,
  hasDiff: declaration.includes("diff: string"),
  hasMatches: declaration.includes("matches: Array<"),
  hasError: declaration.includes("error?: string"),
}];
`;
    scriptCalls(session, [[call("nested-receipts", { code }, "codemode")]]);
    await session.prompt("Run the local codemode receipt flow.");
    await session.waitForIdle();
    const results = session.messages.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 1);
    const script = results.at(0);
    assert(script);
    assert.equal(script.isError, false, contentText(script.content));
    const output = script.content.at(-1);
    assert(output?.type === "text");
    assert.match(session.systemPrompt, /Nested edits: check receipt\.error/);
    assert.match(
      session.systemPrompt,
      /on error include error, modifiedFiles and each file's path and status/,
    );
    assert.equal((session.systemPrompt.match(/Nested edits:/g) ?? []).length, 1);
    // Count the full generated body inside the sandbox without emitting it to the model.
    const file = join(cwd, "new.txt");
    const createReceipt = { path: file, operation: "create", editsRequested: 1, matches: [] };
    const exact = { index: 0, strategy: "exact", replacements: 1, lines: [3_001] };
    const common = { diffTruncated: false, warnings: [] };
    assert.deepStrictEqual(JSON.parse(output.text), [
      {
        summary: "Would create 1 file (+3001/-0): new.txt. No files written.",
        modifiedFiles: [],
        preview: true,
        previewDiffTruncated: true,
        previewShowsTail: false,
        files: [
          {
            ...createReceipt,
            ...common,
            status: "unattempted",
            preview: true,
            editsApplied: 0,
            bytesBefore: 0,
            bytesAfter: 15_012,
            addedLines: 3_001,
            deletedLines: 0,
            addedBodyLines: 3_000,
            changed: ["+NESTED-TAIL"],
          },
        ],
      },
      {
        summary: "Created 1 file (+3001/-0): new.txt.",
        modifiedFiles: [file],
        files: [
          {
            ...createReceipt,
            ...common,
            status: "applied",
            editsApplied: 1,
            bytesBefore: 0,
            bytesAfter: 15_012,
            addedLines: 3_001,
            deletedLines: 0,
            addedBodyLines: 3_000,
            changed: ["+NESTED-TAIL"],
          },
        ],
      },
      {
        summary: "Updated 1 file (+1/-1): new.txt.",
        modifiedFiles: [file],
        files: [
          {
            ...common,
            path: file,
            operation: "edit",
            status: "applied",
            editsRequested: 1,
            editsApplied: 1,
            matches: [exact],
            bytesBefore: 15_012,
            bytesAfter: 15_007,
            addedLines: 1,
            deletedLines: 1,
            addedBodyLines: 0,
            changed: ["-NESTED-TAIL", "+EDITED"],
          },
        ],
      },
      {
        summary:
          "Editing partially failed (1 verified committed path). files[1] failed. Inspect error before retrying.",
        error:
          "Applied 1/2 files (new.txt); 1 file failed and was not modified. Retry only the failed file:",
        errorMentionsFailedFile: true,
        modifiedFiles: [file],
        files: [
          {
            ...common,
            path: file,
            operation: "edit",
            status: "applied",
            editsRequested: 1,
            editsApplied: 1,
            matches: [exact],
            bytesBefore: 15_007,
            bytesAfter: 15_008,
            addedLines: 1,
            deletedLines: 1,
            addedBodyLines: 0,
            changed: ["-EDITED", "+PARTIAL"],
          },
          {
            ...common,
            path: join(cwd, "other.txt"),
            operation: "edit",
            status: "failed",
            editsRequested: 1,
            editsApplied: 0,
            matches: [],
            bytesBefore: 6,
            addedLines: 0,
            deletedLines: 0,
            addedBodyLines: 0,
            changed: [],
          },
        ],
      },
      {
        planned: true,
        added: [join(cwd, "nested.txt")],
        updated: [join(cwd, "nested.txt")],
        hasDiff: true,
        hasMatches: true,
        hasError: true,
      },
    ]);
    assert.equal(await readFile(join(cwd, "nested.txt"), "utf8"), "first\nsecond\n");
    assert.equal(await readFile(file, "utf8"), "line\n".repeat(3_000) + "PARTIAL\n");
    assert.equal(await readFile(join(cwd, "other.txt"), "utf8"), "other\n");
    const journalPath = manager.getSessionFile();
    assert(journalPath !== undefined);
    const restored = SessionManager.open(journalPath).buildSessionContext().messages;
    assert.deepEqual(
      restored
        .filter((message) => message.role === "toolResult")
        .map((message) => contentText(message.content)),
      [contentText(script.content)],
    );
  },
);

nodeTest(
  "macOS edit calls in one Pi agent run preserve source and inherited ACLs",
  { skip: process.platform !== "darwin", timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-runtime-acl-")));
    execFileSync("/bin/chmod", ["+a", "user:_www allow read,file_inherit", root]);
    const runtime = await offlineRuntime(root);
    const model = runtime.getModel("offline-test", "scripted");
    assert(model);
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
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
      extensionFactories: [applyEditsExtension],
    });
    await loader.reload({ resolveProjectTrust: async () => false });
    const { session } = await createAgentSession({
      cwd: root,
      agentDir: join(root, "agent"),
      resourceLoader: loader,
      modelRuntime: runtime,
      model,
      tools: ["replace_text", "write_files"],
      sessionManager: SessionManager.inMemory(root),
      settingsManager: settings,
    });
    t.after(async () => {
      session.dispose();
      await rm(root, { recursive: true, force: true });
    });
    await session.bindExtensions({ mode: "print" });
    await writeFile(join(root, "edited.txt"), "before\n");
    const edits = [{ oldText: "before", newText: "after" }];
    scriptCalls(session, [
      [call("edit", { files: [{ path: "edited.txt", edits }] }, "replace_text")],
      [call("create", { files: [{ path: "created.txt", content: "created\n", mode: "create" }] })],
    ]);
    await session.prompt("Edit one file, then create another.");
    await session.waitForIdle();
    const results = session.messages.filter((message) => message.role === "toolResult");
    assert.deepEqual(
      results.map((result) => result.isError),
      [false, false],
    );
    assert.equal(await readFile(join(root, "edited.txt"), "utf8"), "after\n");
    assert.equal(await readFile(join(root, "created.txt"), "utf8"), "created\n");
    for (const path of ["edited.txt", "created.txt"]) {
      const listing = execFileSync("/bin/ls", ["-lde", join(root, path)], { encoding: "utf8" });
      assert.match(listing, /user:_www inherited allow read/u);
    }
  },
);

nodeTest(
  "native loader executes focused tools with policy, errors, previews, and ordered publication",
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-edit-runtime-"));
    const cwd = join(root, "a");
    const other = join(root, "b");
    const agentDir = join(root, "agent");
    const sessions: AgentSession[] = [];
    t.after(async () => {
      for (const owned of sessions) {
        owned.dispose();
      }
      await rm(root, { recursive: true, force: true });
    });
    const network = t.mock.method(globalThis, "fetch", async () => {
      throw new Error("No network allowed");
    });
    await Promise.all(
      [cwd, other].map(async (dir) => {
        await mkdir(dir);
        await writeFile(join(dir, "same.txt"), "before\n");
      }),
    );
    await Promise.all(
      ["ordered-a", "ordered-b"].map((name) => writeFile(join(cwd, name), "initial\n")),
    );
    const runtime = await offlineRuntime(root);
    const model = runtime.getModel("offline-test", "scripted");
    assert(model);
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const manager = SessionManager.inMemory(cwd);
    const seen = new Map<string, unknown>();
    const nestedResults: Awaited<ReturnType<ExtensionToolContext["executeTool"]>>[] = [];
    let virtualCwd = cwd;
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [
        fileURLToPath(new URL("../extensions/apply-edits.ts", import.meta.url)),
      ],
      extensionFactories: [
        (pi) => {
          pi.registerTool({
            name: "compose",
            label: "compose",
            description: "Offline nested receipt fixture",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            async execute(_id, _args, _signal, _update, ctx) {
              for (const input of [
                { input: patch("same.txt", "missing", "bad") },
                { input: patch("same.txt", "before", "nested"), preview: true },
              ]) {
                const result = await ctx.executeTool("apply_patch", input);
                nestedResults.push(result);
              }
              nestedResults.push(
                await ctx.executeTool("write_files", {
                  files: [{ path: "nested-denied", content: "bad", mode: "create" }],
                }),
              );
              return {
                content: [{ type: "text", text: "Nested calls checked." }],
                details: undefined,
              };
            },
          });
          pi.events.on("pi-change-working-dir:resolve-execution-cwd", (data) => {
            assert(isRecord(data));
            const request = data;
            if (request.sessionManager === manager) {
              Object.assign(request, { result: { cwd: virtualCwd } });
            }
          });
          pi.on("tool_call", (event) => {
            seen.set(event.toolCallId, structuredClone(event.input));
            if (event.toolCallId === "apply-patch") {
              virtualCwd = other;
            }
            if (event.toolCallId === "denied" || event.toolCallId === "compose/3") {
              return { block: true, reason: "fixture policy denied" };
            }
            return;
          });
        },
      ],
    });
    await loader.reload({ resolveProjectTrust: async () => false });
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader: loader,
      modelRuntime: runtime,
      model,
      thinkingLevel: "off",
      sessionManager: manager,
      settingsManager: settings,
    });
    sessions.push(session);
    const errors: unknown[] = [];
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        errors.push(error);
      },
    });
    const updates: string[] = [];
    session.subscribe((event) => {
      if (event.type === "tool_execution_update") {
        const result: unknown = event.partialResult;
        if (!isRecord(result) || !Array.isArray(result.content)) {
          throw new Error("Tool update fixture requires a result with content");
        }
        updates.push(
          result.content
            .map((item: unknown) => {
              if (!isRecord(item) || typeof item.text !== "string") {
                throw new Error("Tool update fixture requires text content");
              }
              return item.text;
            })
            .join(""),
        );
      }
    });
    const createBody = "\uFEFFcreated\r\nmixed\n";
    scriptCalls(session, [
      [call("compose", {}, "compose")],
      [
        call(
          "preview-patch",
          { input: patch("same.txt", "before", "preview"), preview: true },
          "apply_patch",
        ),
      ],
      [call("bad-anchor", { input: patch("same.txt", "missing", "bad") }, "apply_patch")],
      [call("denied", { files: [{ path: "denied", content: "bad", mode: "create" }] })],
      [call("apply-patch", { input: patch("same.txt", "before", "changed") }, "apply_patch")],
      [
        call("preview-write", {
          files: [{ path: "same.txt", content: "preview\n", mode: "replace" }],
          preview: true,
        }),
      ],
      [
        call("create", {
          files: [
            { path: "created", content: createBody, mode: "create", preserveFormatting: null },
          ],
          preview: null,
        }),
      ],
      [
        call(
          "replace",
          {
            files: [
              {
                path: "same.txt",
                edits: [
                  { oldText: "before", newText: "B", all: null, endText: null, insert: null },
                ],
              },
            ],
          },
          "replace_text",
        ),
      ],
      [
        call(
          "batch",
          {
            input: `*** Begin Patch\n*** Update File: ${join(cwd, "same.txt")}\n@@\n-changed\n+done\n*** Add File: batch\n+batch\n*** End Patch`,
          },
          "apply_patch",
        ),
      ],
      [
        call("ordered-batch", {
          files: ["ordered-a", "ordered-b"].map((name) => ({
            path: join(cwd, name),
            content: "first\n",
            mode: "replace",
          })),
        }),
        call("ordered-single", {
          files: [{ path: join(cwd, "ordered-b"), content: "second\n", mode: "replace" }],
        }),
      ],
      [call("invalid-alias", { path: "oops", content: "bad" })],
      [
        call("unknown-field", {
          files: [{ path: "oops", content: "bad", mode: "create", typo: true }],
        }),
      ],
      [
        call("invalid-preview", {
          files: [{ path: "same.txt", content: "bad", mode: "replace" }],
          preview: "yes",
        }),
      ],
      [
        call(
          "invalid-patch-preview",
          { input: patch("same.txt", "done", "bad"), preview: "yes" },
          "apply_patch",
        ),
        call(
          "unknown-patch-field",
          { patch: patch("same.txt", "B", "bad"), typo: true },
          "apply_patch",
        ),
      ],
    ]);
    await session.prompt("Run the local scripted tool flow.");
    await session.waitForIdle();
    assert.deepEqual(errors, []);
    const results = new Map(
      session.messages
        .filter((message) => message.role === "toolResult")
        .map((message) => [message.toolCallId, message]),
    );
    for (const id of [
      "bad-anchor",
      "denied",
      "invalid-alias",
      "unknown-field",
      "invalid-preview",
      "invalid-patch-preview",
      "unknown-patch-field",
    ]) {
      assert.equal(results.get(id)?.isError, true, id);
    }
    for (const id of [
      "preview-patch",
      "apply-patch",
      "preview-write",
      "create",
      "replace",
      "batch",
      "ordered-batch",
      "ordered-single",
    ]) {
      assert.equal(
        results.get(id)?.isError,
        false,
        `${id}: ${contentText(results.get(id)?.content ?? [])}`,
      );
    }
    assert.partialDeepStrictEqual(results.get("bad-anchor")?.details, {
      modifiedFiles: [],
      files: [{ status: "failed" }],
    });
    assert.partialDeepStrictEqual(results.get("preview-patch")?.details, {
      preview: true,
      modifiedFiles: [],
    });
    assert.equal(nestedResults.length, 3);
    const failedNested = nestedResults.at(0);
    const previewNested = nestedResults.at(1);
    const deniedNested = nestedResults.at(2);
    assert(failedNested);
    assert(previewNested);
    assert(deniedNested);
    assert.equal(failedNested.isError, true);
    assert.partialDeepStrictEqual(failedNested.result.structuredContent, {
      modifiedFiles: [],
      files: [{ status: "failed" }],
    });
    assert.equal(previewNested.isError, false);
    assert.partialDeepStrictEqual(previewNested.result.structuredContent, {
      preview: true,
      modifiedFiles: [],
    });
    assert.equal(deniedNested.isError, true);
    assert.match(contentText(deniedNested.result.content), /fixture policy denied/);
    await assert.rejects(readFile(join(cwd, "nested-denied")), /ENOENT/);
    assert.deepEqual(seen.get("apply-patch"), {
      input: patch(join(cwd, "same.txt"), "before", "changed"),
    });
    assert.partialDeepStrictEqual(seen.get("create"), {
      files: [{ path: join(other, "created"), content: createBody }],
    });
    for (const id of [
      "invalid-alias",
      "unknown-field",
      "invalid-preview",
      "invalid-patch-preview",
      "unknown-patch-field",
    ]) {
      assert.equal(seen.has(id), false, id);
    }
    assert.equal(await readFile(join(cwd, "same.txt"), "utf8"), "done\n");
    assert.equal(await readFile(join(other, "same.txt"), "utf8"), "B\n");
    assert.equal(await readFile(join(other, "created"), "utf8"), createBody);
    assert.equal(await readFile(join(other, "batch"), "utf8"), "batch\n");
    assert.equal(await readFile(join(cwd, "ordered-a"), "utf8"), "first\n");
    assert.equal(await readFile(join(cwd, "ordered-b"), "utf8"), "second\n");
    await assert.rejects(readFile(join(cwd, "denied")), /ENOENT/);
    assert(updates.some((text) => text.includes("Completed 2/2")));
    assert.equal(session.getToolDefinition("apply_edits"), undefined);
    assert.equal(network.mock.callCount(), 0);
  },
);

for (const bind of [true, false]) {
  nodeTest(
    `execution directory is bound before policy in ${bind ? "normal sessions" : "bare SDK prompts"}`,
    { timeout: 30_000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "pi-apply-edits-admission-"));
      const cwd = join(root, "anchor");
      const a = join(root, "a");
      const b = join(root, "b");
      const agentDir = join(root, "agent");
      const sessions: AgentSession[] = [];
      t.after(async () => {
        for (const owned of sessions) {
          owned.dispose();
        }
        await rm(root, { recursive: true, force: true });
      });
      const network = t.mock.method(globalThis, "fetch", async () => {
        throw new Error("No network allowed");
      });
      const processCwd = process.cwd();
      await Promise.all(
        [cwd, a, b].map(async (dir) => {
          await mkdir(dir);
          await writeFile(join(dir, "same.txt"), "before\n");
        }),
      );
      const runtime = await offlineRuntime(root);
      const model = runtime.getModel("offline-test", "scripted");
      assert(model);
      const settings = SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      });
      const manager = SessionManager.inMemory(cwd);
      let ownerReply: unknown = { cwd: a };
      const ownerQueries: unknown[] = [];
      const seen = new Map<string, WriteFilesParameters>();
      const entered: { promise: Promise<void>; resolve: () => void } = Promise.withResolvers();
      const release: { promise: Promise<void>; resolve: () => void } = Promise.withResolvers();
      t.after(() => release.resolve());
      let starts = 0;
      const errors: unknown[] = [];
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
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
              const request = data;
              ownerQueries.push({ sessionManager: request.sessionManager, cwd: request.cwd });
              if (request.sessionManager === manager) {
                Object.assign(request, { result: ownerReply });
              }
            });
          },
          applyEditsExtension,
        ],
      });
      await loader.reload({ resolveProjectTrust: async () => false });
      assert.deepEqual(loader.getExtensions().errors, []);
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        resourceLoader: loader,
        modelRuntime: runtime,
        model,
        thinkingLevel: "off",
        sessionManager: manager,
        settingsManager: settings,
      });
      sessions.push(session);
      const tool = session.getToolDefinition("write_files");
      const prepare = tool?.prepareArguments;
      assert(prepare);
      const args = { files: [{ path: "same.txt", content: "after\n", mode: "replace" }] };
      assert.throws(() => prepare(args), /not initialized/);
      for (const invalid of [null, [], 42]) {
        assert.throws(() => prepare(invalid), /files must be an array/);
      }
      if (bind) {
        await session.bindExtensions({
          mode: "print",
          onError: (error) => {
            errors.push(error);
          },
        });
        // Exhaustive session-binding variants resolve the owner's directory or retain the uninitialized guard.
        // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
        assert.partialDeepStrictEqual(prepare(args), { files: [{ path: join(a, "same.txt") }] });
        ownerQueries.length = 0;
      } else {
        // Exhaustive session-binding variants must stay uninitialized before the first bare SDK prompt.
        // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
        assert.throws(() => prepare(args), /not initialized/);
      }
      scriptCalls(session, [
        [call("admitted", args)],
        [
          call("preview-batch", {
            preview: true,
            files: [
              { path: "same.txt", content: "preview\n", mode: "replace" },
              { path: "./~", content: "literal tilde\n", mode: "create" },
            ],
          }),
        ],
        [
          call("apply-batch", {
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
      assert.equal(starts, bind ? 1 : 0);
      const query = { sessionManager: manager, cwd };
      assert.deepEqual(ownerQueries, [query, query, query]);
      const previewInput = seen.get("preview-batch");
      const appliedInput = seen.get("apply-batch");
      assert(previewInput);
      assert(appliedInput);
      assert.equal(previewInput.files.at(0)?.path, join(b, "same.txt"));
      assert.equal(previewInput.files.at(1)?.path, `${b}/./~`);
      assert.equal(appliedInput.files.at(1)?.path, join(b, "@literal\u00a0file.txt"));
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
      ownerReply = { cwd: b };
      if (!bind) {
        await session.bindExtensions({
          mode: "print",
          onError: (error) => {
            errors.push(error);
          },
        });
      }
      await session.reload();
      assert.throws(() => prepare(args), /stale/);
      const reloaded = session.getToolDefinition("write_files");
      const prepareReloaded = reloaded?.prepareArguments;
      assert(prepareReloaded);
      assert.partialDeepStrictEqual(prepareReloaded(args), {
        files: [{ path: join(b, "same.txt") }],
      });
      session.dispose();
      assert.throws(() => prepareReloaded(args), /stale/);

      assert.deepEqual(errors, []);
      assert.equal(network.mock.callCount(), 0);
    },
  );
}

// Exercise real SourceInfo from both package and direct-file loading, including tool exclusion.
for (const scenario of [
  "legacy",
  "legacy-scoped",
  "excluded",
  "excluded-collision",
  "direct",
  "disabled",
  "unrelated",
] as const) {
  nodeTest(`directory-owner provenance: ${scenario}`, { timeout: 30_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-apply-edits-owner-"));
    const sessions: AgentSession[] = [];
    t.after(async () => {
      for (const owned of sessions) {
        owned.dispose();
      }
      await rm(root, { recursive: true, force: true });
    });
    const network = t.mock.method(globalThis, "fetch", async () => {
      throw new Error("No network allowed");
    });
    const agentDir = join(root, "agent");
    // The unrelated fixture deliberately has the same directory basename and tool/command names.
    const packageDir = join(root, "pi-change-working-dir");
    await mkdir(packageDir);
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-change-working-dir" }));
    let fixtureName = "pi-change-working-dir";
    if (scenario === "unrelated") {
      fixtureName = "unrelated-fixture";
    } else if (scenario === "legacy-scoped") {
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
      pi.registerCommand("cwd", { description: "fixture", handler: async () => {
        // This provenance fixture claims the command name without executing any operation.
      } });
    };`,
    );
    let packages: (string | { source: string; extensions: string[] })[] = [packageDir];
    if (scenario === "direct") {
      packages = [];
    } else if (scenario === "disabled") {
      packages = [{ source: packageDir, extensions: [] }];
    }
    const settings = SettingsManager.inMemory({ packages });
    let api: ExtensionAPI | undefined;
    const loader = new DefaultResourceLoader({
      cwd: root,
      agentDir,
      settingsManager: settings,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: scenario === "direct" ? [join(packageDir, "index.ts")] : [],
      extensionFactories: [
        (pi) => {
          api = pi;
          if (scenario === "excluded-collision") {
            pi.registerCommand("cwd", {
              handler: async () => {
                // The fixture command only claims the name; it has no execution side effects.
              },
            });
          }
        },
        applyEditsExtension,
      ],
    });
    await loader.reload({ resolveProjectTrust: async () => false });
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd: root,
      agentDir,
      resourceLoader: loader,
      modelRuntime: await offlineRuntime(root),
      settingsManager: settings,
      sessionManager: SessionManager.inMemory(root),
      ...(scenario.startsWith("excluded") ? { excludeTools: ["change_dir"] } : {}),
    });
    sessions.push(session);
    await session.bindExtensions({ mode: "print", onError: (error) => assert.fail(error.error) });
    assert(api);
    const prepare = session.getToolDefinition("write_files")?.prepareArguments;
    assert(prepare);
    const args = { files: [{ path: "fixture.txt", content: "content", mode: "create" }] };
    if (scenario === "disabled" || scenario === "unrelated") {
      // Exhaustive provenance variants either prepare against the local root or reject a legacy directory owner.
      // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
      assert.partialDeepStrictEqual(prepare(args), {
        files: [{ path: join(root, "fixture.txt") }],
      });
      // Exhaustive provenance variants distinguish a disabled package from an unrelated command owner.
      // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
      assert.equal(
        api.getCommands().some((command) => command.name === "cwd"),
        scenario === "unrelated",
      );
    } else {
      // Exhaustive provenance variants reject every loaded legacy directory owner.
      // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
      assert.throws(() => prepare(args), /Update pi-change-working-dir and restart Pi/);
      // Exhaustive provenance variants retain the legacy command, including collision-qualified names.
      // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
      assert(api.getCommands().some((command) => /^cwd(?::\d+)?$/.test(command.name)));
    }
    assert.equal(
      api.getAllTools().some((tool) => tool.name === "change_dir"),
      scenario !== "disabled" && !scenario.startsWith("excluded"),
    );
    assert.equal(network.mock.callCount(), 0);
  });
}

nodeTest(
  "active change_dir directory governs summaries, diffs, tilde expansion, and direct execute calls",
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-apply-edits-cwd-")));
    const workspace = join(root, "workspace");
    const pkgA = join(workspace, "packages", "pkg-a");
    const outside = join(root, "outside");
    const home = join(root, "home");
    const agentDir = join(root, "agent");
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const sessions: AgentSession[] = [];
    t.after(async () => {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      for (const owned of sessions) {
        owned.dispose();
      }
      await rm(root, { recursive: true, force: true });
    });
    const network = t.mock.method(globalThis, "fetch", async () => {
      throw new Error("No network allowed");
    });
    await mkdir(pkgA, { recursive: true });
    await mkdir(outside, { recursive: true });
    await mkdir(home, { recursive: true });
    const runtime = await offlineRuntime(root);
    const model = runtime.getModel("offline-test", "scripted");
    assert(model);
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const manager = SessionManager.inMemory(workspace);
    const loader = new DefaultResourceLoader({
      cwd: workspace,
      agentDir,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [
        fileURLToPath(import.meta.resolve("pi-change-working-dir/index.ts")),
      ],
      extensionFactories: [applyEditsExtension],
    });
    await loader.reload({ resolveProjectTrust: async () => false });
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd: workspace,
      agentDir,
      resourceLoader: loader,
      modelRuntime: runtime,
      model,
      thinkingLevel: "off",
      sessionManager: manager,
      settingsManager: settings,
    });
    sessions.push(session);
    const errors: unknown[] = [];
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        errors.push(error);
      },
    });
    const updatesByCall = new Map<string, string[]>();
    session.subscribe((event) => {
      if (event.type !== "tool_execution_update") {
        return;
      }
      const partial: unknown = event.partialResult;
      if (!isRecord(partial) || !Array.isArray(partial.content)) {
        return;
      }
      const text = partial.content
        .flatMap((item: unknown) =>
          isRecord(item) && typeof item.text === "string" ? [item.text] : [],
        )
        .join("");
      const list = updatesByCall.get(event.toolCallId) ?? [];
      list.push(text);
      updatesByCall.set(event.toolCallId, list);
    });

    scriptCalls(session, [
      [
        call("cd-sub", { path: "packages/pkg-a" }, "change_dir"),
        call("sub-write", {
          files: [{ path: "hello.ts", content: "export const v = 1;\n", mode: "create" }],
        }),
        call(
          "sub-replace",
          {
            files: [
              {
                path: "hello.ts",
                edits: [{ oldText: "v = 1", newText: "v = 2" }],
              },
            ],
          },
          "replace_text",
        ),
        call(
          "sub-patch",
          { input: patch("hello.ts", "export const v = 2;", "export const v = 3;") },
          "apply_patch",
        ),
        call(
          "sub-missing",
          {
            files: [{ path: "missing.ts", edits: [{ oldText: "a", newText: "b" }] }],
          },
          "replace_text",
        ),
      ],
      [
        call("cd-outside", { path: outside }, "change_dir"),
        call("home-write", {
          files: [{ path: "~/home-probe.ts", content: "export const h = 1;\n", mode: "create" }],
        }),
        call(
          "home-replace",
          {
            files: [{ path: "~/home-probe.ts", edits: [{ oldText: "h = 1", newText: "h = 2" }] }],
          },
          "replace_text",
        ),
        call(
          "home-patch",
          { input: patch("~/home-probe.ts", "export const h = 2;", "export const h = 3;") },
          "apply_patch",
        ),
        call(
          "outside-tilde",
          {
            files: [{ path: "~/foo.ts", edits: [{ oldText: "a", newText: "b" }] }],
          },
          "replace_text",
        ),
      ],
    ]);

    await session.prompt("Verify change_dir execution directory handling.");
    await session.waitForIdle();
    assert.deepEqual(errors, []);

    const results = new Map(
      session.messages
        .filter((message) => message.role === "toolResult")
        .map((message) => [message.toolCallId, message]),
    );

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
      assert(isRecord(message.details) && Array.isArray(message.details.files));
      const firstFile: unknown = message.details.files[0];
      assert(isRecord(firstFile) && typeof firstFile.diff === "string");
      assert.match(firstFile.diff, /^--- hello\.ts\n\+\+\+ hello\.ts\n/);
    }
    assert.equal(subMissing.isError, true);
    assert.match(contentText(subMissing.content), /Cannot edit missing file missing\.ts\./);
    assert.doesNotMatch(contentText(subMissing.content), /packages\/pkg-a\/missing\.ts/);

    const homeWrite = results.get("home-write");
    const homeReplace = results.get("home-replace");
    const homePatch = results.get("home-patch");
    assert(homeWrite && homeReplace && homePatch);
    assert.equal(homeWrite.isError, false, contentText(homeWrite.content));
    assert.equal(homeReplace.isError, false, contentText(homeReplace.content));
    assert.equal(homePatch.isError, false, contentText(homePatch.content));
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
    assert.equal(network.mock.callCount(), 0);
  },
);
