import assert from "node:assert/strict";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { applyPatchToFiles, replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import { inCanonicalTemporaryDirectory } from "./editing-support.ts";
import { assertStatuses, useQueueAdapter } from "./queue-support.ts";

// Model Pi's request-order reservation: enqueue on every key before waiting on any.
function createAtomicHost(t: TestContext) {
  const pending = new Map<string, Promise<unknown>>();
  const requests: (readonly string[])[] = [];
  let registered: PromiseWithResolvers<void> = Promise.withResolvers();

  function withFileMutationQueues<T>(paths: readonly string[], fn: () => Promise<T>): Promise<T> {
    const run = Promise.all(paths.map((path) => pending.get(path) ?? Promise.resolve())).then(fn);
    for (const path of paths) {
      pending.set(path, run);
    }
    requests.push(paths);
    registered.resolve();
    return run;
  }

  function withFileMutationQueue<T>(path: string, fn: () => Promise<T>): Promise<T> {
    return withFileMutationQueues([path], fn);
  }

  useQueueAdapter(t, { withFileMutationQueue, withFileMutationQueues });
  return {
    pending,
    requests,
    withFileMutationQueues,
    nextRegistration(): Promise<void> {
      registered = Promise.withResolvers();
      return registered.promise;
    },
  };
}

nodeTest("an atomic host reserves both spellings of a prospective create", async (t) => {
  const host = createAtomicHost(t);
  await inCanonicalTemporaryDirectory(async (cwd) => {
    await symlink(".", join(cwd, "alias"), "dir");
    const target = join(cwd, "file");
    const result = await writeFiles(
      { files: [{ path: "alias/file", content: "ours", mode: "create" }] },
      cwd,
    );
    assert.equal(result.details.error, undefined, result.summary);
    assert.deepEqual(host.requests, [[join(cwd, "alias/file"), target]]);
    assert.equal(await readFile(target, "utf8"), "ours");
  });
});

nodeTest("two link entries sharing a target reserve one physical queue", async (t) => {
  const host = createAtomicHost(t);
  await inCanonicalTemporaryDirectory(async (cwd) => {
    const target = join(cwd, "target");
    await writeFile(target, "unchanged");
    await symlink("target", join(cwd, "first"));
    await symlink("target", join(cwd, "second"));
    const result = await applyPatchToFiles(
      "*** Begin Patch\n*** Delete File: first\n*** Delete File: second\n*** End Patch",
      cwd,
    );
    assert.equal(result.details.error, undefined, result.summary);
    assertStatuses(result.details.files, ["applied", "applied"], result.summary);
    assert.deepEqual(host.requests, [[target]]);
    assert.equal(await readFile(target, "utf8"), "unchanged");
  });
});

for (const first of ["batch", "native edit"] as const) {
  nodeTest(
    `overlapping spelling queues complete with ${first} first`,
    { timeout: 15_000 },
    async (t) => {
      const host = createAtomicHost(t);
      await inCanonicalTemporaryDirectory(async (cwd) => {
        const plain = join(cwd, "A B.txt");
        const wide = join(cwd, "A\u3000B.txt");
        await Promise.all([writeFile(plain, "plain"), writeFile(wide, "wide")]);

        // Hold the first sorted key until both calls register. A nested batch would
        // wait on the native edit for its second key while that edit waits on it.
        const blocker: PromiseWithResolvers<void> = Promise.withResolvers();
        host.pending.set(plain, blocker.promise);
        const runNative = () =>
          host.withFileMutationQueues([wide, plain], async () => {
            const before = await readFile(wide, "utf8");
            await writeFile(wide, `${before} native`);
            return before;
          });
        const earlier = first === "native edit" ? runNative() : undefined;
        const onRegistered = host.nextRegistration();
        const batch = replaceTextInFiles(
          {
            files: [
              { path: wide, edits: [{ oldText: "wide", newText: "batch" }] },
              { path: plain, edits: [{ oldText: "plain", newText: "changed" }] },
            ],
          },
          cwd,
        );
        await onRegistered;
        const native = earlier ?? runNative();
        blocker.resolve();
        const [result, before] = await Promise.all([batch, native]);
        assert.equal(result.details.error, undefined, result.summary);
        assertStatuses(result.details.files, ["applied", "applied"], result.summary);
        const expected =
          first === "batch"
            ? [
                [plain, wide],
                [wide, plain],
              ]
            : [
                [wide, plain],
                [plain, wide],
              ];
        assert.deepEqual(host.requests, expected);
        assert.equal(before, first === "batch" ? "batch" : "wide");
        assert.equal(await readFile(plain, "utf8"), "changed");
        assert.equal(await readFile(wide, "utf8"), "batch native");
      });
    },
  );
}
