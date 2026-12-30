import { execFile, type spawn } from "node:child_process";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseMetrics } from "../scripts/eval/metrics.ts";
import { evalTasks } from "../scripts/eval/tasks.ts";
import type { ArmName, EvalTask, RunResult } from "../scripts/eval/types.ts";

export const exec = promisify(execFile);

export async function replace(
  workdir: string,
  path: string,
  from: string | RegExp,
  to: string,
): Promise<void> {
  const file = join(workdir, path);
  const before = await readFile(file, "utf8");
  await writeFile(file, before.replace(from, to));
}

export async function singleFile(workdir: string): Promise<void> {
  const file = "src/shipping.ts";
  await replace(workdir, file, "10_000", "7500");
  await replace(workdir, file, "pickupDays = 3", "pickupDays = 1");
  await replace(workdir, file, "remoteFeeCents = 375", "remoteFeeCents = 550");
  await replace(workdir, file, "BOX-", "PARCEL-");
}

export async function coordinated(workdir: string): Promise<void> {
  await replace(
    workdir,
    "src/rates.ts",
    "quoteDelivery(weight: number, zone: string)",
    "estimateDelivery({weight, zone}: {weight: number; zone: string})",
  );
  await replace(workdir, "src/index.ts", "quoteDelivery", "estimateDelivery");
  await writeFile(
    join(workdir, "src/agent.ts"),
    `import { estimateDelivery } from "./index.ts";
export const QuoteAgent = { estimateDelivery };\n`,
  );
  await replace(
    workdir,
    "src/order.ts",
    "QuoteAgent.quote(weight, zone)",
    "QuoteAgent.estimateDelivery({weight, zone})",
  );
  await replace(workdir, "src/view.ts", /quoteDelivery/gu, "estimateDelivery");
  await replace(
    workdir,
    "src/view.ts",
    "estimateDelivery(weight, zone)",
    "estimateDelivery({weight, zone})",
  );
  await replace(workdir, "test/quote.test.ts", /quoteDelivery/gu, "estimateDelivery");
  await replace(
    workdir,
    "test/quote.test.ts",
    'estimateDelivery(4, "local")',
    'estimateDelivery({weight: 4, zone: "local"})',
  );
}

export async function repeated(workdir: string): Promise<void> {
  await replace(
    workdir,
    "src/jobs.ts",
    /(function (?:reconcile|notify)\(jobId: string\) \{\n  const retryLimit = )2/gu,
    "$14",
  );
}

export async function largeFile(workdir: string): Promise<void> {
  await replace(workdir, "src/ingest.ts", "maxBatchSize = 500", "maxBatchSize = 250");
  await replace(workdir, "src/ingest.ts", "retryDelayMs = 750", "retryDelayMs = 1250");
}

export async function sliced(workdir: string): Promise<void> {
  await replace(
    workdir,
    "src/aliases.ts",
    /(function normalizeEu\([\s\S]*?return value.trim\(\).toLowerCase\(\));/u,
    '$1.replace(/\\s+/g, "-");',
  );
}

export async function bulkRename(workdir: string): Promise<void> {
  const sources = await readdir(join(workdir, "src"));
  for (const path of [...sources.map((name) => `src/${name}`), "test/money.test.ts"]) {
    await replace(workdir, path, /\bsubtotalCents\b(?!")/gu, "netCents");
  }
}

export async function moveEdit(workdir: string): Promise<void> {
  await mkdir(join(workdir, "src/text"));
  await rename(join(workdir, "src/slug.ts"), join(workdir, "src/text/slug.ts"));
  await writeFile(
    join(workdir, "src/text/slug.ts"),
    'export const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");\n',
  );
  for (const path of ["src/feed.ts", "src/search.ts", "src/profile.ts"]) {
    await replace(workdir, path, '"./slug.ts"', '"./text/slug.ts"');
  }
}

export async function createWire(workdir: string): Promise<void> {
  await writeFile(
    join(workdir, "src/percentage.ts"),
    "export const percentage = (part: number, total: number) => total > 0 ? Math.round(100 * part / total) : 0;\n",
  );
  await writeFile(
    join(workdir, "src/progress.ts"),
    `import { percentage } from "./percentage.ts";
export const progressLabel = (done: number, total: number) => \`\${done}/\${total} (\${percentage(done, total)}%)\`;\n`,
  );
  await replace(
    workdir,
    "src/index.ts",
    /$/u,
    'export { percentage } from "./percentage.ts";\nexport { progressLabel } from "./progress.ts";\n',
  );
  await replace(
    workdir,
    "test/progress.test.ts",
    "import { clamp }",
    "import { clamp, percentage, progressLabel }",
  );
  await replace(
    workdir,
    "test/progress.test.ts",
    /$/u,
    `test("percentage", () => assert.equal(percentage(2, 3), 67));
test("label", () => assert.equal(progressLabel(1, 4), "1/4 (25%)"));\n`,
  );
}

export const references: Readonly<Record<string, (workdir: string) => Promise<void>>> = {
  "single-file-multi-hunk": singleFile,
  "multi-file-coordinated-refactor": coordinated,
  "repeated-block-ambiguity": repeated,
  "large-file-surgical-edit": largeFile,
  "sliced-read-disambiguation": sliced,
  "bulk-symbol-rename": bulkRename,
  "move-and-edit": moveEdit,
  "create-and-wire": createWire,
};

export function fixtureTask(id: string): EvalTask {
  const task = evalTasks.find((fixture) => fixture.id === id);
  if (task === undefined) {
    throw new Error(`No fixture for ${id}`);
  }
  return task;
}

export function stream(...events: readonly unknown[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n");
}

export function start(
  toolCallId: string,
  toolName: string,
  args: object,
): {
  readonly type: "tool_execution_start";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: object;
} {
  return { type: "tool_execution_start", toolCallId, toolName, args };
}

export function end(
  toolCallId: string,
  toolName: string,
  isError = false,
  error?: string,
): {
  readonly type: "tool_execution_end";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly result: {
    readonly content: readonly never[];
    readonly details: { readonly error: string | undefined };
  };
} {
  return {
    type: "tool_execution_end",
    toolCallId,
    toolName,
    isError,
    result: { content: [], details: { error } },
  };
}

export const fiveModels = ["neon", "carbon", "hydrogen", "sol", "terra"];
export const emptyMetrics = parseMetrics("");

export function run(model: string, arm: ArmName, runIndex: number, passed: boolean): RunResult {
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

export function fiveModelRuns(regressed: boolean): RunResult[] {
  return fiveModels.flatMap((model) => [
    run(model, "baseline", 1, true),
    run(model, "baseline", 2, model === "terra"),
    run(model, "candidate", 1, true),
    run(model, "candidate", 2, model !== "terra" || !regressed),
  ]);
}

export const scriptedProvider = `  pi.registerProvider("regression-probe", {
    api: "regression-probe", baseUrl: "http://127.0.0.1:1", apiKey: "offline",
    streamSimple(model) {
      const calls = steps.shift();
      const reason = calls ? "toolUse" : "stop";
      const message = {role: "assistant", content: calls ?? [{type: "text", text: "done"}],
        api: model.api, provider: model.provider, model: model.id, stopReason: reason,
        usage: {input: 8, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 10,
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
        timestamp: Date.now()};
      const stream = createAssistantMessageEventStream();
      stream.push({type: "done", reason, message});
      return stream;
    },
    models: [{ id: "scripted", name: "Scripted", input: ["text"], reasoning: false,
      contextWindow: 8192, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });`;

export async function waitUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise<void>((complete) => {
      setTimeout(complete, 25);
    });
  }
  throw new Error("Timed out waiting for condition.");
}

export function closeCode(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((complete) => {
    child.once("close", (code: number | null) => {
      complete(code);
    });
  });
}

export function shellFallbacks(command: string): number {
  return parseMetrics(stream(start("shell", "bash", { command }))).bashEditFallbacks;
}
