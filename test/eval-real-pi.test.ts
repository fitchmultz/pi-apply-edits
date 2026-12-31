import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  mkdtempDisposable,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { withoutGitRepositoryOverrides } from "../scripts/eval/environment.ts";
import { buildReport } from "../scripts/eval/report.ts";
import { runMatrix } from "../scripts/eval/run.ts";
import type { EvalArm, EvalTask } from "../scripts/eval/types.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { execFile as exec } from "./editing-support.ts";

const scriptedProvider = `  pi.registerProvider("regression-probe", {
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

async function createProbePackage(root: string): Promise<string> {
  const extensionPath = join(root, "package");
  await mkdir(extensionPath);
  await symlink(process.env["PI_HOST_CLI"] ?? resolve("node_modules/.bin/pi"), join(root, "pi"));
  await writeFile(
    join(extensionPath, "package.json"),
    JSON.stringify({ pi: { extensions: ["./probe.js"] } }),
  );
  await writeFile(
    join(extensionPath, "probe.js"),
    `import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import applyEdits from ${JSON.stringify(resolve("extensions/apply-edits.ts"))};
export default function (pi) {
  applyEdits(pi);
  const steps = JSON.parse(process.env.PROBE_STEPS);
${scriptedProvider}
}`,
  );
  return extensionPath;
}

nodeTest(
  "real Pi distinguishes mixed shell writes, later changes and read-only controls",
  async () => {
    await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-mixed-"));
    const root = temporary.path;
    const extensionPath = await createProbePackage(root);
    const definition: EvalTask = {
      id: "two-files",
      prompt: "Update both files.",
      createWorkspace: async () => {
        const workdir = await mkdtemp(join(root, "fixture-"));
        await writeFile(join(workdir, "a"), "old");
        await writeFile(join(workdir, "b"), "old");
        return { workdir, clean: async () => rm(workdir, { recursive: true, force: true }) };
      },
      verify: async (dir) => {
        const passed =
          (await readFile(join(dir, "a"), "utf8")) === "new" &&
          (await readFile(join(dir, "b"), "utf8")) === "new";
        return { passed, behaviorPassed: passed, unexpectedFiles: [], missingEdits: [] };
      },
    };
    const call = (id: string, name: string, args: object) => ({
      type: "toolCall",
      id,
      name,
      arguments: args,
    });
    const edit = (path: string) =>
      call(path, "replace_text", {
        files: [{ path, edits: [{ oldText: "old", newText: "new" }] }],
      });
    const steps = [
      [
        [call("r", "read", { path: "a" }), edit("a"), edit("b")],
        [call("noop", "bash", { command: "rm -f scratch" })],
      ],
      [[call("shell", "bash", { command: "printf new > a" }), edit("b")]],
      [
        [edit("a"), edit("b")],
        [call("late", "bash", { command: "printf old > a" })],
        [call("restore", "bash", { command: "printf new > a" })],
      ],
    ];
    const plan = steps.map((calls, index) => {
      const configuration: EvalArm = {
        name: "candidate",
        extensionPath,
        env: {
          PATH: `${root}${delimiter}${process.env["PATH"] ?? ""}`,
          PI_OFFLINE: "1",
          PI_CODING_AGENT_DIR: join(root, `agent-${index}`),
          PROBE_STEPS: JSON.stringify(calls),
        },
      };
      return {
        arm: configuration.name,
        configuration,
        definition,
        task: definition.id,
        model: "regression-probe/scripted",
        runIndex: index + 1,
      };
    });
    const results = await runMatrix(plan, "off", 30_000, 3);
    assert.deepEqual(
      results.map((row) => [
        row["processError"],
        row.firstMutation?.passed,
        row["passed"],
        row["metrics"]["retryCount"],
      ]),
      steps.map(() => [undefined, true, true, 0]),
    );
    assert.deepEqual(
      results.map((row) => {
        const arm = buildReport([row]).overall.candidate;
        return [arm.firstPasses, arm.noRecoveryPasses];
      }),
      [
        [1, 1],
        [0, 0],
        [1, 0],
      ],
    );
    const report = buildReport(results).overall.candidate;
    assert.equal(report.bypassRuns, 1);
    assert.equal(report.unattributedRuns, 1);
    assert.equal(report.unattributedPasses, 1);
    assert.equal(report.shellAssistedPasses, 1);
  },
);

nodeTest(
  "real Pi gets pinned tools, clean prompt inputs, and no Git repository overrides",
  async () => {
    await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-cli-test-"));
    const root = temporary.path;
    const caller = join(root, "caller");
    const agent = join(root, "agent");
    const out = join(root, "report");
    const bin = join(root, "bin");
    await Promise.all([mkdir(caller), mkdir(agent), mkdir(bin)]);
    await symlink(process.env["PI_HOST_CLI"] ?? resolve("node_modules/.bin/pi"), join(bin, "pi"));
    await exec("git", ["init", "--quiet", "--template="], { cwd: caller });
    await exec(
      "git",
      [
        "-c",
        "user.name=Eval",
        "-c",
        "user.email=eval@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Caller",
      ],
      { cwd: caller },
    );
    const head = await exec("git", ["rev-parse", "HEAD"], { cwd: caller });
    const gitDir = join(caller, ".git");
    const overrides = {
      GIT_DIR: gitDir,
      GIT_WORK_TREE: caller,
      GIT_INDEX_FILE: join(gitDir, "index"),
      GIT_COMMON_DIR: gitDir,
      GIT_OBJECT_DIRECTORY: join(gitDir, "objects"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(root, "alternate"),
      GIT_PREFIX: "caller/",
    };
    await mkdir(overrides.GIT_ALTERNATE_OBJECT_DIRECTORIES);
    await writeFile(join(agent, "settings.json"), '{"defaultTools":["read"]}\n');
    await writeFile(join(agent, "SYSTEM.md"), "SYSTEM_SENTINEL");
    await writeFile(join(agent, "APPEND_SYSTEM.md"), "APPEND_SENTINEL");
    await writeFile(join(agent, "AGENTS.md"), "CONTEXT_SENTINEL");
    const receipt = join(root, "receipt");
    const extension = join(root, "probe.js");
    await writeFile(
      extension,
      `import { appendFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import applyEdits from ${JSON.stringify(resolve("extensions/apply-edits.ts"))};
export default function (pi) {
  applyEdits(pi);
  const edit = (id, edits) => ({
    id, type: "toolCall", name: "replace_text",
    arguments: { files: [{path: "src/shipping.ts", edits}] },
  });
  const price = { oldText: "10_000", newText: "7500" };
  const rest = [
    {oldText: "pickupDays = 3", newText: "pickupDays = 1"},
    {oldText: "remoteFeeCents = 375", newText: "remoteFeeCents = 550"},
    {oldText: "BOX-", newText: "PARCEL-"},
  ];
  const steps = process.env.PROBE_RETRY
    ? [[edit("bad", [])], [edit("retry", [price, ...rest])]]
    : [[edit("price", [price]), edit("other", rest)]];
${scriptedProvider}
  pi.on("session_start", (_event, ctx) => {
    const keys = ${JSON.stringify(Object.keys(overrides))};
    appendFileSync(${JSON.stringify(receipt)}, JSON.stringify({
      tools: pi.getActiveTools(), prompt: ctx.getSystemPrompt(),
      gitKeys: keys.filter((key) => process.env[key] !== undefined),
      actualGitRoot: execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim(),
      workspace: realpathSync(process.cwd()),
    }) + "\\n");
  });
}
`,
    );
    const env = {
      ...process.env,
      ...overrides,
      PI_OFFLINE: "1",
      PI_CODING_AGENT_DIR: agent,
      PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
    };
    await assert.rejects(
      exec(
        process.execPath,
        [
          "scripts/eval/ab-harness.ts",
          "--baseline",
          extension,
          "--candidate",
          extension,
          "--candidate-env",
          `GIT_WORK_TREE=${caller}`,
          "--candidate-env",
          "PROBE_RETRY=1",
          "--models",
          "regression-probe/scripted",
          "--tasks",
          "single-file-multi-hunk",
          "--out",
          out,
        ],
        { env },
      ),
      { code: 1 },
    );
    const tools = [
      "read",
      "bash",
      "grep",
      "find",
      "ls",
      "apply_patch",
      "replace_text",
      "write_files",
    ];
    const snapshots = (await readFile(receipt, "utf8"))
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line));
    assert.equal(snapshots.length, 2);
    assert.deepEqual(
      snapshots.map((value) => {
        const record = isRecord(value) ? value : {};
        const { actualGitRoot, workspace, prompt } = record;
        return {
          tools: record["tools"],
          gitKeys: record["gitKeys"],
          ownGitRoot: typeof workspace === "string" && actualGitRoot === workspace,
          cleanPrompt:
            typeof prompt === "string" &&
            prompt.includes("coding assistant") &&
            !prompt.includes("_SENTINEL"),
        };
      }),
      [
        { tools, gitKeys: [], ownGitRoot: true, cleanPrompt: true },
        { tools, gitKeys: [], ownGitRoot: true, cleanPrompt: true },
      ],
    );
    const results: unknown = JSON.parse(await readFile(join(out, "results.json"), "utf8"));
    assert.ok(isRecord(results) && isRecord(results["metadata"]));
    assert.deepEqual(results["metadata"]["tools"], tools);
    assert.ok(Array.isArray(results["runs"]));
    const runs: readonly unknown[] = results["runs"];
    assert.deepEqual(
      runs.map((row) => {
        assert.ok(isRecord(row) && isRecord(row["metrics"]));
        const first = isRecord(row["firstMutation"]) && row["firstMutation"]["passed"];
        return [
          row["processError"],
          first,
          row["passed"],
          row["metrics"]["editFailures"],
          row["metrics"]["retryCount"],
          row["metrics"]["totalTokens"],
        ];
      }),
      [
        [undefined, true, true, 0, 0, 20],
        [undefined, false, true, 1, 1, 30],
      ],
    );
    assert.equal((await exec("git", ["rev-parse", "HEAD"], { cwd: caller })).stdout, head.stdout);
    assert.equal((await exec("git", ["status", "--porcelain"], { cwd: caller })).stdout, "");
  },
);

nodeTest(
  "real Pi classifies shell mutations alongside unexecuted sibling edit errors as bypass regardless of order",
  async () => {
    await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-unexec-"));
    const root = temporary.path;
    const extensionPath = await createProbePackage(root);
    const definition: EvalTask = {
      id: "unexec-sibling",
      prompt: "Update file.",
      createWorkspace: async () => {
        const workdir = await mkdtemp(join(root, "fixture-"));
        await writeFile(join(workdir, "a"), "old");
        return { workdir, clean: async () => rm(workdir, { recursive: true, force: true }) };
      },
      verify: async (dir) => {
        const passed = (await readFile(join(dir, "a"), "utf8")) === "new";
        return { passed, behaviorPassed: passed, unexpectedFiles: [], missingEdits: [] };
      },
    };
    const invalidEdit = {
      type: "toolCall",
      id: "bad-edit",
      name: "replace_text",
      arguments: { files: [] },
    };
    const shellWrite = {
      type: "toolCall",
      id: "sh",
      name: "bash",
      arguments: { command: "printf new > a" },
    };
    const orderings = [[[invalidEdit, shellWrite]], [[shellWrite, invalidEdit]]];
    const plan = orderings.map((calls, index) => ({
      arm: "candidate" as const,
      configuration: {
        name: "candidate" as const,
        extensionPath,
        env: {
          PATH: `${root}${delimiter}${process.env["PATH"] ?? ""}`,
          PI_OFFLINE: "1",
          PI_CODING_AGENT_DIR: join(root, `agent-${index}`),
          PROBE_STEPS: JSON.stringify(calls),
        },
      },
      definition,
      task: definition.id,
      model: "regression-probe/scripted",
      runIndex: index + 1,
    }));
    const results = await runMatrix(plan, "off", 30_000, 2);
    assert.deepEqual(
      results.map((row) => [
        row["processError"],
        row.observation?.bypassTurns,
        row.observation?.unattributedTurns,
        row.observation?.firstMutationShell,
      ]),
      [
        [undefined, 1, 0, "bypass"],
        [undefined, 1, 0, "bypass"],
      ],
    );
  },
);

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
