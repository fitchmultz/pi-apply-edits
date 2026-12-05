import type {
  ArmAggregate,
  Comparison,
  EvalReport,
  EvalRunMetadata,
  GateThresholds,
  MetricTotals,
  ModelAggregate,
  ModelGateResult,
  RunResult,
} from "./types.ts";

export const defaultThresholds: GateThresholds = {
  firstTryDropPp: 5,
  wallTimeIncreasePct: 20,
  tokenIncreasePct: 10,
};

function sum(runs: readonly RunResult[], metric: (run: RunResult) => number): number {
  return runs.reduce((total, run) => total + metric(run), 0);
}

type Breakdown = "toolBreakdown" | "errorCategories";

function combineBreakdown(
  runs: readonly RunResult[],
  key: Breakdown,
  weight: (run: RunResult) => number,
): Readonly<Record<string, number>> {
  const totals = new Map<string, number>();
  for (const run of runs) {
    for (const [name, count] of Object.entries(run.metrics[key])) {
      totals.set(name, (totals.get(name) ?? 0) + count * weight(run));
    }
  }
  return Object.fromEntries(totals);
}

function combineMetrics(
  runs: readonly RunResult[],
  weight: (run: RunResult) => number = () => 1,
): MetricTotals {
  const count = (key: Exclude<keyof MetricTotals, Breakdown>): number =>
    sum(runs, (run) => run.metrics[key] * weight(run));
  return {
    editCalls: count("editCalls"),
    editFailures: count("editFailures"),
    firstTryEditCalls: count("firstTryEditCalls"),
    firstTryEditSuccesses: count("firstTryEditSuccesses"),
    retryCount: count("retryCount"),
    postErrorReads: count("postErrorReads"),
    bashEditFallbacks: count("bashEditFallbacks"),
    turns: count("turns"),
    inputTokens: count("inputTokens"),
    outputTokens: count("outputTokens"),
    cacheReadTokens: count("cacheReadTokens"),
    totalTokens: count("totalTokens"),
    costUsd: count("costUsd"),
    toolBreakdown: combineBreakdown(runs, "toolBreakdown", weight),
    errorCategories: combineBreakdown(runs, "errorCategories", weight),
  };
}

function summarize(runs: readonly RunResult[]): ArmAggregate {
  const passes = runs.filter((run) => run.passed).length;
  const metrics = combineMetrics(runs);
  const { firstTryEditCalls, firstTryEditSuccesses } = metrics;
  return {
    runs: runs.length,
    passes,
    passRate: runs.length === 0 ? 0 : passes / runs.length,
    firstTryAcceptance: firstTryEditCalls === 0 ? null : firstTryEditSuccesses / firstTryEditCalls,
    wrongFileRuns: runs.filter((run) => run.verification.unexpectedFiles.length > 0).length,
    processErrors: runs.filter((run) => run.processError !== undefined).length,
    wallTimeMs: sum(runs, (run) => run.wallTimeMs),
    metrics,
  };
}

function compare(runs: readonly RunResult[]): Comparison {
  const baseline = summarize(runs.filter((run) => run.arm === "baseline"));
  const candidate = summarize(runs.filter((run) => run.arm === "candidate"));
  return {
    baseline,
    candidate,
    delta: {
      passRate: candidate.passRate - baseline.passRate,
      firstTryAcceptance:
        candidate.firstTryAcceptance === null || baseline.firstTryAcceptance === null
          ? null
          : candidate.firstTryAcceptance - baseline.firstTryAcceptance,
      wrongFileRuns: candidate.wrongFileRuns - baseline.wrongFileRuns,
      wallTimeMs: candidate.wallTimeMs - baseline.wallTimeMs,
      metrics: combineMetrics(runs, (run) => (run.arm === "baseline" ? -1 : 1)),
    },
  };
}

function cellKey(run: RunResult): string {
  return JSON.stringify([run.task, run.runIndex]);
}

function isPaired(runs: readonly RunResult[], comparison: Comparison): boolean {
  const baseline = new Set(runs.filter((run) => run.arm === "baseline").map(cellKey));
  const candidate = new Set(runs.filter((run) => run.arm === "candidate").map(cellKey));
  return (
    baseline.size > 0 &&
    baseline.size === comparison.baseline.runs &&
    candidate.size === comparison.candidate.runs &&
    baseline.size === candidate.size &&
    [...baseline].every((key) => candidate.has(key))
  );
}

function percent(rate: number | null): string {
  return rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
}

function decimalRatio(value: number): { readonly num: bigint; readonly den: bigint } {
  const match = /^(-?\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(value.toString());
  if (match === null) {
    throw new Error(`Expected finite number, got ${value}`);
  }
  const [, whole = "0", frac = "", expText = "0"] = match;
  const exp = Number(expText) - frac.length;
  const digits = BigInt(`${whole}${frac}`);
  return exp >= 0
    ? { num: digits * 10n ** BigInt(exp), den: 1n }
    : { num: digits, den: 10n ** BigInt(-exp) };
}

function resourceRegression(
  name: string,
  before: number,
  after: number,
  tolerance: number,
): string[] {
  if (after <= before) {
    return [];
  }
  const a = decimalRatio(after);
  const b = decimalRatio(before);
  const t = decimalRatio(tolerance);
  if (a.num * 100n * b.den * t.den <= b.num * a.den * (100n * t.den + t.num)) {
    return [];
  }
  return [`${name} increased from ${before} to ${after} (allowed increase: ${tolerance}%).`];
}

function firstTryRegressions(model: ModelAggregate, allowed: number): string[] {
  const { baseline, candidate } = model;
  if (baseline.firstTryAcceptance === null) {
    return [];
  }
  if (candidate.firstTryAcceptance === null) {
    return ["No candidate edit attempts to compare with baseline first-try acceptance."];
  }
  const { firstTryEditCalls: beforeCalls, firstTryEditSuccesses: beforeSuccesses } =
    baseline.metrics;
  const { firstTryEditCalls: afterCalls, firstTryEditSuccesses: afterSuccesses } =
    candidate.metrics;
  const scaledDrop = 100 * (beforeSuccesses * afterCalls - afterSuccesses * beforeCalls);
  if (scaledDrop <= 0) {
    return [];
  }
  const limit = decimalRatio(allowed);
  if (BigInt(scaledDrop) * limit.den <= limit.num * BigInt(beforeCalls) * BigInt(afterCalls)) {
    return [];
  }
  return [
    `First-try edit acceptance fell from ${percent(baseline.firstTryAcceptance)} to ${percent(candidate.firstTryAcceptance)} (allowed drop: ${allowed} pp).`,
  ];
}

function taskRegressions(model: ModelAggregate, thresholds: GateThresholds): string[] {
  const { baseline, candidate } = model;
  const reasons: string[] = [];
  if (candidate.passRate < baseline.passRate) {
    reasons.push(
      `Task pass rate fell from ${percent(baseline.passRate)} to ${percent(candidate.passRate)}.`,
    );
  }
  if (candidate.wrongFileRuns > 0) {
    reasons.push(`Unexpected file mutations in ${candidate.wrongFileRuns} candidate run(s).`);
  }
  reasons.push(...firstTryRegressions(model, thresholds.firstTryDropPp));
  return reasons;
}

function checkModel(
  model: ModelAggregate,
  runs: readonly RunResult[],
  thresholds: GateThresholds,
): ModelGateResult {
  const { baseline, candidate } = model;
  const reasons = [
    ...taskRegressions(model, thresholds),
    ...resourceRegression(
      "Wall time (ms)",
      baseline.wallTimeMs,
      candidate.wallTimeMs,
      thresholds.wallTimeIncreasePct,
    ),
    ...resourceRegression(
      "Total tokens",
      baseline.metrics.totalTokens,
      candidate.metrics.totalTokens,
      thresholds.tokenIncreasePct,
    ),
  ];
  if (!isPaired(runs, model)) {
    reasons.push("Baseline and candidate lack matching, unique task runs.");
  }
  if (baseline.metrics.editCalls === 0 || candidate.metrics.editCalls === 0) {
    reasons.push(
      `Unevaluable comparison: editing tool calls were ${baseline.metrics.editCalls} baseline, ${candidate.metrics.editCalls} candidate; each arm needs an edit call.`,
    );
  }
  if (baseline.passes === 0 && candidate.passes === 0) {
    reasons.push("Unevaluable comparison: neither arm passed any task.");
  }
  if (baseline.processErrors > 0 || candidate.processErrors > 0) {
    reasons.push(
      `Incomplete runs: ${baseline.processErrors} baseline, ${candidate.processErrors} candidate.`,
    );
  }
  return { model: model.model, passed: reasons.length === 0, reasons };
}

export function buildReport(
  runs: readonly RunResult[],
  thresholds: GateThresholds = defaultThresholds,
): EvalReport {
  const byModel = Map.groupBy(runs, (run) => run.model);
  const models: ModelAggregate[] = [];
  const gates: ModelGateResult[] = [];
  for (const [model, group] of byModel) {
    const aggregate = { model, ...compare(group) };
    models.push(aggregate);
    gates.push(checkModel(aggregate, group, thresholds));
  }
  return {
    overall: compare(runs),
    models,
    gate: {
      passed: gates.length > 0 && gates.every((gate) => gate.passed),
      thresholds,
      models: gates,
    },
  };
}

function scoreboardRow(
  label: string,
  { baseline, candidate }: Comparison,
  passed: boolean,
): string {
  return `| ${label.replaceAll("|", "\\|")} | ${baseline.passes}/${baseline.runs} → ${candidate.passes}/${candidate.runs} | ${percent(baseline.firstTryAcceptance)} → ${percent(candidate.firstTryAcceptance)} | ${baseline.wrongFileRuns} → ${candidate.wrongFileRuns} | ${baseline.wallTimeMs} → ${candidate.wallTimeMs} | ${baseline.metrics.totalTokens} → ${candidate.metrics.totalTokens} | ${baseline.metrics.costUsd.toFixed(4)} → ${candidate.metrics.costUsd.toFixed(4)} | ${passed ? "PASS" : "FAIL"} |`;
}

export function formatScoreboard(report: EvalReport): string {
  const failed = new Set(
    report.gate.models.filter((gate) => !gate.passed).map((gate) => gate.model),
  );
  return [
    "| Model | Tasks passed | First-try edits accepted | Wrong-file runs | Total wall time (ms) | Total tokens | Cost (USD) | Gate |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ...report.models.map((model) => scoreboardRow(model.model, model, !failed.has(model.model))),
    scoreboardRow("**Overall**", report.overall, report.gate.passed),
  ].join("\n");
}

export function formatMarkdown(report: EvalReport): string {
  const { firstTryDropPp, wallTimeIncreasePct, tokenIncreasePct } = report.gate.thresholds;
  const failures = report.gate.models.flatMap((model) =>
    model.reasons.map((reason) => `- ${model.model}: ${reason}`),
  );
  return [
    "# Pi editing tools A/B evaluation",
    "",
    "Scores show baseline → candidate. The overall gate requires every model to pass.",
    "First-try acceptance counts non-preview edit calls before a failure on the target. Shell edits are counted separately.",
    "",
    formatScoreboard(report),
    "",
    "## Regression gate",
    "",
    "Both arms must make editing tool calls, and at least one arm must pass a task on each model.",
    `Allowed per model: no pass-rate drop or unexpected file mutations, at most ${firstTryDropPp} percentage points of first-try acceptance loss, ${wallTimeIncreasePct}% more wall time, and ${tokenIncreasePct}% more tokens.`,
    "",
    report.gate.passed
      ? "All tested models passed."
      : "The candidate did not pass the regression gate.",
    ...failures,
    "",
  ].join("\n");
}

export function formatJson(
  report: EvalReport,
  runs: readonly RunResult[],
  metadata: EvalRunMetadata,
): string {
  return `${JSON.stringify({ metadata, ...report, runs }, null, 2)}\n`;
}
