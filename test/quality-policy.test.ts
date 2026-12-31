import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import config from "../.oxlintrc.json" with { type: "json" };
import { compilerProject } from "../scripts/compiler-projects.ts";
import { checkLanguageScope, checkSourceProfiles } from "../scripts/language-policy.ts";
import { checkLintCoreOptions, checkQualityConfig } from "../scripts/quality-config.ts";
import { checkSuppressions } from "../scripts/suppression-policy.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { inProbe } from "./quality-probe-support.ts";

nodeTest("only the checked compiler projects can configure maintained source", () => {
  const unexpected = [
    "tsconfig.other.json",
    "tsconfig-ci.json",
    "tsconfig.jsonc",
    "tsconfig.other.jsonc",
    "roam/tsconfig.build.json",
    "jsconfig.json",
    "jsconfig.jsonc",
  ];
  assert.deepEqual(
    checkQualityConfig(["tsconfig.json", "tsconfig.build.json", ...unexpected]).map(
      (finding) => finding.path,
    ),
    unexpected,
  );
});

nodeTest("root lint policy rejects weakening any required option or category", () => {
  assert.deepEqual(checkLintCoreOptions(JSON.stringify(config)), []);
  for (const [group, key, value] of [
    ["options", "typeAware", false],
    ["options", "typeCheck", true],
    ["options", "denyWarnings", false],
    ["options", "reportUnusedDisableDirectives", "warn"],
    ["options", "respectEslintDisableDirectives", true],
    ["categories", "correctness", "off"],
    ["categories", "suspicious", "warn"],
    ["categories", "perf", "off"],
  ] as const) {
    const changed = { ...config, [group]: { ...config[group], [key]: value } };
    const findings = checkLintCoreOptions(JSON.stringify(changed));
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.message.startsWith(`Restore ${group}.${key}:`), true);
  }
  for (const plugin of ["eslint", "typescript", "unicorn", "oxc", "import", "promise"]) {
    const changed = { ...config, plugins: config.plugins.filter((entry) => entry !== plugin) };
    const findings = checkLintCoreOptions(JSON.stringify(changed));
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.message, `Restore required plugin ${plugin}`);
  }
});

nodeTest("compiler project failures report diagnostics without dumping the file list", async () => {
  const main: unknown = JSON.parse(
    readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8"),
  );
  assert(isRecord(main));
  await inProbe(
    {
      "tsconfig.json": JSON.stringify({ ...main, files: ["missing.ts"], include: [] }),
      "src/probe.ts": "export const value = 1;",
    },
    async (directory) => {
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

const compilerSuppression = "Compiler suppression is forbidden in maintained source";
const expectedError =
  "Expected compiler errors require a dedicated type test and a description of at least 10 characters";

const directives = [
  { path: "src/probe.ts", comment: "// oxlint-disable\n", expected: "oxlint" },
  {
    path: "src/probe.ts",
    comment: "// eslint-disable-next-line no-await-in-loop\n",
    expected: "eslint",
  },
  { path: "src/probe.ts", comment: "/* eslint-disable-line no-console */\n", expected: "eslint" },
  {
    path: "src/probe.ts",
    comment: "/* oxlint-disable-next-line no-console */\n",
    expected: "oxlint",
  },
  { path: "src/probe.ts", comment: "// @ts-ignore\n", expected: compilerSuppression },
  { path: "scripts/probe.mjs", comment: "// @TS-NOCHECK\n", expected: compilerSuppression },
  { path: "scripts/probe.js", comment: "/// @ts-nocheck\n", expected: compilerSuppression },
  { path: "scripts/probe.cjs", comment: "//// @ts-ignore:legacy\n", expected: compilerSuppression },
  {
    path: "src/probe.ts",
    comment: "// @ts-expect-error invalid parameter must be rejected\n",
    expected: expectedError,
  },
  { path: "test/probe.test-d.ts", comment: "// @ts-expect-error short\n", expected: expectedError },
  {
    path: "test/probe.test-d.ts",
    comment: "// @ts-expect-error:         \n",
    expected: expectedError,
  },
];
for (const { path, comment, expected } of directives) {
  nodeTest(`suppression policy rejects ${comment.trim()} in ${path}`, () => {
    const message =
      expected === "oxlint" || expected === "eslint"
        ? `${expected} disable directives are forbidden in maintained source`
        : expected;
    assert.deepEqual(checkSuppressions(path, `${comment}const value = 1;`), [
      { path, line: 1, message },
    ]);
  });
}

nodeTest(
  "suppression policy allows documented negative type tests, checking, and directive strings",
  () => {
    for (const path of [
      "test/probe.test-d.ts",
      "test/probe.test-d.tsx",
      "test/probe.spec-d.mts",
      "test/probe.spec-d.cts",
    ]) {
      const source = "// @ts-expect-error: value must be a literal\nexport const value: 1 = 2;";
      assert.deepEqual(checkSuppressions(path, source), []);
    }
    const source = '// @ts-check\nexport const fixture = "// oxlint-disable @ts-ignore";';
    assert.deepEqual(checkSuppressions("src/probe.js", source), []);
  },
);

nodeTest("suppression policy identifies directive lines within actual block comments", () => {
  const path = "src/probe.ts";
  const source =
    "/*\r\n * note\r\n * /***** @ts-nocheck\r\n * oxlint-disable no-console\r\n */\r\nexport const value = 1;";
  assert.deepEqual(checkSuppressions(path, source), [
    { path, line: 3, message: compilerSuppression },
    { path, line: 4, message: "oxlint disable directives are forbidden in maintained source" },
  ]);
});

nodeTest("suppression policy rejects U+FEFF before expected errors in negative type tests", () => {
  const path = "test/probe.test-d.ts";
  const description = "@ts-expect-error: value must be a literal";
  const message = "Compiler suppressions preceded by U+FEFF are forbidden";
  assert.deepEqual(checkSuppressions(path, `// \ufeff${description}\nconst value: 1 = 2;`), [
    { path, line: 1, message },
  ]);
  assert.deepEqual(checkSuppressions(path, `/*\n * \ufeff${description} */\nconst value: 1 = 2;`), [
    { path, line: 2, message },
  ]);
  const source = `// Documents \ufeff${description}\nconst fixture = ${JSON.stringify(`// \ufeff${description}`)};`;
  assert.deepEqual(checkSuppressions(path, source), []);
});

nodeTest(
  "every maintained language needs project-wide checking and new source fails closed",
  () => {
    assert.deepEqual(checkLanguageScope("src/new.ts", { assigned: true, checkJs: false }), []);
    assert.match(
      checkLanguageScope("src/new.ts", { assigned: false, checkJs: false })[0]?.message ?? "",
      /must belong to a checked compiler project/u,
    );
    assert.deepEqual(
      checkLanguageScope("scripts/build-macos-addon.mjs", { assigned: true, checkJs: true }),
      [],
    );
    assert.match(
      checkLanguageScope("scripts/build-macos-addon.mjs", { assigned: true, checkJs: false })[0]
        ?.message ?? "",
      /project-wide allowJs and checkJs/u,
    );
  },
);

const imports = [
  'import { value } from "../test/support.ts";',
  'export { value } from "../test/support.ts";',
  'export * from "../test/support.ts";',
  'export const value = import("../test/support.ts");',
  'export const value = import(("../test/support.ts"));',
  'export const value = import("../test/support.ts" as string);',
  'export const value = import("../test/support.ts" satisfies string);',
  "export const value = import(`../test/support.ts`);",
  "export const value = import((`../test/support.ts` as const));",
  'export { value } from "./internal.test-support.ts";',
];
for (const source of imports) {
  nodeTest(`production cannot acquire test-only coverage through ${source}`, () => {
    assert.deepEqual(checkSourceProfiles("test/consumer.ts", source), []);
    const shared = source.replace("../test/", "./").replace(".test-support.ts", ".ts");
    assert.deepEqual(checkSourceProfiles("src/consumer.ts", shared), []);
    assert.match(
      checkSourceProfiles("src/consumer.ts", source)[0]?.message ?? "",
      /Production source cannot depend on test-only support/u,
    );
  });
}

for (const source of [
  "export function f(a: number[], b: number[]) { a.push(...b); }",
  'export function f(a: number[], b: number[]) { a["push"](...b); }',
  "export function f(a: number[], b: number[]) { (a.push)(...b); }",
  "export function f(a: number[], b: number[]) { (a.push as typeof a.push)(...b); }",
  "export function f(a: number[], b: number[]) { (a.push satisfies typeof a.push)(...b); }",
  "export function f(a: number[], b: number[]) { a.push!(...b); }",
  "export function f(a: number[], b: number[]) { a?.push?.(...b); }",
  "export function f(a: number[], b: number[]) { a.push.call(a, ...b); }",
  "export function f(a: number[], b: number[]) { Array.prototype.unshift.call(a, ...b); }",
  "export function f(a: number[], b: number[]) { a.unshift(...b); }",
  "export function f(a: number[]) { return Math.min(...a); }",
  "export function f(a: number[]) { return Math.max(...a); }",
  'export function f(a: number[]) { return Math["max"](...a); }',
  "export function f(a: number[]) { return globalThis.Math.max(...a); }",
  "export function f(a: number[]) { return (globalThis as typeof globalThis).Math.min(...a); }",
  "export function f(a: number[]) { return globalThis.Math.max.call(null, ...a); }",
  "export function f(a: number[]) { return (Math.min as typeof Math.min).call(null, ...a); }",
  "export function f(a: number[], b: number[]) { a.push.apply(a, b); }",
  'export function f(a: number[], b: number[]) { a.push["apply"](a, b); }',
  "export function f(a: number[], b: number[]) { Array.prototype.unshift.apply(a, b); }",
  "export function f(a: number[]) { return Math.max.apply(null, a); }",
  "export function f(a: number[]) { return globalThis.Math.min.apply(null, a); }",
  "export function f(a: number[], b: number[]) { Reflect.apply(a.push, a, b); }",
  "export function f(a: number[], b: number[]) { Reflect.apply(Array.prototype.unshift, a, b); }",
  "export function f(a: number[]) { return Reflect.apply(Math.max, null, a); }",
  "export function f(a: number[]) { return globalThis.Reflect.apply(globalThis.Math.min, null, a); }",
  "export function f(a: number[]) { return Reflect.apply(...([Math.max, null, a] as const)); }",
  "export function f(a: number[], b: number[]) { Reflect.apply(...[a.push, a, b]); }",
  "export function f(a: number[]) { return Reflect.apply(...[Math.max], null, a); }",
  'import type { Math } from "./types.ts"; export function f(a: number[]) { return Math.max(...a); }',
  'import { type Math } from "./types.ts"; export function f(a: number[]) { return Math.max(...a); }',
  'import type { Reflect } from "./types.ts"; export function f(a: number[]) { return Reflect.apply(Math.max, null, a); }',
  'import { type Reflect } from "./types.ts"; export function f(a: number[]) { return Reflect.apply(Math.max, null, a); }',
  'import { type globalThis } from "./types.ts"; export function f(a: number[]) { return globalThis.Math.min(...a); }',
]) {
  nodeTest(`runtime source forbids call-stack argument spreads: ${source}`, () => {
    assert.deepEqual(checkSourceProfiles("test/probe.ts", source), []);
    assert.deepEqual(checkSourceProfiles("scripts/probe.ts", source), []);
    for (const path of ["src/probe.ts", "extensions/probe.ts", "roam/probe.ts", "roam/web.tsx"]) {
      assert.match(
        checkSourceProfiles(path, source)[0]?.message ?? "",
        /Runtime source cannot spread arguments/u,
        path,
      );
    }
  });
}

nodeTest("runtime source allows non-target and shadowed Reflect.apply calls", () => {
  for (const source of [
    "export function f(doc: { apply(x: number): void }, x: number) { doc.apply(x); }",
    "export function f(fn: (x: number) => number, x: number) { return Reflect.apply(fn, null, [x]); }",
    "export function f(fn: (x: number) => number, a: number[]) { return Reflect.apply(...([fn, null, a] as const)); }",
    "export function f(a: number[]) { const Reflect = { apply: (_fn: unknown, _ctx: unknown, _args: unknown) => 0 }; return Reflect.apply(Math.max, null, a); }",
    "export function f(Reflect: { apply(fn: unknown, ctx: unknown, args: unknown): number }, a: number[]) { return Reflect.apply(Math.max, null, a); }",
    'import { Reflect } from "./custom-reflect.ts"; export function f(a: number[]) { return Reflect.apply(Math.max, null, a); }',
  ]) {
    assert.deepEqual(checkSourceProfiles("src/probe.ts", source), [], source);
  }
  const mixedScope =
    "export function f(a: number[]) { { const Reflect = { apply: () => 0 }; Reflect.apply(Math.max, null, a); } return Reflect.apply(Math.max, null, a); }";
  assert.equal(checkSourceProfiles("src/probe.ts", mixedScope).length, 1);
});

nodeTest(
  "runtime source forbids call-stack argument spreads through angle-bracket assertion",
  () => {
    const source = "export function f(a: number[], b: number[]) { (<typeof a.push>a.push)(...b); }";
    assert.match(
      checkSourceProfiles("src/probe.ts", source)[0]?.message ?? "",
      /Runtime source cannot spread arguments/u,
    );
  },
);

nodeTest("check-policy flags tracked files hidden by .git/info/exclude", async () => {
  const main: unknown = JSON.parse(
    readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8"),
  );
  assert(isRecord(main));
  const configText = JSON.stringify({ ...main, files: ["src/probe.ts"], include: [] });
  const checkPolicy = resolve("scripts/check-policy.ts");
  await inProbe(
    {
      ".gitignore": "node_modules/\n",
      "package.json": JSON.stringify({
        private: true,
        type: "module",
        scripts: { lint: "oxlint --type-aware --deny-warnings ." },
      }),
      "tsconfig.json": configText,
      "tsconfig.build.json": configText,
      ".oxlintrc.json": JSON.stringify(config),
      ".oxfmtrc.json": readFileSync(new URL("../.oxfmtrc.json", import.meta.url), "utf8"),
      "src/probe.ts": "export const value = 1;\n",
    },
    async (directory) => {
      const git = (...args: string[]): void => {
        const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
      };
      const runPolicy = () =>
        spawnSync(process.execPath, [checkPolicy], {
          cwd: directory,
          encoding: "utf8",
        });
      git("init", "--quiet", "--template=");
      git("add", "src/probe.ts");
      const baseline = runPolicy();
      assert.equal(baseline.status, 0, baseline.stderr);
      mkdirSync(join(directory, ".git", "info"), { recursive: true });
      writeFileSync(join(directory, ".git", "info", "exclude"), "src/probe.ts\n");
      const hidden = runPolicy();
      assert.equal(hidden.status, 1, hidden.stderr);
      assert.match(
        hidden.stderr,
        /src\/probe\.ts:1: Tracked files must remain visible to quality tools/u,
      );
    },
  );
});
