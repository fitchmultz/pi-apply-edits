import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { errorMessage } from "../../src/fs/errors.ts";
import { isRecord } from "../../src/editing/contracts.ts";
import { withoutGitRepositoryOverrides } from "./environment.ts";
import {
  DEFAULT_TIMEOUT_MS,
  type EvalTask,
  type TaskVerification,
  type TaskWorkspace,
} from "./types.ts";

type Files = Readonly<Record<string, string>>;
type FixtureCommand = (cwd: string, args: readonly string[]) => Promise<void>;
interface TestMutation {
  readonly path: string;
  readonly name: string;
  readonly wrongValue: number | string;
  readonly check?: string;
}

interface Fixture {
  readonly id: string;
  readonly prompt: string;
  readonly files: Files;
  readonly edits: readonly string[];
  readonly check: string;
  readonly test?: string;
  readonly mutations?: readonly TestMutation[];
}

const exec = promisify(execFile);
const baseRef = "refs/eval/fixture-base";
const commonFiles: Files = {
  "package.json": '{"private":true,"type":"module"}\n',
  ".gitignore": "scratch/\n",
  "README.md": "# Fixture workspace\n\nRun TypeScript directly with Node. No install is needed.\n",
};
async function git(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  const gitEnv = withoutGitRepositoryOverrides({
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
  });
  const { stdout } = await exec("git", ["--no-replace-objects", ...args], {
    cwd,
    env: gitEnv,
    ...(signal === undefined ? {} : { signal }),
  });
  return stdout;
}

async function node(
  cwd: string,
  args: readonly string[],
  timeout = DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<void> {
  await exec(process.execPath, args, {
    cwd,
    timeout,
    killSignal: "SIGKILL",
    env: withoutGitRepositoryOverrides(process.env),
    ...(signal === undefined ? {} : { signal }),
  });
}

async function writeFixture(workdir: string, files: Files): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const destination = join(workdir, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, content);
  }
}

async function runFixtureTests(
  workdir: string,
  fixture: Fixture,
  run: FixtureCommand,
): Promise<void> {
  if (fixture.test !== undefined) {
    await run(workdir, ["--test", "--test-isolation=none", fixture.test]);
  }
}

async function requireTestFailure(
  workdir: string,
  fixture: Fixture,
  mutation: TestMutation,
  run: FixtureCommand,
  signal?: AbortSignal,
): Promise<void> {
  const copy = await mkdtemp(join(tmpdir(), "pi-apply-edits-mutant-"));
  try {
    await cp(workdir, copy, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (source) => source !== join(workdir, ".git"),
    });
    // A failing copy alone is not evidence that the test catches the mutation.
    await runFixtureTests(copy, fixture, run);
    const target = join(copy, mutation.path);
    const original = `.eval-original-${basename(target)}`;
    await rename(target, join(dirname(target), original));
    // Keep the other named exports available; only the tested export should change behavior.
    await writeFile(
      target,
      `export * from "./${original}";\nexport const ${mutation.name} = () => ${JSON.stringify(mutation.wrongValue)};\n`,
    );
    if (mutation.check !== undefined) {
      await run(copy, [
        "--input-type=module",
        "-e",
        `import assert from "node:assert/strict";\n${mutation.check}`,
      ]);
    }
    try {
      await runFixtureTests(copy, fixture, run);
    } catch (error: unknown) {
      if (signal?.aborted !== true && isRecord(error) && error["code"] === 1) {
        return;
      }
      throw error;
    }
    throw new Error(`Submitted tests passed with broken ${mutation.name} behavior.`);
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

async function createWorkspace(fixture: Fixture, signal?: AbortSignal): Promise<TaskWorkspace> {
  const workdir = await mkdtemp(join(tmpdir(), "pi-apply-edits-eval-"));
  const clean = async (): Promise<void> => rm(workdir, { recursive: true, force: true });
  try {
    await writeFixture(workdir, { ...commonFiles, ...fixture.files });
    await git(workdir, ["init", "--quiet", "--template="], signal);
    await git(workdir, ["add", "--all"], signal);
    await git(
      workdir,
      [
        "-c",
        "user.name=Eval",
        "-c",
        "user.email=eval@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "Fixture",
      ],
      signal,
    );
    await git(workdir, ["update-ref", baseRef, "HEAD"], signal);
    const imports = Object.keys(fixture.files)
      .filter((path) => path.endsWith(".ts") && path !== fixture.test)
      .map((path) => `await import(${JSON.stringify(`./${path}`)});`);
    await node(workdir, ["--input-type=module", "-e", imports.join("\n")], undefined, signal);
    await runFixtureTests(workdir, fixture, (cwd, args) => node(cwd, args, undefined, signal));
    return { workdir, clean };
  } catch (error: unknown) {
    await clean();
    throw error;
  }
}

async function changedPaths(workdir: string, signal?: AbortSignal): Promise<ReadonlySet<string>> {
  const [tracked, others] = await Promise.all([
    git(workdir, ["diff", "--name-only", "-z", "--no-renames", baseRef, "--"], signal),
    // No exclude rules: ignored scratch files are also outside the permitted edits.
    git(workdir, ["ls-files", "--others", "-z"], signal),
  ]);
  return new Set([...tracked.split("\0"), ...others.split("\0")].filter((path) => path !== ""));
}

async function checkBehavior(
  workdir: string,
  fixture: Fixture,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const deadline = performance.now() + timeoutMs;
  const run: FixtureCommand = async (cwd, args) => {
    signal?.throwIfAborted();
    // Node interprets zero as no timeout; preserve that for direct callers.
    const remaining = timeoutMs === 0 ? 0 : Math.ceil(deadline - performance.now());
    if (remaining <= 0 && timeoutMs !== 0) {
      throw new Error(`Behavior checks exceeded the ${timeoutMs} ms timeout.`);
    }
    await node(cwd, args, remaining, signal);
  };
  try {
    await run(workdir, [
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";\n${fixture.check}`,
    ]);
    await runFixtureTests(workdir, fixture, run);
    for (const mutation of fixture.mutations ?? []) {
      await requireTestFailure(workdir, fixture, mutation, run, signal);
    }
    return undefined;
  } catch (error: unknown) {
    if (signal?.aborted === true) {
      throw error;
    }
    return errorMessage(error);
  }
}

async function verify(
  workdir: string,
  fixture: Fixture,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<TaskVerification> {
  const behaviorError = await checkBehavior(workdir, fixture, timeoutMs, signal);
  const changed = await changedPaths(workdir, signal);
  const unexpectedFiles = [...changed].filter((path) => !fixture.edits.includes(path)).toSorted();
  const missingEdits = fixture.edits.filter((path) => !changed.has(path));
  return {
    passed:
      behaviorError === undefined && unexpectedFiles.length === 0 && missingEdits.length === 0,
    behaviorPassed: behaviorError === undefined,
    unexpectedFiles,
    missingEdits,
    ...(behaviorError === undefined ? {} : { behaviorError }),
  };
}

function defineTask(fixture: Fixture): EvalTask {
  return {
    id: fixture.id,
    prompt: `${fixture.prompt}\n\nAllowed edits: ${fixture.edits.join(", ")}. Leave every other path unchanged.`,
    createWorkspace: (signal) => createWorkspace(fixture, signal),
    verify: (workdir, timeoutMs, signal) => verify(workdir, fixture, timeoutMs, signal),
  };
}

interface Catalog {
  readonly source: string;
  readonly count: number;
  readonly expected: (moduleName: string) => string;
}

/** Put code landmarks at the same line numbers in every run. */
function catalog(
  lines: number,
  sections: Readonly<Record<number, string>>,
  prefix: string,
): Catalog {
  const source: string[] = [];
  const entries: number[] = [];
  while (source.length < lines) {
    const line = source.length + 1;
    const section = sections[line];
    if (section === undefined) {
      source.push(`export const ${prefix}${line} = ${line};`);
      entries.push(line);
    } else {
      source.push(...section.split("\n"));
    }
  }
  return {
    source: `${source.join("\n")}\n`,
    count: entries.length,
    expected: (moduleName) => `for (const id of ${JSON.stringify(entries)}) {
  assert.equal(${moduleName}[${JSON.stringify(prefix)} + id], id);
}`,
  };
}

const shipping = catalog(
  250,
  {
    24: "export const freeShippingCents = 10_000;",
    77: "export const pickupDays = 3;",
    158: "export const remoteFeeCents = 375;",
    228: "export function label(id: string): string {\n  return `BOX-${id}`;\n}",
  },
  "regionalRate",
);

const singleFile = defineTask({
  id: "single-file-multi-hunk",
  prompt:
    "Update src/shipping.ts in four places: free shipping starts at 7500 cents, pickup takes 1 day, the remote fee is 550 cents, and new labels use the PARCEL prefix. Keep the unrelated regional rate entries unchanged.",
  files: {
    "src/shipping.ts": shipping.source,
  },
  edits: ["src/shipping.ts"],
  check: `import * as shipping from "./src/shipping.ts";
assert.equal(shipping.freeShippingCents, 7500);
assert.equal(shipping.pickupDays, 1);
assert.equal(shipping.remoteFeeCents, 550);
assert.equal(shipping.label("42"), "PARCEL-42");
${shipping.expected("shipping")}
assert.equal(Object.keys(shipping).length, 248);`,
});

const coordinated = defineTask({
  id: "multi-file-coordinated-refactor",
  prompt:
    "In the delivery quote flow, replace quoteDelivery(weight, zone) with estimateDelivery({ weight, zone }) throughout the five source files and the test. Keep all calculations and the quoteForOrder and renderQuote public APIs unchanged. Remove the old quoteDelivery and QuoteAgent.quote entry points; rename QuoteAgent.quote to estimateDelivery and update its signature to match.",
  files: {
    "src/rates.ts": `export function quoteDelivery(weight: number, zone: string): number {
  return weight * 25 + (zone === "remote" ? 900 : 400);
}\n`,
    "src/index.ts": 'export { quoteDelivery } from "./rates.ts";\n',
    "src/agent.ts": `import { quoteDelivery } from "./index.ts";
export const QuoteAgent = { quote: (weight: number, zone: string) => quoteDelivery(weight, zone) };\n`,
    "src/order.ts": `import { QuoteAgent } from "./agent.ts";
export const quoteForOrder = (weight: number, zone: string) => QuoteAgent.quote(weight, zone);\n`,
    "src/view.ts": `import { quoteDelivery } from "./index.ts";
export const renderQuote = (weight: number, zone: string) => \`Total: \${quoteDelivery(weight, zone)} cents\`;\n`,
    "test/quote.test.ts": `import assert from "node:assert/strict";
import { test } from "node:test";
import { quoteDelivery } from "../src/index.ts";
test("local delivery", () => assert.equal(quoteDelivery(4, "local"), 500));\n`,
  },
  edits: [
    "src/rates.ts",
    "src/index.ts",
    "src/agent.ts",
    "src/order.ts",
    "src/view.ts",
    "test/quote.test.ts",
  ],
  test: "test/quote.test.ts",
  mutations: [{ path: "src/rates.ts", name: "estimateDelivery", wrongValue: -1 }],
  check: `import * as rates from "./src/rates.ts";
import * as publicApi from "./src/index.ts";
import { QuoteAgent } from "./src/agent.ts";
import { quoteForOrder } from "./src/order.ts";
import { renderQuote } from "./src/view.ts";
assert.equal(rates.estimateDelivery({ weight: 2, zone: "remote" }), 950);
assert.equal(publicApi.estimateDelivery({ weight: 6, zone: "local" }), 550);
assert.equal(QuoteAgent.estimateDelivery({ weight: 7, zone: "remote" }), 1075);
assert.equal(quoteForOrder(8, "remote"), 1100);
assert.equal(renderQuote(12, "local"), "Total: 700 cents");
assert.ok(!("quoteDelivery" in rates) && !("quoteDelivery" in publicApi) && !("quote" in QuoteAgent));`,
});

const repeated = defineTask({
  id: "repeated-block-ambiguity",
  prompt:
    "In src/jobs.ts, raise the retry limit from 2 to 4 only for the third and fifth handlers (reconcile and notify). Keep all other handler results unchanged.",
  files: {
    "src/jobs.ts": ["collect", "index", "reconcile", "archive", "notify"]
      .map(
        (name) =>
          `export function ${name}(jobId: string) {\n  const retryLimit = 2;\n  return { jobId, retryLimit };\n}\n`,
      )
      .join("\n"),
  },
  edits: ["src/jobs.ts"],
  check: `import { collect, index, reconcile, archive, notify } from "./src/jobs.ts";
assert.deepEqual([collect, index, reconcile, archive, notify].map(fn => fn("job-7")),
  [2, 2, 4, 2, 4].map(retryLimit => ({ jobId: "job-7", retryLimit })));`,
});

const ingest = catalog(
  1200,
  {
    450: "export const maxBatchSize = 500;",
    1050: "export const retryDelayMs = 750;",
  },
  "partitionId",
);

const largeFile = defineTask({
  id: "large-file-surgical-edit",
  prompt:
    "In the 1,200-line src/ingest.ts config, lower the maximum batch size from 500 to 250 at line 450 and raise the retry delay from 750 to 1250 ms at line 1050. Preserve the unrelated partition entries.",
  files: {
    "src/ingest.ts": ingest.source,
  },
  edits: ["src/ingest.ts"],
  check: `import * as ingest from "./src/ingest.ts";
assert.equal(ingest.maxBatchSize, 250);
assert.equal(ingest.retryDelayMs, 1250);
assert.equal(Object.keys(ingest).length, 1200);
${ingest.expected("ingest")}`,
});

function windowNormalizer(region: string): string {
  return `export function ${region}(name: string): string {
  const normalize = (value: string) => {
    return value.trim().toLowerCase();
  };
  return normalize(name);
}`;
}

const aliases = catalog(
  900,
  {
    64: windowNormalizer("normalizeUs"),
    507: windowNormalizer("normalizeEu"),
    781: windowNormalizer("normalizeApac"),
  },
  "providerAlias",
);

const sliced = defineTask({
  id: "sliced-read-disambiguation",
  prompt:
    "In src/aliases.ts, inspect lines 490–530. For the EU alias helper in that range, also replace internal runs of whitespace with a single hyphen after trimming and lowercasing. The identical helpers outside that range must keep their behavior.",
  files: {
    "src/aliases.ts": aliases.source,
  },
  edits: ["src/aliases.ts"],
  check: `import * as aliases from "./src/aliases.ts";
assert.equal(aliases.normalizeEu("  North \\t WEST  "), "north-west");
assert.equal(aliases.normalizeEu(" Solo "), "solo");
assert.equal(aliases.normalizeUs(" North  WEST "), "north  west");
assert.equal(aliases.normalizeApac(" North  WEST "), "north  west");
${aliases.expected("aliases")}
assert.equal(Object.keys(aliases).length, ${aliases.count + 3});`,
});

const consumers = [
  "billing",
  "cart",
  "delivery",
  "export",
  "invoice",
  "ledger",
  "order",
  "pricing",
  "refund",
  "reporting",
  "returns",
];
const consumerPaths = consumers.map((name) => `src/${name}.ts`);
const bulkRename = defineTask({
  id: "bulk-symbol-rename",
  prompt:
    "Rename the subtotalCents function to netCents in the money module, all eleven consumer modules, and the test. Keep the same exports, calculations, and public property names apart from the function name. The string subtotalCents in the legacy CSV column is externally fixed; do not rename that literal.",
  files: {
    "src/money.ts":
      "export const subtotalCents = (quantity: number, unitCents: number) => quantity * unitCents;\n",
    ...Object.fromEntries(
      consumers.map((name) => [
        `src/${name}.ts`,
        `import { subtotalCents } from "./money.ts";\nexport const ${name}Total = (quantity: number, unitCents: number) => subtotalCents(quantity, unitCents);\n` +
          (name === "export" ? 'export const legacyColumn = "subtotalCents";\n' : ""),
      ]),
    ),
    "test/money.test.ts": `import assert from "node:assert/strict";
import { test } from "node:test";
import { subtotalCents } from "../src/money.ts";
test("subtotal", () => assert.equal(subtotalCents(2, 735), 1470));\n`,
  },
  edits: ["src/money.ts", ...consumerPaths, "test/money.test.ts"],
  test: "test/money.test.ts",
  mutations: [{ path: "src/money.ts", name: "netCents", wrongValue: -1 }],
  check: `import * as money from "./src/money.ts";
import { legacyColumn } from "./src/export.ts";
assert.equal(money.netCents(3, 120), 360);
assert.ok(!("subtotalCents" in money));
assert.equal(legacyColumn, "subtotalCents");
for (const name of ${JSON.stringify(consumers)}) {
  const module = await import(\`./src/\${name}.ts\`);
  assert.equal(module[\`\${name}Total\`](2, 1299), 2598);
}`,
});

const moveCallers = ["feed", "search", "profile"];
const movePaths = moveCallers.map((name) => `src/${name}.ts`);
const moveEdit = defineTask({
  id: "move-and-edit",
  prompt:
    "Move src/slug.ts to src/text/slug.ts, update the imports in feed.ts, search.ts, and profile.ts, and change slug so consecutive non-alphanumeric characters become a single hyphen. Strip leading and trailing hyphens, and keep ASCII lowercase output. Remove the old path.",
  files: {
    "src/slug.ts":
      'export const slug = (text: string) => text.trim().toLowerCase().replaceAll(" ", "-");\n',
    ...Object.fromEntries(
      moveCallers.map((name) => [
        `src/${name}.ts`,
        `import { slug } from "./slug.ts";\nexport const ${name}Key = (name: string) => \`${name}:\${slug(name)}\`;\n`,
      ]),
    ),
  },
  edits: ["src/slug.ts", "src/text/slug.ts", ...movePaths],
  check: `import { lstatSync } from "node:fs";
import { slug } from "./src/text/slug.ts";
assert.equal(lstatSync("./src/slug.ts", { throwIfNoEntry: false }), undefined);
assert.equal(slug("--Hello  WORLD?! v2--"), "hello-world-v2");
assert.equal(slug("?!"), "");
for (const name of ${JSON.stringify(moveCallers)}) {
  const module = await import(\`./src/\${name}.ts\`);
  assert.equal(module[\`\${name}Key\`](" Foo & Bar 2 "), \`\${name}:foo-bar-2\`);
}`,
});

const createWire = defineTask({
  id: "create-and-wire",
  prompt:
    "Add src/percentage.ts exporting percentage(part, total), which returns a rounded whole percent, or 0 for a non-positive total. Add src/progress.ts exporting progressLabel(done, total), which calls percentage and returns e.g. '2/3 (67%)'. Export both through src/index.ts, preserve clamp, and add coverage for both new exports in test/progress.test.ts.",
  files: {
    "src/clamp.ts":
      "export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));\n",
    "src/index.ts": 'export { clamp } from "./clamp.ts";\n',
    "test/progress.test.ts": `import assert from "node:assert/strict";
import { test } from "node:test";
import { clamp } from "../src/index.ts";
test("clamp", () => assert.equal(clamp(12, 0, 10), 10));\n`,
  },
  edits: ["src/percentage.ts", "src/progress.ts", "src/index.ts", "test/progress.test.ts"],
  test: "test/progress.test.ts",
  mutations: [
    {
      path: "src/percentage.ts",
      name: "percentage",
      wrongValue: -1,
      check:
        'import { progressLabel } from "./src/progress.ts"; assert.equal(progressLabel(2, 3), "2/3 (-1%)");',
    },
    { path: "src/progress.ts", name: "progressLabel", wrongValue: "broken" },
  ],
  check: `import * as api from "./src/index.ts";
import { percentage } from "./src/percentage.ts";
import { progressLabel } from "./src/progress.ts";
assert.equal(api.percentage, percentage);
assert.equal(api.progressLabel, progressLabel);
assert.equal(percentage(1, 6), 17);
assert.equal(percentage(2, -3), 0);
assert.equal(progressLabel(2, 3), "2/3 (67%)");
assert.equal(progressLabel(0, 0), "0/0 (0%)");
assert.equal(api.clamp(12, 0, 10), 10);`,
});

export const evalTasks: readonly EvalTask[] = [
  singleFile,
  coordinated,
  repeated,
  largeFile,
  sliced,
  bulkRename,
  moveEdit,
  createWire,
];
