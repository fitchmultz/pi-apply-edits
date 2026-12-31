import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { compilerProject } from "../scripts/compiler-projects.ts";
import { inProbe, probeTsconfig } from "./quality-probe-support.ts";

nodeTest(
  "resolved compiler membership includes inherited checked JavaScript outside root globs",
  async () => {
    await inProbe(
      {
        "base.json": probeTsconfig({}, { allowJs: true, checkJs: true }),
        "tsconfig.json": '{"extends":"./base.json","files":["consumer.ts"]}',
        "consumer.ts": 'import { value } from "./imported.js"; export const observed = value;',
        "imported.js": "export const value = 1;",
      },
      (directory) => {
        const project = compilerProject(resolve(directory, "tsconfig.json"));
        const imported = realpathSync(resolve(directory, "imported.js"));
        assert(project.checkJs);
        assert(project.files.has(imported));
      },
    );
  },
);

nodeTest("compiler project failures report diagnostics without dumping the file list", async () => {
  await inProbe(
    {
      "tsconfig.json": probeTsconfig({ files: ["missing.ts"], include: [] }),
      "src/probe.ts": "export const value = 1;",
    },
    (directory) => {
      assert.throws(
        () => compilerProject(resolve(directory, "tsconfig.json")),
        (error: unknown) =>
          error instanceof Error &&
          /error TS6053/u.test(error.message) &&
          !error.message.includes("lib.es5.d.ts"),
      );
    },
  );
});

const strictnessDowngrades = [
  {
    option: "noUncheckedIndexedAccess",
    value: false,
    message: "tsconfig.json must retain noUncheckedIndexedAccess: true",
  },
  {
    option: "noCheck",
    value: true,
    message: "tsconfig.json must retain noCheck: false",
  },
  {
    option: "strictBindCallApply",
    value: false,
    message: "tsconfig.json must not disable strictBindCallApply",
  },
];

nodeTest("compiler inventory rejects effective strictness weakening", async () => {
  for (const downgrade of strictnessDowngrades) {
    await inProbe(
      {
        "tsconfig.json": probeTsconfig({}, { [downgrade.option]: downgrade.value }),
        "src/probe.ts": "export const value = 1;",
      },
      (directory) => {
        assert.throws(
          () => compilerProject(resolve(directory, "tsconfig.json")),
          (error: unknown) => error instanceof Error && error.message.includes(downgrade.message),
          downgrade.option,
        );
      },
    );
  }
});
