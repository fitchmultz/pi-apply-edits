import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { symlinkSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  mkdtempDisposable,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { fingerprint, matchesExtension, resolveTurnShell } from "../scripts/eval/observe.ts";
import { buildReport } from "../scripts/eval/report.ts";
import { resolvePiExecutable, runMatrix } from "../scripts/eval/run.ts";
import type { EvalArm, EvalTask, TaskVerification } from "../scripts/eval/types.ts";
import { EDITING_TOOL_NAMES, isRecord } from "../src/editing/contracts.ts";
import {
  closeCode,
  coordinated,
  end,
  exec,
  fixtureTask,
  scriptedProvider,
  start,
  stream,
  waitUntil,
} from "./eval-ab-support.ts";

nodeTest("A/B CLI exposes help without starting Pi", async () => {
  const { stdout, stderr } = await exec(process.execPath, ["scripts/eval/ab-harness.ts", "--help"]);
  assert.match(stdout, /Usage: node scripts\/eval\/ab-harness\.ts/u);
  assert.match(
    stdout,
    /--models <csv>\s+Pi model IDs \(default google\/gemini-4-neon,google\/gemini-4-carbon,google\/gemini-helium,openai-codex\/gpt-6\.2-sol,openai-codex\/gpt-6\.3-astra\)/u,
  );
  const historyIds = (/^ +History: (.+)$/mu.exec(stdout)?.[1] ?? "").split(",");
  const heldOutIds = (/^ +Held out: (.+)$/mu.exec(stdout)?.[1] ?? "").split(",");
  assert.equal(historyIds.length, 15);
  assert.ok(historyIds.every((id) => id.startsWith("history-")));
  assert.equal(heldOutIds.length, 4);
  assert.ok(heldOutIds.every((id) => id.startsWith("heldout-")));
  assert.match(stdout, /--baseline-env.*--candidate-env/su);
  assert.match(stdout, /--dry-run/u);
  assert.equal(stderr, "");
});

nodeTest("A/B CLI dry-run plans both arms and checks a fixture offline", async () => {
  const { stdout, stderr } = await exec(process.execPath, [
    "scripts/eval/ab-harness.ts",
    "--dry-run",
    "--tasks",
    "repeated-block-ambiguity",
  ]);
  assert.match(stdout, /Planned 10 Pi runs \(no model calls\)/u);
  assert.equal([...stdout.matchAll(/^  baseline\t/gmu)].length, 5);
  assert.equal([...stdout.matchAll(/^  candidate\t/gmu)].length, 5);
  assert.match(
    stdout,
    /repeated-block-ambiguity: builds; unedited workspace fails the target behavior check/u,
  );
  assert.match(stdout, /Validated 1 task fixture\(s\) without running Pi/u);
  assert.equal(stderr, "");
});

nodeTest(
  "real Pi distinguishes mixed shell writes, later changes and read-only controls",
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pi-eval-mixed-"));
    context.after(() => rm(root, { recursive: true, force: true }));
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
    const results = await runMatrix(plan, "off", 15_000, 3);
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
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pi-eval-cli-test-"));
    context.after(() => rm(root, { recursive: true, force: true }));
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
  "a cell infrastructure error preserves its metrics and every other completed cell",
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pi-eval-cell-test-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const bin = join(root, "bin");
    await mkdir(bin);
    const ndjson = stream(
      { type: "turn_start" },
      start("c", "replace_text", { files: [{ path: "src/example.ts" }] }),
      end("c", "replace_text"),
      { type: "message_end", message: { role: "assistant", usage: { totalTokens: 70 } } },
    );
    await writeFile(
      join(bin, "pi"),
      `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
if (process.argv.at(-1) === "cli") {
  process.stderr.write("Model unavailable");
  process.exitCode = 2;
} else {
  writeFileSync(process.env.PAE_EVAL_OBSERVATION + "/observation.json", JSON.stringify({
    host: "test", model: "test/local", thinking: "off", toolsMatch: true, extensionMatch: true,
    mutationTurns: 1, bypassTurns: 0, unattributedTurns: 0, firstMutationShell: "none",
    firstMutationTurn: process.argv.at(-1) === "missing" ? null : 1,
  }));
}
process.stdout.write(${JSON.stringify(ndjson)});\n`,
      { mode: 0o700 },
    );
    const configuration: EvalArm = {
      name: "baseline",
      env: { PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` },
      extensionPath: "unused",
    };
    const cleaned: string[] = [];
    const passing: TaskVerification = {
      passed: true,
      behaviorPassed: true,
      unexpectedFiles: [],
      missingEdits: [],
    };
    const canonicalRoot = await realpath(root);
    const cases = ["setup", "verify", "missing", "cleanup", "cli", "healthy"];
    const definitions: EvalTask[] = cases.map((stage) => ({
      id: stage,
      prompt: stage,
      createWorkspace: async () => {
        if (stage === "setup") {
          throw new Error("setup failed");
        }
        return {
          workdir: root,
          clean: async () => {
            cleaned.push(stage);
            if (stage === "cleanup") {
              throw new Error("cleanup failed");
            }
          },
        };
      },
      verify: async (dir) => {
        if ((stage === "verify" || stage === "missing") && dir === canonicalRoot) {
          throw new Error("verify failed");
        }
        return passing;
      },
    }));
    const plan = definitions.map((definition) => ({
      arm: configuration.name,
      configuration,
      definition,
      model: "local",
      task: definition.id,
      runIndex: 1,
    }));
    const results = await runMatrix(plan, "off", 10_000, 2, {
      piExecutable: join(bin, "pi"),
    });
    assert.deepEqual(
      results.map(({ task, processError, metrics, verification, passed }) => [
        task,
        processError,
        metrics.totalTokens,
        metrics.editCalls,
        verification.passed,
        passed,
      ]),
      [
        ["setup", "Workspace creation: setup failed", 0, 0, false, false],
        ["verify", "Verification: verify failed", 70, 1, false, false],
        [
          "missing",
          "Verification: verify failed\nPi exposure: Missing first mutation snapshot.",
          70,
          1,
          false,
          false,
        ],
        ["cleanup", "Workspace cleanup: cleanup failed", 70, 1, true, false],
        ["cli", "Pi failed (exit 2): Model unavailable", 70, 1, true, false],
        ["healthy", undefined, 70, 1, true, true],
      ],
    );
    assert.deepEqual(cleaned.toSorted(), ["cleanup", "cli", "healthy", "missing", "verify"]);
    assert.equal(results.find((row) => row.task === "verify")?.firstMutation?.passed, true);
    assert.equal(buildReport(results).overall.baseline.acceptedButIncorrect, 0);
  },
);

nodeTest(
  "runMatrix canonicalizes a symlinked workspace before Pi, metrics, and verification",
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pi-eval-symlink-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const realWorkspace = join(root, "real");
    const linkWorkspace = join(root, "link");
    const bin = join(root, "bin");
    const cwdReceipt = join(root, "cwd");
    await Promise.all([mkdir(join(realWorkspace, "src"), { recursive: true }), mkdir(bin)]);
    await writeFile(join(realWorkspace, "src/example.ts"), "before\n");
    await symlink(realWorkspace, linkWorkspace, "dir");
    const canonicalWorkspace = await realpath(realWorkspace);
    const ndjson = stream(
      { type: "turn_start" },
      start("e1", "replace_text", { files: [{ path: "src/example.ts" }] }),
      {
        type: "tool_execution_end",
        toolCallId: "e1",
        toolName: "replace_text",
        isError: true,
        result: {
          content: [{ type: "text", text: "Could not find edits[0].oldText in src/example.ts." }],
          details: {
            files: [{ path: join(canonicalWorkspace, "src/example.ts"), status: "failed" }],
          },
        },
      },
      { type: "turn_end" },
      { type: "turn_start" },
      start("read", "read", { path: "src/example.ts" }),
      start("e2", "replace_text", { files: [{ path: "src/example.ts" }] }),
      end("e2", "replace_text"),
      { type: "message_end", message: { role: "assistant", usage: { totalTokens: 10 } } },
      { type: "turn_end" },
    );
    await writeFile(
      join(bin, "pi"),
      `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
writeFileSync(process.env.SYMLINK_CWD_RECEIPT, process.cwd());
writeFileSync(process.env.PAE_EVAL_OBSERVATION + "/observation.json", JSON.stringify({
  host: "test", model: "test/model", thinking: "off", toolsMatch: true, extensionMatch: true,
  mutationTurns: 2, bypassTurns: 0, unattributedTurns: 0, firstMutationShell: "none",
  firstMutationTurn: 1,
}));
process.stdout.write(${JSON.stringify(ndjson)});\n`,
      { mode: 0o700 },
    );
    const verified: string[] = [];
    const definition: EvalTask = {
      id: "symlink",
      prompt: "symlink",
      createWorkspace: async () => ({ workdir: linkWorkspace, clean: async () => {} }),
      verify: async (dir) => {
        verified.push(dir);
        return { passed: true, behaviorPassed: true, unexpectedFiles: [], missingEdits: [] };
      },
    };
    const configuration: EvalArm = {
      name: "baseline",
      extensionPath: "unused",
      env: { SYMLINK_CWD_RECEIPT: cwdReceipt },
    };
    const results = await runMatrix(
      [
        {
          arm: configuration.name,
          model: "test/model",
          task: definition.id,
          runIndex: 1,
          definition,
          configuration,
        },
      ],
      "off",
      10_000,
      1,
      { piExecutable: join(bin, "pi") },
    );
    const result = results[0];
    assert.ok(result);
    assert.equal(result.passed, true);
    assert.equal(result.metrics.postErrorReads, 1);
    assert.equal(result.metrics.retryCount, 1);
    assert.equal(verified[0], await realpath(realWorkspace));
    assert.equal(await readFile(cwdReceipt, "utf8"), await realpath(realWorkspace));
  },
);

nodeTest(
  "Pi executable resolution records a clear failure before creating workspaces",
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pi-eval-pi-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const executable = join(root, "pi");
    const notExecutable = join(root, "not-executable");
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(notExecutable, "not executable\n", { mode: 0o644 });
    assert.equal(resolvePiExecutable({ ...process.env, PI_HOST_CLI: executable }), executable);
    assert.equal(resolvePiExecutable({ PATH: "" }), resolve("node_modules/.bin/pi"));
    assert.throws(
      () => resolvePiExecutable({ ...process.env, PI_HOST_CLI: notExecutable }),
      /PI_HOST_CLI is not executable/u,
    );
    let created = false;
    const definition: EvalTask = {
      id: "never",
      prompt: "never",
      createWorkspace: async () => {
        created = true;
        return { workdir: root, clean: async () => {} };
      },
      verify: async () => ({
        passed: true,
        behaviorPassed: true,
        unexpectedFiles: [],
        missingEdits: [],
      }),
    };
    await assert.rejects(
      runMatrix(
        [
          {
            arm: "baseline",
            model: "test/model",
            task: definition.id,
            runIndex: 1,
            definition,
            configuration: { name: "baseline", extensionPath: "unused", env: {} },
          },
        ],
        "off",
        1_000,
        1,
        { piExecutable: notExecutable },
      ),
      /Pi executable is not executable/u,
    );
    assert.equal(created, false);
  },
);

nodeTest("A/B CLI rejects an unwritable output directory before invoking Pi", async () => {
  await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-out-"));
  const root = temporary.path;
  const out = join(root, "out");
  await mkdir(out);
  await chmod(out, 0o555);
  let failure: unknown;
  try {
    failure = await exec(
      process.execPath,
      [
        "scripts/eval/ab-harness.ts",
        "--baseline",
        "extensions/apply-edits.ts",
        "--candidate",
        "extensions/apply-edits.ts",
        "--models",
        "test/model",
        "--tasks",
        "repeated-block-ambiguity",
        "--out",
        out,
      ],
      { env: { ...process.env, PI_HOST_CLI: join(root, "missing-pi") } },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
  } finally {
    await chmod(out, 0o755);
  }
  assert.ok(isRecord(failure));
  assert.equal(failure["code"], 1);
  assert.match(
    typeof failure["stderr"] === "string" ? failure["stderr"] : "",
    /Report directory is not writable/u,
  );
});

nodeTest("A/B CLI prints completed results when report persistence fails", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pi-eval-write-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const out = join(root, "out");
  await mkdir(out);
  const fakePi = join(root, "pi");
  const ndjson = stream(
    { type: "turn_start" },
    { type: "message_end", message: { role: "assistant", usage: { totalTokens: 10 } } },
    { type: "turn_end" },
  );
  await writeFile(
    fakePi,
    `#!/usr/bin/env node
const { chmodSync, writeFileSync } = require("node:fs");
writeFileSync(process.env.PAE_EVAL_OBSERVATION + "/observation.json", JSON.stringify({
  host: "test", model: "test/model", thinking: "off", toolsMatch: true, extensionMatch: true,
  mutationTurns: 0, bypassTurns: 0, unattributedTurns: 0, firstMutationShell: "none",
  firstMutationTurn: null,
}));
process.stdout.write(${JSON.stringify(ndjson)});
chmodSync(process.env.FAKE_OUT, 0o555);\n`,
    { mode: 0o700 },
  );
  let failure: unknown;
  try {
    await exec(
      process.execPath,
      [
        "scripts/eval/ab-harness.ts",
        "--baseline",
        "extensions/apply-edits.ts",
        "--candidate",
        "extensions/apply-edits.ts",
        "--baseline-env",
        `FAKE_OUT=${out}`,
        "--candidate-env",
        `FAKE_OUT=${out}`,
        "--models",
        "test/model",
        "--tasks",
        "repeated-block-ambiguity",
        "--out",
        out,
      ],
      { env: { ...process.env, PI_HOST_CLI: fakePi } },
    );
  } catch (error: unknown) {
    failure = error;
  } finally {
    await chmod(out, 0o755);
  }
  assert.ok(isRecord(failure));
  assert.equal(failure["code"], 1);
  assert.match(
    typeof failure["stdout"] === "string" ? failure["stdout"] : "",
    /\| test\/model \|/u,
  );
  assert.match(
    typeof failure["stderr"] === "string" ? failure["stderr"] : "",
    /could not write reports/u,
  );
});

for (const immediateExit of [false, true]) {
  nodeTest(
    immediateExit
      ? "a second signal kills the active Pi process group before exiting"
      : "A/B CLI stops active Pi process groups and cleans workspaces on SIGINT",
    async (context) => {
      const root = await mkdtemp(join(tmpdir(), "pi-eval-signal-"));
      context.after(() => rm(root, { recursive: true, force: true }));
      const temporaryRoot = join(root, "tmp");
      const bin = join(root, "bin");
      const pidFile = join(root, "pids.json");
      const termMarker = join(root, "terminating");
      const out = join(root, "out");
      await Promise.all([mkdir(temporaryRoot), mkdir(bin)]);
      const fakePi = join(bin, "pi");
      await writeFile(
        fakePi,
        `#!/usr/bin/env node
const { renameSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const immediateExit = ${String(immediateExit)};
const child = spawn(process.execPath, ["-e",
  (immediateExit ? 'process.on("SIGTERM", () => {});' : "") +
    'process.send("ready"); setInterval(() => {}, 1000);'
], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
if (immediateExit) {
  process.on("SIGTERM", () => writeFileSync(${JSON.stringify(termMarker)}, ""));
}
child.once("message", () => {
  const pidTmp = ${JSON.stringify(`${pidFile}.tmp`)};
  writeFileSync(pidTmp, JSON.stringify({ parent: process.pid, child: child.pid }));
  renameSync(pidTmp, ${JSON.stringify(pidFile)});
});
setInterval(() => {}, 1000);\n`,
        { mode: 0o700 },
      );
      const child = spawn(
        process.execPath,
        [
          "scripts/eval/ab-harness.ts",
          "--baseline",
          "extensions/apply-edits.ts",
          "--candidate",
          "extensions/apply-edits.ts",
          "--models",
          "test/model",
          "--tasks",
          "repeated-block-ambiguity",
          "--concurrency",
          "1",
          "--out",
          out,
        ],
        {
          env: { ...process.env, PI_HOST_CLI: fakePi, TMPDIR: temporaryRoot },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const stdout: string[] = [];
      const stderr: string[] = [];
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout.push(chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr.push(chunk));
      const closing = closeCode(child);
      let groupPid: number | undefined;
      try {
        await waitUntil(async () =>
          lstat(pidFile).then(
            () => true,
            () => false,
          ),
        );
        const pids: unknown = JSON.parse(await readFile(pidFile, "utf8"));
        assert.ok(isRecord(pids));
        const parentPid = pids["parent"];
        const childPid = pids["child"];
        assert.equal(typeof parentPid, "number");
        assert.equal(typeof childPid, "number");
        groupPid = Number(parentPid);
        child.kill("SIGINT");
        if (immediateExit) {
          await waitUntil(async () =>
            lstat(termMarker).then(
              () => true,
              () => false,
            ),
          );
          child.kill("SIGTERM");
        }
        const code = await closing;
        assert.match(stderr.join(""), /received SIGINT/u);
        for (const pid of [Number(parentPid), Number(childPid)]) {
          await waitUntil(
            async () =>
              exec("ps", ["-o", "stat=", "-p", String(pid)]).then(
                ({ stdout: status }) => status.trim().startsWith("Z"),
                () => true,
              ),
            3_000,
          );
        }
        groupPid = undefined;
        const exit = immediateExit ? { code } : { code, workspaces: await readdir(temporaryRoot) };
        assert.deepEqual(exit, immediateExit ? { code: 143 } : { code: 130, workspaces: [] });
      } finally {
        if (groupPid !== undefined) {
          try {
            process.kill(-groupPid, "SIGKILL");
          } catch {
            // The group already exited.
          }
        }
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await closing;
        }
      }
    },
  );
}

nodeTest(
  "runMatrix sends SIGTERM on abort so Pi can clean up detached subprocesses",
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pi-eval-term-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const pidFile = join(root, "pids.json");
    const termMarker = join(root, "got-sigterm");
    const fakePi = join(root, "pi");
    await writeFile(
      fakePi,
      `#!/usr/bin/env node
const { renameSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const detached = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  detached: true,
});
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(termMarker)}, "yes");
  try { process.kill(-detached.pid, "SIGKILL"); } catch {}
  process.exit(0);
});
const pidTmp = ${JSON.stringify(`${pidFile}.tmp`)};
writeFileSync(pidTmp, JSON.stringify({ parent: process.pid, detached: detached.pid }));
renameSync(pidTmp, ${JSON.stringify(pidFile)});
setInterval(() => {}, 1000);\n`,
      { mode: 0o700 },
    );
    const controller = new AbortController();
    const definition: EvalTask = {
      id: "detached-cleanup",
      prompt: "wait",
      createWorkspace: async () => ({ workdir: root, clean: async () => {} }),
      verify: async () => ({
        passed: false,
        behaviorPassed: false,
        unexpectedFiles: [],
        missingEdits: [],
      }),
    };
    const runPromise = runMatrix(
      [
        {
          arm: "baseline",
          model: "test/model",
          task: definition.id,
          runIndex: 1,
          definition,
          configuration: { name: "baseline", extensionPath: "unused", env: {} },
        },
      ],
      "off",
      15_000,
      1,
      { piExecutable: fakePi, signal: controller.signal },
    );
    let detachedPid: number | undefined;
    try {
      await waitUntil(async () =>
        lstat(pidFile).then(
          () => true,
          () => false,
        ),
      );
      const pids: unknown = JSON.parse(await readFile(pidFile, "utf8"));
      assert.ok(isRecord(pids));
      assert.equal(typeof pids["detached"], "number");
      detachedPid = Number(pids["detached"]);
      controller.abort();
      const results = await runPromise;
      assert.equal(results[0]?.processError, "Pi interrupted.");
      assert.equal(await readFile(termMarker, "utf8"), "yes");
      await waitUntil(async () => {
        try {
          process.kill(detachedPid ?? -1, 0);
          return false;
        } catch {
          return true;
        }
      }, 2_000);
    } finally {
      if (detachedPid !== undefined) {
        try {
          process.kill(-detachedPid, "SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }
  },
);

nodeTest(
  "real Pi classifies shell mutations alongside unexecuted sibling edit errors as bypass regardless of order",
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pi-eval-unexec-"));
    context.after(() => rm(root, { recursive: true, force: true }));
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
    const results = await runMatrix(plan, "off", 15_000, 2);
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
  "observe helpers handle duration fallback, synthetic tool paths, and vanished entries",
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pi-eval-obs-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    // resolveTurnShell: legacy host without durationMs falls back to unattributed; host with durationMs distinguishes executed vs unexecuted.
    assert.equal(resolveTurnShell([new Set(["e1"])], new Set(), new Set(), true), "bypass");
    assert.equal(
      resolveTurnShell([new Set(["e1"])], new Set(["e1"]), new Set(), true),
      "unattributed",
    );
    assert.equal(resolveTurnShell([new Set(["e1"])], new Set(), new Set(), false), "unattributed");

    // matchesExtension: synthetic <sdk:...> and empty paths return false without throwing ENOENT.
    const extensionFile = join(root, "ext.ts");
    await writeFile(extensionFile, "export default function () {}\n");
    const makeTools = (sourcePath: string): ToolInfo[] =>
      EDITING_TOOL_NAMES.map((name) => ({
        name,
        description: "",
        parameters: Type.Object({}),
        exposure: "direct",
        sourceInfo: {
          path: sourcePath,
          source: "sdk",
          scope: "temporary",
          origin: "top-level",
        },
      }));
    assert.equal(
      matchesExtension({ getAllTools: () => makeTools("<sdk:apply_patch>") }, extensionFile),
      false,
    );
    assert.equal(matchesExtension({ getAllTools: () => makeTools("") }, extensionFile), false);
    assert.equal(
      matchesExtension({ getAllTools: () => makeTools(extensionFile) }, extensionFile),
      true,
    );

    // fingerprint: branches on lstatSync (handles dangling symlinks) and skips missing paths cleanly.
    await mkdir(join(root, "sub"));
    await writeFile(join(root, "sub/file.txt"), "hello");
    await symlink(join(root, "does-not-exist"), join(root, "dangling"));
    const before = fingerprint(root);
    assert.equal(before.length, 64);
    await writeFile(join(root, "sub/file.txt"), "changed");
    assert.notEqual(fingerprint(root), before);
    assert.equal(fingerprint(join(root, "vanished-dir")).length, 64);
  },
);

nodeTest(
  "fingerprints frame symlinks and distinguish invalid UTF-8 target bytes",
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pi-eval-link-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const symlinkPath = join(root, "a");
    const directory = join(root, "b");
    await mkdir(directory);
    const entry = JSON.stringify([directory, (await lstat(directory)).mode]);
    await rm(directory, { recursive: true });
    await symlink(`target${entry}`, symlinkPath);
    const embeddedEntry = fingerprint(root);
    await rm(symlinkPath);
    await symlink("target", symlinkPath);
    await mkdir(directory);
    assert.notEqual(fingerprint(root), embeddedEntry);

    await rm(symlinkPath);
    symlinkSync(Buffer.from([0xff]), symlinkPath);
    const invalidUtf8 = fingerprint(root);
    await rm(symlinkPath);
    symlinkSync(Buffer.from([0xfe]), symlinkPath);
    assert.notEqual(fingerprint(root), invalidUtf8);
  },
);

nodeTest("fingerprints notice root permissions and nested .git mutations only", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pi-eval-root-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const original = fingerprint(root);
  await chmod(root, 0o750);
  assert.notEqual(fingerprint(root), original);
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "nested/.git"), { recursive: true });
  const before = fingerprint(root);
  await writeFile(join(root, ".git/config"), "ignored");
  assert.equal(fingerprint(root), before);
  await writeFile(join(root, "nested/.git/config"), "tracked");
  assert.notEqual(fingerprint(root), before);
});

nodeTest("fingerprints survive file and directory access refusals", async (context) => {
  if (process.getuid?.() === 0) {
    context.skip("chmod 000 does not deny access to root");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "pi-eval-unreadable-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "file");
  const dir = join(root, "directory");
  await writeFile(file, "content");
  await mkdir(dir);
  const before = fingerprint(root);
  try {
    await chmod(file, 0o000);
    await assert.rejects(readFile(file), { code: "EACCES" });
    const unreadableFile = fingerprint(root);
    assert.notEqual(unreadableFile, before);
    await chmod(dir, 0o000);
    await assert.rejects(readdir(dir), { code: "EACCES" });
    const unreadableDirectory = fingerprint(root);
    assert.notEqual(unreadableDirectory, unreadableFile);
    assert.equal(fingerprint(root), unreadableDirectory);
  } finally {
    await chmod(dir, 0o700);
  }
});

nodeTest(
  "fingerprints include every visible name in a non-searchable directory",
  async (context) => {
    if (process.getuid?.() === 0) {
      context.skip("directory search permissions do not deny root access");
      return;
    }
    const root = await mkdtemp(join(tmpdir(), "pi-eval-visible-names-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const sub = join(root, "sub");
    const first = join(sub, "a.txt");
    const second = join(sub, "b.txt");
    await mkdir(sub);
    await writeFile(first, "same");
    try {
      await chmod(sub, 0o600);
      assert.deepEqual(await readdir(sub), ["a.txt"]);
      await assert.rejects(lstat(first), { code: "EACCES" });
      const before = fingerprint(root);

      await chmod(sub, 0o700);
      await writeFile(second, "same");
      await chmod(sub, 0o600);
      assert.deepEqual((await readdir(sub)).toSorted(), ["a.txt", "b.txt"]);
      await assert.rejects(lstat(second), { code: "EACCES" });
      assert.notEqual(fingerprint(root), before);

      await chmod(sub, 0o700);
      await rm(second);
      await chmod(sub, 0o600);
      assert.equal(fingerprint(root), before);
    } finally {
      await chmod(sub, 0o700);
    }
  },
);

nodeTest("turn observations replace their JSON file instead of truncating it", async (context) => {
  const out = await mkdtemp(join(tmpdir(), "pi-eval-observe-atomic-"));
  context.after(() => rm(out, { recursive: true, force: true }));
  const observation = join(out, "observation.json");
  const original = join(out, "prior-inode");
  await writeFile(observation, '{"previous":true}');
  await link(observation, original);
  await exec(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
import observe from "./scripts/eval/observe.ts";
const handlers = new Map();
observe({
  on: (event, callback) => handlers.set(event, callback),
  getActiveTools: () => [],
  getAllTools: () => [],
  getThinkingLevel: () => "off",
});
handlers.get("turn_start")();
handlers.get("turn_end")({}, {});
`,
    ],
    { env: { ...process.env, PAE_EVAL_OBSERVATION: out, PAE_EVAL_EXTENSION: out } },
  );
  assert.deepEqual(JSON.parse(await readFile(original, "utf8")), { previous: true });
  const current: unknown = JSON.parse(await readFile(observation, "utf8"));
  assert.ok(isRecord(current));
  assert.equal(current["thinking"], "off");
  assert.deepEqual((await readdir(out)).toSorted(), ["observation.json", "prior-inode"]);
});

nodeTest(
  "observation directory resolution cannot leave a directory or launch Pi after abort",
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "pi-eval-resolution-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const { stdout } = await exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { runMatrix } from "./scripts/eval/run.ts";

const realpath = fs.realpath;
const spawn = cp.spawn;
let launches = 0;
cp.spawn = (...args) => {
  launches++;
  return spawn(...args);
};
const definition = {
  id: "resolution",
  prompt: "",
  createWorkspace: async () => ({ workdir: tmpdir(), clean: async () => {} }),
  verify: async () => { assert.fail("No run to verify"); },
};
const cell = {
  arm: "baseline", model: "test/model", task: definition.id, runIndex: 1, definition,
  configuration: { name: "baseline", extensionPath: "unused", env: {} },
};
const listeners = process.listenerCount("exit");
const outcomes = [];
for (const fail of [false, true]) {
  const controller = new AbortController();
  fs.realpath = async (path) => {
    if (path.includes("pi-eval-observe-")) {
      if (fail) {
        throw new Error("realpath failed");
      }
      controller.abort();
    }
    return realpath(path);
  };
  syncBuiltinESMExports();
  const [result] = await runMatrix([cell], "off", 500, 1, {
    signal: controller.signal,
    piExecutable: process.execPath,
  });
  outcomes.push([result.processError, launches, await fs.readdir(tmpdir()), process.listenerCount("exit") - listeners]);
}
process.stdout.write(JSON.stringify(outcomes));
`,
      ],
      { env: { ...process.env, TMPDIR: root } },
    );
    assert.deepEqual(JSON.parse(stdout), [
      ["Pi execution: Interrupted.", 0, [], 0],
      ["Pi execution: realpath failed", 0, [], 0],
    ]);
  },
);

nodeTest(
  "EvalTask createWorkspace and verify honor AbortSignal and runMatrix threads it",
  async (context) => {
    const task = fixtureTask("repeated-block-ambiguity");
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(task.createWorkspace(aborted.signal), { name: "AbortError" });
    const workspace = await task.createWorkspace();
    context.after(workspace.clean);
    await assert.rejects(task.verify(workspace.workdir, 5_000, aborted.signal), {
      name: "AbortError",
    });

    const root = await mkdtemp(join(tmpdir(), "pi-eval-sig-thread-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const fakePi = join(root, "pi");
    const ndjson = stream(
      { type: "turn_start" },
      { type: "message_end", message: { role: "assistant", usage: { totalTokens: 5 } } },
      { type: "turn_end" },
    );
    await writeFile(
      fakePi,
      `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
writeFileSync(process.env.PAE_EVAL_OBSERVATION + "/observation.json", JSON.stringify({
  host: "test", model: "test/model", thinking: "off", toolsMatch: true, extensionMatch: true,
  mutationTurns: 0, bypassTurns: 0, unattributedTurns: 0, firstMutationShell: "none",
  firstMutationTurn: null,
}));
process.stdout.write(${JSON.stringify(ndjson)});\n`,
      { mode: 0o700 },
    );
    const controller = new AbortController();
    const seenSignals: (AbortSignal | undefined)[] = [];
    const customTask: EvalTask = {
      id: "sig-check",
      prompt: "noop",
      createWorkspace: async (signal) => {
        seenSignals.push(signal);
        return { workdir: root, clean: async () => {} };
      },
      verify: async (_dir, _timeoutMs, signal) => {
        seenSignals.push(signal);
        return { passed: true, behaviorPassed: true, unexpectedFiles: [], missingEdits: [] };
      },
    };
    await runMatrix(
      [
        {
          arm: "baseline",
          model: "test/model",
          task: customTask.id,
          runIndex: 1,
          definition: customTask,
          configuration: { name: "baseline", extensionPath: "unused", env: {} },
        },
      ],
      "off",
      10_000,
      1,
      { piExecutable: fakePi, signal: controller.signal },
    );
    assert.deepEqual(seenSignals, [controller.signal, controller.signal]);
  },
);

nodeTest("A/B CLI rejects empty or whitespace --baseline and --candidate paths", async () => {
  for (const args of [
    ["--baseline", "", "--dry-run"],
    ["--baseline", "   ", "--dry-run"],
    ["--candidate", "", "--dry-run"],
    ["--candidate", "\t ", "--dry-run"],
  ]) {
    await assert.rejects(
      exec(process.execPath, ["scripts/eval/ab-harness.ts", ...args]),
      (error: unknown) =>
        isRecord(error) &&
        error["code"] === 1 &&
        typeof error["stderr"] === "string" &&
        /must be a nonempty path/u.test(error["stderr"]),
    );
  }
});

nodeTest("sequential behavior and mutation checks share one deadline", async (context) => {
  const fixture = fixtureTask("multi-file-coordinated-refactor");
  const { workdir, clean } = await fixture.createWorkspace();
  context.after(clean);
  await coordinated(workdir);
  const path = join(workdir, "test/quote.test.ts");
  await writeFile(
    path,
    `${await readFile(path, "utf8")}\nawait new Promise((resolve) => setTimeout(resolve, 400));\n`,
  );
  assert.equal((await fixture.verify(workdir, 1_000)).behaviorPassed, false);
  const relaxed = await fixture.verify(workdir, 10_000);
  assert.equal(relaxed.passed, true, relaxed.behaviorError);
});
