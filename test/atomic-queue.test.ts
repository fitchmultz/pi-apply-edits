import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";

// Model Pi's request-order reservation: enqueue on every key before waiting on any.
const pending = new Map<string, Promise<unknown>>();
const requests: (readonly string[])[] = [];
let registered: PromiseWithResolvers<void> = Promise.withResolvers();

export function withFileMutationQueues<T>(
  paths: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const run = Promise.all(paths.map((path) => pending.get(path) ?? Promise.resolve())).then(fn);
  for (const path of paths) {
    pending.set(path, run);
  }
  requests.push(paths);
  registered.resolve();
  return run;
}

export function withFileMutationQueue<T>(path: string, fn: () => Promise<T>): Promise<T> {
  return withFileMutationQueues([path], fn);
}

async function loadEditingTools() {
  pending.clear();
  requests.length = 0;
  const queueModule = import.meta.resolve("../src/editing/queue.ts");
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@earendil-works/pi-coding-agent" && context.parentURL === queueModule) {
        return { shortCircuit: true, url: import.meta.url };
      }
      return next(specifier, context);
    },
  });
  try {
    return await import("../src/apply-edits.ts");
  } finally {
    hooks.deregister();
  }
}

nodeTest("two link entries sharing a target reserve one physical queue", async (t) => {
  const { applyPatchToFiles } = await loadEditingTools();
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-link-queue-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const target = join(cwd, "target");
  await writeFile(target, "unchanged");
  await symlink("target", join(cwd, "first"));
  await symlink("target", join(cwd, "second"));
  const result = await applyPatchToFiles(
    "*** Begin Patch\n*** Delete File: first\n*** Delete File: second\n*** End Patch",
    cwd,
  );
  assert.equal(result.details.error, undefined, result.summary);
  assert.deepEqual(
    result.details.files.map((file) => file.status),
    ["applied", "applied"],
  );
  assert.deepEqual(requests, [[target]]);
  assert.equal(await readFile(target, "utf8"), "unchanged");
});

for (const first of ["batch", "native edit"]) {
  nodeTest(
    `overlapping spelling queues complete with ${first} first`,
    { timeout: 5000 },
    async (t) => {
      const { replaceTextInFiles } = await loadEditingTools();
      const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-atomic-queue-")));
      t.after(() => rm(cwd, { recursive: true, force: true }));
      const plain = join(cwd, "A B.txt");
      const wide = join(cwd, "A\u3000B.txt");
      await Promise.all([writeFile(plain, "plain"), writeFile(wide, "wide")]);

      // Hold the first sorted key until both calls register. A nested batch would
      // now wait on the native edit for its second key while that edit waits on it.
      const blocker: PromiseWithResolvers<void> = Promise.withResolvers();
      pending.set(plain, blocker.promise);
      const edit = () =>
        withFileMutationQueues([wide, plain], async () => {
          const before = await readFile(wide, "utf8");
          await writeFile(wide, `${before} native`);
          return before;
        });
      const earlier = first === "native edit" ? edit() : undefined;
      registered = Promise.withResolvers();
      const batch = replaceTextInFiles(
        {
          files: [
            { path: wide, edits: [{ oldText: "wide", newText: "batch" }] },
            { path: plain, edits: [{ oldText: "plain", newText: "changed" }] },
          ],
        },
        cwd,
      );
      await registered.promise;
      const native = earlier ?? edit();
      blocker.resolve();
      const [result, before] = await Promise.all([batch, native]);
      assert.equal(result.details.error, undefined, result.summary);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "applied"],
      );
      const expected = [
        [plain, wide],
        [wide, plain],
      ];
      assert.deepEqual(requests, first === "batch" ? expected : expected.reverse());
      assert.equal(before, first === "batch" ? "batch" : "wide");
      assert.equal(await readFile(plain, "utf8"), "changed");
      assert.equal(await readFile(wide, "utf8"), "batch native");
    },
  );
}
