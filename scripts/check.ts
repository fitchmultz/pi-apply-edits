import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readdirSync, readFileSync, statSync } from "node:fs";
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
  gates.push(
    "policy:check",
    "check:size",
    "build",
    "check:waivers",
    "lint",
    "format:check",
    "quality:probes",
    "pack:check",
  );
}
if (phase === undefined || phase === "runtime") {
  if (process.platform === "darwin" || process.platform === "linux") {
    checkNative();
  }
  if (phase === "runtime") {
    gates.push("build");
  }
  gates.push("typecheck");
  if (roamCliSkip === false) {
    gates.push("check:roam");
  } else {
    process.stdout.write(`Skipping check:roam: ${roamCliSkip}\n`);
  }
}
let shard;
if (phase === "shard") {
  const parts = /^(\d+)\/(\d+)$/u.exec(process.argv[3] ?? "");
  if (!parts || process.argv.length !== 4) {
    throw new Error("Usage: npm run test:shard -- <index>/<total>");
  }
  shard = { index: Number(parts[1]), total: Number(parts[2]) };
} else if (phase === "native") {
  checkNative();
  checkNativeSources();
} else if (gates.length === 0) {
  throw new Error("Expected static, runtime, native, or shard");
}

function checkGlibc(info: string): void {
  if (info.includes("GLIBC_PRIVATE")) {
    throw new Error("Linux addon depends on private glibc symbols");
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

function checkExports(file: string, exports: string[], prefix = ""): void {
  const expected = [
    `${prefix}napi_register_module_v1`,
    `${prefix}node_api_module_get_api_version_v1`,
  ];
  if (exports.sort().join("\n") !== expected.join("\n")) {
    throw new Error(`${file}: unexpected dynamic exports: ${exports.join(", ")}`);
  }
}

function checkElf(readelf: string, file: string, dependency: string): string {
  const info = execFileSync(
    readelf,
    ["-W", "-h", "-l", "-d", "-n", "--dyn-syms", "--version-info", file],
    { encoding: "utf8" },
  );
  const dependencies = Array.from(
    info.matchAll(/\(NEEDED\)[^\n]+?\[([^\]\n]+)\]/gu),
    (match) => match[1],
  );
  if (/^\s*INTERP\s/mu.test(info) || dependencies.length !== 1 || dependencies[0] !== dependency) {
    throw new Error(`${file}: expected no interpreter and exactly one dependency (${dependency})`);
  }
  const exports = [];
  for (const line of info.split("\n")) {
    const symbol =
      /^\s*\d+:\s+\S+\s+\d+\s+\S+\s+(?:GLOBAL|WEAK|UNIQUE)\s+(?:DEFAULT|PROTECTED)\s+(?!UND\s)\S+\s+(\S+)/u.exec(
        line,
      )?.[1];
    if (symbol !== undefined) {
      exports.push(symbol);
    }
  }
  checkExports(file, exports);
  return info;
}

function checkMacosExports(): void {
  const file = "native/darwin-arm64.node";
  const exports = execFileSync("nm", ["-gU", "-j", file], { encoding: "utf8" });
  checkExports(file, exports.trim().split("\n"), "_");
}

function checkPrebuilds(): void {
  const readelf = ["readelf", "/opt/homebrew/opt/llvm/bin/llvm-readelf"].find(
    (command) => spawnSync(command, ["--version"]).status === 0,
  );
  if (readelf !== undefined) {
    const linux = checkElf(readelf, "native/linux-x64.node", "libc.so.6");
    if (!/^\s*Machine:\s+Advanced Micro Devices X86-64\s*$/mu.test(linux)) {
      throw new Error("Linux addon must be x86-64");
    }
    checkGlibc(linux);
    const android = checkElf(readelf, "native/android-arm64.node", "libc.so");
    const hasAndroidIdentNote =
      android.includes("NT_ANDROID_TYPE_IDENT") ||
      (android.includes(".note.android.ident") &&
        /^\s*Android\s+0x[0-9a-f]+\s+NT_VERSION\b/mu.test(android));
    if (
      !/^\s*Machine:\s+AArch64\s*$/mu.test(android) ||
      !/^\s*LOAD\s+.*\s0x4000\s*$/mu.test(android) ||
      !hasAndroidIdentNote
    ) {
      throw new Error(
        "Android addon must be AArch64 with 16 KiB LOAD alignment and Android ident note",
      );
    }
  } else if (process.platform === "linux") {
    throw new Error("Native prebuild verification requires readelf on Linux");
  }
  if (process.platform === "darwin") {
    checkMacosExports();
  }
}

function checkBannedCalls(file: string): void {
  const lineNumbers = [1];
  let physicalLine = 1;
  // C splices backslash-newline before tokenizing, including inside comments.
  const source = readFileSync(file, "utf8").replace(/\\\r?\n|\r?\n/gu, (newline) => {
    physicalLine += 1;
    if (newline.startsWith("\\")) {
      return "";
    }
    lineNumbers.push(physicalLine);
    return "\n";
  });
  const tokens =
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\s+|[a-zA-Z0-9_]+|./gu;
  const banned =
    /^(?:alloca|__builtin_alloca|strcpy|strcat|sprintf|vsprintf|gets|scanf|fscanf|sscanf)$/u;
  let line = 0;
  let previous = "";
  let previousLine = 0;
  for (const [token] of source.matchAll(tokens)) {
    if (token.startsWith("/*") || token.startsWith("//") || /^\s/u.test(token)) {
      line += token.split("\n").length - 1;
      continue;
    }
    if (token === "(" && banned.test(previous)) {
      throw new Error(`${file}:${String(lineNumbers[previousLine])}: banned call to ${previous}`);
    }
    previous = token;
    previousLine = line;
  }
}

function checkNativeSources(): void {
  const sources = ["native", "test/fixtures"].flatMap((directory) =>
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.[ch]$/u.test(entry.name))
      .map((entry) => join(entry.parentPath, entry.name)),
  );
  execFileSync("clang-format", ["--dry-run", "--Werror", ...sources], { stdio: "inherit" });
  for (const file of sources) {
    checkBannedCalls(file);
  }
  checkPrebuilds();
}

function checkNativeSyntax(
  compiler: string,
  analyzer: string,
  fixture: string,
  darwin: boolean,
): void {
  const analyzerFlags = [
    "-O2",
    "-DNDEBUG",
    "--analyze",
    "-Xanalyzer",
    "-analyzer-output=text",
    "-Xanalyzer",
    "-analyzer-werror",
  ];
  const files = [
    [
      ...(darwin ? ["-mmacosx-version-min=11.0"] : ["-fPIC"]),
      "-fvisibility=hidden",
      "-isystem",
      nodeHeaders,
      `-DPI_APPLY_EDITS_SOURCE_DIGEST="${darwin ? macosDigest() : linuxDigest()}"`,
      `native/${fixture}.c`,
    ],
    [`test/fixtures/${fixture}.c`],
    ["test/fixtures/compat_c23.c"],
    ...(darwin ? [] : [["-fPIC", "test/fixtures/reject-xattr.c"]]),
  ];
  process.stdout.write(`\n=== ${fixture}: C23 static analysis (${analyzer}) ===\n`);
  for (const file of files) {
    execFileSync(analyzer, [...cFlags, ...analyzerFlags, ...file, "-o", "/dev/null"], {
      stdio: "inherit",
    });
    // These translation units have no variable-bound array parameters.
    for (const mode of [[], ["-O2", "-DNDEBUG"], ["-DCOMPAT_C23_FORCE_FALLBACK"]]) {
      execFileSync(compiler, [...cFlags, "-Werror=vla", "-fsyntax-only", ...mode, ...file], {
        stdio: "inherit",
      });
    }
  }
  for (const flags of [
    ["native/compat_c23.h"],
    ["native/compat_c23.h", "-DCOMPAT_C23_FORCE_FALLBACK"],
    ...(darwin ? [] : [["native/linux-fs.h"]]),
  ]) {
    execFileSync(
      compiler,
      [...cFlags, "-Werror=vla", "-x", "c", "-fsyntax-only", "-include", ...flags, "/dev/null"],
      {
        stdio: "inherit",
      },
    );
  }
}

function nativeFixtureModes(
  compiler: string,
  darwin: boolean,
  clang: boolean,
  appleClang: boolean,
): { readonly sanitized: readonly string[]; readonly thread: readonly string[] | undefined } {
  const extended = "-fsanitize=address,undefined,vptr,float-divide-by-zero";
  const fatal = ["-fno-sanitize-recover=all", "-fno-omit-frame-pointer"];
  const supported =
    spawnSync(compiler, ["-std=c23", "-x", "c", "-fsyntax-only", extended, ...fatal, "-"], {
      input: "int main(void) { return 0; }\n",
    }).status === 0;
  const sanitized = [
    "-O1",
    "-g3",
    supported ? extended : "-fsanitize=address,undefined",
    ...(clang && !(darwin && process.arch === "arm64" && appleClang)
      ? ["-fsanitize=function"]
      : []),
    ...fatal,
  ];
  const thread =
    clang || !darwin ? ["-O1", "-g3", "-fsanitize=thread", ...fatal, "-pthread"] : undefined;
  return { sanitized, thread };
}

function checkNative(): void {
  const compiler = cCompiler();
  const version = execFileSync(compiler, ["--version"], { encoding: "utf8" });
  const clang = /clang version/iu.test(version);
  const appleClang = /Apple clang/iu.test(version);
  const darwin = process.platform === "darwin";
  if (darwin) {
    checkMacosExports();
  }
  const fixture = darwin ? "macos-acl" : "linux-fs";
  checkNativeSyntax(compiler, clang ? compiler : "clang", fixture, darwin);

  const { sanitized, thread } = nativeFixtureModes(compiler, darwin, clang, appleClang);
  using directory = mkdtempDisposableSync(join(tmpdir(), "pi-apply-edits-native-"));
  const executable = join(directory.path, "check");
  const threadOptions = [process.env["TSAN_OPTIONS"], "halt_on_error=1"].filter(Boolean).join(":");
  for (const name of [fixture, "compat_c23"]) {
    const modes = [
      sanitized,
      ...(!darwin || name === "compat_c23" ? [[...sanitized, "-DCOMPAT_C23_FORCE_FALLBACK"]] : []),
      ...(thread === undefined ? [] : [thread]),
      ["-O2", "-DNDEBUG"],
    ];
    for (const flags of modes) {
      process.stdout.write(`\n=== ${name}: ${flags.join(" ")} ===\n`);
      execFileSync(compiler, [...cFlags, ...flags, `test/fixtures/${name}.c`, "-o", executable], {
        stdio: "inherit",
      });
      execFileSync(executable, {
        cwd: directory.path,
        stdio: "inherit",
        env: flags === thread ? { ...process.env, TSAN_OPTIONS: threadOptions } : process.env,
      });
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

if (phase === undefined || phase === "runtime" || shard) {
  // Node distributes the ordered list round-robin. Only the standalone command
  // selects a shard: each host's qualification still exercises the full list.
  const tests = run({ files: runtimeTests(), concurrency: true, isolation: "process", shard });
  tests.on("test:fail", () => {
    process.exitCode = 1;
  });
  tests.pipe(new spec()).pipe(process.stdout);
}
