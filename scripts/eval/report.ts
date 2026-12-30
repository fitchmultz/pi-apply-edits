import type {
  ArmName,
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
    partialFailures: count("partialFailures"),
    unfinishedEdits: count("unfinishedEdits"),
    toolFailures: count("toolFailures"),
    assistantMessages: count("assistantMessages"),
    assistantErrors: count("assistantErrors"),
    missingUsage: count("missingUsage"),
    cacheWriteTokens: count("cacheWriteTokens"),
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

function bypassed(run: RunResult): boolean {
  return (run.observation?.bypassTurns ?? run.metrics.bashEditFallbacks) > 0;
}

function editorOnly(run: RunResult): boolean {
  return !bypassed(run) && (run.observation?.unattributedTurns ?? 0) === 0;
}

function acceptedFirstTurn(run: RunResult): boolean {
  const firstEditorOnly =
    run.observation === undefined ? !bypassed(run) : run.observation.firstMutationShell === "none";
  return run.metrics.firstEditFailures === 0 && run.metrics.editCalls > 0 && firstEditorOnly;
}

function cleanEdits(run: RunResult): boolean {
  return run.metrics.editCalls > 0 && run.metrics.editFailures === 0 && editorOnly(run);
}

function wrongFile(run: RunResult): boolean {
  return (
    run.verification.unexpectedFiles.length > 0 ||
    (run.firstMutation?.unexpectedFiles.length ?? 0) > 0
  );
}

function summarize(runs: readonly RunResult[]): ArmAggregate {
  const passes = runs.filter((run) => run.passed).length;
  const unattributed = runs.filter((run) => (run.observation?.unattributedTurns ?? 0) > 0);
  const metrics = combineMetrics(runs);
  const firstPasses = runs.filter(
    (run) => run.firstMutation?.passed === true && acceptedFirstTurn(run),
  ).length;
  const incompleteUsageRuns = runs.filter((run) => !run.metrics.usageComplete).length;
  const observedTokensPerSuccess = passes > 0 ? metrics.totalTokens / passes : null;
  return {
    runs: runs.length,
    passes,
    passRate: runs.length === 0 ? 0 : passes / runs.length,
    firstPasses,
    firstPassRate: runs.length === 0 ? null : firstPasses / runs.length,
    noRecoveryPasses: runs.filter((run) => run.passed && cleanEdits(run)).length,
    recovered: runs.filter((run) => run.passed && editorOnly(run) && run.metrics.editFailures > 0)
      .length,
    recoveredPartial: runs.filter(
      (run) => run.passed && editorOnly(run) && run.metrics.partialFailures > 0,
    ).length,
    bypassRuns: runs.filter(bypassed).length,
    shellAssistedPasses: runs.filter((run) => run.passed && bypassed(run)).length,
    unattributedRuns: unattributed.length,
    unattributedPasses: unattributed.filter((run) => run.passed).length,
    acceptedButIncorrect: runs.filter(
      (run) => run.processError === undefined && !run.verification.passed && cleanEdits(run),
    ).length,
    acceptedThenCompleted: runs.filter(
      (run) =>
        run.passed &&
        editorOnly(run) &&
        run.firstMutation?.passed === false &&
        acceptedFirstTurn(run),
    ).length,
    incompleteUsageRuns,
    tokensPerSuccess: incompleteUsageRuns === 0 ? observedTokensPerSuccess : null,
    observedTokensPerSuccess,
    wrongFileRuns: runs.filter(wrongFile).length,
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
      firstPassRate:
        candidate.firstPassRate === null || baseline.firstPassRate === null
          ? null
          : candidate.firstPassRate - baseline.firstPassRate,
      tokensPerSuccess:
        candidate.tokensPerSuccess === null || baseline.tokensPerSuccess === null
          ? null
          : candidate.tokensPerSuccess - baseline.tokensPerSuccess,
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
  const { runs: beforeCalls, firstPasses: beforeSuccesses } = baseline;
  const { runs: afterCalls, firstPasses: afterSuccesses } = candidate;
  const scaledDrop = 100 * (beforeSuccesses * afterCalls - afterSuccesses * beforeCalls);
  if (scaledDrop <= 0) {
    return [];
  }
  const limit = decimalRatio(allowed);
  if (BigInt(scaledDrop) * limit.den <= limit.num * BigInt(beforeCalls) * BigInt(afterCalls)) {
    return [];
  }
  return [
    `First mutation turn pass rate fell from ${percent(baseline.firstPassRate)} to ${percent(candidate.firstPassRate)} (allowed drop: ${allowed} pp).`,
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
  if (baseline.incompleteUsageRuns + candidate.incompleteUsageRuns > 0) {
    reasons.push("Incomplete provider usage; measured tokens are a lower bound.");
  }
  const contexts = new Set<string>();
  let missingObservations = 0;
  for (const { observation, processError } of runs) {
    if (observation !== undefined) {
      contexts.add(JSON.stringify([observation.host, observation.model, observation.thinking]));
    } else if (processError === undefined) {
      missingObservations++;
    }
  }
  if (contexts.size > 1) {
    reasons.push("Pi host, selected model or thinking level differs across runs.");
  }
  if (contexts.size > 0 && missingObservations > 0) {
    reasons.push(`Missing observation for ${missingObservations} run(s).`);
  }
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

function tokens(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(1);
}

function oneLine(value: string): string {
  return value.replace(/\r\n?|\n/gu, " ");
}

function escapeTableCell(value: string): string {
  return oneLine(value.replaceAll("\\", "\\\\").replaceAll("|", "\\|"));
}

function scoreboardRow(
  label: string,
  { baseline, candidate }: Comparison,
  passed: boolean,
): string {
  const pair = (value: (arm: ArmAggregate) => string | number) =>
    `${value(baseline)} → ${value(candidate)}`;
  return [
    `| ${escapeTableCell(label)}`,
    pair((arm) => `${arm.passes}/${arm.runs}`),
    pair((arm) => percent(arm.firstPassRate)),
    pair((arm) => arm.noRecoveryPasses),
    pair((arm) => arm.shellAssistedPasses),
    pair((arm) => `${arm.unattributedPasses}/${arm.unattributedRuns}`),
    pair((arm) => arm.metrics.retryCount),
    pair((arm) => tokens(arm.tokensPerSuccess)),
    pair((arm) => arm.wrongFileRuns),
    pair((arm) => arm.wallTimeMs),
    pair((arm) => arm.metrics.totalTokens),
    pair((arm) => arm.metrics.costUsd.toFixed(4)),
    passed ? "PASS |" : "FAIL |",
  ].join(" | ");
}

export function formatScoreboard(report: EvalReport): string {
  const failed = new Set(
    report.gate.models.filter((gate) => !gate.passed).map((gate) => gate.model),
  );
  return [
    "| Model | Tasks passed | First turn correct | No edit failures | Shell-assisted passes | Unattributed passed/total | Retries | Tokens/success | Wrong-file runs | Total wall time (ms) | Total tokens | Cost (USD) | Gate |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ...report.models.map((model) => scoreboardRow(model.model, model, !failed.has(model.model))),
    scoreboardRow("**Overall**", report.overall, report.gate.passed),
  ].join("\n");
}

function gateFailureLines(report: EvalReport): string[] {
  return report.gate.models
    .filter((model) => !model.passed)
    .flatMap((model) =>
      model.reasons.map((reason) => `${oneLine(model.model)}: ${oneLine(reason)}`),
    );
}

export function formatGateFailures(report: EvalReport): string {
  return gateFailureLines(report).join("\n");
}

function inlineCode(value: string): string {
  const content = oneLine(value);
  let length = 1;
  for (const match of content.matchAll(/`+/gu)) {
    length = Math.max(length, match[0].length + 1);
  }
  const fence = "`".repeat(length);
  const padding = /^`|`$|^ .*[^ ].* $/u.test(content) ? " " : "";
  return `${fence}${padding}${content}${padding}${fence}`;
}

function configurationLines(report: EvalReport, metadata: EvalRunMetadata): string[] {
  const { firstTryDropPp, wallTimeIncreasePct, tokenIncreasePct } = report.gate.thresholds;
  const list = (items: readonly string[]): string => items.map(oneLine).join(", ");
  const armLine = (label: string, name: ArmName): string => {
    const arm = metadata.arms.find((entry) => entry.name === name);
    const environment =
      arm !== undefined && arm.environmentKeys.length > 0
        ? ` (env: ${list(arm.environmentKeys)})`
        : "";
    return `- ${label}: ${inlineCode(arm?.extensionPath ?? "n/a")}${environment}`;
  };
  return [
    "## Run configuration",
    "",
    armLine("Baseline", "baseline"),
    armLine("Candidate", "candidate"),
    `- Models: ${list(metadata.models)}`,
    `- Tasks: ${list(metadata.tasks)}`,
    `- Repeats: ${metadata.repeats}`,
    `- Concurrency: ${metadata.concurrency}`,
    `- Timeout: ${metadata.timeoutMs} ms`,
    `- Thinking: ${oneLine(metadata.thinking)}`,
    `- Started: ${oneLine(metadata.startedAt)}`,
    `- Thresholds: first-try drop ≤ ${firstTryDropPp} pp, wall time increase ≤ ${wallTimeIncreasePct}%, tokens increase ≤ ${tokenIncreasePct}%`,
    "",
  ];
}

export function formatMarkdown(report: EvalReport, metadata: EvalRunMetadata): string {
  const { firstTryDropPp, wallTimeIncreasePct, tokenIncreasePct } = report.gate.thresholds;
  const failures = gateFailureLines(report).map((line) => `- ${line}`);
  return [
    "# Pi editing tools A/B evaluation",
    "",
    "Scores show baseline → candidate. The overall gate requires every model to pass.",
    "First turn correct grades only the first mutation turn: the workspace must pass without failed edits or shell changes. No edit failures counts completed editor-only tasks, including staged work.",
    "Shell changes overlapping an editor are unattributed. Tasks passed includes shell-assisted and unattributed completions.",
    "Tokens/success divides all reported tokens (including failures and cache) by completed tasks. Missing usage or zero completions gives n/a.",
    "",
    ...configurationLines(report, metadata),
    formatScoreboard(report),
    "",
    "## Regression gate",
    "",
    "Both arms must make editing tool calls, and at least one arm must pass a task on each model.",
    `Allowed per model: no pass-rate drop or unexpected file mutations, at most ${firstTryDropPp} percentage points of first-turn pass-rate loss, ${wallTimeIncreasePct}% more wall time, and ${tokenIncreasePct}% more tokens.`,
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
  // Keep the oracle's mismatch details alongside CLI and provider diagnostics.
  function reportField(key: string, value: unknown): unknown {
    if (key.endsWith("Error") && typeof value === "string") {
      return value.replaceAll(
        /(?:\bBearer\s+\S+|\bsk-[\w-]+|\bAIza[\w-]+|(?:api[_ -]?key|access[_ -]?token|authorization|password)["']?\s*[:=].*)/giu,
        "[redacted]",
      );
    }
    return value;
  }
  return `${JSON.stringify({ metadata, ...report, runs }, reportField, 2)}\n`;
}
