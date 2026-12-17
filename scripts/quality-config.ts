import { existsSync, readFileSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PolicyFinding } from "./suppression-policy.ts";

const formatCoverage = Type.Object({
  ignorePatterns: Type.Optional(Type.Array(Type.Literal("package-lock.json"))),
});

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
