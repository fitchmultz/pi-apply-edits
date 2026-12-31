import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { isMutationAttempt } from "../scripts/eval/environment.ts";
import { parseMetrics, PiMetrics } from "../scripts/eval/metrics.ts";
import { end, start, stream } from "./eval-ab-support.ts";

nodeTest("Pi NDJSON counts one successful edit and only finalized usage", () => {
  const usage = {
    input: 600,
    output: 42,
    cacheRead: 1000,
    cacheWrite: 8,
    totalTokens: 1650,
    cost: { total: 0.002 },
  };
  const message = {
    role: "assistant",
    provider: "test",
    model: "example",
    responseModel: "example-1",
    stopReason: "stop",
    usage,
    content: [{ type: "text", text: "one\u2028two" }],
  };
  const raw = stream(
    { type: "session", version: 3, id: "session-1", cwd: "/work" },
    { type: "turn_start" },
    { type: "message_update", usage, assistantMessageEvent: { type: "text_delta", delta: "one" } },
    start("ed1", "replace_text", {
      files: [{ path: "./src/index.ts", edits: [{ oldText: "before", newText: "after" }] }],
    }),
    end("ed1", "replace_text"),
    { type: "message_end", message },
    { type: "turn_end", message, toolResults: [] },
    { type: "agent_end", messages: [message], willRetry: false },
  );
  const parser = new PiMetrics();
  parser.write(raw.slice(0, 333));
  parser.write(raw.slice(333));
  assert.deepEqual(parser.finish(), {
    editCalls: 1,
    editFailures: 0,
    partialFailures: 0,
    unfinishedEdits: 0,
    toolFailures: 0,
    firstEditFailures: 0,
    firstEditTurn: 1,
    assistantMessages: 1,
    assistantErrors: 0,
    models: ["test/example"],
    responseModels: ["example-1"],
    missingUsage: 0,
    usageComplete: true,
    cacheWriteTokens: 8,
    firstTryEditCalls: 1,
    firstTryEditSuccesses: 1,
    retryCount: 0,
    postErrorReads: 0,
    bashEditFallbacks: 0,
    turns: 1,
    inputTokens: 600,
    outputTokens: 42,
    cacheReadTokens: 1000,
    totalTokens: 1650,
    costUsd: 0.002,
    toolBreakdown: { replace_text: 1 },
    errorCategories: {},
  });
});

nodeTest("a failed string preview does not consume the first mutation attempt", () => {
  const files = [{ path: "src/a.ts", mode: "create", content: "hello" }];
  const metrics = parseMetrics(
    stream(
      { type: "turn_start" },
      start("preview", "write_files", { files, preview: "true" }),
      end("preview", "write_files", true),
      { type: "turn_end" },
      { type: "turn_start" },
      start("write", "write_files", { files, preview: "false" }),
      end("write", "write_files"),
      { type: "turn_end" },
    ),
  );
  assert.equal(metrics.toolFailures, 1);
  assert.equal(metrics.editCalls, 1);
  assert.equal(metrics.firstEditTurn, 2);
  assert.equal(metrics.firstEditFailures, 0);
  assert.equal(metrics.firstTryEditSuccesses, 1);
  assert.equal(metrics.retryCount, 0);
});

nodeTest("normalized edit argument forms attribute recovery only to the requested paths", () => {
  for (const [tool, args] of [
    ["replace_text", { files: JSON.stringify([{ path: "src/a.ts" }]) }],
    ["write_files", { files: JSON.stringify({ path: "src/a.ts" }) }],
    ["replace_text", { files: { path: "src/a.ts" } }],
    ["apply_patch", { patch: "*** Begin Patch\n*** Delete File: src/a.ts\n*** End Patch" }],
  ] as const) {
    const metrics = parseMetrics(
      stream(
        start("failed", tool, args),
        end("failed", tool, true),
        { type: "turn_end" },
        start("unrelated-read", "read", { path: "src/b.ts" }),
        start("unrelated-edit", "write", { path: "src/b.ts" }),
        end("unrelated-edit", "write"),
        start("target-read", "read", { path: "src/a.ts" }),
        start("retry", "write", { path: "src/a.ts" }),
        end("retry", "write"),
      ),
    );
    assert.equal(metrics.postErrorReads, 1, JSON.stringify(args));
    assert.equal(metrics.retryCount, 1, JSON.stringify(args));
  }
  const malformed = parseMetrics(
    stream(
      start("malformed", "replace_text", { files: "[" }),
      end("malformed", "replace_text", true),
      { type: "turn_end" },
      start("read", "read", { path: "src/a.ts" }),
    ),
  );
  assert.equal(malformed.postErrorReads, 1);
});

nodeTest("blank edit targets and receipt paths do not resolve to the working directory", () => {
  for (const [args, files, expectedReads] of [
    [{ path: "" }, [], 3],
    [{ files: [{ path: " \t" }] }, [], 3],
    [{ input: "*** Update File:  \t" }, [], 3],
    [{ files: [{ path: "src/a.ts" }] }, [{ path: " \t", status: "failed" }], 1],
    [{ files: [{ path: "src/a.ts" }] }, [{ path: "src/a.ts", moveTo: "", status: "failed" }], 1],
  ] as const) {
    const metrics = parseMetrics(
      stream(
        start("failed", "apply_patch", args),
        {
          ...end("failed", "apply_patch", true),
          result: { details: { files } },
        },
        { type: "turn_end" },
        start("unrelated", "read", { path: "src/b.ts" }),
        start("cwd", "read", { path: "." }),
        start("target", "read", { path: "src/a.ts" }),
      ),
    );
    assert.equal(metrics.postErrorReads, expectedReads, JSON.stringify({ args, files }));
  }
});

nodeTest("streamed usage survives updates without usage and remains a lower bound", () => {
  const metrics = parseMetrics(
    stream(
      { type: "turn_start" },
      { type: "message_update", usage: { output: 5, cost: { total: 0.3 } } },
      { type: "message_update" },
      { type: "message_update", usage: null },
      { type: "message_end", message: { role: "assistant" } },
    ),
  );
  assert.equal(metrics.totalTokens, 5);
  assert.equal(metrics.costUsd, 0.3);
  assert.equal(metrics.missingUsage, 1);
  assert.equal(metrics.usageComplete, false);
});

nodeTest("closing a finalized turn discards late streamed usage", () => {
  const metrics = parseMetrics(
    stream(
      { type: "turn_start" },
      { type: "message_end", message: { role: "assistant", usage: { input: 5 } } },
      { type: "message_update", usage: { output: 11, cost: { total: 0.7 } } },
      { type: "turn_end" },
      { type: "turn_start" },
      { type: "message_end", message: { role: "assistant" } },
    ),
  );
  assert.equal(metrics.totalTokens, 5);
  assert.equal(metrics.costUsd, 0);
  assert.equal(metrics.missingUsage, 1);
});

nodeTest("zero final tokens use streamed tokens without double-counting final cost", () => {
  for (const [finalCost, streamedCost, expected] of [
    [0.8, 0.6, 0.8],
    [0, 0.6, 0.6],
    [0.8, 0, 0.8],
  ]) {
    const metrics = parseMetrics(
      stream(
        { type: "turn_start" },
        { type: "message_update", usage: { output: 5, cost: { total: streamedCost } } },
        {
          type: "message_end",
          message: { role: "assistant", usage: { totalTokens: 0, cost: { total: finalCost } } },
        },
      ),
    );
    assert.equal(metrics.totalTokens, 5);
    assert.equal(metrics.costUsd, expected);
    assert.equal(metrics.missingUsage, 1);
  }
});

nodeTest("Pi NDJSON ties a retry to the failed file across edit tools", () => {
  const metrics = parseMetrics(
    stream(
      start("ed1", "replace_text", { files: [{ path: "./src/index.ts" }] }),
      end("ed1", "replace_text", true, "Ambiguous chunk: matches at lines 7, 12."),
      { type: "turn_end" },
      start("read1", "read", { path: "src/helper.ts" }),
      start("preview", "apply_patch", { preview: true, input: "*** Update File: src/index.ts" }),
      end("preview", "apply_patch"),
      start("read2", "read", { path: "src/index.ts" }),
      start("ed2", "apply_patch", {
        input: "*** Begin Patch\n*** Update File: src/index.ts\n@@\n-before\n+after\n*** End Patch",
      }),
      end("ed2", "apply_patch"),
      { type: "turn_end" },
      start("read3", "read", { path: "src/index.ts" }),
    ),
  );
  assert.equal(metrics.editCalls, 2);
  assert.equal(metrics.editFailures, 1);
  assert.equal(metrics.firstTryEditCalls, 1);
  assert.equal(metrics.firstTryEditSuccesses, 0);
  assert.equal(metrics.retryCount, 1);
  assert.equal(metrics.postErrorReads, 1);
  assert.deepEqual(metrics.toolBreakdown, { replace_text: 1, apply_patch: 2, read: 3 });
  assert.deepEqual(metrics.errorCategories, { ambiguity: 1 });
});

nodeTest("sibling calls cannot recover a failure until the next assistant turn", () => {
  const edit = (id: string) => start(id, "replace_text", { files: [{ path: "a" }] });
  const metrics = parseMetrics(
    stream(
      { type: "turn_start" },
      edit("bad"),
      edit("sibling"),
      end("bad", "replace_text", true),
      end("sibling", "replace_text"),
      { type: "turn_end" },
      { type: "turn_start" },
      start("check", "read", { path: "a" }),
      edit("retry"),
      end("retry", "replace_text"),
      edit("second"),
      end("second", "replace_text"),
      { type: "turn_end" },
      start("after", "read", { path: "a" }),
    ),
  );
  assert.equal(metrics.retryCount, 2);
  assert.equal(metrics.firstTryEditSuccesses, 1);
  assert.equal(metrics.postErrorReads, 1);
});

nodeTest("a failed move receipt tracks moveTo for destination-side recovery", () => {
  const metrics = parseMetrics(
    stream(
      start("move", "apply_patch", {
        input:
          "*** Begin Patch\n*** Update File: src/slug.ts\n*** Move to: src/text/slug.ts\n*** End Patch",
      }),
      {
        type: "tool_execution_end",
        toolCallId: "move",
        toolName: "apply_patch",
        isError: true,
        result: {
          content: [{ type: "text", text: "Destination already exists" }],
          details: {
            files: [{ path: "src/slug.ts", moveTo: "src/text/slug.ts", status: "failed" }],
          },
        },
      },
      { type: "turn_end" },
      start("read-dest", "read", { path: "src/text/slug.ts" }),
      start("write-dest", "write_files", { files: [{ path: "src/text/slug.ts" }] }),
      end("write-dest", "write_files"),
    ),
  );
  assert.equal(metrics.postErrorReads, 1);
  assert.equal(metrics.retryCount, 1);
  assert.equal(metrics.firstTryEditCalls, 1);
  assert.equal(metrics.firstTryEditSuccesses, 0);
});

nodeTest("a partial batch failure marks only non-applied files for recovery", () => {
  const metrics = parseMetrics(
    stream(
      start("batch", "replace_text", {
        files: [{ path: "src/a.ts" }, { path: "src/b.ts" }],
      }),
      {
        type: "tool_execution_end",
        toolCallId: "batch",
        toolName: "replace_text",
        isError: true,
        result: {
          content: [{ type: "text", text: "Publication failed for src/b.ts" }],
          details: {
            files: [
              { path: "src/a.ts", status: "applied" },
              { path: "src/b.ts", status: "failed" },
            ],
          },
        },
      },
      { type: "turn_end" },
      start("read-a", "read", { path: "src/a.ts" }),
      start("edit-a", "replace_text", { files: [{ path: "src/a.ts" }] }),
      end("edit-a", "replace_text"),
      start("read-b", "read", { path: "src/b.ts" }),
      start("retry-b", "replace_text", { files: [{ path: "src/b.ts" }] }),
      end("retry-b", "replace_text"),
    ),
  );
  assert.equal(metrics.partialFailures, 1);
  assert.equal(metrics.postErrorReads, 1);
  assert.equal(metrics.retryCount, 1);
  assert.equal(metrics.firstTryEditCalls, 2);
  assert.equal(metrics.firstTryEditSuccesses, 1);
});

nodeTest("a successful edit on B does not close the recovery window for A", () => {
  const metrics = parseMetrics(
    stream(
      start("a", "edit", { path: "src/a.ts" }),
      end("a", "edit", true, "Could not find the old text"),
      { type: "turn_end" },
      start("b", "edit", { path: "src/b.ts" }),
      end("b", "edit"),
      start("read-b", "read", { path: "src/b.ts" }),
      start("read-a", "read", { path: "./src/a.ts" }),
      start("retry-a", "replace_text", { files: [{ path: "src/a.ts" }] }),
      end("retry-a", "replace_text"),
      { type: "turn_end" },
      start("read-a-after-success", "read", { path: "src/a.ts" }),
    ),
  );
  assert.equal(metrics.postErrorReads, 1);
  assert.equal(metrics.retryCount, 1);
  assert.equal(metrics.firstTryEditSuccesses, 1);
});

nodeTest("recovery reads fall back when either tool call has no usable path", () => {
  const metrics = parseMetrics(
    stream(
      start("unknown-edit", "edit", {}),
      end("unknown-edit", "edit", true),
      { type: "turn_end" },
      start("read-a", "read", { path: "src/a.ts" }),
      start("retry", "edit", { path: "src/a.ts" }),
      end("retry", "edit"),
      { type: "turn_end" },
      start("edit-b", "edit", { path: "src/b.ts" }),
      end("edit-b", "edit", true),
      { type: "turn_end" },
      start("read-unknown", "read", {}),
    ),
  );
  assert.equal(metrics.postErrorReads, 2);
  assert.equal(metrics.retryCount, 1);
});

nodeTest("Pi NDJSON resolves tilde targets and receipt paths through one resolver", () => {
  const home = homedir();
  const metrics = parseMetrics(
    stream(
      { type: "turn_start" },
      start("edit", "replace_text", { files: [{ path: "~/probe.ts" }] }),
      {
        type: "tool_execution_end",
        toolCallId: "edit",
        toolName: "replace_text",
        isError: true,
        result: {
          content: [],
          details: { files: [{ path: "~/probe.ts", status: "failed" }] },
        },
      },
      { type: "turn_end" },
      start("read", "read", { path: join(home, "probe.ts") }),
      start("retry", "replace_text", { files: [{ path: join(home, "probe.ts") }] }),
      end("retry", "replace_text"),
    ),
  );
  assert.equal(metrics.postErrorReads, 1);
  assert.equal(metrics.retryCount, 1);
});

nodeTest("Pi NDJSON ignores malformed and unknown lines and records final assistant errors", () => {
  const metrics = parseMetrics(
    `not JSON\r\n{"broken":\nnull\n[]\n${stream(
      { type: "future_event", payload: {} },
      { type: "tool_execution_start", toolName: "bash", args: { command: 5 } },
      { type: "message_end", message: { role: "toolResult", usage: { input: 999 } } },
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "provider unavailable",
          usage: { input: "bad", output: -1, cacheRead: 3, cost: null },
        },
      },
    )}`,
  );
  assert.deepEqual(metrics.toolBreakdown, {});
  assert.equal(metrics.inputTokens, 0);
  assert.equal(metrics.outputTokens, 0);
  assert.equal(metrics.totalTokens, 3);
  assert.equal(metrics.costUsd, 0);
  assert.equal(metrics.assistantError, "provider unavailable");
});

nodeTest("unfinished turns retain partial usage, botched calls and prior provider failures", () => {
  const metrics = parseMetrics(
    stream(
      { type: "turn_start" },
      {
        type: "message_end",
        message: { role: "assistant", stopReason: "error", usage: { totalTokens: 0 } },
      },
      { type: "turn_end" },
      { type: "turn_start" },
      {
        type: "message_end",
        message: { role: "assistant", stopReason: "toolUse", usage: { totalTokens: 15 } },
      },
      start("botched", "replace_text", {}),
      { type: "turn_end" },
      { type: "turn_start" },
      { type: "message_update", usage: { totalTokens: 2 } },
      { type: "message_update", usage: { totalTokens: 5 } },
    ),
  );
  assert.equal(metrics.assistantErrors, 1);
  assert.equal(metrics.assistantError, undefined);
  assert.equal(metrics.usageComplete, false);
  assert.equal(metrics.missingUsage, 2);
  assert.equal(metrics.totalTokens, 20);
  assert.equal(metrics.firstEditTurn, 2);
  assert.equal(metrics.firstEditFailures, 1);
  assert.equal(metrics.unfinishedEdits, 1);
});

nodeTest("isMutationAttempt only exempts preview on EDITING_TOOL_NAMES", () => {
  assert.equal(isMutationAttempt("edit", { preview: true }), true);
  assert.equal(isMutationAttempt("write", { preview: true }), true);
  assert.equal(isMutationAttempt("replace_text", { preview: true }), false);
  assert.equal(isMutationAttempt("write_files", { preview: true }), false);
  assert.equal(isMutationAttempt("apply_patch", { preview: true }), false);
  assert.equal(isMutationAttempt("replace_text", { preview: false }), true);
});

nodeTest("Pi NDJSON classifies edit diagnostics by cause before quoted source", () => {
  const quotedSource = "\nAbove line 354 (line 353):\nconst timeout = budget;";
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    [
      "replace_text",
      `files[0]: edits[0].oldText matched 2 locations in src/a.ts (lines 354, 420). Add enough surrounding text to make it unique.${quotedSource}`,
      "ambiguity",
    ],
    [
      "replace_text",
      "Corrected oldText matched more than 10,000 locations. Add surrounding context instead.",
      "ambiguity",
    ],
    [
      "replace_text",
      `files[0]: Could not find edits[0].oldText in src/b.ts.${quotedSource}`,
      "missing-match",
    ],
    ["apply_patch", "files[0]: oldText was not found in src/e.ts.", "missing-match"],
    [
      "replace_text",
      'files[0]: Cannot edit missing file src/a.ts. Use write_files with mode: "create" to create it.',
      "missing-file",
    ],
    ["edit", "Tool edit not found", "tool-not-found"],
    [
      "write_files",
      "File now exists: src/b.ts. Create mode refuses to overwrite an existing target. No changes were written.",
      "conflict",
    ],
    [
      "write_files",
      "Create mode refuses to overwrite an existing target: src/c.ts. No changes were written.",
      "conflict",
    ],
    ["replace_text", "File changed before commit: src/a.ts. No changes were written.", "conflict"],
    ["replace_text", "Staged create file changed during publication: src/a.ts.", "conflict"],
    ["replace_text", "File appeared before create: src/a.ts. No changes were written.", "conflict"],
    [
      "replace_text",
      "File exceeds the 10485760-byte limit: src/a.ts. No changes were written.",
      "budget",
    ],
    [
      "replace_text",
      "Ordered edits would expand the result by more than 8,388,608 characters.",
      "budget",
    ],
    [
      "replace_text",
      "Patch would expand the file by more than 8 MiB; use a whole-file write",
      "budget",
    ],
    [
      "replace_text",
      "beyond the supported 991 bytes on macOS (32-byte safety margin below PATH_MAX 1024).",
      "budget",
    ],
    ["replace_text", "files[0]: edits cannot contain more than 100 entries", "budget"],
    ["replace_text", "patch cannot contain more than 100 file operations", "budget"],
    ["replace_text", "update cannot contain more than 100 chunks", "budget"],
    ["replace_text", "edits[0].oldText must not be empty", "invalid-input"],
    ["replace_text", "content cannot contain NUL bytes", "invalid-input"],
    [
      "replace_text",
      "Patch would move or add U+FEFF to the start of a file without a BOM.",
      "invalid-input",
    ],
    [
      "replace_text",
      "Patch path contains a line break after working-directory binding",
      "invalid-input",
    ],
    ["replace_text", "edits[0].all cannot be combined with endText", "invalid-input"],
  ];
  for (const [index, [tool, message, expected]] of cases.entries()) {
    const metrics = parseMetrics(
      stream(start(`e${index}`, tool, {}), end(`e${index}`, tool, true, message)),
    );
    assert.deepEqual(metrics.errorCategories, { [expected]: 1 }, message);
  }
});
