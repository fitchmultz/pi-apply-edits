import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { contentText } from "@earendil-works/pi-ai";
import { createCodemodeExtension, SessionManager } from "@earendil-works/pi-coding-agent";
import { EDITING_TOOL_NAMES } from "../src/tools.ts";
import {
  APPLY_EDITS_EXTENSION_PATH,
  createOfflineSession,
  runtimeWorkspace,
  scriptCalls,
  toolCall,
} from "./runtime-support.ts";

// Only the provider response is scripted: loading, validation, policy, execution, and settlement are real Pi.
nodeTest(
  "native codemode scripts read full receipts and output selected fields",
  { timeout: 30_000 },
  async (t) => {
    const { root, cleanup } = await runtimeWorkspace(t, "pi-edit-codemode-");
    const cwd = join(root, "project");
    await mkdir(cwd);
    await writeFile(join(cwd, "other.txt"), "other\n");
    const manager = SessionManager.create(cwd, join(root, "sessions"));
    const { session } = await createOfflineSession({
      cwd,
      agentDir: join(root, "agent"),
      cleanup,
      modelId: "scripted",
      sessionManager: manager,
      tools: ["codemode", ...EDITING_TOOL_NAMES],
      additionalExtensionPaths: [APPLY_EDITS_EXTENSION_PATH],
      extensionFactories: [createCodemodeExtension({ models: false })],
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
    scriptCalls(session, [[toolCall("nested-receipts", { code }, "codemode")]]);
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
