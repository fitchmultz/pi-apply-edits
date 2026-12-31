import assert from "node:assert/strict";
import { chmod, mkdir, mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { isRecord } from "../src/editing/contracts.ts";
import { execFile as exec } from "./editing-support.ts";
import { observationJson, stream, writeFakePi } from "./eval-ab-support.ts";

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

nodeTest("A/B CLI prints completed results when report persistence fails", async () => {
  await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-write-"));
  const root = temporary.path;
  const out = join(root, "out");
  await mkdir(out);
  const fakePi = join(root, "pi");
  const ndjson = stream(
    { type: "turn_start" },
    { type: "message_end", message: { role: "assistant", usage: { totalTokens: 10 } } },
    { type: "turn_end" },
  );
  await writeFakePi(
    fakePi,
    `const { chmodSync, writeFileSync } = require("node:fs");
writeFileSync(process.env.PAE_EVAL_OBSERVATION + "/observation.json", ${JSON.stringify(observationJson())});
process.stdout.write(${JSON.stringify(ndjson)});
chmodSync(process.env.FAKE_OUT, 0o555);`,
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

nodeTest("A/B CLI rejects empty or whitespace --baseline and --candidate paths", async () => {
  await Promise.all(
    [
      ["--baseline", "", "--dry-run"],
      ["--baseline", "   ", "--dry-run"],
      ["--candidate", "", "--dry-run"],
      ["--candidate", "\t ", "--dry-run"],
    ].map((args) =>
      assert.rejects(
        exec(process.execPath, ["scripts/eval/ab-harness.ts", ...args]),
        (error: unknown) =>
          isRecord(error) &&
          error["code"] === 1 &&
          typeof error["stderr"] === "string" &&
          /must be a nonempty path/u.test(error["stderr"]),
      ),
    ),
  );
});
