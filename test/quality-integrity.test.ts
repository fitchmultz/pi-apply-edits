import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { inProbe, probeTsconfig, repoPath } from "./quality-probe-support.ts";

const format = readFileSync(repoPath(".oxfmtrc.json"), "utf8");
const lintConfig = readFileSync(repoPath(".oxlintrc.json"), "utf8");
const qualityConfigUrl = pathToFileURL(repoPath("scripts/quality-config.ts")).href;
const checkPolicyPath = repoPath("scripts/check-policy.ts");

const unexpectedProjects = [
  "tsconfig.other.json",
  "tsconfig-ci.json",
  "tsconfig.jsonc",
  "roam/tsconfig.build.json",
  "jsconfig.jsonc",
];

const configCases = [
  {
    name: "baseline",
    files: [".oxfmtrc.json", "tsconfig.json", "tsconfig.build.json"],
    inputs: {},
    expected: [],
  },
  {
    name: "unexpected compiler projects",
    files: [".oxfmtrc.json", "tsconfig.json", "tsconfig.build.json", ...unexpectedProjects],
    inputs: {},
    expected: unexpectedProjects.map((path) => ({
      path,
      line: 1,
      message:
        "Add the compiler project to the real acceptance gates before assigning source to it",
    })),
  },
  {
    name: "nested configuration",
    files: [".oxfmtrc.json", "src/.oxlintrc.json"],
    inputs: { "src/.oxlintrc.json": "{}" },
    expected: [
      {
        path: "src/.oxlintrc.json",
        line: 1,
        message:
          "Nested quality configuration and additional ignore files require a reviewed mapping",
      },
    ],
  },
  {
    name: "formatter ownership",
    files: [".oxfmtrc.json"],
    inputs: { ".oxfmtrc.json": '{"ignorePatterns":["src/**"]}' },
    expected: [
      {
        path: ".oxfmtrc.json",
        line: 1,
        message: "Only the npm-owned package-lock.json is mapped out of formatter coverage",
      },
    ],
  },
  {
    name: "bulk suppression",
    files: [".oxfmtrc.json", "oxlint-suppressions.json"],
    inputs: { "oxlint-suppressions.json": "{}" },
    expected: [
      {
        path: "oxlint-suppressions.json",
        line: 1,
        message: "Bulk lint suppressions are forbidden",
      },
    ],
  },
];

nodeTest(
  "quality-gate config checks cover nested configs, formatter ownership, compiler projects, and suppressions",
  async () => {
    const probeFiles: Record<string, string> = {};
    const specs = configCases.map((probe, index) => {
      const subdir = `case-${index}`;
      const caseInputs: Record<string, string> = { ".oxfmtrc.json": format, ...probe.inputs };
      for (const [path, content] of Object.entries(caseInputs)) {
        probeFiles[`${subdir}/${path}`] = content;
      }
      return { subdir, files: probe.files };
    });
    await inProbe(probeFiles, (directory) => {
      const script = [
        `import { join } from "node:path";`,
        `import { checkQualityConfig } from ${JSON.stringify(qualityConfigUrl)};`,
        `const root = process.cwd();`,
        `const specs = ${JSON.stringify(specs)};`,
        `const results = specs.map(({ subdir, files }) => { process.chdir(join(root, subdir)); return checkQualityConfig(files); });`,
        `process.stdout.write(JSON.stringify(results));`,
      ].join(" ");
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: directory,
        encoding: "utf8",
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      const actual: unknown = JSON.parse(result.stdout);
      assert(Array.isArray(actual));
      assert.equal(actual.length, configCases.length);
      for (const [index, probe] of configCases.entries()) {
        assert.deepEqual(actual[index], probe.expected, probe.name);
      }
    });
  },
);

nodeTest("check-policy flags tracked files hidden by .git/info/exclude", async () => {
  const configText = probeTsconfig({ files: ["src/probe.ts"], include: [] });
  await inProbe(
    {
      ".gitignore": "node_modules/\n",
      "package.json": JSON.stringify({
        private: true,
        type: "module",
        scripts: { lint: "oxlint --type-aware --deny-warnings ." },
      }),
      "tsconfig.json": configText,
      "tsconfig.build.json": configText,
      ".oxlintrc.json": lintConfig,
      ".oxfmtrc.json": format,
      "src/probe.ts": "export const value = 1;\n",
    },
    async (directory) => {
      const git = (...args: string[]): void => {
        const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
      };
      const runPolicy = () =>
        spawnSync(process.execPath, [checkPolicyPath], { cwd: directory, encoding: "utf8" });
      git("init", "--quiet", "--template=");
      git("add", "src/probe.ts");
      const baseline = runPolicy();
      assert.equal(baseline.error, undefined);
      assert.equal(baseline.status, 0, baseline.stderr);
      await mkdir(join(directory, ".git", "info"), { recursive: true });
      await writeFile(join(directory, ".git", "info", "exclude"), "src/probe.ts\n");
      const hidden = runPolicy();
      assert.equal(hidden.error, undefined);
      assert.equal(hidden.status, 1, hidden.stderr);
      assert.match(
        hidden.stderr,
        /src\/probe\.ts:1: Tracked files must remain visible to quality tools/u,
      );
    },
  );
});
