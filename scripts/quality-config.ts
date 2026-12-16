import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PolicyFinding } from "./suppression-policy.ts";

const formatCoverage = Type.Object({
  ignorePatterns: Type.Optional(Type.Array(Type.Literal("package-lock.json"))),
});

function checkComposition(files: readonly string[]): readonly PolicyFinding[] {
  const findings: PolicyFinding[] = [];
  for (const path of files) {
    if (
      /(?:^|\/)(?:\.ox(?:lint|fmt)(?:rc|ignore)|ox(?:lint|fmt)\.config\.|\.prettierignore$)/u.test(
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
  const ignores = readFileSync(".gitignore", "utf8").trim().split(/\r?\n/u);
  if (
    !isDeepStrictEqual(ignores, [
      "node_modules/",
      "*.tgz",
      ".DS_Store",
      "coverage/",
      ".dogfood/",
      "review-*.md",
    ])
  ) {
    findings.push({
      path: ".gitignore",
      line: 1,
      message: "Source ignore changes require an explicit coverage mapping",
    });
  }
  return findings;
}

function checkCommands(): readonly PolicyFinding[] {
  const structure = Type.Object({ scripts: Type.Record(Type.String(), Type.String()) });
  const packageJson: unknown = JSON.parse(readFileSync("package.json", "utf8"));
  if (!Value.Check(structure, packageJson)) {
    throw new Error("Missing package acceptance scripts");
  }
  const commands = {
    lint: "oxlint --deny-warnings .",
    "format:check": "oxfmt --check .",
    typecheck: "tsc --noEmit",
    "policy:check": "node scripts/check-policy.ts",
    test: "node --test test/*.test.ts",
    "pack:check": "npm pack --dry-run",
    "check:static": "node scripts/check.ts static",
    "check:runtime": "node scripts/check.ts runtime",
    "quality:probes": "node --test test/quality*.test.ts",
    check: "node scripts/check.ts",
    "check:compat": "npm run check",
    prepublishOnly: "npm run check",
  };
  return Object.entries(commands)
    .filter(([name, command]) => packageJson.scripts[name] !== command)
    .map(([name, command]) => ({
      path: "package.json",
      line: 1,
      message: `Restore the required ${name} command: ${command}`,
    }));
}

export function checkQualityConfig(files: readonly string[]): readonly PolicyFinding[] {
  return [...checkComposition(files), ...checkCommands()];
}
