import assert from "node:assert/strict";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { devNull, homedir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { isMutationAttempt, withoutGitRepositoryOverrides } from "../scripts/eval/environment.ts";
import { parseMetrics, PiMetrics } from "../scripts/eval/metrics.ts";
import {
  buildReport,
  defaultThresholds,
  formatGateFailures,
  formatMarkdown,
  formatScoreboard,
} from "../scripts/eval/report.ts";
import { evalTasks } from "../scripts/eval/tasks.ts";
import type { RunResult } from "../scripts/eval/types.ts";
import {
  bulkRename,
  coordinated,
  createWire,
  emptyMetrics,
  end,
  fiveModelRuns,
  fixtureTask,
  largeFile,
  references,
  replace,
  run,
  shellFallbacks,
  singleFile,
  start,
  stream,
} from "./eval-ab-support.ts";

for (const task of evalTasks) {
  nodeTest(
    `${task.id}: fails before editing, passes the reference, rejects extra files`,
    async (context) => {
      const reference = references[task.id];
      assert.ok(reference);
      const { workdir, clean } = await task.createWorkspace();
      context.after(clean);
      const initial = await task.verify(workdir);
      assert.equal(initial.passed, false);
      assert.equal(initial.behaviorPassed, false);
      assert.deepEqual(initial.unexpectedFiles, []);
      await reference(workdir);
      const edited = await task.verify(workdir);
      assert.equal(edited.passed, true, edited.behaviorError);
      assert.deepEqual(edited.missingEdits, []);
      await writeFile(join(workdir, "README.md"), "unintended tracked change\n");
      await mkdir(join(workdir, "scratch"));
      await writeFile(join(workdir, "scratch/leftover.txt"), "unintended ignored file\n");
      const extra = await task.verify(workdir);
      assert.equal(extra.behaviorPassed, true);
      assert.equal(extra.passed, false);
      assert.deepEqual(extra.unexpectedFiles, ["README.md", "scratch/leftover.txt"]);
    },
  );
}

for (const item of [
  {
    task: "single-file-multi-hunk",
    solution: singleFile,
    path: "src/shipping.ts",
    name: "regionalRate42",
  },
  {
    task: "large-file-surgical-edit",
    solution: largeFile,
    path: "src/ingest.ts",
    name: "partitionId42",
  },
]) {
  nodeTest(
    `${item.task}: rejects a renamed unrelated export even when the export count is unchanged`,
    async (context) => {
      const fixture = fixtureTask(item.task);
      const { workdir, clean } = await fixture.createWorkspace();
      context.after(clean);
      await item.solution(workdir);
      await replace(workdir, item.path, item.name, "renamedUnrelatedExport");
      const result = await fixture.verify(workdir);
      assert.equal(result.passed, false);
      assert.equal(result.behaviorPassed, false);
      assert.deepEqual(result.unexpectedFiles, []);
      assert.deepEqual(result.missingEdits, []);
    },
  );
}

for (const item of [
  {
    undetected: "percentage",
    coverage: 'test("label prefix", () => assert.ok(progressLabel(2, 3).startsWith("2/3 ")));',
  },
  {
    undetected: "progressLabel",
    coverage: 'test("percentage", () => assert.equal(percentage(1, 4), 25));',
  },
]) {
  nodeTest(
    `create-and-wire rejects a submitted test suite that does not catch broken ${item.undetected}`,
    async (context) => {
      const fixture = fixtureTask("create-and-wire");
      const { workdir, clean } = await fixture.createWorkspace();
      context.after(clean);
      await createWire(workdir);
      const testPath = join(workdir, "test/progress.test.ts");
      const passingTest = await readFile(testPath, "utf8");
      const submittedTest = `${passingTest.split("\n").slice(0, 4).join("\n")}\n${item.coverage}\n`;
      await writeFile(testPath, submittedTest);
      const result = await fixture.verify(workdir);
      assert.equal(result.passed, false);
      assert.match(
        result.behaviorError ?? "",
        new RegExp(`Submitted tests passed with broken ${item.undetected} behavior`, "u"),
      );
      assert.equal(await readFile(testPath, "utf8"), submittedTest);
      assert.deepEqual((await readdir(join(workdir, "src"))).toSorted(), [
        "clamp.ts",
        "index.ts",
        "percentage.ts",
        "progress.ts",
      ]);
    },
  );
}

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

nodeTest("replace_text diagnostics classify the cause before quoted source", () => {
  const context = "\nAbove line 354 (line 353):\nconst timeout = budget;";
  const metrics = parseMetrics(
    stream(
      start("a", "replace_text", {}),
      end(
        "a",
        "replace_text",
        true,
        `files[0]: edits[0].oldText matched 2 locations in src/a.ts (lines 354, 420). Add enough surrounding text to make it unique.${context}`,
      ),
      start("b", "replace_text", {}),
      end(
        "b",
        "replace_text",
        true,
        `files[0]: Could not find edits[0].oldText in src/b.ts.${context}`,
      ),
    ),
  );
  assert.deepEqual(metrics.errorCategories, { ambiguity: 1, "missing-match": 1 });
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

nodeTest("Pi NDJSON detects shell mutation fallbacks and excludes ordinary checks", () => {
  const commands = [
    "sed -i '' 's/old/new/g' src/index.ts",
    "perl -pi -e 's/old/new/g' src/index.ts",
    'python3 -c \'from pathlib import Path; Path("src/index.ts").write_text("new")\'',
    'node -e \'require("node:fs").writeFileSync("src/index.ts", "new")\'',
    "cat > src/index.ts <<'EOF'\nexport {};\nEOF",
    "mv src/index.ts src/other.ts && cp src/other.ts src/index.ts",
    "rm src/other.ts",
    "sed -n '1,30p' src/index.ts",
    "node --test",
  ];
  const metrics = parseMetrics(
    stream(...commands.map((command, index) => start(String(index), "bash", { command }))),
  );
  assert.equal(metrics.bashEditFallbacks, 7);
  assert.deepEqual(metrics.toolBreakdown, { bash: 9 });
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

nodeTest("all five models may improve or hold steady", () => {
  const report = buildReport(fiveModelRuns(false));
  assert.equal(report.models.length, 5);
  assert.equal(report.gate.passed, true);
  assert.equal(report.overall.delta.metrics.firstTryEditSuccesses, 4);
  assert.equal(report.overall.delta.metrics.totalTokens, 0);
  assert.deepEqual(
    report.gate.models.map((gate) => gate.passed),
    [true, true, true, true, true],
  );
});

nodeTest("cost per completion includes misses, abandoned work and partial recoveries", () => {
  const failed = run("test", "candidate", 1, false);
  const clean = run("test", "candidate", 2, true);
  const recovered = {
    ...run("test", "candidate", 3, true),
    firstMutation: failed.verification,
    metrics: {
      ...clean.metrics,
      editCalls: 2,
      editFailures: 1,
      partialFailures: 1,
      retryCount: 1,
      totalTokens: 100,
    },
  };
  const timedOut = {
    ...run("test", "candidate", 4, false),
    processError: "Pi exceeded the timeout.",
    metrics: { ...emptyMetrics, totalTokens: 10 },
  };
  const complete = buildReport([failed, clean, recovered]).overall.candidate;
  assert.equal(complete.passes, 2);
  assert.equal(complete.firstPasses, 1);
  assert.equal(complete.noRecoveryPasses, 1);
  assert.equal(complete.acceptedButIncorrect, 1);
  assert.equal(complete.recoveredPartial, 1);
  assert.equal(complete.tokensPerSuccess, 100);
  const partial = buildReport([failed, clean, recovered, timedOut]).overall.candidate;
  assert.equal(partial.incompleteUsageRuns, 1);
  assert.equal(partial.tokensPerSuccess, null);
  assert.equal(partial.observedTokensPerSuccess, 105);
  assert.equal(buildReport([failed]).overall.candidate.tokensPerSuccess, null);
});

nodeTest("a bypass or collateral on the first turn stays visible after a clean final check", () => {
  const clean = run("test", "candidate", 1, true);
  const bypass = { ...clean, metrics: { ...clean.metrics, bashEditFallbacks: 1 } };
  const collateral = {
    ...run("test", "candidate", 2, true),
    firstMutation: { ...clean.verification, passed: false, unexpectedFiles: ["other.ts"] },
  };
  const results = buildReport([bypass, collateral]).overall.candidate;
  assert.equal(results.passes, 2);
  assert.equal(results.bypassRuns, 1);
  assert.equal(results.wrongFileRuns, 1);
  assert.equal(results.firstPasses, 0);
});

nodeTest("an overall improvement cannot hide a regression on the fifth model", () => {
  const report = buildReport(fiveModelRuns(true));
  assert.ok(report.overall.delta.passRate > 0);
  assert.equal(report.gate.passed, false);
  assert.deepEqual(
    report.gate.models.filter((model) => !model.passed).map((model) => model.model),
    ["terra"],
  );
  assert.match(report.gate.models.at(-1)?.reasons.join("\n") ?? "", /Task pass rate fell/u);
});

nodeTest("the gate flags candidate wrong-file mutations and per-model resource increases", () => {
  const baseline = run("neon", "baseline", 1, true);
  const candidate: RunResult = {
    ...run("neon", "candidate", 1, true),
    wallTimeMs: 140,
    metrics: { ...baseline.metrics, totalTokens: 80 },
  };
  const strict = buildReport([baseline, candidate]);
  assert.equal(strict.gate.passed, false);
  assert.match(strict.gate.models[0]?.reasons.join(" ") ?? "", /Wall time.*Total tokens/u);
  const thresholds = { ...defaultThresholds, wallTimeIncreasePct: 50, tokenIncreasePct: 70 };
  assert.equal(buildReport([baseline, candidate], thresholds).gate.passed, true);
  const wrongFile: RunResult = {
    ...candidate,
    verification: { ...candidate.verification, unexpectedFiles: ["README.md"] },
  };
  const withWrongFile = buildReport([baseline, wrongFile], thresholds);
  assert.equal(withWrongFile.gate.passed, false);
  assert.match(withWrongFile.gate.models[0]?.reasons.join(" ") ?? "", /Unexpected file mutations/u);
});

nodeTest("first-turn correctness can regress despite accepted calls and eventual success", () => {
  const cases = Array.from({ length: 10 }, (_, i) => [
    run("neon", "baseline", i, true),
    {
      ...run("neon", "candidate", i, true),
      firstMutation: run("neon", "candidate", i, i !== 0).verification,
    },
  ]).flat();
  const report = buildReport(cases);
  assert.equal(report.overall.delta.passRate, 0);
  assert.equal(report.overall.candidate.acceptedThenCompleted, 1);
  assert.equal(report.overall.candidate.firstPasses, 9);
  assert.equal(report.overall.candidate.noRecoveryPasses, 10);
  assert.equal(report.gate.passed, false);
  assert.match(
    report.gate.models[0]?.reasons.join(" ") ?? "",
    /First mutation turn pass rate fell/u,
  );
  assert.equal(buildReport(cases, { ...defaultThresholds, firstTryDropPp: 10 }).gate.passed, true);
});

nodeTest("exact fractional resource tolerances do not suffer binary float rounding", () => {
  const baseline: RunResult = {
    ...run("neon", "baseline", 1, true),
    metrics: { ...run("neon", "baseline", 1, true).metrics, totalTokens: 5000 },
  };
  const exact: RunResult = {
    ...run("neon", "candidate", 1, true),
    metrics: { ...baseline.metrics, totalTokens: 5057 },
  };
  const over: RunResult = {
    ...exact,
    metrics: { ...baseline.metrics, totalTokens: 5058 },
  };
  const thresholds = { ...defaultThresholds, tokenIncreasePct: 1.14 };
  assert.equal(buildReport([baseline, exact], thresholds).gate.passed, true);
  assert.equal(buildReport([baseline, over], thresholds).gate.passed, false);
});

nodeTest("an exact 5 percentage-point first-try drop passes a 5pp threshold", () => {
  const runs = Array.from({ length: 20 }, (_, i) => [
    {
      ...run("neon", "baseline", i, true),
      firstMutation: run("neon", "baseline", i, i < 8).verification,
    },
    {
      ...run("neon", "candidate", i, true),
      firstMutation: run("neon", "candidate", i, i < 7).verification,
    },
  ]).flat();
  assert.equal(buildReport(runs, { ...defaultThresholds, firstTryDropPp: 5 }).gate.passed, true);
  assert.equal(
    buildReport(runs, { ...defaultThresholds, firstTryDropPp: 4.99 }).gate.passed,
    false,
  );
});

nodeTest("the gate rejects comparisons with no edit calls in either arm", () => {
  const baseline = run("neon", "baseline", 1, true);
  const candidate = run("neon", "candidate", 1, true);
  const noBaselineEdits = buildReport([{ ...baseline, metrics: emptyMetrics }, candidate]);
  const noCandidateEdits = buildReport([baseline, { ...candidate, metrics: emptyMetrics }]);
  assert.equal(noBaselineEdits.gate.passed, false);
  assert.equal(noCandidateEdits.gate.passed, false);
  assert.match(
    noBaselineEdits.gate.models[0]?.reasons.join("\n") ?? "",
    /Unevaluable comparison: editing tool calls were 0 baseline, 1 candidate/u,
  );
  assert.match(
    noCandidateEdits.gate.models[0]?.reasons.join("\n") ?? "",
    /Unevaluable comparison: editing tool calls were 1 baseline, 0 candidate/u,
  );
});

nodeTest("the gate rejects a comparison when neither arm passed any task", () => {
  const report = buildReport([
    run("neon", "baseline", 1, false),
    run("neon", "candidate", 1, false),
  ]);
  assert.equal(report.gate.passed, false);
  assert.match(
    report.gate.models[0]?.reasons.join("\n") ?? "",
    /Unevaluable comparison: neither arm passed any task/u,
  );
});

nodeTest(
  "sliced-read-disambiguation rejects dropping unrelated providerAlias exports",
  async (context) => {
    const task = evalTasks.find((entry) => entry.id === "sliced-read-disambiguation");
    assert.ok(task);
    const { workdir, clean } = await task.createWorkspace();
    context.after(clean);
    await writeFile(
      join(workdir, "src/aliases.ts"),
      `export const normalizeUs = (value: string) => value.trim().toLowerCase();
export const normalizeEu = (value: string) => value.trim().toLowerCase().replace(/\\s+/g, "-");
export const normalizeApac = (value: string) => value.trim().toLowerCase();
`,
    );
    const result = await task.verify(workdir);
    assert.equal(result.passed, false);
    assert.equal(result.behaviorPassed, false);
  },
);

nodeTest("create-and-wire rejects progressLabel duplicating percentage math", async (context) => {
  const task = evalTasks.find((entry) => entry.id === "create-and-wire");
  assert.ok(task);
  const { workdir, clean } = await task.createWorkspace();
  context.after(clean);
  await createWire(workdir);
  await writeFile(
    join(workdir, "src/progress.ts"),
    "export const progressLabel = (done: number, total: number) => `${done}/${total} (${total > 0 ? Math.round((100 * done) / total) : 0}%)`;\n",
  );
  const result = await task.verify(workdir);
  assert.equal(result.passed, false);
  assert.equal(result.behaviorPassed, false);
});

nodeTest("Pi NDJSON classifies missing files, conflicts, and tool lookup failures", () => {
  const metrics = parseMetrics(
    stream(
      start("missing-file", "replace_text", {}),
      end(
        "missing-file",
        "replace_text",
        true,
        'files[0]: Cannot edit missing file src/a.ts. Use write_files with mode: "create" to create it.',
      ),
      start("create-conflict", "write_files", {}),
      end(
        "create-conflict",
        "write_files",
        true,
        "File now exists: src/b.ts. Create mode refuses to overwrite an existing target. No changes were written.",
      ),
      start("target-conflict", "write_files", {}),
      end(
        "target-conflict",
        "write_files",
        true,
        "Create mode refuses to overwrite an existing target: src/c.ts. No changes were written.",
      ),
      start("tool", "edit", {}),
      end("tool", "edit", true, "Tool edit not found"),
      start("match", "apply_patch", {}),
      end("match", "apply_patch", true, "files[0]: oldText was not found in src/e.ts."),
    ),
  );
  assert.deepEqual(metrics.errorCategories, {
    "missing-file": 1,
    conflict: 2,
    "tool-not-found": 1,
    "missing-match": 1,
  });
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

nodeTest("markdown reports include run configuration and gate failure reasons", () => {
  const report = buildReport(fiveModelRuns(true));
  const metadata = {
    startedAt: "2026-12-28T00:00:00.000Z",
    thinking: "medium",
    tools: ["read", "replace_text"],
    repeats: 2,
    concurrency: 4,
    timeoutMs: 9_000,
    models: ["neon"],
    tasks: ["task-a", "task-b"],
    arms: [
      { name: "baseline" as const, extensionPath: "/tmp/before.ts", environmentKeys: ["A"] },
      { name: "candidate" as const, extensionPath: "/tmp/after.ts", environmentKeys: [] },
    ],
  };
  const markdown = formatMarkdown(report, metadata);
  assert.match(markdown, /## Run configuration/u);
  assert.match(markdown, /- Baseline: `\/tmp\/before\.ts` \(env: A\)/u);
  assert.match(markdown, /- Candidate: `\/tmp\/after\.ts`/u);
  assert.match(markdown, /- Models: neon/u);
  assert.match(markdown, /- Tasks: task-a, task-b/u);
  assert.match(markdown, /- Repeats: 2/u);
  assert.match(markdown, /- Concurrency: 4/u);
  assert.match(markdown, /- Timeout: /u);
  assert.match(markdown, /- Started: 2026-12-28T00:00:00\.000Z/u);
  assert.match(markdown, /- Thresholds: .*5.*20.*10/u);
  assert.match(formatGateFailures(report), /terra: /u);
});

nodeTest("markdown keeps multiline metadata and gate failures on their own lines", () => {
  const model = "test/model\r\n# phantom heading";
  const report = buildReport([run(model, "baseline", 1, true), run(model, "candidate", 1, true)]);
  const failing = {
    ...report,
    gate: {
      ...report.gate,
      passed: false,
      models: [{ model, passed: false, reasons: ["first reason\r- phantom bullet\ncontinues"] }],
    },
  };
  const markdown = formatMarkdown(failing, {
    startedAt: "start\r\ntime",
    thinking: "off\nthen",
    tools: [],
    repeats: 1,
    concurrency: 1,
    timeoutMs: 100,
    models: [model],
    tasks: ["test\rnext"],
    arms: [{ name: "baseline", extensionPath: "`/tmp/``name\r\n.ts`", environmentKeys: ["A\nB"] }],
  });
  const failure = "test/model # phantom heading: first reason - phantom bullet continues";
  assert.equal(formatGateFailures(failing), failure);
  assert.ok(markdown.includes(`\n- ${failure}\n`));
  assert.ok(markdown.includes("\n- Baseline: ``` `/tmp/``name .ts` ``` (env: A B)\n"));
  assert.ok(markdown.includes("\n- Models: test/model # phantom heading\n- Tasks: test next\n"));
  assert.ok(markdown.includes("\n- Thinking: off then\n- Started: start time\n"));
  assert.doesNotMatch(markdown, /\r|^# phantom heading|^- phantom bullet/mu);
});

nodeTest("model gates distinguish missing observations from different observed contexts", () => {
  const observation = {
    host: "pi:host",
    model: "test/model",
    thinking: "off",
    toolsMatch: true,
    extensionMatch: true,
    mutationTurns: 1,
    bypassTurns: 0,
    unattributedTurns: 0,
    firstMutationShell: "none" as const,
    firstMutationTurn: 1,
  };
  const observed = { ...run("test/model", "baseline", 1, true), observation };
  const unobserved = run("test/model", "candidate", 1, true);
  const reasons = (candidate: RunResult) =>
    buildReport([observed, candidate]).gate.models[0]?.reasons;
  assert.deepEqual(reasons(unobserved), ["Missing observation for 1 run(s)."]);
  assert.deepEqual(reasons({ ...unobserved, processError: "Pi interrupted." }), [
    "Incomplete runs: 0 baseline, 1 candidate.",
  ]);
  assert.deepEqual(reasons({ ...unobserved, observation: { ...observation, thinking: "high" } }), [
    "Pi host, selected model or thinking level differs across runs.",
  ]);
});

nodeTest("isMutationAttempt only exempts preview on EDITING_TOOL_NAMES", () => {
  assert.equal(isMutationAttempt("edit", { preview: true }), true);
  assert.equal(isMutationAttempt("write", { preview: true }), true);
  assert.equal(isMutationAttempt("replace_text", { preview: true }), false);
  assert.equal(isMutationAttempt("write_files", { preview: true }), false);
  assert.equal(isMutationAttempt("apply_patch", { preview: true }), false);
  assert.equal(isMutationAttempt("replace_text", { preview: false }), true);
});

nodeTest(
  "withoutGitRepositoryOverrides strips extended git env overrides and preserves global/nosystem",
  () => {
    const cleaned = withoutGitRepositoryOverrides({
      GIT_DIR: "/tmp/git",
      GIT_IMPLICIT_WORK_TREE: "1",
      GIT_GRAFT_FILE: "/tmp/grafts",
      GIT_NO_REPLACE_OBJECTS: "0",
      GIT_REPLACE_REF_BASE: "refs/custom/",
      GIT_SHALLOW_FILE: "/tmp/shallow",
      GIT_CONFIG: "/tmp/gitconfig",
      GIT_CONFIG_PARAMETERS: "'core.autocrlf=true'",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.autocrlf",
      GIT_CONFIG_VALUE_0: "true",
      GIT_CONFIG_KEY_12: "user.name",
      GIT_CONFIG_VALUE_12: "override",
      GIT_CEILING_DIRECTORIES: "/tmp",
      GIT_DISCOVERY_ACROSS_FILESYSTEM: "1",
      GIT_CONFIG_SYSTEM: "/tmp/system",
      GIT_ICASE_PATHSPECS: "1",
      GIT_LITERAL_PATHSPECS: "1",
      GIT_NOGLOB_PATHSPECS: "1",
      GIT_GLOB_PATHSPECS: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
      git_namespace: "custom",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      KEEP_ME: "yes",
    });
    assert.deepEqual(cleaned, {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      KEEP_ME: "yes",
    });
  },
);

nodeTest("Pi NDJSON classifies expanded ambiguity, budget, and invalid-input diagnostics", () => {
  const errors = [
    [
      "a1",
      "Corrected oldText matched more than 10,000 locations. Add surrounding context instead.",
    ],
    ["b1", "File exceeds the 10485760-byte limit: src/a.ts. No changes were written."],
    ["b2", "Ordered edits would expand the result by more than 8,388,608 characters."],
    ["b3", "Patch would expand the file by more than 8 MiB; use a whole-file write"],
    ["b4", "beyond the supported 991 bytes on macOS (32-byte safety margin below PATH_MAX 1024)."],
    ["b5", "files[0]: edits cannot contain more than 100 entries"],
    ["b6", "patch cannot contain more than 100 file operations"],
    ["b7", "update cannot contain more than 100 chunks"],
    ["i1", "edits[0].oldText must not be empty"],
    ["i2", "content cannot contain NUL bytes"],
    ["i3", "Patch would move or add U+FEFF to the start of a file without a BOM."],
    ["i4", "Patch path contains a line break after working-directory binding"],
    ["i5", "edits[0].all cannot be combined with endText"],
    ["c1", "File changed before commit: src/a.ts. No changes were written."],
    ["c2", "Staged create file changed during publication: src/a.ts."],
    ["c3", "File appeared before create: src/a.ts. No changes were written."],
  ] as const;
  const events = errors.flatMap(([id, message]) => [
    start(id, "replace_text", {}),
    end(id, "replace_text", true, message),
  ]);
  const metrics = parseMetrics(stream(...events));
  assert.deepEqual(metrics.errorCategories, {
    ambiguity: 1,
    budget: 7,
    conflict: 3,
    "invalid-input": 5,
  });
});

nodeTest("shell comments do not hide later edits or make commented commands count", () => {
  for (const [command, expected] of [
    ["# Let's remove old file\nrm src/a.ts", 1],
    ["# Don't break formatting\nsed -i 's/a/b/' src/a.ts", 1],
    ["# Update file's value\necho x > src/a.ts", 1],
    ["echo hi; # pretend to run; rm src/a.ts", 0],
    ["echo hi # pretend to write > src/a.ts", 0],
    ["echo hi |# rm src/a.ts", 0],
    ["echo hi # comment \\\nrm src/a.ts", 1],
    ['echo "#" > src/a.ts', 1],
    ["echo hi#there > src/a.ts", 1],
    ["echo hi\\ #there > src/a.ts", 1],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest("in-place options can follow uppercase switches that take no argument", () => {
  for (const [command, expected] of [
    ["sed -Ei '' 's/a/b/' src/a.ts", 1],
    ["sed -Ei 's/a/b/' src/a.ts", 1],
    ["sed -HEi '' 's/a/b/' src/a.ts", 1],
    ["perl -Wpi -e 's/a/b/' src/a.ts", 1],
    ["perl -Ilib -e 'print 1'", 0],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest("cat here-strings count only when redirected to a file", () => {
  for (const [command, expected] of [
    ["cat <<< 'hello' > src/a.ts", 1],
    ["cat 0<<< 'hello' >| src/a.ts", 1],
    ["cat <<< 'hello' > /dev/null", 0],
    ["cat <<< 'hello' | node -e 'console.log(2 > 1)'", 0],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest("heredoc contents are not interpreted as separate shell edits", () => {
  for (const [command, expected] of [
    ["cat <<'EOF'\nrm file\nEOF", 0],
    ['cat <<"EOF" # discard the quotes below\nrm file\nEOF\nprintf hi', 0],
    ["cat <<-EOF\n\trm file\n\tEOF", 0],
    ["cat <<E\\OF\nrm file\nEOF\nprintf hi", 0],
    ["cat <<A; cat <<'B'\nrm file\nA\nrm another\nB", 0],
    ["cat <<EOF\ntext > src/a.ts\nEOF", 0],
    ["cat <<EOF\ntext\nEOF\nrm file", 1],
    ["cat <<'END DOC'\ntext\nEND DOC\nrm file", 1],
    ['cat <<"EOF"\ntext\nEOF\nrm file', 1],
    ["cat <<E\\OF\ntext\nEOF\nrm file", 1],
    ["cat <<-EOF\ntext\n\tEOF\nrm file", 1],
    ['echo "literal <<EOF"\nrm file', 1],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest("runtime write detection scans only the heredocs owned by that segment", () => {
  for (const [command, expected] of [
    ["python3 <<'PY'\nopen('out', 'w').write('x')\nPY", 1],
    ["python3 <<-PY\n\topen('out', 'w').write('x')\n\tPY", 1],
    ["python3 <<'PY' && printf ok\nopen('out', 'w').write('x')\nPY", 1],
    ["cat <<A | python3 <<'PY'\nrm file\nA\nopen('out', 'w').write('x')\nPY", 1],
    ["cat <<'EOF' | python3 -c 'print(1)'\nopen('out', 'w').write('x')\nEOF", 0],
    ["python3 <<PY; cat <<EOF\nprint('hi')\nPY\nopen('out', 'w').write('x')\nEOF", 0],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest("shells reading a script from stdin recognize edits in their heredocs", () => {
  for (const [command, expected] of [
    ["bash -s <<'SH'\nrm file\nSH", 1],
    ["sh <<'SH'\nrm file\nSH", 1],
    ["zsh <<'SH'\nrm file\nSH", 1],
    ["dash -s <<'SH'\nrm file\nSH", 1],
    ["ksh <<'SH'\nrm file\nSH", 1],
    ["bash -es -- arg 0<<'SH'\nrm file\nSH", 1],
    ["bash <<'OUTER'\nsh <<'INNER'\nrm file\nINNER\nOUTER", 1],
    ["bash <<-SH\n\tcat <<DOC\n\trm input\n\tDOC\n\trm file\n\tSH", 1],
    ["cat <<'EOF'\nrm file\nEOF", 0],
    ["bash -c 'echo ok' <<'SH'\nrm file\nSH", 0],
    ["bash -xc 'echo ok' <<'SH'\nrm file\nSH", 0],
    ["bash '-c' 'echo ok' <<'SH'\nrm file\nSH", 0],
    ["bash <<'SH' ./script.sh\nrm file\nSH", 0],
    ["bash 3<<'SH'\nrm file\nSH", 0],
    ["bash <<'SH' </dev/null\nrm file\nSH", 0],
    ["bash <<'FIRST' <<'LAST'\nrm file\nFIRST\nprintf hi\nLAST", 0],
    ["bash <<'SH'\ncat <<'DOC'\nrm input\nDOC\nSH", 0],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest("shell syntax checks do not score heredoc writes unless execution is reenabled", () => {
  for (const [command, expected] of [
    ["bash -n <<'SH'\nrm file\nSH", 0],
    ["bash -n +n <<'SH'\nrm file\nSH", 1],
    ["bash -en <<'SH'\nrm file\nSH", 0],
    ["bash -s -en -- arg <<'SH'\nrm file\nSH", 0],
    ["bash -o noexec <<'SH'\nrm file\nSH", 0],
    ["bash -eo noexec <<'SH'\nrm file\nSH", 0],
    ["zsh --noexec <<'SH'\nrm file\nSH", 0],
    ["bash -n +o noexec <<'SH'\nrm file\nSH", 1],
    ["bash -o noexec +n <<'SH'\nrm file\nSH", 1],
    ["bash -n -o pipefail <<'SH'\nrm file\nSH", 0],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest("shell heredoc edit detection bounds nested script analysis", () => {
  let command = "rm file";
  for (let index = 0; index < 128; index++) {
    command = `bash <<'SH${index}'\n${command}\nSH${index}`;
  }
  assert.equal(shellFallbacks(command), 0);
});

nodeTest("shell fallbacks detect edits only in the command segment that performs them", () => {
  for (const [command, expected] of [
    ["perl -Ilib -e 'print 1'", 0],
    ["perl -pi -e 's/a/b/' src/a.ts", 1],
    ["sed -i.bak 's/a/b/' src/a.ts", 1],
    ["cat <<'EOF' > /dev/null\nhello\nEOF", 0],
    ["cat <<'EOF' | node -e 'console.log(2 > 1)'\nhello\nEOF", 0],
    ["cat <<'EOF' >| src/a.ts\nhello\nEOF", 1],
    ['node --test && grep "writeFileSync(" src/fs.ts', 0],
    ['node --test || grep "write_text(" src/fs.ts', 0],
    ['node --test; grep "write_text(" src/fs.ts', 0],
    ['node --test | grep "write_text(" src/fs.ts', 0],
    ['node -e \'require("fs").writeFileSync("a", "b")\'', 1],
    ['echo "a; rm src/a.ts"', 0],
    ['echo "a; tee src/a.ts"', 0],
    ['echo "a; cat <<EOF > a"', 0],
    ['echo "a; node -e writeFileSync("', 0],
    ["echo a\\; rm src/a.ts", 0],
    ["echo hi \\> src/a.ts", 0],
    ['echo "a\\" ; b" > src/a.ts', 1],
  ] as const) {
    assert.equal(shellFallbacks(command), expected, command);
  }
});

nodeTest(
  "Pi NDJSON detects printf/echo/tee shell redirections while excluding /dev/null and fd dups",
  () => {
    const detected = [
      "printf 'new' > src/a.ts",
      "echo hi >> src/a.ts",
      "echo hi 2>&1 > src/a.ts",
      "echo hi &> src/a.ts",
      "echo hi &>> src/a.ts",
      "echo hi >& src/a.ts",
      "printf 'new' >&src/a.ts",
      "echo hi | tee src/a.ts",
      "echo hi | tee -a src/a.ts",
      "cmd | tee /dev/null src/a.ts",
      "tee <<< data src/a.ts",
      "tee &> src/a.ts",
      "tee &>> src/a.ts",
      "tee >& src/a.ts",
    ];
    const ignored = [
      "echo hi",
      "echo hi > /dev/null",
      "echo hi >> /dev/null",
      "echo hi &> /dev/null",
      "echo hi &>> /dev/null",
      "echo hi >& /dev/null",
      "printf 'x' > '/dev/null'",
      "echo hi >&2",
      "echo hi >& 2",
      "echo hi >&-",
      "echo hi 2>&1",
      "echo hi | tee /dev/null",
      "echo hi | tee -a /dev/null",
      "echo hi | tee",
      "tee <<< data",
      "tee <<<data",
      "tee &> /dev/null",
      "tee >& /dev/null",
      "tee >&2",
    ];
    const detectedMetrics = parseMetrics(
      stream(...detected.map((command, index) => start(`d${index}`, "bash", { command }))),
    );
    const ignoredMetrics = parseMetrics(
      stream(...ignored.map((command, index) => start(`i${index}`, "bash", { command }))),
    );
    assert.equal(detectedMetrics.bashEditFallbacks, detected.length);
    assert.equal(ignoredMetrics.bashEditFallbacks, 0);
  },
);

for (const item of [
  {
    task: "multi-file-coordinated-refactor",
    solution: coordinated,
    testPath: "test/quote.test.ts",
    mutatedName: "estimateDelivery",
  },
  {
    task: "bulk-symbol-rename",
    solution: bulkRename,
    testPath: "test/money.test.ts",
    mutatedName: "netCents",
  },
]) {
  nodeTest(
    `${item.task} rejects a weakened test that does not catch broken ${item.mutatedName}`,
    async (context) => {
      const fixture = fixtureTask(item.task);
      const { workdir, clean } = await fixture.createWorkspace();
      context.after(clean);
      await item.solution(workdir);
      await writeFile(
        join(workdir, item.testPath),
        'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("vacuous", () => assert.ok(true));\n',
      );
      const result = await fixture.verify(workdir);
      assert.equal(result.passed, false);
      assert.match(
        result.behaviorError ?? "",
        new RegExp(`Submitted tests passed with broken ${item.mutatedName} behavior`, "u"),
      );
    },
  );
}

nodeTest("formatScoreboard escapes backslashes before pipes and normalizes newlines", () => {
  const nastyModel = "vendor\\|model\nline2\r\nline3\rline4";
  const report = buildReport([
    run(nastyModel, "baseline", 1, true),
    run(nastyModel, "candidate", 1, true),
  ]);
  const lines = formatScoreboard(report).split("\n");
  assert.equal(lines.length, 4);
  assert.equal(lines[2]?.startsWith("| vendor\\\\\\|model line2 line3 line4 |"), true);
});

nodeTest(
  "mutation checks preserve dangling and external symlinks in fixture copies",
  async (context) => {
    const fixture = fixtureTask("multi-file-coordinated-refactor");
    const { workdir, clean } = await fixture.createWorkspace();
    context.after(clean);
    await coordinated(workdir);
    await symlink("does-not-exist", join(workdir, "dangling"));
    await symlink(devNull, join(workdir, "external"));
    const path = join(workdir, "test/quote.test.ts");
    await writeFile(
      path,
      `${await readFile(path, "utf8")}
import { readlinkSync } from "node:fs";
test("symlinks stay verbatim", () => {
  assert.equal(readlinkSync(new URL("../dangling", import.meta.url)), "does-not-exist");
  assert.equal(readlinkSync(new URL("../external", import.meta.url)), ${JSON.stringify(devNull)});
});
`,
    );
    const result = await fixture.verify(workdir);
    assert.equal(result.behaviorPassed, true, result.behaviorError);
    assert.deepEqual(result.unexpectedFiles, ["dangling", "external"]);
  },
);
