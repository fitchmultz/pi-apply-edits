import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { isRecord } from "../src/editing/contracts.ts";

const root = resolve(import.meta.dirname, "..");
const compilerPolicy: unknown = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8"));
assert(isRecord(compilerPolicy));
assert(isRecord(compilerPolicy["compilerOptions"]));
const compilerOptions = compilerPolicy["compilerOptions"];

export async function inProbe<T>(
  files: Readonly<Record<string, string>>,
  run: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "pi-quality-"));
  try {
    await symlink(join(root, "node_modules"), join(directory, "node_modules"), "junction");
    const inputs = {
      "package.json": '{"type":"module"}',
      "tsconfig.json": JSON.stringify({
        compilerOptions,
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
