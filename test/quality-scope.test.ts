import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { isRecord } from "../src/editing/contracts.ts";
import { compilerProject } from "../scripts/compiler-projects.ts";
import { inProbe } from "./quality-probe-support.ts";

const root = resolve(import.meta.dirname, "..");
const mainConfig = readFileSync(resolve(root, "tsconfig.json"), "utf8");

nodeTest(
  "resolved compiler membership includes inherited checked JavaScript outside root globs",
  async () => {
    const config: unknown = JSON.parse(mainConfig);
    assert(isRecord(config));
    assert(isRecord(config["compilerOptions"]));
    await inProbe(
      {
        "base.json": JSON.stringify({
          ...config,
          compilerOptions: { ...config["compilerOptions"], allowJs: true, checkJs: true },
        }),
        "tsconfig.json": '{"extends":"./base.json","files":["consumer.ts"]}',
        "consumer.ts": 'import { value } from "./imported.js"; export const observed = value;',
        "imported.js": "export const value = 1;",
      },
      async (directory) => {
        const project = compilerProject(resolve(directory, "tsconfig.json"));
        const imported = realpathSync(resolve(directory, "imported.js"));
        assert(project.checkJs);
        assert(project.files.has(imported));
      },
    );
  },
);

for (const downgrade of [
  {
    option: "noUncheckedIndexedAccess",
    value: false,
    message: "tsconfig.json must retain noUncheckedIndexedAccess: true",
  },
  {
    option: "noPropertyAccessFromIndexSignature",
    value: false,
    message: "tsconfig.json must retain noPropertyAccessFromIndexSignature: true",
  },
  {
    option: "allowUnreachableCode",
    value: true,
    message: "tsconfig.json must retain allowUnreachableCode: false",
  },
  { option: "noCheck", value: true, message: "tsconfig.json must retain noCheck: false" },
  {
    option: "strictBindCallApply",
    value: false,
    message: "tsconfig.json must not disable strictBindCallApply",
  },
]) {
  nodeTest(`compiler inventory rejects effective ${downgrade.option} weakening`, async () => {
    const config: unknown = JSON.parse(mainConfig);
    assert(isRecord(config));
    assert(isRecord(config["compilerOptions"]));
    await inProbe(
      {
        "tsconfig.json": JSON.stringify({
          ...config,
          compilerOptions: { ...config["compilerOptions"], [downgrade.option]: downgrade.value },
        }),
        "src/probe.ts": "export const value = 1;",
      },
      async (directory) => {
        assert.throws(
          () => compilerProject(resolve(directory, "tsconfig.json")),
          (error: unknown) => error instanceof Error && error.message.includes(downgrade.message),
        );
      },
    );
  });
}
