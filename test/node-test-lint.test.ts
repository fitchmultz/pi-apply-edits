import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { lintProbes } from "./quality-probe-support.ts";

const missing = "node-test(expect-assertions)";
const conditional = "node-test(no-conditional-assertions)";

interface LintCase {
  readonly name: string;
  readonly body: string;
  readonly expected: readonly (readonly [string, number])[];
}

async function expectLintCases(cases: readonly LintCase[], testImport: string): Promise<void> {
  const results = await lintProbes(cases, testImport);
  assert.equal(results.length, cases.length);
  for (const { name, actual, expected } of results) {
    assert.deepEqual(actual, expected, name);
  }
}

const testImport = 'import test from "node:test";';

nodeTest("assigned and object-stored assertions are credited at their call site", async () => {
  await expectLintCases(
    [
      {
        name: "awaited assignment",
        body: 'test("asserted", async () => { let pending; pending = assert.rejects(Promise.resolve()); await pending; });',
        expected: [],
      },
      {
        name: "awaited object property",
        body: 'test("asserted", async () => { const box = { pending: assert.rejects(Promise.resolve()) }; await box.pending; });',
        expected: [],
      },
    ],
    testImport,
  );
});

nodeTest("prior assertions must be unconditional to prove a discriminator", async () => {
  await expectLintCases(
    [
      {
        name: "conditional branch discriminator",
        body: `test("optional", () => {
  const value = process.env.VALUE ?? 1;
  if (process.env.MAYBE !== undefined) assert.equal(value, 1);
  if (value === 1) assert.equal(process.env.PAYLOAD, "expected");
});`,
        expected: [
          [missing, 3],
          [conditional, 5],
          [conditional, 6],
        ],
      },
      {
        name: "optional loop discriminator",
        body: `test("optional", () => {
  const value = process.env.VALUE ?? 1;
  for (const item of process.argv.slice(99)) assert.equal(value, 1);
  if (value === 1) assert.equal(process.env.PAYLOAD, "expected");
});`,
        expected: [
          [missing, 3],
          [conditional, 6],
        ],
      },
    ],
    testImport,
  );
});

nodeTest("snapshot arrays allow read-only references and reject mutations", async () => {
  await expectLintCases(
    [
      {
        name: "read length",
        body: 'test("asserted", async () => { const tasks = [assert.rejects(Promise.reject(new Error("expected")))]; const count = tasks.length; console.log(count); await Promise.all(tasks); });',
        expected: [],
      },
      {
        name: "read slice",
        body: 'test("asserted", async () => { const tasks = [assert.rejects(Promise.reject(new Error("expected")))]; const copy = tasks.slice(); console.log(copy); await Promise.all(tasks); });',
        expected: [],
      },
      {
        name: "read element",
        body: 'test("asserted", async () => { const tasks = [assert.rejects(Promise.reject(new Error("expected")))]; const first = tasks[0]; console.log(first); await Promise.all(tasks); });',
        expected: [],
      },
      {
        name: "mutating push",
        body: 'test("empty", async () => { const tasks = [assert.rejects(Promise.resolve())]; tasks.push(Promise.resolve()); await Promise.all(tasks); });',
        expected: [
          [missing, 3],
          [conditional, 3],
        ],
      },
      {
        name: "mutating length assignment",
        body: 'test("empty", async () => { const tasks = [assert.rejects(Promise.resolve())]; tasks.length = 0; await Promise.all(tasks); });',
        expected: [
          [missing, 3],
          [conditional, 3],
        ],
      },
      {
        name: "mutating element assignment",
        body: 'test("empty", async () => { const tasks = [assert.rejects(Promise.resolve())]; tasks[0] = Promise.resolve(); await Promise.all(tasks); });',
        expected: [
          [missing, 3],
          [conditional, 3],
        ],
      },
    ],
    testImport,
  );
});

nodeTest("nonempty literal resolution follows immutable const array declarations", async () => {
  await expectLintCases(
    [
      {
        name: "const literal table",
        body: 'const table = [1, 2]; test("asserted", () => { for (const value of table) { assert.equal(value > 0, true); } });',
        expected: [],
      },
      {
        name: "const spread table",
        body: 'const rows = [1]; const table = [...rows]; test("asserted", () => { for (const value of table) { assert.equal(value > 0, true); } });',
        expected: [],
      },
      {
        name: "single-use saved iterator",
        body: 'test("asserted", () => { const rows = [1, 2].values(); for (const value of rows) { assert.equal(value > 0, true); } });',
        expected: [],
      },
      {
        name: "spread consumes a saved iterator",
        body: 'test("empty", () => { const rows = [1, 2].values(); const copy = [...rows]; for (const value of rows) { assert.equal(value, 1); } });',
        expected: [[missing, 3]],
      },
      {
        name: "empty const table",
        body: 'const table = []; test("empty", () => { for (const value of table) { assert.equal(value, 1); } });',
        expected: [[missing, 3]],
      },
      {
        name: "empty spread table",
        body: 'const rows = []; const table = [...rows]; test("empty", () => { for (const value of table) { assert.equal(value, 1); } });',
        expected: [[missing, 3]],
      },
      {
        name: "mutated const table",
        body: 'const table = [1]; table.push(2); test("empty", () => { for (const value of table) { assert.equal(value, 1); } });',
        expected: [[missing, 3]],
      },
    ],
    testImport,
  );
});

nodeTest("concise-arrow subtests keep their call events", async () => {
  await expectLintCases(
    [
      {
        name: "concise subtest without assertions",
        body: `test("parent", (context) => (
  assert.equal(1, 1),
  context.test("child", () => {
    console.log("empty");
  })
));`,
        expected: [[missing, 5]],
      },
      {
        name: "concise subtest with assertions",
        body: `test("parent", (context) => (
  assert.equal(1, 1),
  context.test("child", () => {
    assert.equal(1, 1);
  })
));`,
        expected: [],
      },
    ],
    testImport,
  );
});

nodeTest("pending test registrations without callbacks need no assertions", async () => {
  await expectLintCases(
    [
      { name: "todo", body: 'nodeTest.todo("later");', expected: [] },
      { name: "skip", body: 'nodeTest.skip("platform");', expected: [] },
      { name: "skip option", body: 'nodeTest("skip me", { skip: true });', expected: [] },
      { name: "skip reason", body: 'nodeTest("skip me", { skip: "platform" });', expected: [] },
      { name: "todo option", body: 'nodeTest("todo me", { todo: true });', expected: [] },
      { name: "todo reason", body: 'nodeTest("todo me", { todo: "later" });', expected: [] },
    ],
    'import { test as nodeTest } from "node:test";',
  );
});

nodeTest("loop jumps only count as exits for their target loop", async () => {
  await expectLintCases(
    [
      {
        name: "inner continue",
        body: 'test("asserted", () => { for (const outer of [1, 2]) { for (const inner of [1, 2]) { if (inner === 1) { continue; } } assert.equal(outer > 0, true); } });',
        expected: [],
      },
      {
        name: "inner break",
        body: 'test("asserted", () => { for (const outer of [1, 2]) { for (const inner of [1, 2]) { if (inner === 1) { break; } } assert.equal(outer > 0, true); } });',
        expected: [],
      },
      {
        name: "labeled inner continue",
        body: 'test("asserted", () => { for (const outer of [1, 2]) { inner: for (const inner of [1, 2]) { if (inner === 1) { continue inner; } } assert.equal(outer > 0, true); } });',
        expected: [],
      },
      {
        name: "continue outer skips outer assertion",
        body: 'test("empty", () => { outer: for (const outer of [1, 2]) { for (const inner of [1, 2]) { if (inner === 1) { continue outer; } } assert.equal(outer > 0, true); } });',
        expected: [[missing, 3]],
      },
    ],
    testImport,
  );
});

nodeTest("destructuring and parameter bindings fail closed and support static keys", async () => {
  await expectLintCases(
    [
      {
        name: "rest destructuring from assert fails closed",
        body: 'test("empty", () => { const { ...rest } = assert; rest.equal(1, 1); });',
        expected: [[missing, 3]],
      },
      {
        name: "array destructuring from assert fails closed",
        body: 'test("empty", () => { const [first] = assert as unknown as [typeof assert]; first.equal(1, 1); });',
        expected: [[missing, 3]],
      },
      {
        name: "dynamic computed destructuring from context fails closed",
        body: 'test("empty", async (context) => { const key = "test" as const; const { [key]: child } = context; await child("child", () => { assert.equal(1, 1); }); });',
        expected: [[missing, 3]],
      },
      {
        name: "default destructuring from context fails closed",
        body: 'test("empty", async (context) => { const { test: child = async () => {} } = context; await child("child", () => { assert.equal(1, 1); }); });',
        expected: [[missing, 3]],
      },
      {
        name: "static string and template keys in destructuring retain binding",
        body: 'test("parent", async (context) => { const { "test": first } = context; const { [`test`]: second } = context; await first("a", () => { assert.equal(1, 1); }); await second("b", () => { assert.equal(2, 2); }); });',
        expected: [],
      },
      {
        name: "destructured array does not inherit full array literal",
        body: 'test("empty", () => { const [first] = [[], 1] as const; for (const item of first) { assert.equal(item, 1); } });',
        expected: [[missing, 3]],
      },
      {
        name: "destructured promise does not credit awaiting property",
        body: 'test("empty", async () => { const { then } = assert.rejects(Promise.resolve()); await then; });',
        expected: [[missing, 3]],
      },
      {
        name: "parameter binding supports static string and template keys",
        body: 'test("parent", async ({ "test": child }) => { await child("a", async ({ [`test`]: grandchild }) => { await grandchild("b", () => { assert.equal(1, 1); }); }); });',
        expected: [],
      },
      {
        name: "non-identifier parameter patterns fail closed",
        body: 'test("empty", ({ ...rest }) => { rest.skip("not context"); });',
        expected: [[missing, 3]],
      },
      {
        name: "array parameter pattern fails closed for callback wrappers",
        body: 'function run([cb]: [() => void]): void { cb(); } test("empty", () => { run([() => { assert.equal(1, 1); }]); });',
        expected: [[missing, 3]],
      },
      {
        name: "computed property keys containing dots cannot impersonate member chains",
        body: 'test("empty", () => { (assert as unknown as Record<string, (a: number, b: number) => void>)["strict.equal"](1, 1); });',
        expected: [[missing, 3]],
      },
      {
        name: "destructured property keys containing dots cannot impersonate member chains",
        body: 'test("empty", () => { const { ["strict.equal"]: eq } = assert as unknown as Record<string, (a: number, b: number) => void>; eq(1, 1); });',
        expected: [[missing, 3]],
      },
      {
        name: "chained computed property keys still resolve member chains",
        body: 'test("asserted", () => { assert["strict"]["equal"](1, 1); });',
        expected: [],
      },
      {
        name: "defaulted callback parameter retains parameter binding",
        body: 'function ensure(cb: () => void = () => {}): void { cb(); } test("ok", () => { ensure(() => { assert.equal(1, 1); }); });',
        expected: [],
      },
      {
        name: "redeclared functions fail closed instead of using first definition",
        body: 'function verify(): void { assert.equal(1, 1); } function verify(): void { console.log("empty"); } test("empty", () => { verify(); });',
        expected: [[missing, 3]],
      },
      {
        name: "TypeScript function overloads retain single implementation binding",
        body: 'function verify(value: number): void; function verify(value: string): void; function verify(value: number | string): void { assert.equal(value, value); } test("asserted", () => { verify(1); });',
        expected: [],
      },
    ],
    testImport,
  );
});

nodeTest(
  "transparent expressions, template keys, and absent handlers are resolved accurately",
  async () => {
    await expectLintCases(
      [
        {
          name: "cast receiver and callee retain assert binding",
          body: 'test("asserted", () => { (assert as typeof assert).equal(1, 1); (assert.equal as typeof assert.equal)(2, 2); });',
          expected: [],
        },
        {
          name: "cast initializer retains assert binding when invoked",
          body: 'test("asserted", () => { const eq = assert.equal as typeof assert.equal; eq(1, 1); });',
          expected: [],
        },
        {
          name: "cast initializer retains Promise binding",
          body: 'test("empty", async () => { const P = Promise as typeof Promise; await P.allSettled([assert.rejects(Promise.resolve())]); });',
          expected: [
            [missing, 3],
            [conditional, 3],
          ],
        },
        {
          name: "template literal property names work for assertions and promise methods",
          body: 'test("empty", async () => { assert[`equal`](1, 1); await assert.rejects(Promise.resolve())[`catch`](() => {}); });',
          expected: [[conditional, 3]],
        },
        {
          name: "template literal promise then owns conditional callback",
          body: 'test("payload", async () => { assert.equal(1, 1); await Promise.resolve()[`then`](() => { if (process.env.MAYBE !== undefined) { assert.fail("unchecked"); } }); });',
          expected: [[conditional, 3]],
        },
        {
          name: "cast rejection handler callee cannot bypass catch tracking",
          body: 'test("empty", async () => { await (assert.rejects(Promise.resolve()).catch as typeof Promise.prototype.catch)(() => {}); });',
          expected: [
            [missing, 3],
            [conditional, 3],
          ],
        },
        {
          name: "cast promise then callee still owns conditional callback",
          body: 'test("payload", async () => { assert.equal(1, 1); await (Promise.resolve().then as typeof Promise.prototype.then)(() => { if (process.env.MAYBE !== undefined) { assert.fail("unchecked"); } }); });',
          expected: [[conditional, 3]],
        },
        {
          name: "void 0, cast undefined, and immutable undefined aliases are absent handlers",
          body: 'test("asserted", async () => { const none = undefined; await assert.rejects(Promise.reject(new Error("a"))).then(() => {}, void 0); await assert.rejects(Promise.reject(new Error("b"))).then(() => {}, undefined as undefined); await assert.rejects(Promise.reject(new Error("c"))).then(() => {}, none); });',
          expected: [],
        },
        {
          name: "shadowed undefined is not treated as an absent rejection handler",
          body: 'test("empty", async () => { const undefined = (): void => {}; await assert.rejects(Promise.resolve()).then(null, undefined); });',
          expected: [
            [missing, 3],
            [conditional, 3],
          ],
        },
        {
          name: "computed string and template map calls retain parallel assertion ownership",
          body: 'test("parallel", async () => { await Promise.all([1, 2]["map"](async (v) => { await Promise.resolve(); assert.equal(v > 0, true); })); await Promise.all([1, 2][`map`](async (v) => { await Promise.resolve(); assert.equal(v > 0, true); })); });',
          expected: [],
        },
        {
          name: "computed string map callback conditional assertion is detected",
          body: 'test("parallel", async () => { await Promise.all([1]["map"](async (v) => { await Promise.resolve(); if (process.env.MAYBE !== undefined) { assert.equal(v, 1); } })); });',
          expected: [
            [missing, 3],
            [conditional, 3],
          ],
        },
      ],
      testImport,
    );
  },
);

nodeTest(
  "array snapshot escapes, destructuring mutations, and optional deletes are rejected",
  async () => {
    await expectLintCases(
      [
        {
          name: "optional-chain delete invalidates array snapshot",
          body: 'test("empty", async () => { const tasks = [assert.rejects(Promise.resolve())]; delete tasks?.[0]; await Promise.all(tasks); });',
          expected: [
            [missing, 3],
            [conditional, 3],
          ],
        },
        {
          name: "array destructuring assignment mutates snapshot",
          body: 'test("empty", async () => { const tasks = [assert.rejects(Promise.resolve())]; [tasks[0]] = [Promise.resolve()]; await Promise.all(tasks); });',
          expected: [
            [missing, 3],
            [conditional, 3],
          ],
        },
        {
          name: "object destructuring assignment mutates snapshot",
          body: 'test("empty", async () => { const tasks = [assert.rejects(Promise.resolve())]; ({ a: tasks[0] } = { a: Promise.resolve() }); await Promise.all(tasks); });',
          expected: [
            [missing, 3],
            [conditional, 3],
          ],
        },
        {
          name: "for-of destructuring target mutates snapshot",
          body: 'test("empty", async () => { const tasks = [assert.rejects(Promise.resolve())]; for ([tasks[0]] of [[Promise.resolve()]]) { console.log("mutated"); } await Promise.all(tasks); });',
          expected: [
            [missing, 3],
            [conditional, 3],
          ],
        },
        {
          name: "destructuring default read preserves snapshot safety",
          body: 'test("asserted", async () => { const tasks = [assert.rejects(Promise.reject(new Error("expected")))]; const { first = tasks[0] } = {} as { first?: unknown }; console.log(first); await Promise.all(tasks); });',
          expected: [],
        },
        {
          name: "Promise.resolve escapes mutable array snapshot",
          body: `test("empty", async () => {
  const tasks = [assert.rejects(Promise.resolve())];
  const escaped = await Promise.resolve(tasks);
  escaped.length = 0;
  await Promise.all(tasks);
});`,
          expected: [
            [missing, 3],
            [conditional, 5],
            [conditional, 7],
          ],
        },
        {
          name: "Promise.resolve escapes mutable nonempty literal array",
          body: 'test("empty", async () => { const rows = [1, 2]; const escaped = await Promise.resolve(rows); escaped.length = 0; for (const row of rows) { assert.equal(row, 1); } });',
          expected: [[missing, 3]],
        },
      ],
      testImport,
    );
  },
);

nodeTest("braceless regions, local catch/finally jumps, and pending subtests", async () => {
  await expectLintCases(
    [
      {
        name: "local break in finally loop does not swallow assertion",
        body: 'test("asserted", () => { try { assert.equal(1, 1); } finally { for (const value of [1, 2]) { if (value === 1) { break; } } } });',
        expected: [],
      },
      {
        name: "local break in catch switch does not swallow rethrown assertion",
        body: 'test("asserted", () => { try { assert.equal(1, 1); } catch (error) { switch (process.env.MODE) { case "a": console.log("a"); break; default: console.log("b"); break; } throw error; } });',
        expected: [],
      },
      {
        name: "outer break escaping finally still swallows assertion",
        body: 'test("empty", () => { outer: for (const value of [1, 2]) { try { assert.equal(value, 1); } finally { break outer; } } });',
        expected: [
          [missing, 3],
          [conditional, 3],
        ],
      },
      {
        name: "braceless for-of await expression statement proves assertions",
        body: 'test("asserted", async () => { for (const value of [1, 2]) await assert.rejects(Promise.reject(new Error(String(value)))); });',
        expected: [],
      },
      {
        name: "nested braceless nonempty for-of loops sharing end offset prove assertions",
        body: 'test("nested", () => { for (const outer of [1, 2]) for (const inner of [3, 4]) assert.equal(outer + inner > 0, true); });',
        expected: [],
      },
      {
        name: "deep 18-level braceless for-of chain proves assertions without exponential blowup",
        body: `test("deep", () => { ${Array.from({ length: 18 }, (_, i) => `for (const v${i} of [1])`).join(" ")} assert.equal(v0 + v17, 2); });`,
        expected: [],
      },
      {
        name: "braceless if/else with for-of and try bodies satisfies exhaustive proof",
        body: 'test("variants", () => { if (process.env.MODE === "left")\n// Exhaustive variants validate left branch.\n// oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants.\nfor (const value of [1]) assert.equal(value, 1);\nelse\n// Exhaustive variants validate right branch.\n// oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants.\ntry { assert.equal(2, 2); } finally { console.log("done"); } });',
        expected: [],
      },
      {
        name: "pending subtests without callbacks need no assertions when parent asserts",
        body: 'test("parent", async (t) => { assert.equal(1, 1); await t.test("skip child", { skip: true }); await t.test("todo child", { todo: "later" }); });',
        expected: [],
      },
      {
        name: "pending subtest with empty callback still requires assertions",
        body: 'test("parent", async (t) => { assert.equal(1, 1); await t.test("skip child", { skip: true }, () => { console.log("empty"); }); });',
        expected: [[missing, 3]],
      },
      {
        name: "parent test with only pending subtest still requires assertions",
        body: 'test("parent", async (t) => { await t.test("skip child", { skip: true }); });',
        expected: [[missing, 3]],
      },
      {
        name: "pending subtest options with spread fail closed",
        body: 'test("parent", async (t) => { assert.equal(1, 1); await t.test("child", { skip: true, ...{ skip: false } }); });',
        expected: [[missing, 3]],
      },
      {
        name: "pending subtest options overridden by later skip or todo false fail closed",
        body: 'test("parent", async (t) => { assert.equal(1, 1); await t.test("child", { skip: true, skip: false }); await t.test("todo-child", { todo: "later", todo: false }); });',
        expected: [
          [missing, 3],
          [missing, 3],
        ],
      },
      {
        name: "top-level pending registration options with spread fail closed",
        body: 'test("top", { skip: true, ...{ skip: false } });',
        expected: [[missing, 3]],
      },
    ],
    testImport,
  );
});
