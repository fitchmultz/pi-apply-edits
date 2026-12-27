import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const phase = process.argv[2];
const gates = [];
if (phase === undefined || phase === "static") {
  if (process.platform === "linux") {
    checkGlibc();
  }
  gates.push("policy:check", "lint", "format:check", "quality:probes", "pack:check");
}
if (phase === undefined || phase === "runtime") {
  if (process.platform === "darwin" || process.platform === "linux") {
    checkNative();
  }
  gates.push("build", "typecheck");
}
if (phase === "native") {
  checkNative();
} else if (gates.length === 0) {
  throw new Error("Expected static, runtime or native");
}

function checkGlibc(): void {
  const info = execFileSync("readelf", ["--version-info", "native/linux-x64.node"], {
    encoding: "utf8",
  });
  const compare = new Intl.Collator("en", { numeric: true }).compare;
  const latest = info
    .match(/GLIBC_\d+(?:\.\d+)+/gu)
    ?.sort(compare)
    .at(-1);
  if (latest === undefined || compare(latest, "GLIBC_2.35") > 0) {
    throw new Error(`Expected at most GLIBC_2.35, found ${latest ?? "no GLIBC versions"}`);
  }
  process.stdout.write(`Linux addon requires at most ${latest}\n`);
}

function checkNative(): void {
  const darwin = process.platform === "darwin";
  const compiler = darwin
    ? "cc"
    : [process.env.CC, "clang", "cc", "gcc"].find(
        (cc) =>
          cc !== undefined &&
          spawnSync(cc, ["-std=c23", "-x", "c", "-fsyntax-only", "-"], {
            input: "#include <stdckdint.h>\nconstexpr int value = 1;\n",
          }).status === 0,
      );
  if (compiler === undefined) {
    throw new Error("Linux ASan + UBSan requires a C23 compiler. Set CC to a compatible compiler.");
  }
  using directory = mkdtempDisposableSync(join(tmpdir(), "pi-apply-edits-native-"));
  const executable = join(directory.path, "check");
  const fixture = darwin ? "macos-acl" : "linux-fs";
  process.stdout.write(`\n=== ${fixture}: C23 ASan + UBSan (${compiler}) ===\n`);
  execFileSync(
    compiler,
    [
      "-std=c23",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-Wpedantic",
      "-O1",
      "-g",
      "-fsanitize=address,undefined",
      "-fno-sanitize-recover=all",
      "-fno-omit-frame-pointer",
      `test/fixtures/${fixture}.c`,
      "-o",
      executable,
    ],
    { stdio: "inherit" },
  );
  execFileSync(executable, { cwd: directory.path, stdio: "inherit" });
}

// Start larger suites first so fewer workers sit idle waiting for the last suite to finish.
function runtimeTests(): string[] {
  return readdirSync("test")
    .filter((name) => name.endsWith(".test.ts") && !name.startsWith("quality"))
    .map((name) => "test/" + name)
    .map((file) => ({ file, size: statSync(file).size }))
    .sort((a, b) => (a.size === b.size ? a.file.localeCompare(b.file) : b.size - a.size))
    .map(({ file }) => file);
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
