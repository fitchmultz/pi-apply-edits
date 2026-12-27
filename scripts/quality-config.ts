import assert, { AssertionError } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PolicyFinding } from "./suppression-policy.ts";

const formatCoverage = Type.Object({
  ignorePatterns: Type.Optional(Type.Array(Type.Literal("package-lock.json"))),
});

const testLimits = {
  "no-empty-function": "off",
  complexity: ["error", { max: 20, variant: "modified" }],
  "max-depth": ["error", { max: 5 }],
  "max-params": ["error", { max: 8 }],
  "max-lines": "off",
};

export function checkLintProfiles(source: string): readonly PolicyFinding[] {
  const config: unknown = JSON.parse(source);
  try {
    assert.partialDeepStrictEqual(config, {
      plugins: ["node"],
      jsPlugins: [{ name: "node-test", specifier: "./scripts/node-test-plugin.ts" }],
      rules: {
        "typescript/no-explicit-any": "error",
        "no-param-reassign": ["error", { props: false }],
        "import/no-cycle": ["error", { ignoreTypes: true }],
        "unicorn/require-post-message-target-origin": "off",
        "no-empty-function": "error",
        complexity: ["error", { max: 15, variant: "modified" }],
        "max-depth": ["error", { max: 4 }],
        "max-params": ["error", { max: 7 }],
        "max-lines": ["error", { max: 1000, skipBlankLines: true, skipComments: true }],
      },
      overrides: [
        {
          files: ["**/test/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}"],
          rules: {
            ...testLimits,
            "node-test/expect-assertions": "error",
            "node-test/valid-exceptions": "error",
            "node-test/no-conditional-assertions": "error",
          },
        },
        { files: ["**/*.test-d.{ts,mts,cts}", "**/*.spec-d.{ts,mts,cts}"], rules: testLimits },
      ],
    });
    return [];
  } catch (error) {
    if (!(error instanceof AssertionError)) {
      throw error;
    }
    return [
      {
        path: ".oxlintrc.json",
        line: 1,
        message: `Restore the v6.2 lint profiles: ${error.message}`,
      },
    ];
  }
}

export function checkQualityConfig(files: readonly string[]): readonly PolicyFinding[] {
  const findings: PolicyFinding[] = [];
  for (const path of files) {
    if (
      /(?:^|\/)(?:\.ox(?:lint|fmt)(?:rc|ignore)|ox(?:lint|fmt)\.config\.|\.(?:eslint|prettier)ignore$)/u.test(
        path,
      ) &&
      ![".oxlintrc.json", ".oxfmtrc.json"].includes(path)
    ) {
      findings.push({
        path,
        line: 1,
        message:
          "Nested quality configuration and additional ignore files require a reviewed mapping",
      });
    }
    if (/(?:^|\/)(?:ts|js)config(?:\.[^/]+)?\.json$/u.test(path) && path !== "tsconfig.json") {
      findings.push({
        path,
        line: 1,
        message:
          "Add the compiler project to the real acceptance gates before assigning source to it",
      });
    }
  }
  const format: unknown = JSON.parse(readFileSync(".oxfmtrc.json", "utf8"));
  if (!Value.Check(formatCoverage, format)) {
    findings.push({
      path: ".oxfmtrc.json",
      line: 1,
      message: "Only the npm-owned package-lock.json is mapped out of formatter coverage",
    });
  }
  if (existsSync("oxlint-suppressions.json")) {
    findings.push({
      path: "oxlint-suppressions.json",
      line: 1,
      message: "Bulk suppressions bypass operation-specific exception review",
    });
  }
  return findings;
}
