import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkSuppressions, checkExceptionInventory } from "./suppression-policy.ts";
import { checkLanguageScope, checkSourceProfiles } from "./language-policy.ts";
import { compilerProject } from "./compiler-projects.ts";
import { checkLintProfiles, checkQualityConfig } from "./quality-config.ts";

const help = `Usage: node scripts/check-policy.ts [--help]\n\nAudit maintained source for approved suppressions and effective lint and compiler scope.\nExample: npm run policy:check\nExits 1 for violations; 0 when the policy is satisfied.\n`;
const { values } = parseArgs({ options: { help: { type: "boolean", short: "h" } } });
if (values.help === true) {
  process.stdout.write(help);
} else {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter((path) => path.length > 0 && lstatSync(path, { throwIfNoEntry: false }) !== undefined);
  const project = compilerProject("tsconfig.json");
  compilerProject("tsconfig.build.json");
  const linted = new Set(
    execFileSync("npm", ["run", "--silent", "lint", "--", "--debug=files"], {
      encoding: "utf8",
    })
      .trimEnd()
      .split(/\r?\n/u),
  );
  const sourceFiles = files.filter((path) => /\.[cm]?[jt]sx?$/u.test(path));
  const findings = sourceFiles.flatMap((path) => {
    const source = readFileSync(path, "utf8");
    const assigned = project.files.has(realpathSync(path));
    return [
      ...checkSuppressions(path, source),
      ...(linted.has(path)
        ? []
        : [{ path, line: 1, message: "Maintained source must be selected by Oxlint" }]),
      ...checkLanguageScope(path, { assigned, checkJs: project.checkJs }),
      ...checkSourceProfiles(path, source),
      ...(/\.d\.[cm]?ts$/u.test(path) && project.skipLibCheck
        ? [
            {
              path,
              line: 1,
              message: "Handwritten declarations require a project with skipLibCheck: false",
            },
          ]
        : []),
    ];
  });
  const ignored = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--ignored", "--exclude-per-directory=.gitignore"],
    { encoding: "utf8" },
  ).split("\0");
  for (const path of ignored.filter((entry) => files.includes(entry))) {
    findings.push({ path, line: 1, message: "Tracked files must remain visible to quality tools" });
  }
  findings.push(
    ...checkLintProfiles(readFileSync(".oxlintrc.json", "utf8")),
    ...checkQualityConfig(files),
    ...checkExceptionInventory(files),
  );
  for (const finding of findings) {
    process.stderr.write(`${finding.path}:${finding.line}: ${finding.message}\n`);
  }
  if (findings.length > 0) {
    process.exitCode = 1;
  } else {
    process.stdout.write(`Policy passed for ${sourceFiles.length} maintained source files.\n`);
  }
}
