import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isRecord } from "../src/editing/contracts.ts";

const root = resolve(import.meta.dirname, "..");
const compilerPolicy: unknown = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8"));
assert(isRecord(compilerPolicy));
assert(isRecord(compilerPolicy["compilerOptions"]));
const baseConfig: Readonly<Record<string, unknown>> = compilerPolicy;
const baseCompilerOptions: Readonly<Record<string, unknown>> = compilerPolicy["compilerOptions"];

export function repoPath(...segments: readonly string[]): string {
  return resolve(root, ...segments);
}

export function probeTsconfig(
  overrides: Readonly<Record<string, unknown>> = {},
  compilerOptionOverrides: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify({
    ...baseConfig,
    ...overrides,
    compilerOptions: { ...baseCompilerOptions, ...compilerOptionOverrides },
  });
}

export async function inProbe<T>(
  files: Readonly<Record<string, string>>,
  run: (directory: string) => T | Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "pi-quality-"));
  try {
    await symlink(join(root, "node_modules"), join(directory, "node_modules"), "junction");
    const inputs = {
      "package.json": '{"type":"module"}',
      "tsconfig.json": JSON.stringify({
        compilerOptions: baseCompilerOptions,
        include: ["**/*.ts"],
      }),
      ...files,
    };
    await Promise.all(
      Object.entries(inputs).map(async ([path, content]) => {
        await mkdir(dirname(join(directory, path)), { recursive: true });
        await writeFile(join(directory, path), content);
      }),
    );
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
