import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test as nodeTest } from "node:test";
import { inProbe } from "./quality-probe-support.ts";

const format = readFileSync(new URL("../.oxfmtrc.json", import.meta.url), "utf8");

const cases = [
  { name: "baseline", inputs: {}, expected: [] },
  {
    name: "nested configuration",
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
    name: "bulk exception bypass",
    inputs: { "oxlint-suppressions.json": "{}" },
    expected: [
      {
        path: "oxlint-suppressions.json",
        line: 1,
        message: "Bulk suppressions bypass operation-specific exception review",
      },
    ],
  },
];

for (const probe of cases) {
  nodeTest(`quality-gate coverage: ${probe.name}`, async () => {
    const files = { ".oxfmtrc.json": format, ...probe.inputs };
    await inProbe(files, async (directory) => {
      const module = new URL("../scripts/quality-config.ts", import.meta.url).href;
      const script = `import { checkQualityConfig } from ${JSON.stringify(module)}; const findings = checkQualityConfig(${JSON.stringify(Object.keys(files))}); console.log(JSON.stringify(findings)); process.exitCode = findings.length === 0 ? 0 : 1;`;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: directory,
        encoding: "utf8",
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, probe.expected.length === 0 ? 0 : 1, result.stderr);
      const output: unknown = JSON.parse(result.stdout);
      assert.deepEqual(output, probe.expected);
    });
  });
}
