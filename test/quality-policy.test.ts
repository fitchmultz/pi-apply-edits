import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test as nodeTest } from "node:test";
import { checkSuppressions } from "../scripts/suppression-policy.ts";
import { checkLanguageScope, checkSourceProfiles } from "../scripts/language-policy.ts";
import { expectDiagnostics, frameworkConfig, inProbe, lint } from "./quality-probe-support.ts";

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
    const path = "test/apply-edits.test.ts";
    const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const call = "assert.match(result.details.error, expected);";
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
    assert(
      inspect(source.replace(call, "assert.match(result.summary, expected);")).includes(
        unauthorized,
      ),
    );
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
];
for (const source of imports) {
  nodeTest(`production cannot acquire test-only coverage through ${source}`, () => {
    assert.deepEqual(checkSourceProfiles("test/consumer.ts", source), []);
    assert.deepEqual(checkSourceProfiles("src/consumer.ts", source.replace("../test/", "./")), []);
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
    assert.match(
      checkSourceProfiles("src/probe.ts", source)[0]?.message ?? "",
      /Runtime source cannot spread arguments/u,
    );
    assert.match(
      checkSourceProfiles("extensions/probe.ts", source)[0]?.message ?? "",
      /Runtime source cannot spread arguments/u,
    );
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

for (const [index, probe] of assertionCases.entries()) {
  nodeTest(`node:test assertion ownership case ${index}`, async () => {
    await inProbe(
      {
        ".oxlintrc.json": frameworkConfig(),
        "test/probe.test.ts": `import { test as nodeTest } from "node:test";\nimport assert from "node:assert/strict";\n${probe.body}`,
      },
      async (directory) => {
        const result = lint(directory, ["test/probe.test.ts"]);
        expectDiagnostics(result, probe.expected, "test/probe.test.ts");
      },
    );
  });
}
