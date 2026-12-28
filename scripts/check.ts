import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { sourceDigest as linuxDigest } from "./build-linux-addon.mjs";
import { sourceDigest as macosDigest } from "./build-macos-addon.mjs";
import { cCompiler, cFlags, nodeHeaders } from "./native.mjs";
import { roamCliSkip } from "./roam-cli.ts";

const phase = process.argv[2];
const gates = [];
if (phase === undefined || phase === "static") {
  checkNativeSources();
  gates.push("policy:check", "lint", "format:check", "quality:probes", "pack:check");
}
if (phase === undefined || phase === "runtime") {
  if (process.platform === "darwin" || process.platform === "linux") {
    checkNative();
  }
  gates.push("build", "typecheck");
  if (roamCliSkip === false) {
    gates.push("check:roam");
  } else {
    process.stdout.write(`Skipping check:roam: ${roamCliSkip}\n`);
  }
}
if (phase === "native") {
  checkNative();
  checkNativeSources();
} else if (gates.length === 0) {
  throw new Error("Expected static, runtime or native");
}

function checkGlibc(): void {
  const info = execFileSync("readelf", ["-l", "-d", "--version-info", "native/linux-x64.node"], {
    encoding: "utf8",
  });
  const dependencies = info.split("\n").filter((line) => line.includes("(NEEDED)"));
  if (
    info.includes("GLIBC_PRIVATE") ||
    info.includes("INTERP") ||
    dependencies.length !== 1 ||
    dependencies[0]?.includes("[libc.so.6]") !== true
  ) {
    throw new Error(
      `Unexpected Linux addon interpreter, dependencies, or private symbols:\n${info}`,
    );
  }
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

function checkNativeSources(): void {
  if (process.platform === "linux") {
    checkGlibc();
  }
  const sources = ["native", "test/fixtures"].flatMap((directory) =>
    readdirSync(directory)
      .filter((name) => /\.[ch]$/u.test(name))
      .map((name) => join(directory, name)),
  );
  execFileSync("clang-format", ["--dry-run", "--Werror", ...sources], { stdio: "inherit" });
}

function checkNative(): void {
  const compiler = cCompiler();
  const clang = execFileSync(compiler, ["--version"], { encoding: "utf8" }).includes("clang");
  const darwin = process.platform === "darwin";
  const fixture = darwin ? "macos-acl" : "linux-fs";
  const analyzer = clang
    ? ["-O2", "--analyze", "-Xanalyzer", "-analyzer-output=text", "-Xanalyzer", "-analyzer-werror"]
    : ["-fanalyzer", "-c"];
  const target = darwin ? ["-mmacosx-version-min=11.0"] : ["-fPIC", "-fvisibility=hidden"];
  const files = [
    [
      ...target,
      "-isystem",
      nodeHeaders,
      `-DPI_APPLY_EDITS_SOURCE_DIGEST="${darwin ? macosDigest() : linuxDigest()}"`,
      `native/${fixture}.c`,
    ],
    [`test/fixtures/${fixture}.c`],
    ["test/fixtures/compat_c23.c"],
    ...(process.platform === "linux" ? [["-fPIC", "test/fixtures/reject-xattr.c"]] : []),
  ];
  process.stdout.write(`\n=== ${fixture}: C23 static analysis (${compiler}) ===\n`);
  for (const file of files) {
    execFileSync(compiler, [...cFlags, ...analyzer, ...file, "-o", "/dev/null"], {
      stdio: "inherit",
    });
  }
  using directory = mkdtempDisposableSync(join(tmpdir(), "pi-apply-edits-native-"));
  const executable = join(directory.path, "check");
  const sanitized = [
    "-O1",
    "-g",
    "-fsanitize=address,undefined",
    ...(clang ? ["-fsanitize=function"] : []),
    "-fno-sanitize-recover=all",
    "-fno-omit-frame-pointer",
  ];
  for (const name of [fixture, "compat_c23"]) {
    const modes = [sanitized, ["-O2"]];
    if (!darwin || name === "compat_c23") {
      modes.push([...sanitized, "-DCOMPAT_C23_FORCE_FALLBACK"]);
    }
    for (const flags of modes) {
      process.stdout.write(`\n=== ${name}: ${flags.join(" ")} ===\n`);
      execFileSync(compiler, [...cFlags, ...flags, `test/fixtures/${name}.c`, "-o", executable], {
        stdio: "inherit",
      });
      execFileSync(executable, { cwd: directory.path, stdio: "inherit" });
    }
  }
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
