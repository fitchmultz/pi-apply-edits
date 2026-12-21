import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Value } from "typebox/value";
import { errorMessage, isCode } from "../../src/fs/errors.ts";
import { pinnedTools, withoutGitRepositoryOverrides } from "./environment.ts";
import { PiMetrics } from "./metrics.ts";
import {
  observationSchema,
  type EvalArm,
  type EvalCell,
  type EvalTask,
  type Observation,
  type RunMetrics,
  type RunResult,
  type TaskWorkspace,
} from "./types.ts";

export interface PlannedCell extends EvalCell {
  readonly definition: EvalTask;
  readonly configuration: EvalArm;
}

interface Invocation {
  readonly metrics: RunMetrics;
  readonly processError?: string;
  readonly wallTimeMs: number;
}

// Give Pi the same grace period it gives subprocesses before escalating (core/exec.ts).
const forceKillDelayMs = 5_000;

function forceKill(child: ChildProcess): void {
  if (child.pid === undefined) {
    child.kill("SIGKILL");
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error: unknown) {
    if (!isCode(error, "ESRCH")) {
      child.kill("SIGKILL");
    }
  }
}

function piArgs(cell: PlannedCell, thinking: string): string[] {
  return [
    "-p",
    "--mode",
    "json",
    "--no-session",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    // An explicit empty source skips file discovery but retains Pi's generated system prompt.
    "--system-prompt",
    "",
    "--append-system-prompt",
    "",
    "--tools",
    pinnedTools.join(","),
    "-e",
    cell.configuration.extensionPath,
    "-e",
    join(import.meta.dirname, "observe.ts"),
    "--model",
    cell.model,
    "--thinking",
    thinking,
    "--",
    cell.definition.prompt,
  ];
}

function invokePi(
  cell: PlannedCell,
  cwd: string,
  thinking: string,
  timeoutMs: number,
  observation: string,
): Promise<Invocation> {
  const start = performance.now();
  const metrics = new PiMetrics(cwd);
  const child = spawn("pi", piArgs(cell, thinking), {
    cwd,
    env: withoutGitRepositoryOverrides({
      ...process.env,
      ...cell.configuration.env,
      PAE_EVAL_OBSERVATION: observation,
      PAE_EVAL_EXTENSION: cell.configuration.extensionPath,
    }),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let launchError: string | undefined;
  let timedOut = false;
  let killTimer: NodeJS.Timeout | undefined;
  const stderr: string[] = [];
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => metrics.write(chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr.push(chunk);
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      killTimer = setTimeout(() => forceKill(child), forceKillDelayMs);
      child.kill("SIGTERM");
    }, timeoutMs);
    child.once("error", (error: Error) => {
      launchError = error.message;
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (timedOut) {
        forceKill(child);
      }
      const parsed = metrics.finish();
      const processError = finishError(
        { launchError, timedOut, code, signal, stderr: stderr.join("").trim() },
        parsed,
        timeoutMs,
      );
      resolve({
        metrics: parsed,
        wallTimeMs: Math.round(performance.now() - start),
        ...(processError === undefined ? {} : { processError }),
      });
    });
  });
}

interface ProcessOutcome {
  readonly launchError: string | undefined;
  readonly timedOut: boolean;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

function finishError(
  outcome: ProcessOutcome,
  metrics: RunMetrics,
  timeoutMs: number,
): string | undefined {
  if (outcome.timedOut) {
    return `Pi exceeded the ${timeoutMs} ms timeout.`;
  }
  if (outcome.launchError !== undefined) {
    return outcome.launchError;
  }
  if (outcome.code !== 0) {
    const status = outcome.signal ?? `exit ${String(outcome.code)}`;
    return outcome.stderr === ""
      ? `Pi failed (${status}).`
      : `Pi failed (${status}): ${outcome.stderr}`;
  }
  if (metrics.assistantError !== undefined) {
    return metrics.assistantError;
  }
  if (metrics.turns === 0) {
    return outcome.stderr === ""
      ? "Pi emitted no turns."
      : `Pi emitted no turns: ${outcome.stderr}`;
  }
  return undefined;
}

function failedCell(result: RunResult, stage: string, error: unknown): RunResult {
  const message = `${stage}: ${errorMessage(error)}`;
  return {
    ...result,
    processError:
      result.processError === undefined ? message : `${result.processError}\n${message}`,
    passed: false,
  };
}

async function cleanWorkspace(workspace: TaskWorkspace, result: RunResult): Promise<RunResult> {
  try {
    await workspace.clean();
    return result;
  } catch (error: unknown) {
    return failedCell(result, "Workspace cleanup", error);
  }
}

async function readObservation(
  dir: string,
  interrupted: boolean,
): Promise<Observation | undefined> {
  let entry: unknown;
  try {
    entry = JSON.parse(await readFile(join(dir, "observation.json"), "utf8"));
  } catch (error: unknown) {
    // An interrupted first turn has no turn_end observation to read.
    if (interrupted && isCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  if (!Value.Check(observationSchema, entry)) {
    throw new Error("Invalid Pi observation.");
  }
  return entry;
}

function checkExposure(result: RunResult, observation: Observation): void {
  if (!observation.toolsMatch || !observation.extensionMatch) {
    throw new Error("Unexpected tool selection or editing extension.");
  }
  if (result.model.includes("/") && result.model !== observation.model) {
    throw new Error("Requested and selected Pi models differ.");
  }
  if (result.metrics.models.some((model) => model !== observation.model)) {
    throw new Error("Assistant provider/model differs from selection.");
  }
  if (
    result.processError === undefined &&
    result.metrics.editCalls > 0 &&
    observation.firstMutationTurn === null
  ) {
    throw new Error("Missing first mutation snapshot.");
  }
}

async function runCell(cell: PlannedCell, thinking: string, timeoutMs: number): Promise<RunResult> {
  const { arm, model, task, runIndex } = cell;
  let result: RunResult = {
    arm,
    model,
    task,
    runIndex,
    metrics: new PiMetrics().finish(),
    wallTimeMs: 0,
    verification: { passed: false, behaviorPassed: false, unexpectedFiles: [], missingEdits: [] },
    passed: false,
  };
  let workspace: TaskWorkspace | undefined;
  let dir: string | undefined;
  let stage = "Workspace creation";
  try {
    workspace = await cell.definition.createWorkspace();
    stage = "Pi execution";
    dir = await mkdtemp(join(tmpdir(), "pi-eval-observe-"));
    const piResult = {
      ...result,
      ...(await invokePi(cell, workspace.workdir, thinking, timeoutMs, dir)),
    };
    result = piResult;
    try {
      const verification = await cell.definition.verify(workspace.workdir, timeoutMs);
      result = {
        ...result,
        verification,
        passed: verification.passed && result.processError === undefined,
      };
    } catch (error: unknown) {
      result = failedCell(result, "Verification", error);
    }
    stage = "Pi observation";
    const observation =
      result.metrics.turns === 0
        ? undefined
        : await readObservation(dir, piResult.processError !== undefined);
    if (observation !== undefined) {
      result = { ...result, observation };
      if (observation.firstMutationTurn !== null) {
        stage = "First mutation verification";
        const firstMutation = await cell.definition.verify(join(dir, "first"), timeoutMs);
        result = { ...result, firstMutation };
      }
      stage = "Pi exposure";
      checkExposure(piResult, observation);
    }
  } catch (error: unknown) {
    result = failedCell(result, stage, error);
  }
  if (dir !== undefined) {
    result = await cleanWorkspace(
      { workdir: dir, clean: async () => rm(dir, { recursive: true, force: true }) },
      result,
    );
  }
  return workspace === undefined ? result : cleanWorkspace(workspace, result);
}

export async function runMatrix(
  plan: readonly PlannedCell[],
  thinking: string,
  timeoutMs: number,
  concurrency: number,
): Promise<readonly RunResult[]> {
  const queue = plan.entries();
  const results: RunResult[] = [];
  async function worker(): Promise<void> {
    for (const [index, cell] of queue) {
      results[index] = await runCell(cell, thinking, timeoutMs);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, plan.length) }, worker));
  return results;
}
