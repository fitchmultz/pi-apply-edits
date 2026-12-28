import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isRecord } from "../src/editing/contracts.ts";
import type { PolicyFinding } from "./suppression-policy.ts";

const formatCoverage = Type.Object({
  ignorePatterns: Type.Optional(Type.Array(Type.Literal("package-lock.json"))),
});

const promiseOptions = {
  checkThenables: true,
  ignoreIIFE: false,
  ignoreVoid: false,
  allowForKnownSafePromises: [],
};
const tsComments = { "ts-check": false, "ts-ignore": true, "ts-nocheck": true };
const productionRules = {
  "typescript/no-explicit-any": "error",
  "typescript/no-unsafe-type-assertion": "error",
  "typescript/no-non-null-assertion": "error",
  "typescript/no-floating-promises": ["error", { ...promiseOptions, allowForKnownSafeCalls: [] }],
  "typescript/ban-ts-comment": ["error", { ...tsComments, "ts-expect-error": true }],
  "array-callback-return": ["error", { checkForEach: true, allowVoid: false }],
  "no-void": ["error", { allowAsStatement: true }],
  "no-param-reassign": ["error", { props: false }],
  "import/no-cycle": ["error", { ignoreTypes: true }],
  "unicorn/require-post-message-target-origin": "off",
  "no-empty-function": "error",
  complexity: ["error", { max: 15, variant: "modified" }],
  "max-depth": ["error", { max: 4 }],
  "max-params": ["error", { max: 7 }],
  "max-lines": ["error", { max: 1000, skipBlankLines: true, skipComments: true }],
};

const testRules = {
  "no-empty-function": "off",
  "typescript/no-unnecessary-condition": [
    "error",
    { checkTypePredicates: false, allowConstantLoopConditions: "only-allowed-literals" },
  ],
  complexity: ["error", { max: 20, variant: "modified" }],
  "max-depth": ["error", { max: 5 }],
  "max-params": ["error", { max: 8 }],
  "max-lines": "off",
};

// Overrides are ordered. A later matching profile can undo every earlier rule.
const lintProfiles = {
  plugins: ["eslint", "typescript", "unicorn", "oxc", "import", "promise", "node"],
  jsPlugins: [{ name: "node-test", specifier: "./scripts/node-test-plugin.ts" }],
  options: {
    typeAware: true,
    typeCheck: false,
    denyWarnings: true,
    reportUnusedDisableDirectives: "error",
    respectEslintDisableDirectives: false,
  },
  categories: {
    correctness: "error",
    suspicious: "error",
    perf: "error",
    pedantic: "off",
    style: "off",
    restriction: "off",
    nursery: "off",
  },
  overrides: [
    {
      files: [
        "**/*.test",
        "**/*.spec",
        "**/__tests__/**/*",
        "**/test/**/*",
        "**/tests/**/*",
        "**/test-support/**/*",
        "**/test-fixtures/**/*",
        "**/*.test-fixtures",
        "**/*.test-support",
      ].map((pattern) => `${pattern}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}`),
      rules: {
        ...testRules,
        "node-test/expect-assertions": "error",
        "node-test/valid-exceptions": "error",
        "node-test/no-conditional-assertions": "error",
      },
    },
    {
      files: ["test/*.test.ts"],
      rules: {
        "typescript/no-floating-promises": [
          "error",
          {
            ...promiseOptions,
            allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["nodeTest"] }],
          },
        ],
      },
    },
    {
      files: ["**/*.d.{ts,mts,cts}"],
      rules: { complexity: "off", "max-depth": "off", "max-params": "off", "max-lines": "off" },
    },
    {
      files: ["**/*.test-d.{ts,mts,cts}", "**/*.spec-d.{ts,mts,cts}"],
      rules: {
        ...testRules,
        "typescript/ban-ts-comment": [
          "error",
          {
            ...tsComments,
            "ts-expect-error": "allow-with-description",
            minimumDescriptionLength: 10,
          },
        ],
      },
    },
  ],
};

export function checkLintProfiles(source: string): readonly PolicyFinding[] {
  const config: unknown = JSON.parse(source);
  const mismatch = (key: string): PolicyFinding[] => [
    { path: ".oxlintrc.json", line: 1, message: `Restore the v6.2 lint profile for ${key}` },
  ];
  if (!isRecord(config) || !isRecord(config.rules)) {
    return mismatch("rules");
  }
  for (const [key, expected] of Object.entries(lintProfiles)) {
    if (!isDeepStrictEqual(config[key], expected)) {
      return mismatch(key);
    }
  }
  for (const [rule, expected] of Object.entries(productionRules)) {
    if (!isDeepStrictEqual(config.rules[rule], expected)) {
      return mismatch(rule);
    }
  }
  return [];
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
