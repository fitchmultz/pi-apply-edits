import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { isRecord } from "../src/editing/contracts.ts";

const root = resolve(import.meta.dirname, "..");
const lintExecutable = join(root, "node_modules", ".bin", "oxlint");
const policy: unknown = JSON.parse(
  execFileSync(lintExecutable, ["--print-config"], { cwd: root, encoding: "utf8" }),
);
const compilerPolicy: unknown = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8"));
assert(isRecord(compilerPolicy));
assert(isRecord(compilerPolicy.compilerOptions));
const compilerOptions = compilerPolicy.compilerOptions;

export interface Diagnostic {
  readonly identity: string;
  readonly filename: string;
  readonly line: number;
  readonly column: number;
}
export interface ProbeResult {
  readonly status: number | null;
  readonly diagnostics: readonly Diagnostic[];
  readonly stdout: string;
  readonly stderr: string;
}

/** Keep the repository's exact runner rule options while isolating control-flow diagnostics. */
export function frameworkConfig(): string {
  assert(isRecord(policy));
  assert(Array.isArray(policy.overrides));
  const testRules: unknown = policy.overrides.find(
    (override: unknown) =>
      isRecord(override) &&
      isRecord(override.rules) &&
      "node-test/expect-assertions" in override.rules,
  );
  assert(isRecord(testRules));
  assert(isRecord(testRules.rules));
  return JSON.stringify({
    plugins: ["eslint"],
    categories: { correctness: "off" },
    jsPlugins: [{ name: "node-test", specifier: join(root, "scripts", "node-test-plugin.ts") }],
    rules: Object.fromEntries(
      Object.entries(testRules.rules).filter(([name]) => name.startsWith("node-test/")),
    ),
  });
}

export async function inProbe<T>(
  files: Readonly<Record<string, string>>,
  run: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "pi-quality-"));
  try {
    await mkdir(join(directory, "node_modules"));
    const dependencies = await readdir(join(root, "node_modules"));
    await Promise.all(
      dependencies.map(async (dependency) => {
        await symlink(
          join(root, "node_modules", dependency),
          join(directory, "node_modules", dependency),
          "dir",
        );
      }),
    );
    const inputs = {
      "package.json": '{"type":"module"}',
      "tsconfig.json": JSON.stringify({
        compilerOptions,
        include: ["**/*.ts"],
      }),
      ...files,
    };
    await Promise.all(
      Object.entries(inputs).map(async ([path, content]) => {
        await mkdir(dirname(join(directory, path)), { recursive: true });
        await writeFile(join(directory, path), content);
      }),
    );
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function lint(directory: string, paths: readonly string[] = ["."]): ProbeResult {
  const result = spawnSync(lintExecutable, ["--format=json", ...paths], {
    cwd: directory,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.error, undefined, result.stderr);
  const output: unknown = JSON.parse(result.stdout);
  assert(isRecord(output), result.stdout);
  assert(Array.isArray(output.diagnostics), result.stdout);
  const diagnostics = output.diagnostics.map((item: unknown) => {
    assert(isRecord(item));
    const identity: unknown = typeof item.code === "string" ? item.code : item.message;
    assert.equal(typeof identity, "string");
    assert.equal(typeof item.filename, "string");
    assert(Array.isArray(item.labels));
    const label: unknown = item.labels[0];
    assert(isRecord(label));
    assert(isRecord(label.span));
    assert.equal(typeof label.span.line, "number");
    assert.equal(typeof label.span.column, "number");
    if (
      typeof identity !== "string" ||
      typeof item.filename !== "string" ||
      typeof label.span.line !== "number" ||
      typeof label.span.column !== "number"
    ) {
      throw new Error("Invalid diagnostic shape");
    }
    return {
      identity,
      filename: item.filename,
      line: label.span.line,
      column: label.span.column,
    };
  });
  return { status: result.status, diagnostics, stdout: result.stdout, stderr: result.stderr };
}

export function expectDiagnostics(
  result: ProbeResult,
  expected: readonly (readonly [string, number, number?])[],
  filename = "probe.ts",
): void {
  assert(
    result.diagnostics.every((diagnostic) => diagnostic.filename === filename),
    result.stdout,
  );
  assert.equal(result.status, expected.length === 0 ? 0 : 1, result.stdout);
  const columns = expected.some((diagnostic) => diagnostic.length === 3);
  assert.deepEqual(
    result.diagnostics
      .map((diagnostic) =>
        columns
          ? [diagnostic.identity, diagnostic.line, diagnostic.column]
          : [diagnostic.identity, diagnostic.line],
      )
      .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    expected.toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    result.stdout,
  );
}

type ProbeDiagnostic = readonly [string, number];
interface ProbeComparison {
  readonly name: string;
  readonly actual: readonly ProbeDiagnostic[];
  readonly expected: readonly ProbeDiagnostic[];
}

/** One module per case keeps bindings private while sharing compiler and plugin startup. */
export async function lintProbes(
  probes: readonly {
    readonly name?: string;
    readonly body: string;
    readonly expected: readonly ProbeDiagnostic[];
  }[],
  testImport: string,
): Promise<ProbeComparison[]> {
  const path = (index: number) => `test/probe-${index}.test.ts`;
  const paths = probes.map((_, index) => path(index));
  const files: Record<string, string> = {
    ".oxlintrc.json": frameworkConfig(),
    "test/foreign.ts":
      "export function inProbe(_files: unknown, _run: () => void): void {} export function expectDiagnostics(): void {}",
  };
  for (const [index, probe] of probes.entries()) {
    files[path(index)] = `${testImport}\nimport assert from "node:assert/strict";\n${probe.body}`;
  }
  const result = await inProbe(files, (directory) => Promise.resolve(lint(directory, paths)));
  assert.equal(
    result.status,
    probes.some((probe) => probe.expected.length > 0) ? 1 : 0,
    result.stdout,
  );
  assert(
    result.diagnostics.every(({ filename }) => paths.includes(filename)),
    result.stdout,
  );
  const compare = (a: ProbeDiagnostic, b: ProbeDiagnostic) =>
    a[1] === b[1] ? a[0].localeCompare(b[0]) : a[1] - b[1];
  return probes.map((probe, index) => ({
    name: probe.name ?? path(index),
    actual: result.diagnostics
      .filter(({ filename }) => filename === paths[index])
      .map(({ identity, line }): ProbeDiagnostic => [identity, line])
      .sort(compare),
    expected: probe.expected.toSorted(compare),
  }));
}
