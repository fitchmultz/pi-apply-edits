import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const phase = process.argv[2];
const gates = [];
if (phase === undefined || phase === "static") {
  gates.push("policy:check", "lint", "format:check", "quality:probes", "pack:check");
}
if (phase === undefined || phase === "runtime") {
  gates.push("typecheck");
}
if (gates.length === 0) {
  throw new Error("Expected static or runtime");
}

// Start long-running suites first so a late worker cannot strand the rest of the pool.
function runtimeTests(): string[] {
  const priority = [
    "batch-receipts",
    "eval-ab",
    "apply-edits",
    "publication",
    "native-metadata",
    "queue-paths",
  ]
    .map((name) => name + ".test.ts")
    .reverse();
  return readdirSync("test")
    .filter((name) => name.endsWith(".test.ts") && !name.startsWith("quality"))
    .sort((a, b) => priority.indexOf(b) - priority.indexOf(a))
    .map((name) => "test/" + name);
}

for (const gate of gates) {
  process.stdout.write(`\n=== ${gate} ===\n`);
  const result = spawnSync("npm", ["run", gate], { stdio: "inherit" });
  if (result.error !== undefined || result.status !== 0) {
    process.stderr.write(
      `${gate} failed: ${result.error?.message ?? result.signal ?? String(result.status)}\n`,
    );
    process.exitCode = 1;
  }
}

if (phase === undefined || phase === "runtime") {
  // The CLI alphabetizes even explicit paths. run({ files }) preserves scheduling order.
  const tests = run({ files: runtimeTests(), concurrency: true });
  tests.on("test:fail", () => {
    process.exitCode = 1;
  });
  tests.pipe(new spec()).pipe(process.stdout);
}
