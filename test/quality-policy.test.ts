import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import config from "../.oxlintrc.json" with { type: "json" };
import { checkLanguageScope, checkSourceProfiles } from "../scripts/language-policy.ts";
import { checkLintCoreOptions } from "../scripts/quality-config.ts";
import { checkSuppressions } from "../scripts/suppression-policy.ts";

nodeTest("root lint policy rejects weakening any required option, category, or plugin", () => {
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

const compilerSuppression = "Compiler suppression is forbidden in maintained source";
const expectedError =
  "Expected compiler errors require a dedicated type test and a description of at least 10 characters";

nodeTest("suppression policy rejects forbidden lint and compiler directives", () => {
  const cases = [
    {
      path: "src/probe.ts",
      comment: "// oxlint-disable\n",
      message: "oxlint disable directives are forbidden in maintained source",
    },
    {
      path: "src/probe.ts",
      comment: "/* eslint-disable-line no-console */\n",
      message: "eslint disable directives are forbidden in maintained source",
    },
    { path: "src/probe.ts", comment: "// @ts-ignore\n", message: compilerSuppression },
    { path: "scripts/probe.mjs", comment: "/// @TS-NOCHECK\n", message: compilerSuppression },
    {
      path: "scripts/probe.cjs",
      comment: "//// @ts-ignore:legacy\n",
      message: compilerSuppression,
    },
    {
      path: "src/probe.ts",
      comment: "// @ts-expect-error invalid parameter must be rejected\n",
      message: expectedError,
    },
    {
      path: "test/probe.test-d.ts",
      comment: "// @ts-expect-error short\n",
      message: expectedError,
    },
    {
      path: "test/probe.test-d.ts",
      comment: "// @ts-expect-error:         \n",
      message: expectedError,
    },
  ];
  for (const { path, comment, message } of cases) {
    assert.deepEqual(
      checkSuppressions(path, `${comment}const value = 1;`),
      [{ path, line: 1, message }],
      `${path}: ${comment.trim()}`,
    );
  }
});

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

nodeTest("production cannot acquire test-only coverage through static or dynamic imports", () => {
  const testImports = [
    'import { value } from "../test/support.ts";',
    'export { value } from "../test/support.ts";',
    'export * from "../test/support.ts";',
    'export const value = import(("../test/support.ts" as string));',
    "export const value = import(`../test/support.ts` satisfies string);",
    'export { value } from "./internal.test-support.ts";',
  ];
  for (const source of testImports) {
    assert.deepEqual(checkSourceProfiles("test/consumer.ts", source), [], source);
    const shared = source.replace("../test/", "./").replace(".test-support.ts", ".ts");
    assert.deepEqual(checkSourceProfiles("src/consumer.ts", shared), [], shared);
    assert.match(
      checkSourceProfiles("src/consumer.ts", source)[0]?.message ?? "",
      /Production source cannot depend on test-only support/u,
      source,
    );
  }
});

nodeTest(
  "runtime source forbids call-stack argument spreads across call forms and wrappers",
  () => {
    const sample = "export function f(a: number[], b: number[]) { a.push(...b); }";
    for (const allowedPath of ["test/probe.ts", "scripts/probe.ts"]) {
      assert.deepEqual(checkSourceProfiles(allowedPath, sample), [], allowedPath);
    }
    for (const runtimePath of [
      "src/probe.ts",
      "extensions/probe.ts",
      "roam/probe.ts",
      "roam/web.tsx",
    ]) {
      assert.match(
        checkSourceProfiles(runtimePath, sample)[0]?.message ?? "",
        /Runtime source cannot spread arguments/u,
        runtimePath,
      );
    }

    const forbiddenSpreads = [
      "export function f(a: number[], b: number[]) { a.unshift(...b); }",
      'export function f(a: number[], b: number[]) { a["push"](...b); }',
      "export function f(a: number[], b: number[]) { (a.push)(...b); }",
      "export function f(a: number[], b: number[]) { (a.push as typeof a.push)(...b); }",
      "export function f(a: number[], b: number[]) { (a.push satisfies typeof a.push)(...b); }",
      "export function f(a: number[], b: number[]) { a.push!(...b); }",
      "export function f(a: number[], b: number[]) { a?.push?.(...b); }",
      "export function f(a: number[], b: number[]) { (<typeof a.push>a.push)(...b); }",
      "export function f(a: number[]) { return Math.min(...a); }",
      'export function f(a: number[]) { return Math["max"](...a); }',
      "export function f(a: number[]) { return (globalThis as typeof globalThis).Math.min(...a); }",
      "export function f(a: number[], b: number[]) { Array.prototype.unshift.call(a, ...b); }",
      "export function f(a: number[]) { return globalThis.Math.max.call(null, ...a); }",
      'export function f(a: number[], b: number[]) { a.push["apply"](a, b); }',
      "export function f(a: number[], b: number[]) { Array.prototype.unshift.apply(a, b); }",
      "export function f(a: number[]) { return globalThis.Math.min.apply(null, a); }",
      "export function f(a: number[], b: number[]) { Reflect.apply(Array.prototype.unshift, a, b); }",
      "export function f(a: number[]) { return globalThis.Reflect.apply(globalThis.Math.min, null, a); }",
      "export function f(a: number[]) { return Reflect.apply(...([Math.max, null, a] as const)); }",
      "export function f(a: number[]) { return Reflect.apply(...[Math.max], null, a); }",
      'import type { Math, Reflect } from "./types.ts"; export function f(a: number[]) { return Reflect.apply(Math.max, null, a); }',
      'import { type globalThis, type Math } from "./types.ts"; export function f(a: number[]) { return globalThis.Math.min(...a); }',
    ];
    for (const source of forbiddenSpreads) {
      assert.match(
        checkSourceProfiles("src/probe.ts", source)[0]?.message ?? "",
        /Runtime source cannot spread arguments/u,
        source,
      );
    }
  },
);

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
