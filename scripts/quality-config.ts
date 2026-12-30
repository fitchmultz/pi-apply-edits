import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isRecord } from "../src/editing/contracts.ts";
import appendixA from "./oxlint-v6.2-appendix-a.json" with { type: "json" };
import type { PolicyFinding } from "./suppression-policy.ts";

const formatCoverage = Type.Object({
  ignorePatterns: Type.Optional(Type.Array(Type.Literal("package-lock.json"))),
});

// https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md#appendix-a-base-oxlint-configuration
// Keep the snapshot unmodified and apply only the reviewed Node and node:test deltas here.
const { rules: productionRules, overrides, ...base } = appendixA;
const [tests, ...remainingOverrides] = overrides;
const [, promiseOptions] = productionRules["typescript/no-floating-promises"];
assert(tests);
assert(isRecord(promiseOptions));
const lintProfiles: Readonly<Record<string, unknown>> = {
  ...base,
  plugins: [...base.plugins, "node"],
  env: { node: true },
  jsPlugins: [{ name: "node-test", specifier: "./scripts/node-test-plugin.ts" }],
  overrides: [
    {
      ...tests,
      rules: {
        ...tests.rules,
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
    ...remainingOverrides,
  ],
};

// Oxlint accepts unqualified plugin names and ESLint-compatible prefixes. An
// alias can replace the required options even when its severity is still error.
function canonicalRule(rule: string): string {
  const slash = rule.lastIndexOf("/");
  if (slash < 0) {
    return rule;
  }
  let plugin = rule.slice(0, slash);
  const name = rule.slice(slash + 1);
  if (plugin.startsWith("eslint-plugin-")) {
    plugin = plugin.slice("eslint-plugin-".length);
  }
  if (
    plugin === "typescript-eslint" ||
    plugin === "@typescript-eslint" ||
    plugin === "@typescript-eslint/eslint-plugin"
  ) {
    plugin = "typescript";
  }
  if (plugin === "import-x") {
    plugin = "import";
  }
  return `${plugin}/${name}`;
}

const productionRuleNames = new Set(
  Object.keys(productionRules).flatMap((rule) =>
    rule.includes("/")
      ? [canonicalRule(rule), rule.slice(rule.indexOf("/") + 1)]
      : [rule, `eslint/${rule}`],
  ),
);
// `oxlint --rules --format=json` lists a separate ESLint core rule for this bare name.
productionRuleNames.delete("prefer-promise-reject-errors");

function productionMismatch(rules: Readonly<Record<string, unknown>>): string | undefined {
  for (const [rule, expected] of Object.entries(productionRules)) {
    if (!isDeepStrictEqual(rules[rule], expected)) {
      return rule;
    }
  }
  for (const [rule, setting] of Object.entries(rules)) {
    if (Object.hasOwn(productionRules, rule)) {
      continue;
    }
    const severity: unknown = Array.isArray(setting) ? setting[0] : setting;
    if (
      productionRuleNames.has(canonicalRule(rule)) ||
      (severity !== "error" && severity !== "deny" && severity !== 2)
    ) {
      return rule;
    }
  }
  return undefined;
}

export function checkLintProfiles(source: string): readonly PolicyFinding[] {
  const config: unknown = JSON.parse(source);
  const mismatch = (key: string): PolicyFinding[] => [
    { path: ".oxlintrc.json", line: 1, message: `Restore the v6.2 lint profile for ${key}` },
  ];
  if (!isRecord(config) || !isRecord(config.rules)) {
    return mismatch("rules");
  }
  const { rules, ...profile } = config;
  const keys = Object.keys({ ...lintProfiles, ...profile });
  const key =
    keys.find((name) => !isDeepStrictEqual(profile[name], lintProfiles[name])) ??
    productionMismatch(rules);
  return key === undefined ? [] : mismatch(key);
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
    if (
      /(?:^|\/)(?:ts|js)config(?:\.[^/]+)?\.jsonc?$/u.test(path) &&
      !["tsconfig.json", "tsconfig.build.json"].includes(path)
    ) {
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
