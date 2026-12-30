import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { realpathSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";

const effectiveConfigSchema = Type.Object({
  compilerOptions: Type.Record(Type.String(), Type.Unknown()),
});

interface CompilerProject {
  readonly files: ReadonlySet<string>;
  readonly checkJs: boolean;
  readonly skipLibCheck: boolean;
}

function compilerOutput(path: string, option: "--showConfig" | "--listFilesOnly"): string {
  const result = spawnSync(
    resolve("node_modules/.bin/tsc"),
    [option, "--project", path, "--pretty", "false"],
    { encoding: "utf8" },
  );
  if (result.error !== undefined || result.status !== 0) {
    const failure =
      result.error?.message ??
      diagnosticText(result.stdout, result.stderr) ??
      `tsc exited with status ${String(result.status)}`;
    throw new Error(`Cannot resolve compiler scope for ${path}: ${failure}`);
  }
  return result.stdout;
}

function diagnosticText(stdout: string, stderr: string): string | undefined {
  const errors = stderr.trim();
  if (errors.length > 0) {
    return errors;
  }
  const diagnostics = stdout.split(/\r?\n/u).filter((line) => /(?:^|\s)error TS\d+:/u.test(line));
  return diagnostics.length > 0 ? diagnostics.join("\n") : undefined;
}

/** Resolve inherited settings and the compiler's import closure, not merely its root-file globs. */
export function compilerProject(path: string): CompilerProject {
  const configuration: unknown = JSON.parse(compilerOutput(path, "--showConfig"));
  if (!Value.Check(effectiveConfigSchema, configuration)) {
    throw new Error(`Invalid effective compiler configuration for ${path}`);
  }
  for (const option of [
    "strict",
    "noUnusedLocals",
    "noUnusedParameters",
    "noImplicitReturns",
    "noFallthroughCasesInSwitch",
    "noImplicitOverride",
    "noUncheckedIndexedAccess",
    "exactOptionalPropertyTypes",
    "noPropertyAccessFromIndexSignature",
    "noUncheckedSideEffectImports",
    "forceConsistentCasingInFileNames",
    "verbatimModuleSyntax",
    "erasableSyntaxOnly",
  ]) {
    if (configuration.compilerOptions[option] !== true) {
      throw new Error(`${path} must retain ${option}: true (standard section 4.2)`);
    }
  }
  for (const option of [
    "allowUnusedLabels",
    "allowUnreachableCode",
    "isolatedDeclarations",
    "noCheck",
  ]) {
    if (configuration.compilerOptions[option] !== false) {
      throw new Error(`${path} must retain ${option}: false (standard section 4.2)`);
    }
  }
  for (const option of [
    "alwaysStrict",
    "noImplicitAny",
    "noImplicitThis",
    "strictBindCallApply",
    "strictBuiltinIteratorReturn",
    "strictFunctionTypes",
    "strictNullChecks",
    "strictPropertyInitialization",
    "useUnknownInCatchVariables",
  ]) {
    if (configuration.compilerOptions[option] === false) {
      throw new Error(`${path} must not disable ${option}`);
    }
  }
  const files = new Set(
    compilerOutput(path, "--listFilesOnly")
      .split(/\r?\n/u)
      .filter((file) => file.length > 0)
      .map((file) => realpathSync(file)),
  );
  return {
    files,
    checkJs:
      configuration.compilerOptions["checkJs"] === true &&
      configuration.compilerOptions["allowJs"] === true,
    skipLibCheck: configuration.compilerOptions["skipLibCheck"] === true,
  };
}
