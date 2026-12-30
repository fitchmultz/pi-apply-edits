import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { parseSync } from "oxc-parser";
import config from "../.oxlintrc.json" with { type: "json" };
import { compilerProject } from "../scripts/compiler-projects.ts";
import { collectOperations, exceptionSite } from "../scripts/exception-sites.ts";
import { checkLanguageScope, checkSourceProfiles } from "../scripts/language-policy.ts";
import { lintDirective } from "../scripts/lint-directives.ts";
import { checkLintProfiles, checkQualityConfig } from "../scripts/quality-config.ts";
import { checkSuppressions } from "../scripts/suppression-policy.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { inProbe, lintProbes } from "./quality-probe-support.ts";

nodeTest("only the checked compiler projects can configure maintained source", () => {
  const unexpected = [
    "tsconfig.other.json",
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
    "@typescript-eslint/eslint-plugin/strict-boolean-expressions",
    "eslint-plugin-eslint/array-callback-return",
    "@typescript-eslint/prefer-promise-reject-errors",
    "@typescript-eslint/eslint-plugin/prefer-promise-reject-errors",
    "import-x/no-cycle",
    "eslint-plugin-import-x/no-cycle",
    "import-x/no-duplicates",
    "eslint-plugin-import-x/no-self-import",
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
  const mainTsconfig = readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8");
  const oxlintrc = readFileSync(new URL("../.oxlintrc.json", import.meta.url), "utf8");
  const oxfmtrc = readFileSync(new URL("../.oxfmtrc.json", import.meta.url), "utf8");
  const checkPolicyScript = resolve("scripts/check-policy.ts");
  const repoNodeModules = resolve("node_modules");
  const repoScripts = resolve("scripts");
  await inProbe(
    {
      ".gitignore": "node_modules/\nscripts/\n",
      "package.json": JSON.stringify({
        private: true,
        type: "module",
        scripts: { lint: "oxlint" },
      }),
      "tsconfig.json": JSON.stringify({
        ...JSON.parse(mainTsconfig),
        include: ["src/**/*.ts"],
      }),
      "tsconfig.build.json": JSON.stringify({
        ...JSON.parse(mainTsconfig),
        include: ["src/**/*.ts"],
      }),
      ".oxlintrc.json": oxlintrc,
      ".oxfmtrc.json": oxfmtrc,
      "src/probe.ts": "export const value = 1;\n",
    },
    async (directory) => {
      if (!existsSync(join(directory, "node_modules"))) {
        symlinkSync(repoNodeModules, join(directory, "node_modules"), "dir");
      }
      if (!existsSync(join(directory, "scripts"))) {
        symlinkSync(repoScripts, join(directory, "scripts"), "dir");
      }
      execFileSync("git", ["init", "--quiet", "--template="], { cwd: directory });
      execFileSync("git", ["add", "src/probe.ts"], { cwd: directory });
      mkdirSync(join(directory, ".git", "info"), { recursive: true });
      writeFileSync(join(directory, ".git", "info", "exclude"), "src/probe.ts\n");
      const env = {
        ...process.env,
        PATH: `${join(repoNodeModules, ".bin")}${delimiter}${process.env.PATH ?? ""}`,
      };
      let stderr = "";
      try {
        execFileSync(process.execPath, [checkPolicyScript], {
          cwd: directory,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error: unknown) {
        if (isRecord(error) && typeof error.stderr === "string") {
          stderr = error.stderr;
        }
      }
      assert.match(stderr, /src\/probe\.ts:1: Tracked files must remain visible to quality tools/u);
    },
  );
});

nodeTest("exceptionSite does not wrap EOF comments onto line 1", () => {
  const source =
    "if (cond) { assert.equal(1, 1); } else { assert.equal(2, 2); }\n// trailing comment without newline";
  const parsed = parseSync("test/probe.test.ts", source);
  const ops = collectOperations(source, parsed.program);
  const comment = parsed.comments.at(-1);
  assert(comment !== undefined);
  assert.equal(exceptionSite(ops, source, comment.start), undefined);
});

nodeTest(
  "suppression policy reports split-line numbers and resolves block comments from comment.end",
  () => {
    const compilerFindings = checkSuppressions(
      "src/probe.ts",
      "/**\n * note\n * @ts-nocheck\n */\nexport const value = 1;\n",
    );
    assert.deepEqual(
      compilerFindings.map((finding) => [finding.line, finding.message]),
      [[3, compilerSuppression]],
    );
    const directiveFindings = checkSuppressions(
      "src/probe.ts",
      "/*\n * note\n * oxlint-disable no-console\n */\nexport const value = 1;\n",
    );
    assert.deepEqual(
      directiveFindings.map((finding) => [finding.line, finding.message]),
      [[3, unauthorized]],
    );
    const path = "test/entry-queue.test.ts";
    const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const lineDirective =
      /^( *)\/\/ (oxlint-disable-next-line node-test\/no-conditional-assertions[^\n]*)\n/mu.exec(
        source,
      );
    assert(lineDirective !== null);
    const [, indent = "", body = ""] = lineDirective;
    const blockSource = source.replace(
      lineDirective[0],
      `${indent}/*\n${indent} * ${body}\n${indent} */\n`,
    );
    assert.deepEqual(checkSuppressions(path, blockSource), []);
    const wrappedBody = body.replace("oxlint-disable-next-line ", "oxlint-disable-next-line\n");
    const wrappedSource = source.replace(lineDirective[0], `${indent}/* ${wrappedBody} */\n`);
    assert.deepEqual(checkSuppressions(path, wrappedSource), []);
    const starWrappedBody = body.replace(
      "oxlint-disable-next-line ",
      `oxlint-disable-next-line\n${indent} * `,
    );
    const starWrappedSource = source.replace(
      lineDirective[0],
      `${indent}/*\n${indent} * ${starWrappedBody}\n${indent} */\n`,
    );
    assert.deepEqual(checkSuppressions(path, starWrappedSource), []);
    const smuggledSource = source.replace(
      lineDirective[0],
      `${indent}/*\n${indent} * ${starWrappedBody}\n${indent} * oxlint-disable no-console\n${indent} */\n`,
    );
    assert.deepEqual(
      checkSuppressions(path, smuggledSource).map((finding) => finding.message),
      [unauthorized],
    );
    assert.deepEqual(
      checkSuppressions("src/probe.ts", `/* ${wrappedBody} */\nexport const value = 1;\n`).map(
        (finding) => [finding.line, finding.message],
      ),
      [[1, unauthorized]],
    );
  },
);

nodeTest("lintDirective requires non-whitespace text in QX descriptions", () => {
  assert.equal(
    lintDirective("oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003:   "),
    undefined,
  );
  assert.equal(
    lintDirective("oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: \t "),
    undefined,
  );
  assert.deepEqual(
    lintDirective("oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Valid."),
    { rule: "node-test/no-conditional-assertions", id: "QX-003" },
  );
  assert.deepEqual(
    lintDirective(
      "oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Valid.\n",
    ),
    { rule: "node-test/no-conditional-assertions", id: "QX-003" },
  );
  assert.deepEqual(
    lintDirective(
      "oxlint-disable-next-line\nnode-test/no-conditional-assertions -- QX-003: Valid.",
    ),
    { rule: "node-test/no-conditional-assertions", id: "QX-003" },
  );
  const path = "test/entry-queue.test.ts";
  const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const blankReason = source.replace(/-- QX-003: [^\n]+/u, "-- QX-003:    ");
  assert(
    checkSuppressions(path, blankReason)
      .map((finding) => finding.message)
      .includes(unauthorized),
  );
});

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
