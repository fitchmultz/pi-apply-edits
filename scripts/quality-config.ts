import { existsSync, readFileSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isRecord } from "../src/editing/contracts.ts";
import type { PolicyFinding } from "./suppression-policy.ts";

const formatCoverage = Type.Object({
  ignorePatterns: Type.Optional(Type.Array(Type.Literal("package-lock.json"))),
});

export function checkLintCoreOptions(source: string): readonly PolicyFinding[] {
  const config: unknown = JSON.parse(source);
  const required = {
    options: {
      typeAware: true,
      typeCheck: false,
      denyWarnings: true,
      reportUnusedDisableDirectives: "error",
      respectEslintDisableDirectives: false,
    },
    categories: { correctness: "error", suspicious: "error", perf: "error" },
  };
  const requiredPlugins = ["eslint", "typescript", "unicorn", "oxc", "import", "promise"];
  const findings: PolicyFinding[] = [];
  const plugins = isRecord(config) && Array.isArray(config["plugins"]) ? config["plugins"] : [];
  for (const plugin of requiredPlugins) {
    if (!plugins.includes(plugin)) {
      findings.push({
        path: ".oxlintrc.json",
        line: 1,
        message: `Restore required plugin ${plugin}`,
      });
    }
  }
  for (const [group, settings] of Object.entries(required)) {
    const actual = isRecord(config) ? config[group] : undefined;
    for (const [name, value] of Object.entries(settings)) {
      if (!isRecord(actual) || actual[name] !== value) {
        findings.push({
          path: ".oxlintrc.json",
          line: 1,
          message: `Restore ${group}.${name}: ${JSON.stringify(value)}`,
        });
      }
    }
  }
  return findings;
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
      /(?:^|\/)(?:ts|js)config[^/]*\.jsonc?$/u.test(path) &&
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
  const suppressions = new Set(
    files.filter((path) => /(?:^|\/)oxlint-suppressions\.json$/u.test(path)),
  );
  if (existsSync("oxlint-suppressions.json")) {
    suppressions.add("oxlint-suppressions.json");
  }
  for (const path of suppressions) {
    findings.push({ path, line: 1, message: "Bulk lint suppressions are forbidden" });
  }
  return findings;
}
