import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { parseMetrics } from "../scripts/eval/metrics.ts";
import {
  buildReport,
  defaultThresholds,
  formatGateFailures,
  formatMarkdown,
  formatScoreboard,
} from "../scripts/eval/report.ts";
import type { ArmName, RunResult } from "../scripts/eval/types.ts";

const fiveModels = ["neon", "carbon", "hydrogen", "sol", "terra"];
const emptyMetrics = parseMetrics("");

function run(model: string, arm: ArmName, runIndex: number, passed: boolean): RunResult {
  const verification = { passed, behaviorPassed: passed, unexpectedFiles: [], missingEdits: [] };
  return {
    model,
    arm,
    runIndex,
    task: "single-file-multi-hunk",
    passed,
    wallTimeMs: 100,
    verification,
    firstMutation: verification,
    metrics: {
      ...emptyMetrics,
      usageComplete: true,
      editCalls: 1,
      firstTryEditCalls: 1,
      firstTryEditSuccesses: passed ? 1 : 0,
      totalTokens: 50,
    },
  };
}

function fiveModelRuns(regressed: boolean): RunResult[] {
  return fiveModels.flatMap((model) => [
    run(model, "baseline", 1, true),
    run(model, "baseline", 2, model === "terra"),
    run(model, "candidate", 1, true),
    run(model, "candidate", 2, model !== "terra" || !regressed),
  ]);
}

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

nodeTest("the gate rejects unevaluable comparisons with no edits or no passing tasks", () => {
  const baseline = run("neon", "baseline", 1, true);
  const candidate = run("neon", "candidate", 1, true);
  const noBaselineEdits = buildReport([{ ...baseline, metrics: emptyMetrics }, candidate]);
  const noCandidateEdits = buildReport([baseline, { ...candidate, metrics: emptyMetrics }]);
  const neitherPassed = buildReport([
    run("neon", "baseline", 1, false),
    run("neon", "candidate", 1, false),
  ]);
  assert.equal(noBaselineEdits.gate.passed, false);
  assert.equal(noCandidateEdits.gate.passed, false);
  assert.equal(neitherPassed.gate.passed, false);
  assert.match(
    noBaselineEdits.gate.models[0]?.reasons.join("\n") ?? "",
    /Unevaluable comparison: editing tool calls were 0 baseline, 1 candidate/u,
  );
  assert.match(
    noCandidateEdits.gate.models[0]?.reasons.join("\n") ?? "",
    /Unevaluable comparison: editing tool calls were 1 baseline, 0 candidate/u,
  );
  assert.match(
    neitherPassed.gate.models[0]?.reasons.join("\n") ?? "",
    /Unevaluable comparison: neither arm passed any task/u,
  );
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
