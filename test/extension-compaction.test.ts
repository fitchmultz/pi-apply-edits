import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { harness } from "./extension-harness.ts";

nodeTest(
  "compaction includes partial commits while ignoring previews and uncertain paths",
  async (t) => {
    const fixture = await harness(t);
    const edited = new Set<string>();
    await fixture.session.extensionRunner.emit({
      type: "session_before_compact",
      reason: "manual",
      willRetry: false,
      branchEntries: [],
      signal: new AbortController().signal,
      preparation: {
        firstKeptEntryId: "fixture",
        isSplitTurn: true,
        tokensBefore: 0,
        settings: { enabled: true, keepRecentTokens: 0, reserveTokens: 0 },
        fileOps: { edited, read: new Set<string>(), written: new Set<string>() },
        turnPrefixMessages: [
          {
            role: "toolResult",
            toolCallId: "prefix",
            content: [],
            timestamp: 0,
            toolName: "write_files",
            isError: false,
            details: { modifiedFiles: ["/turn-prefix"] },
          },
        ],
        messagesToSummarize: [
          {
            role: "toolResult",
            toolCallId: "fixture",
            content: [],
            timestamp: 0,
            toolName: "apply_patch",
            isError: true,
            details: { modifiedFiles: ["/committed"], error: "later file failed" },
          },
          {
            role: "toolResult",
            toolCallId: "fixture",
            content: [],
            timestamp: 0,
            toolName: "replace_text",
            isError: false,
            details: { modifiedFiles: ["/preview"], preview: true },
          },
          {
            role: "toolResult",
            toolCallId: "fixture",
            content: [],
            timestamp: 0,
            toolName: "write_files",
            isError: false,
            details: { modifiedFiles: [], files: [{ path: "/uncertain", status: "uncertain" }] },
          },
          {
            role: "toolResult",
            toolCallId: "fixture",
            content: [],
            timestamp: 0,
            toolName: "unrelated",
            isError: false,
            details: { modifiedFiles: ["/unrelated"] },
          },
        ],
      },
    });
    assert.deepEqual([...edited].toSorted(), ["/committed", "/turn-prefix"]);
  },
);
