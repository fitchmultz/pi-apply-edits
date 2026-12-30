import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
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

export interface RunMatrixOptions {
  readonly signal?: AbortSignal | undefined;
  readonly piExecutable?: string | undefined;
}

interface RunContext {
  readonly signal?: AbortSignal | undefined;
  readonly workspaces: Set<TaskWorkspace>;
  readonly observations: Set<string>;
  readonly children: Set<ChildProcess>;
}

interface Invocation {
  readonly metrics: RunMetrics;
  readonly processError?: string;
  readonly wallTimeMs: number;
}

// Give Pi the same grace period it gives subprocesses before escalating (core/exec.ts).
const forceKillDelayMs = 5_000;

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(command: string, pathEnv: string): string | undefined {
  for (const directory of pathEnv.split(delimiter)) {
    if (directory.length === 0) {
      continue;
    }
    const candidate = join(directory, command);
    if (isExecutable(candidate)) {
      return resolve(candidate);
    }
  }
  return;
}

function resolveExecutable(input: string, env: NodeJS.ProcessEnv): string | undefined {
  if (isAbsolute(input) || input.includes("/") || input.includes("\\")) {
    const candidate = resolve(input);
    return isExecutable(candidate) ? candidate : undefined;
  }
  return findOnPath(input, env["PATH"] ?? "");
}

/** Resolve Pi once before starting paid runs, preferring an explicit host binary. */
export function resolvePiExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env["PI_HOST_CLI"]?.trim();
  if (configured !== undefined && configured.length > 0) {
    const executable = resolveExecutable(configured, env);
    if (executable === undefined) {
      throw new Error(`PI_HOST_CLI is not executable: ${configured}`);
    }
    return executable;
  }
  const local = resolve(import.meta.dirname, "../../node_modules/.bin/pi");
  if (statSync(local, { throwIfNoEntry: false }) !== undefined) {
    if (!isExecutable(local)) {
      throw new Error(`Repository Pi CLI is not executable: ${local}`);
    }
    return local;
  }
  const found = findOnPath("pi", env["PATH"] ?? "");
  if (found === undefined) {
    throw new Error(
      `No executable Pi CLI found. Set PI_HOST_CLI or put pi on PATH (also checked ${local}).`,
    );
  }
  return found;
}

function requireExecutable(input: string): string {
  const executable = resolveExecutable(input, process.env);
  if (executable === undefined) {
    throw new Error(`Pi executable is not executable: ${input}`);
  }
  return executable;
}

function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error: unknown) {
    if (!isCode(error, "ESRCH")) {
      child.kill(signal);
    }
  }
}

function forceKill(child: ChildProcess): void {
  signalChild(child, "SIGKILL");
}

function terminateChild(child: ChildProcess): NodeJS.Timeout {
  const killTimer = setTimeout(() => forceKill(child), forceKillDelayMs);
  signalChild(child, "SIGTERM");
  return killTimer;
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
  executable: string,
  cwd: string,
  thinking: string,
  timeoutMs: number,
  observation: string,
  context: RunContext,
): Promise<Invocation> {
  context.signal?.throwIfAborted();
  const start = performance.now();
  const metrics = new PiMetrics(cwd);
  const child = spawn(executable, piArgs(cell, thinking), {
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
  context.children.add(child);
  let launchError: string | undefined;
  let timedOut = false;
  let interrupted = false;
  let killTimer: NodeJS.Timeout | undefined;
  const terminate = (): void => {
    killTimer ??= terminateChild(child);
  };
  const stderr: string[] = [];
  const abort = (): void => {
    if (interrupted) {
      return;
    }
    interrupted = true;
    terminate();
  };
  if (context.signal?.aborted === true) {
    abort();
  } else {
    context.signal?.addEventListener("abort", abort, { once: true });
  }
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => metrics.write(chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr.push(chunk);
  });
  return new Promise((complete) => {
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    child.once("error", (error: Error) => {
      launchError = error.message;
    });
    child.once("close", (code, signal) => {
      context.children.delete(child);
      clearTimeout(timer);
      clearTimeout(killTimer);
      context.signal?.removeEventListener("abort", abort);
      if (timedOut || interrupted) {
        forceKill(child);
      }
      const parsed = metrics.finish();
      const processError = finishError(
        { launchError, timedOut, interrupted, code, signal, stderr: stderr.join("").trim() },
        parsed,
        timeoutMs,
      );
      complete({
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
  readonly interrupted: boolean;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

function finishError(
  outcome: ProcessOutcome,
  metrics: RunMetrics,
  timeoutMs: number,
): string | undefined {
  if (outcome.interrupted) {
    return "Pi interrupted.";
  }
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

async function runCell(
  cell: PlannedCell,
  executable: string,
  thinking: string,
  timeoutMs: number,
  context: RunContext,
): Promise<RunResult> {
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
  const interrupted = (): boolean => context.signal?.aborted === true;
  try {
    workspace = await cell.definition.createWorkspace(context.signal);
    context.workspaces.add(workspace);
    const workdir = await realpath(workspace.workdir);
    stage = "Pi execution";
    if (interrupted()) {
      throw new Error("Interrupted.");
    }
    dir = await mkdtemp(join(tmpdir(), "pi-eval-observe-"));
    context.observations.add(dir);
    const observation = await realpath(dir);
    if (interrupted()) {
      throw new Error("Interrupted.");
    }
    result = {
      ...result,
      ...(await invokePi(cell, executable, workdir, thinking, timeoutMs, observation, context)),
    };
    if (!interrupted()) {
      result = await verifyAndObserve(
        cell,
        workdir,
        observation,
        result,
        timeoutMs,
        context.signal,
      );
    } else if (result.processError === undefined) {
      result = failedCell(result, "Pi execution", new Error("Interrupted."));
    }
  } catch (error: unknown) {
    result = failedCell(result, stage, error);
  }
  if (dir !== undefined) {
    result = await cleanWorkspace(
      { workdir: dir, clean: async () => rm(dir, { recursive: true, force: true }) },
      result,
    );
    context.observations.delete(dir);
  }
  if (workspace !== undefined) {
    result = await cleanWorkspace(workspace, result);
    context.workspaces.delete(workspace);
  }
  return result;
}

async function verifyAndObserve(
  cell: PlannedCell,
  workdir: string,
  dir: string,
  initial: RunResult,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RunResult> {
  let result = await verifyTask(cell, workdir, initial, timeoutMs, signal);
  let stage = "Pi observation";
  try {
    const observation =
      result.metrics.turns === 0
        ? undefined
        : await readObservation(dir, initial.processError !== undefined);
    if (observation === undefined) {
      return result;
    }
    result = { ...result, observation };
    if (observation.firstMutationTurn !== null) {
      stage = "First mutation verification";
      const firstMutation = await cell.definition.verify(join(dir, "first"), timeoutMs, signal);
      result = { ...result, firstMutation };
    }
    stage = "Pi exposure";
    checkExposure(initial, observation);
    return result;
  } catch (error: unknown) {
    return failedCell(result, stage, error);
  }
}

async function verifyTask(
  cell: PlannedCell,
  workdir: string,
  result: RunResult,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RunResult> {
  try {
    const verification = await cell.definition.verify(workdir, timeoutMs, signal);
    return {
      ...result,
      verification,
      passed: verification.passed && result.processError === undefined,
    };
  } catch (error: unknown) {
    return failedCell(result, "Verification", error);
  }
}

export async function runMatrix(
  plan: readonly PlannedCell[],
  thinking: string,
  timeoutMs: number,
  concurrency: number,
  options: RunMatrixOptions = {},
): Promise<readonly RunResult[]> {
  const executable =
    options.piExecutable === undefined
      ? resolvePiExecutable()
      : requireExecutable(options.piExecutable);
  const context: RunContext = {
    signal: options.signal,
    workspaces: new Set(),
    observations: new Set(),
    children: new Set(),
  };
  const stopChildren = (): void => {
    for (const child of context.children) {
      forceKill(child);
    }
  };
  process.on("exit", stopChildren);
  try {
    const queue = plan.entries();
    const results: (RunResult | undefined)[] = [];
    async function worker(): Promise<void> {
      for (const [index, cell] of queue) {
        if (context.signal?.aborted === true) {
          return;
        }
        results[index] = await runCell(cell, executable, thinking, timeoutMs, context);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, plan.length) }, worker));
    return results.filter((result): result is RunResult => result !== undefined);
  } finally {
    for (const observation of context.observations) {
      await rm(observation, { recursive: true, force: true }).catch(() => undefined);
    }
    for (const workspace of context.workspaces) {
      await workspace.clean().catch(() => undefined);
    }
    process.off("exit", stopChildren);
  }
}
