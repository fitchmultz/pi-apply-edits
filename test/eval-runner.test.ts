import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { buildReport } from "../scripts/eval/report.ts";
import { resolvePiExecutable, runMatrix, type PlannedCell } from "../scripts/eval/run.ts";
import type { EvalArm, EvalTask, TaskVerification } from "../scripts/eval/types.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { execFile as exec } from "./editing-support.ts";
import {
  end,
  fixtureTask,
  observationJson,
  start,
  stream,
  writeFakePi,
} from "./eval-ab-support.ts";

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 25_000): Promise<void> {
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

function closeCode(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((complete) => {
    child.once("close", (code: number | null) => {
      complete(code);
    });
  });
}

function singleCell(
  definition: EvalTask,
  env: Readonly<Record<string, string>> = {},
): readonly PlannedCell[] {
  const configuration: EvalArm = { name: "baseline", extensionPath: "unused", env };
  return [
    {
      arm: configuration.name,
      model: "test/model",
      task: definition.id,
      runIndex: 1,
      definition,
      configuration,
    },
  ];
}

nodeTest(
  "a cell infrastructure error preserves its metrics and every other completed cell",
  async () => {
    await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-cell-test-"));
    const root = temporary.path;
    const bin = join(root, "bin");
    await mkdir(bin);
    const ndjson = stream(
      { type: "turn_start" },
      start("c", "replace_text", { files: [{ path: "src/example.ts" }] }),
      end("c", "replace_text"),
      { type: "message_end", message: { role: "assistant", usage: { totalTokens: 70 } } },
    );
    await writeFakePi(
      join(bin, "pi"),
      `const { writeFileSync } = require("node:fs");
if (process.argv.at(-1) === "cli") {
  process.stderr.write("Model unavailable");
  process.exitCode = 2;
} else {
  const obs = ${observationJson({ model: "test/local", mutationTurns: 1, firstMutationTurn: 1 })};
  if (process.argv.at(-1) === "missing") obs.firstMutationTurn = null;
  writeFileSync(process.env.PAE_EVAL_OBSERVATION + "/observation.json", JSON.stringify(obs));
}
process.stdout.write(${JSON.stringify(ndjson)});`,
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
  async () => {
    await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-symlink-"));
    const root = temporary.path;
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
    await writeFakePi(
      join(bin, "pi"),
      `const { writeFileSync } = require("node:fs");
writeFileSync(process.env.SYMLINK_CWD_RECEIPT, process.cwd());
writeFileSync(process.env.PAE_EVAL_OBSERVATION + "/observation.json", ${JSON.stringify(
        observationJson({ mutationTurns: 2, firstMutationTurn: 1 }),
      )});
process.stdout.write(${JSON.stringify(ndjson)});`,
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
    const results = await runMatrix(
      singleCell(definition, { SYMLINK_CWD_RECEIPT: cwdReceipt }),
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
    assert.equal(verified[0], canonicalWorkspace);
    assert.equal(await readFile(cwdReceipt, "utf8"), canonicalWorkspace);
  },
);

nodeTest(
  "Pi executable resolution records a clear failure before creating workspaces",
  async () => {
    await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-pi-"));
    const root = temporary.path;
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
      runMatrix(singleCell(definition), "off", 1_000, 1, { piExecutable: notExecutable }),
      /Pi executable is not executable/u,
    );
    assert.equal(created, false);
  },
);

for (const immediateExit of [false, true]) {
  nodeTest(
    immediateExit
      ? "a second signal kills the active Pi process group before exiting"
      : "A/B CLI stops active Pi process groups and cleans workspaces on SIGINT",
    async () => {
      await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-signal-"));
      const root = temporary.path;
      const temporaryRoot = join(root, "tmp");
      const bin = join(root, "bin");
      const pidFile = join(root, "pids.json");
      const termMarker = join(root, "terminating");
      const out = join(root, "out");
      await Promise.all([mkdir(temporaryRoot), mkdir(bin)]);
      const fakePi = join(bin, "pi");
      await writeFakePi(
        fakePi,
        `const { renameSync, writeFileSync } = require("node:fs");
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
setInterval(() => {}, 1000);`,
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
      const stderr: string[] = [];
      child.stdout.resume();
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

nodeTest("runMatrix sends SIGTERM on abort so Pi can clean up detached subprocesses", async () => {
  await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-term-"));
  const root = temporary.path;
  const pidFile = join(root, "pids.json");
  const termMarker = join(root, "got-sigterm");
  const fakePi = join(root, "pi");
  await writeFakePi(
    fakePi,
    `const { renameSync, writeFileSync } = require("node:fs");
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
setInterval(() => {}, 1000);`,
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
  const runPromise = runMatrix(singleCell(definition), "off", 15_000, 1, {
    piExecutable: fakePi,
    signal: controller.signal,
  });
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
});

nodeTest(
  "observation directory resolution cannot leave a directory or launch Pi after abort",
  async () => {
    await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-resolution-"));
    const root = temporary.path;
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

    await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-sig-thread-"));
    const root = temporary.path;
    const fakePi = join(root, "pi");
    const ndjson = stream(
      { type: "turn_start" },
      { type: "message_end", message: { role: "assistant", usage: { totalTokens: 5 } } },
      { type: "turn_end" },
    );
    await writeFakePi(
      fakePi,
      `const { writeFileSync } = require("node:fs");
writeFileSync(process.env.PAE_EVAL_OBSERVATION + "/observation.json", ${JSON.stringify(observationJson())});
process.stdout.write(${JSON.stringify(ndjson)});`,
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
    await runMatrix(singleCell(customTask), "off", 10_000, 1, {
      piExecutable: fakePi,
      signal: controller.signal,
    });
    assert.deepEqual(seenSignals, [controller.signal, controller.signal]);
  },
);
