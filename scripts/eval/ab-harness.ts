#!/usr/bin/env node
import { constants } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { errorMessage } from "../../src/fs/errors.ts";
import { pinnedTools } from "./environment.ts";
import { historyTasks } from "./history.ts";
import {
  buildReport,
  defaultThresholds,
  formatGateFailures,
  formatJson,
  formatMarkdown,
  formatScoreboard,
} from "./report.ts";
import { resolvePiExecutable, runMatrix, type PlannedCell } from "./run.ts";
import { evalTasks } from "./tasks.ts";
import {
  DEFAULT_TIMEOUT_MS,
  type ArmName,
  type EvalArm,
  type EvalTask,
  type GateThresholds,
  type ModelId,
} from "./types.ts";

const defaultModels: readonly ModelId[] = [
  "google/gemini-4-neon",
  "google/gemini-4-carbon",
  "google/gemini-helium",
  "openai-codex/gpt-6.2-sol",
  "openai-codex/gpt-6.3-astra",
];
const defaultExtension = "./extensions/apply-edits.ts";
const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const developmentHistoryTasks = historyTasks.filter((task) => task.id.startsWith("history-"));
const heldOutTasks = historyTasks.filter((task) => task.id.startsWith("heldout-"));

const help = `Usage: node scripts/eval/ab-harness.ts [options]

Compare Pi editing extensions with deterministic task checks. Live runs use your Pi model credentials.

  --baseline <path>            Baseline extension (default ${defaultExtension})
  --candidate <path>           Candidate extension (default ${defaultExtension})
  --baseline-env <KEY=VAL>     Baseline-only environment override (repeatable)
  --candidate-env <KEY=VAL>    Candidate-only environment override (repeatable)
  --models <csv>               Pi model IDs (default ${defaultModels.join(",")})
  --thinking <level>           Pi thinking level (default medium)
  --tasks <csv>                Task IDs or history, all (default + history), heldout
                               Default: ${evalTasks.map((task) => task.id).join(",")}
                               History: ${developmentHistoryTasks.map((task) => task.id).join(",")}
                               Held out: ${heldOutTasks.map((task) => task.id).join(",")}
  --runs <n>                   Repeats per arm/model/task (default 1)
  --concurrency <n>            Concurrent Pi runs (default 3)
  --timeout-ms <ms>            Timeout per Pi process (default ${DEFAULT_TIMEOUT_MS})
  --out <dir>                  Report directory (default .dogfood/eval-ab/<iso-timestamp>)
  --first-try-drop-pp <n>      Maximum first mutation turn pass-rate drop in percentage points (default ${defaultThresholds.firstTryDropPp})
  --wall-time-increase-pct <n> Maximum wall time increase in percent (default ${defaultThresholds.wallTimeIncreasePct})
  --token-increase-pct <n>     Maximum total token increase in percent (default ${defaultThresholds.tokenIncreasePct})
  --dry-run                    List cells and verify untouched fixtures without invoking Pi
  --help                       Show this help
`;

function options() {
  return parseArgs({
    options: {
      baseline: { type: "string", default: defaultExtension },
      candidate: { type: "string", default: defaultExtension },
      "baseline-env": { type: "string", multiple: true, default: [] },
      "candidate-env": { type: "string", multiple: true, default: [] },
      models: { type: "string", default: defaultModels.join(",") },
      thinking: { type: "string", default: "medium" },
      tasks: { type: "string" },
      runs: { type: "string", default: "1" },
      concurrency: { type: "string", default: "3" },
      "timeout-ms": { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
      out: { type: "string" },
      "first-try-drop-pp": { type: "string", default: String(defaultThresholds.firstTryDropPp) },
      "wall-time-increase-pct": {
        type: "string",
        default: String(defaultThresholds.wallTimeIncreasePct),
      },
      "token-increase-pct": { type: "string", default: String(defaultThresholds.tokenIncreasePct) },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  }).values;
}

function positiveInteger(flag: string, raw: string): number {
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`--${flag} must be a positive integer.`);
  }
  return value;
}

function percentage(flag: string, raw: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value) || value < 0) {
    throw new Error(`--${flag} must be a nonnegative number.`);
  }
  return value;
}

function csv(flag: string, raw: string): readonly string[] {
  const values = raw.split(",").map((value) => value.trim());
  if (values.includes("") || new Set(values).size !== values.length) {
    throw new Error(`--${flag} must contain distinct, nonempty comma-separated values.`);
  }
  return values;
}

function selectTasks(raw: string | undefined): readonly EvalTask[] {
  if (raw === undefined) {
    return evalTasks;
  }
  if (raw === "history") {
    return developmentHistoryTasks;
  }
  if (raw === "all") {
    return [...evalTasks, ...developmentHistoryTasks];
  }
  if (raw === "heldout") {
    return heldOutTasks;
  }
  return csv("tasks", raw).map((id) => {
    const task = [...evalTasks, ...historyTasks].find((item) => item.id === id);
    if (task === undefined) {
      throw new Error(`Unknown task: ${id}. Run with --help for task IDs.`);
    }
    return task;
  });
}

function configureArm(name: ArmName, extensionPath: string, entries: readonly string[]): EvalArm {
  if (extensionPath.trim() === "") {
    throw new Error(`--${name} must be a nonempty path.`);
  }
  const env = Object.fromEntries(
    entries.map((entry) => {
      const equals = entry.indexOf("=");
      const key = entry.slice(0, equals);
      if (equals < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
        throw new Error(`--${name}-env requires KEY=VAL.`);
      }
      return [key, entry.slice(equals + 1)];
    }),
  );
  return { name, extensionPath: resolve(extensionPath), env };
}

function makePlan(
  arms: readonly EvalArm[],
  models: readonly ModelId[],
  tasks: readonly EvalTask[],
  runs: number,
): readonly PlannedCell[] {
  return Array.from({ length: runs }, (_, index) => index + 1).flatMap((runIndex) =>
    tasks.flatMap((definition, taskIndex) => {
      // Rotate the first model, but alternate arm order for each model independently.
      const offset = (taskIndex + runIndex - 1) % models.length;
      return [...models.slice(offset), ...models.slice(0, offset)].flatMap((model) => {
        const pair =
          (runIndex + taskIndex + models.indexOf(model)) % 2 === 1 ? arms : arms.toReversed();
        return pair.map((configuration) => ({
          arm: configuration.name,
          model,
          task: definition.id,
          runIndex,
          definition,
          configuration,
        }));
      });
    }),
  );
}

async function dryRun(
  plan: readonly PlannedCell[],
  tasks: readonly EvalTask[],
  timeoutMs: number,
): Promise<void> {
  process.stdout.write(`Planned ${plan.length} Pi runs (no model calls):\n`);
  for (const { arm, model, task, runIndex } of plan) {
    process.stdout.write(`  ${arm}\t${model}\t${task}\t${runIndex}\n`);
  }
  for (const task of tasks) {
    const workspace = await task.createWorkspace();
    try {
      const initial = await task.verify(workspace.workdir, timeoutMs);
      if (initial.passed || initial.behaviorPassed || initial.unexpectedFiles.length > 0) {
        throw new Error(`Unedited fixture failed dry-run validation: ${task.id}.`);
      }
      process.stdout.write(
        `  ${task.id}: builds; unedited workspace fails the target behavior check\n`,
      );
    } finally {
      await workspace.clean();
    }
  }
  process.stdout.write(`Validated ${tasks.length} task fixture(s) without running Pi.\n`);
}

function timeLimit(raw: string): number {
  const value = positiveInteger("timeout-ms", raw);
  // Node clamps larger setTimeout delays to 1 ms.
  if (value > 2_147_483_647) {
    throw new Error("--timeout-ms must be at most 2147483647 (Node's maximum timer delay).");
  }
  return value;
}

function thresholdsFrom(values: ReturnType<typeof options>): GateThresholds {
  return {
    firstTryDropPp: percentage("first-try-drop-pp", values["first-try-drop-pp"]),
    wallTimeIncreasePct: percentage("wall-time-increase-pct", values["wall-time-increase-pct"]),
    tokenIncreasePct: percentage("token-increase-pct", values["token-increase-pct"]),
  };
}

async function prepareOutputDirectory(out: string): Promise<void> {
  try {
    await mkdir(out, { recursive: true });
    await access(out, constants.W_OK);
  } catch (error: unknown) {
    throw new Error(`Report directory is not writable (${out}): ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

async function persistReports(
  out: string,
  reports: readonly { readonly name: string; readonly content: string }[],
): Promise<readonly string[]> {
  const failures = await Promise.all(
    reports.map(async ({ name, content }) => {
      try {
        await writeFile(join(out, name), content);
        return null;
      } catch (error: unknown) {
        return `${name}: ${errorMessage(error)}`;
      }
    }),
  );
  return failures.filter((failure): failure is string => failure !== null);
}

async function main(): Promise<void> {
  const values = options();
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  const arms = [
    configureArm("baseline", values.baseline, values["baseline-env"]),
    configureArm("candidate", values.candidate, values["candidate-env"]),
  ];
  const models = csv("models", values.models);
  const tasks = selectTasks(values.tasks);
  const repeats = positiveInteger("runs", values.runs);
  const concurrency = positiveInteger("concurrency", values.concurrency);
  const timeoutMs = timeLimit(values["timeout-ms"]);
  const thresholds = thresholdsFrom(values);
  const { thinking } = values;
  if (!thinkingLevels.includes(thinking)) {
    throw new Error(`--thinking must be one of: ${thinkingLevels.join(", ")}.`);
  }
  await Promise.all(arms.map((arm) => access(arm.extensionPath)));
  const plan = makePlan(arms, models, tasks, repeats);
  if (values["dry-run"]) {
    await dryRun(plan, tasks, timeoutMs);
    return;
  }
  const startedAt = new Date().toISOString();
  const out = resolve(values.out ?? join(".dogfood", "eval-ab", startedAt.replaceAll(":", "-")));
  await prepareOutputDirectory(out);
  const piExecutable = resolvePiExecutable();
  const controller = new AbortController();
  let interruptedSignal: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (interruptedSignal !== undefined) {
      process.exit(signal === "SIGINT" ? 130 : 143);
    }
    interruptedSignal = signal;
    process.stderr.write(`A/B evaluation: received ${signal}; stopping runs and cleaning up.\n`);
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let results: Awaited<ReturnType<typeof runMatrix>>;
  try {
    results = await runMatrix(plan, thinking, timeoutMs, concurrency, {
      signal: controller.signal,
      piExecutable,
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  const report = buildReport(results, thresholds);
  const metadata = {
    startedAt,
    thinking,
    tools: pinnedTools,
    repeats,
    concurrency,
    timeoutMs,
    models,
    tasks: tasks.map((task) => task.id),
    arms: arms.map(({ name, extensionPath, env }) => ({
      name,
      extensionPath,
      environmentKeys: Object.keys(env).toSorted(),
    })),
  };
  const scoreboard = formatScoreboard(report);
  const failures = formatGateFailures(report);
  process.stdout.write(`${failures === "" ? scoreboard : `${scoreboard}\n\n${failures}`}\n\n`);
  const writeErrors = await persistReports(out, [
    { name: "results.json", content: formatJson(report, results, metadata) },
    { name: "report.md", content: formatMarkdown(report, metadata) },
  ]);
  if (writeErrors.length > 0) {
    process.stderr.write(
      `A/B evaluation: could not write reports to ${out}: ${writeErrors.join("; ")}\n`,
    );
    process.exitCode = 1;
  } else {
    process.stdout.write(`Reports: ${out}\n`);
  }
  if (!report.gate.passed) {
    process.exitCode = 1;
  }
  if (interruptedSignal !== undefined) {
    process.exitCode = interruptedSignal === "SIGINT" ? 130 : 143;
  }
}

try {
  await main();
} catch (error: unknown) {
  process.stderr.write(`A/B evaluation: ${errorMessage(error)}\n`);
  process.exitCode = 1;
}
