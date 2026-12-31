import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { contentText } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import applyEditsExtension from "../extensions/apply-edits.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { editingGuideline } from "../src/editing/schemas.ts";
import { maySupportExistingFileReplacement } from "../src/fs/support.ts";
import { EDITING_TOOL_NAMES } from "../src/tools.ts";
import {
  APPLY_EDITS_EXTENSION_PATH,
  collectToolUpdates,
  createOfflineSession,
  forbidNetwork,
  patch,
  runtimeWorkspace,
  scriptCalls,
  toolCall,
  toolResultsById,
} from "./runtime-support.ts";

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
    const { root: cwd, cleanup } = await runtimeWorkspace(t, "pi-edit-peer-");
    const custom = factories.includes(registerCustomWriters);
    const readOnly = factories.includes(selectReadOnly);
    const extensionOnly = factories.length === 1 && factories[0] === applyEditsExtension;
    const { session } = await createOfflineSession({
      cwd,
      agentDir: join(cwd, "agent"),
      cleanup,
      modelId: "scripted",
      extensionFactories: factories,
    });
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

const OPENAI_RULE =
  "Use apply_patch for focused edits and moves (keep a move and its edits in one section), replace_text for repeats or ranges, write_files for whole files. Preview only when needed. Raw patch text always applies immediately without preview.";
const GEMINI_RULE =
  "Locate edits with grep context before full reads. When sites are specified, leave related code alone even for consistency. Include distinctive text for repeats. Prefer replace_text for targeted edits, apply_patch for moves/deletes, write_files for whole files. Preview only when needed. Raw patch text always applies immediately without preview.";

nodeTest("editingGuideline selects Gemini 4 wording across model IDs and tool subsets", () => {
  for (const id of [
    "gemini-4-neon",
    "google/gemini-4-hydrogen",
    "gemini-4-helium",
    "gemini-helium",
    "google/gemini-helium",
    "gemini-live-4.1",
  ]) {
    assert.equal(editingGuideline(EDITING_TOOL_NAMES, id, true), GEMINI_RULE, id);
  }
  for (const id of [
    "gpt-6.1-terra",
    "gemini-40",
    "not-gemini-4",
    "gemini-heliumx",
    "not-gemini-helium",
  ]) {
    assert.equal(editingGuideline(EDITING_TOOL_NAMES, id, true), OPENAI_RULE, id);
  }
  for (const [writers, model, grep, match, forbidden] of [
    [
      ["apply_patch", "write_files"],
      "gemini-4-neon",
      true,
      /Use apply_patch for focused edits and moves.*write_files for whole files/,
      /replace_text|Locate edits with grep/,
    ],
    [
      ["apply_patch", "replace_text"],
      "gemini-4-neon",
      false,
      /Prefer replace_text.*apply_patch for moves\/deletes/,
      /write_files|\bgrep\b/,
    ],
    [
      ["replace_text"],
      "gemini-4-neon",
      false,
      /Prefer replace_text.*Preview only when needed\.$/,
      /apply_patch|write_files|\bgrep\b/,
    ],
    [
      ["write_files"],
      "gpt-6.1-terra",
      false,
      /Use write_files.*Preview only when needed\.$/,
      /apply_patch|replace_text/,
    ],
  ] as const) {
    const guideline = editingGuideline(writers, model, grep);
    assert.match(guideline, match);
    assert.doesNotMatch(guideline, forbidden);
  }
});

nodeTest(
  "Gemini 4 receives replace_text-first guidance across model switches without changing active tools",
  async (t) => {
    const { root: cwd, cleanup } = await runtimeWorkspace(t, "pi-edit-model-switch-");
    const tools = ["grep", ...EDITING_TOOL_NAMES];
    const { session, runtime } = await createOfflineSession({
      cwd,
      agentDir: join(cwd, "agent"),
      cleanup,
      models: ["gpt-6.1-terra", "gemini-4-neon"],
      modelId: "gpt-6.1-terra",
      tools,
      extensionFactories: [applyEditsExtension],
    });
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
    const openaiPrompt = await promptFor("gpt-6.1-terra");
    const geminiPrompt = await promptFor("gemini-4-neon");
    assert(openaiPrompt.split("\n").includes(`- ${OPENAI_RULE}`));
    assert(geminiPrompt.split("\n").includes(`- ${GEMINI_RULE}`));
    assert.equal(
      stripModelBlock(geminiPrompt),
      stripModelBlock(openaiPrompt).replace(`- ${OPENAI_RULE}`, `- ${GEMINI_RULE}`),
    );
    assert.equal(await promptFor("gpt-6.1-terra"), openaiPrompt);
    const noReplace = await promptFor("gemini-4-neon", ["grep", "apply_patch", "write_files"]);
    assert(noReplace.includes(OPENAI_RULE.replace(" replace_text for repeats or ranges,", "")));
    assert.doesNotMatch(noReplace, /replace_text|Locate edits with grep/);
    assert.match(noReplace, /Retry failed or unattempted files only/);
  },
);

nodeTest(
  "macOS edit calls in one Pi agent run preserve source and inherited ACLs",
  { skip: process.platform !== "darwin", timeout: 30_000 },
  async (t) => {
    const { root, cleanup } = await runtimeWorkspace(t, "pi-edit-runtime-acl-");
    execFileSync("/bin/chmod", ["+a", "user:_www allow read,file_inherit", root]);
    const { session } = await createOfflineSession({
      cwd: root,
      agentDir: join(root, "agent"),
      cleanup,
      modelId: "scripted",
      tools: ["replace_text", "write_files"],
      extensionFactories: [applyEditsExtension],
    });
    await session.bindExtensions({ mode: "print" });
    await writeFile(join(root, "edited.txt"), "before\n");
    const edits = [{ oldText: "before", newText: "after" }];
    scriptCalls(session, [
      [toolCall("edit", { files: [{ path: "edited.txt", edits }] }, "replace_text")],
      [
        toolCall("create", {
          files: [{ path: "created.txt", content: "created\n", mode: "create" }],
        }),
      ],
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
    const { root, cleanup } = await runtimeWorkspace(t, "pi-edit-runtime-");
    const cwd = join(root, "a");
    const other = join(root, "b");
    const network = forbidNetwork(t);
    await Promise.all(
      [cwd, other].map(async (dir) => {
        await mkdir(dir);
        await writeFile(join(dir, "same.txt"), "before\n");
      }),
    );
    await Promise.all(
      ["ordered-a", "ordered-b"].map((name) => writeFile(join(cwd, name), "initial\n")),
    );
    const manager = SessionManager.inMemory(cwd);
    const seen = new Map<string, unknown>();
    const nestedResults: Awaited<ReturnType<ExtensionToolContext["executeTool"]>>[] = [];
    let virtualCwd = cwd;
    const { session } = await createOfflineSession({
      cwd,
      agentDir: join(root, "agent"),
      cleanup,
      modelId: "scripted",
      thinkingLevel: "off",
      sessionManager: manager,
      additionalExtensionPaths: [APPLY_EDITS_EXTENSION_PATH],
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
                nestedResults.push(await ctx.executeTool("apply_patch", input));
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
            if (data["sessionManager"] === manager) {
              Object.assign(data, { result: { cwd: virtualCwd } });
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
    const errors: unknown[] = [];
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        errors.push(error);
      },
    });
    const updates = collectToolUpdates(session);
    const createBody = "\uFEFFcreated\r\nmixed\n";
    scriptCalls(session, [
      [toolCall("compose", {}, "compose")],
      [
        toolCall(
          "preview-patch",
          { input: patch("same.txt", "before", "preview"), preview: true },
          "apply_patch",
        ),
      ],
      [toolCall("bad-anchor", { input: patch("same.txt", "missing", "bad") }, "apply_patch")],
      [toolCall("denied", { files: [{ path: "denied", content: "bad", mode: "create" }] })],
      [toolCall("apply-patch", { input: patch("same.txt", "before", "changed") }, "apply_patch")],
      [
        toolCall("preview-write", {
          files: [{ path: "same.txt", content: "preview\n", mode: "replace" }],
          preview: true,
        }),
      ],
      [
        toolCall("create", {
          files: [
            { path: "created", content: createBody, mode: "create", preserveFormatting: null },
          ],
          preview: null,
        }),
      ],
      [
        toolCall(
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
        toolCall(
          "batch",
          {
            input: `*** Begin Patch\n*** Update File: ${join(cwd, "same.txt")}\n@@\n-changed\n+done\n*** Add File: batch\n+batch\n*** End Patch`,
          },
          "apply_patch",
        ),
      ],
      [
        toolCall("ordered-batch", {
          files: ["ordered-a", "ordered-b"].map((name) => ({
            path: join(cwd, name),
            content: "first\n",
            mode: "replace",
          })),
        }),
        toolCall("ordered-single", {
          files: [{ path: join(cwd, "ordered-b"), content: "second\n", mode: "replace" }],
        }),
      ],
      [toolCall("invalid-alias", { path: "oops", content: "bad" })],
      [
        toolCall("unknown-field", {
          files: [{ path: "oops", content: "bad", mode: "create", typo: true }],
        }),
      ],
      [
        toolCall("invalid-preview", {
          files: [{ path: "same.txt", content: "bad", mode: "replace" }],
          preview: "yes",
        }),
      ],
      [
        toolCall(
          "invalid-patch-preview",
          { input: patch("same.txt", "done", "bad"), preview: "yes" },
          "apply_patch",
        ),
        toolCall(
          "unknown-patch-field",
          { patch: patch("same.txt", "B", "bad"), typo: true },
          "apply_patch",
        ),
      ],
    ]);
    await session.prompt("Run the local scripted tool flow.");
    await session.waitForIdle();
    assert.deepEqual(errors, []);
    const results = toolResultsById(session);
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
    const [failedNested, previewNested, deniedNested] = nestedResults;
    assert(failedNested && previewNested && deniedNested);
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
    assert([...updates.values()].flat().some((text) => text.includes("Completed 2/2")));
    assert.equal(session.getToolDefinition("apply_edits"), undefined);
    assert.equal(network.callCount(), 0);
  },
);
