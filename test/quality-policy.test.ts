import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test as nodeTest } from "node:test";
import config from "../.oxlintrc.json" with { type: "json" };
import { compilerProject } from "../scripts/compiler-projects.ts";
import { checkSuppressions } from "../scripts/suppression-policy.ts";
import { checkLanguageScope, checkSourceProfiles } from "../scripts/language-policy.ts";
import { checkLintProfiles, checkQualityConfig } from "../scripts/quality-config.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { inProbe, lintProbes } from "./quality-probe-support.ts";

nodeTest("only the checked compiler projects can configure maintained source", () => {
  const unexpected = ["tsconfig.other.json", "roam/tsconfig.build.json", "jsconfig.json"];
  assert.deepEqual(
    checkQualityConfig(["tsconfig.json", "tsconfig.build.json", ...unexpected]).map(
      (finding) => finding.path,
    ),
    unexpected,
  );
});

nodeTest("profile policy rejects weaker base settings and stripped plugins", () => {
  assert.deepEqual(checkLintProfiles(JSON.stringify(config)), []);
  for (const change of [
    { plugins: config.plugins.filter((name) => name !== "typescript") },
    { jsPlugins: [] },
    { categories: { ...config.categories, correctness: "off" } },
    ...[
      { typeAware: false },
      { denyWarnings: false },
      { reportUnusedDisableDirectives: "off" },
      { respectEslintDisableDirectives: true },
    ].map((options) => ({ options: { ...config.options, ...options } })),
  ]) {
    assert.equal(checkLintProfiles(JSON.stringify({ ...config, ...change })).length, 1);
  }
});

nodeTest("profile policy rejects disabling every enabled production rule", () => {
  const enabled = Object.entries(config.rules)
    .filter(([, setting]) => setting !== "off")
    .map(([rule]) => rule);
  assert(enabled.includes("typescript/no-unsafe-assignment"));
  assert(enabled.includes("typescript/strict-boolean-expressions"));
  for (const rule of enabled) {
    const rules = { ...config.rules, [rule]: "off" };
    const findings = checkLintProfiles(JSON.stringify({ ...config, rules }));
    assert.equal(findings.length, 1, rule);
    assert.equal(findings[0]?.message.includes(rule), true, rule);
  }
});

nodeTest("profile policy allows additional strict rules alongside the required profile", () => {
  const rules = {
    ...config.rules,
    "no-alert": "error",
    "no-console": ["error", { allow: ["warn"] }],
    "prefer-promise-reject-errors": "error",
  };
  assert.deepEqual(checkLintProfiles(JSON.stringify({ ...config, rules })), []);
});

nodeTest("profile policy rejects missing, weakened, and conflicting production rules", () => {
  for (const change of [
    { "typescript/no-unsafe-assignment": undefined },
    { "typescript/strict-boolean-expressions": ["error", { allowAny: true }] },
    { "eslint/no-debugger": "off" },
    { "@typescript-eslint/strict-boolean-expressions": ["error", { allowAny: true }] },
    { "strict-boolean-expressions": ["error", { allowAny: true }] },
    { "eslint/array-callback-return": "error" },
  ]) {
    const rules = { ...config.rules, ...change };
    assert.equal(checkLintProfiles(JSON.stringify({ ...config, rules })).length, 1);
  }
});

nodeTest("profile policy canonicalizes Oxlint plugin aliases", () => {
  for (const rule of [
    "typescript-eslint/strict-boolean-expressions",
    "eslint-plugin-typescript/strict-boolean-expressions",
    "eslint-plugin-typescript-eslint/strict-boolean-expressions",
    "eslint-plugin-@typescript-eslint/strict-boolean-expressions",
    "eslint-plugin-eslint/array-callback-return",
    "@typescript-eslint/prefer-promise-reject-errors",
  ]) {
    const rules = { ...config.rules, [rule]: "error" };
    const findings = checkLintProfiles(JSON.stringify({ ...config, rules }));
    assert.equal(findings.length, 1, rule);
  }
  const rules = { ...config.rules, "prefer-promise-reject-errors": "error" };
  assert.deepEqual(checkLintProfiles(JSON.stringify({ ...config, rules })), []);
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

nodeTest("profile policy rejects new, widened, and weakened overrides", () => {
  const [tests, alias, declarations, types] = config.overrides;
  assert(tests && types);
  for (const overrides of [
    [...config.overrides, { files: ["src/**"], rules: { complexity: "off" } }],
    [{ ...tests, files: [...tests.files, "src/**"] }, alias, declarations, types],
    [{ ...tests, rules: { ...tests.rules, complexity: "off" } }, alias, declarations, types],
    [
      { ...tests, rules: { ...tests.rules, "node-test/valid-exceptions": "off" } },
      alias,
      declarations,
      types,
    ],
    [tests, alias, declarations, { ...types, files: ["**/*.d.ts"] }],
    [
      tests,
      alias,
      declarations,
      { ...types, rules: { ...types.rules, "typescript/ban-ts-comment": "off" } },
    ],
  ]) {
    assert.equal(checkLintProfiles(JSON.stringify({ ...config, overrides })).length, 1);
  }
});

const unauthorized = "Unauthorized directive: use a recorded QX ID at its exact file and operation";
const compilerSuppression = "Compiler suppression is forbidden in maintained source";
const expectedError =
  "Expected compiler errors require a dedicated type test and a description of at least 10 characters";
const directives = [
  {
    source: 'export const fixture = "// oxlint-disable no-floating-promises";',
    path: "src/probe.ts",
    expected: [],
  },
  {
    source: '// oxlint-disable\nconsole.log("hidden");',
    path: "src/probe.ts",
    expected: [unauthorized],
  },
  {
    source: '// eslint-disable-next-line no-await-in-loop\nconsole.log("legacy");',
    path: "src/probe.ts",
    expected: [unauthorized],
  },
  {
    source: '// @ts-ignore\nconsole.log("hidden");',
    path: "src/probe.ts",
    expected: [compilerSuppression],
  },
  {
    source: "// @TS-NOCHECK\nexport const value = 1;",
    path: "scripts/probe.mjs",
    expected: [compilerSuppression],
  },
  {
    source: "//// @ts-ignore:legacy\nexport const value = 1;",
    path: "scripts/probe.js",
    expected: [compilerSuppression],
  },
  {
    source: "/* /***** @ts-ignorehidden */\nexport const value = 1;",
    path: "scripts/probe.js",
    expected: [compilerSuppression],
  },
  {
    source: "/**\n * @ts-nocheck\n */\nexport const value = 1;",
    path: "src/probe.ts",
    expected: [compilerSuppression],
  },
  {
    source: '// @ts-expect-error invalid parameter must be rejected\nconsole.log("hidden");',
    path: "src/probe.ts",
    expected: [expectedError],
  },
  {
    source: '// @ts-expect-error invalid parameter must be rejected\nconsole.log("type test");',
    path: "test/probe.test-d.ts",
    expected: [],
  },
  {
    source: '// @ts-expect-error short\nconsole.log("type test");',
    path: "test/probe.test-d.ts",
    expected: [expectedError],
  },
  {
    source: "// @ts-expect-error: expected literal mismatch\nexport const value: 1 = 2;",
    path: "test/probe.spec-d.mts",
    expected: [],
  },
  {
    source: "// oxlint-disable-next-line no-void complexity -- QX-003: Wrong pair.\nvoid work();",
    path: "src/probe.ts",
    expected: [unauthorized],
  },
  {
    source:
      "// oxlint-disable-next-line no-await-in-loop -- QX-999: Intentional sequencing.\nawait Promise.resolve();",
    path: "src/probe.ts",
    expected: [unauthorized],
  },
  {
    source:
      "// oxlint-disable-next-line node-test/no-conditional-assertions, complexity -- QX-003: Exhaustive variants.\nassert.equal(value, 1);",
    path: "src/probe.ts",
    expected: [unauthorized],
  },
] satisfies readonly {
  readonly source: string;
  readonly path: string;
  readonly expected: readonly string[];
}[];

for (const [index, directive] of directives.entries()) {
  nodeTest(`comment-aware suppression policy case ${index}`, () => {
    assert.deepEqual(
      checkSuppressions(directive.path, directive.source).map((finding) => finding.message),
      directive.expected,
    );
  });
}

nodeTest(
  "exception authorization binds the actual file and operation, not ID or total count",
  () => {
    const path = "test/entry-queue.test.ts";
    const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const call = 'assert.equal(await readlink(join(cwd, "moved")), "loop");';
    const directive =
      /^ *\/\/ oxlint-disable-next-line node-test\/no-conditional-assertions[^\n]*\n/mu.exec(
        source,
      )?.[0];
    assert(directive !== undefined);
    const inspect = (text: string): readonly string[] =>
      checkSuppressions(path, text).map((finding) => finding.message);
    assert.deepEqual(inspect(source), []);
    assert.match(
      checkSuppressions("test/copied.test.ts", source)[0]?.message ?? "",
      /Unauthorized directive/u,
    );
    assert(inspect(source.replace(call, call.replace("loop", "different"))).includes(unauthorized));
    assert(inspect(source.replace("-- QX-003:", "-- QX-999:")).includes(unauthorized));
    const duplicate = inspect(source.replace(call, `${call}\n${directive}    ${call}`));
    assert.match(duplicate[0] ?? "", /Stale or duplicated QX-003.*expected 1, found 2/u);
    assert.match(inspect(source.replace(directive, ""))[0] ?? "", /Stale or duplicated QX-003/u);
  },
);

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
  "export function f(a: number[], b: number[]) { a.unshift(...b); }",
  "export function f(a: number[]) { return Math.min(...a); }",
  "export function f(a: number[]) { return Math.max(...a); }",
  'export function f(a: number[]) { return Math["max"](...a); }',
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

const assertionCases = [
  {
    body: 'nodeTest("empty", () => { console.log(assert); });',
    expected: [["node-test(expect-assertions)", 3]],
  },
  { body: 'nodeTest("asserted", () => { assert.equal(1, 1); });', expected: [] },
  {
    body: 'nodeTest("conditional", () => { if (Math.random() > 0.5) { assert.equal(1, 1); } });',
    expected: [
      ["node-test(no-conditional-assertions)", 3],
      ["node-test(expect-assertions)", 3],
    ],
  },
  {
    body: 'nodeTest("fail-fast", () => { const result = { type: "message", content: "ok" }; if (result.type !== "message") { throw new Error("Wrong variant"); } assert.equal(result.content, "ok"); });',
    expected: [],
  },
  {
    body: 'nodeTest("mutated-discriminator", () => { const result = { type: "message", content: "ok" }; assert.equal(result.type, "message"); result.type = "other"; if (result.type === "message") { assert.equal(result.content, "ok"); } });',
    expected: [["node-test(no-conditional-assertions)", 3]],
  },
  {
    body: 'nodeTest("dormant", () => { const neverRun = (): void => { assert.equal(1, 1); }; console.log(neverRun); });',
    expected: [["node-test(expect-assertions)", 3]],
  },
  {
    body: 'function verify(value: number): void { assert.equal(value, 1); } nodeTest("helper", () => { verify(1); });',
    expected: [],
  },
] satisfies readonly {
  readonly body: string;
  readonly expected: readonly (readonly [string, number])[];
}[];

nodeTest("node:test assertion ownership", async () => {
  const results = await lintProbes(assertionCases, 'import { test as nodeTest } from "node:test";');
  assert.equal(results.length, assertionCases.length);
  for (const { name, actual, expected } of results) {
    assert.deepEqual(actual, expected, name);
  }
});
