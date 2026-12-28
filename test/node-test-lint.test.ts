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
