import assert from "node:assert/strict";
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FileError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { replaceTextInEnv, writeFilesInEnv } from "../src/env/apply-edits.ts";
import { withEnvMutationQueue, withEnvRefreshedLocks } from "../src/env/queue.ts";
import { createDefaultEnvContext } from "../src/env/types.ts";
import { after, before, edit, enqueue, overrideEnv, receipt, setup } from "./env-engine-support.ts";

nodeTest(
  "independent calls sharing one reusable context serialize and nested scoped work reenters",
  async (t) => {
    const { env, cwd } = await setup(t);
    const path = join(cwd, "shared");
    await writeFile(path, before);
    const context = createDefaultEnvContext(t.signal);
    const entered: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const order: string[] = [];
    const first = withEnvMutationQueue(
      env,
      [path],
      async (scopedContext) => {
        order.push("first-enter");
        entered.resolve();
        await release.promise;
        await withEnvMutationQueue(
          env,
          [path],
          async () => {
            order.push("nested");
          },
          scopedContext,
        );
        order.push("first-exit");
      },
      context,
    );
    await entered.promise;
    const second = withEnvMutationQueue(
      env,
      [path],
      async () => {
        order.push("second-enter");
      },
      context,
    );
    await delay(25);
    assert.deepEqual(order, ["first-enter"]);
    release.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first-enter", "nested", "first-exit", "second-enter"]);
    assert.equal(await readFile(path, "utf8"), before);
  },
);

nodeTest(
  "concurrent edits using one callback scoped context serialize on locked and unrelated files",
  async (t) => {
    const { env, local, cwd } = await setup(t);
    const locked = join(cwd, "locked");
    const other = join(cwd, "other");
    await writeFile(locked, before);
    await writeFile(other, before);
    const write = local.writeFile.bind(local);
    const lockedWriteEntered: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseLockedWrite: PromiseWithResolvers<void> = Promise.withResolvers();
    let lockedWrites = 0;
    local.writeFile = async (path, content, context) => {
      if (path === locked) {
        lockedWrites += 1;
        if (lockedWrites === 1) {
          lockedWriteEntered.resolve();
          await releaseLockedWrite.promise;
        }
      }
      return write(path, content, context);
    };
    await withEnvMutationQueue(
      env,
      [locked],
      async (scopedContext) => {
        const first = replaceTextInEnv(
          env,
          { files: [{ path: "locked", edits: [{ oldText: "old", newText: "first" }] }] },
          { context: scopedContext },
        );
        await lockedWriteEntered.promise;
        const second = replaceTextInEnv(
          env,
          { files: [{ path: "locked", edits: [{ oldText: "first", newText: "second" }] }] },
          { context: scopedContext },
        );
        const otherEdit = replaceTextInEnv(
          env,
          { files: [{ path: "other", edits: [{ oldText: "old", newText: "other-new" }] }] },
          { context: scopedContext },
        );
        receipt(await otherEdit, ["applied"], [other]);
        await delay(25);
        assert.equal(lockedWrites, 1);
        releaseLockedWrite.resolve();
        receipt(await first, ["applied"], [locked]);
        receipt(await second, ["applied"], [locked]);
      },
      createDefaultEnvContext(t.signal),
    );
    assert.equal(lockedWrites, 2);
    assert.equal(await readFile(locked, "utf8"), "header\nsecond\nfooter\n");
    assert.equal(await readFile(other, "utf8"), "header\nother-new\nfooter\n");
  },
);

nodeTest("reusing an expired scoped context does not bypass file locks", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "expired");
  await writeFile(path, before);
  let expiredContext = createDefaultEnvContext(t.signal);
  await withEnvMutationQueue(
    env,
    [path],
    async (scopedContext) => {
      expiredContext = scopedContext;
    },
    createDefaultEnvContext(t.signal),
  );
  const write = local.writeFile.bind(local);
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let writes = 0;
  local.writeFile = async (target, content, context) => {
    if (target === path) {
      writes += 1;
      if (writes === 1) {
        entered.resolve();
        await release.promise;
      }
    }
    return write(target, content, context);
  };
  const first = replaceTextInEnv(
    env,
    { files: [{ path: "expired", edits: [{ oldText: "old", newText: "first" }] }] },
    { context: expiredContext },
  );
  await entered.promise;
  const second = replaceTextInEnv(
    env,
    { files: [{ path: "expired", edits: [{ oldText: "first", newText: "second" }] }] },
    { context: expiredContext },
  );
  await delay(25);
  assert.equal(writes, 1);
  release.resolve();
  receipt(await first, ["applied"], [path]);
  receipt(await second, ["applied"], [path]);
  assert.equal(writes, 2);
  assert.equal(await readFile(path, "utf8"), "header\nsecond\nfooter\n");
});

nodeTest(
  "parallel branches cannot deadlock by expanding opposite inherited claims",
  { timeout: 15000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const a = join(cwd, "a");
    const b = join(cwd, "b");
    await writeFile(a, before);
    await writeFile(b, before);
    const outcomes = await withEnvMutationQueue(env, [a, b], async (outer) => {
      const bothEntered: PromiseWithResolvers<void> = Promise.withResolvers();
      let entered = 0;
      const branch = (first: string, second: string) =>
        withEnvMutationQueue(
          env,
          [first],
          async (context) => {
            if (++entered === 2) {
              bothEntered.resolve();
            }
            await bothEntered.promise;
            return withEnvMutationQueue(env, [second], () => readFile(second, "utf8"), context);
          },
          outer,
        );
      return Promise.allSettled([branch(a, b), branch(b, a)]);
    });
    const failures = outcomes.filter((outcome) => outcome.status === "rejected");
    assert(failures.length > 0);
    for (const failure of failures) {
      assert.match(String(failure.reason), /contended file lock/);
    }
    assert.equal(await withEnvMutationQueue(env, [a, b], () => readFile(a, "utf8")), before);
  },
);

nodeTest(
  "a branch owning a fresh lock cannot wait for a contended inherited claim",
  { timeout: 15000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const x = join(cwd, "x");
    const y = join(cwd, "y");
    await writeFile(x, before);
    await writeFile(y, before);
    const aEntered: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseA: PromiseWithResolvers<void> = Promise.withResolvers();
    await withEnvMutationQueue(
      env,
      [x],
      async (outerScoped) => {
        const holder = withEnvMutationQueue(
          env,
          [x],
          async () => {
            aEntered.resolve();
            await releaseA.promise;
          },
          outerScoped,
        );
        await aEntered.promise;
        try {
          await assert.rejects(
            withEnvMutationQueue(
              env,
              [y],
              (yScoped) => withEnvMutationQueue(env, [x], () => writeFile(x, after), yScoped),
              outerScoped,
            ),
            /contended file lock/,
          );
        } finally {
          releaseA.resolve();
          await holder;
        }
      },
      createDefaultEnvContext(t.signal),
    );
    assert.equal(await readFile(x, "utf8"), before);
  },
);

nodeTest(
  "nested locks allow reentry and free paths but reject expansion behind a queued batch",
  { timeout: 15000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const x = join(cwd, "x");
    const y = join(cwd, "y");
    await writeFile(x, before);
    await writeFile(y, before);
    const pending = await withEnvMutationQueue(
      env,
      [x],
      async (scopedContext) => {
        await withEnvMutationQueue(env, [y], () => writeFile(y, after), scopedContext);
        const batch = await enqueue((signal) =>
          withEnvMutationQueue(
            env,
            [x, y],
            () => readFile(x, "utf8"),
            createDefaultEnvContext(signal),
          ),
        );
        await withEnvMutationQueue(env, [x], () => writeFile(x, after), scopedContext);
        await assert.rejects(
          withEnvMutationQueue(env, [y], () => writeFile(y, before), scopedContext),
          /contended file lock/,
        );
        return batch;
      },
      createDefaultEnvContext(t.signal),
    );
    assert.equal(await pending.result, after);
    assert.equal(await readFile(y, "utf8"), after);
  },
);

nodeTest(
  "different environment IDs never contend for create or replace on the same path",
  { timeout: 15000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const otherId = overrideEnv(env, { id: "remote:other" });
    for (const mode of ["create", "replace"] as const) {
      const path = join(cwd, `iso-${mode}`);
      if (mode === "replace") {
        await writeFile(path, before);
      }
      receipt(
        await withEnvMutationQueue(env, [path], () =>
          writeFilesInEnv(otherId, { files: [{ path, content: after, mode }] }),
        ),
        ["applied"],
        [path],
      );
      assert.equal(await readFile(path, "utf8"), after);
    }
  },
);

nodeTest(
  "canonical aliases in separate local environments serialize queue, rewrite, and targeted edit",
  { timeout: 15000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const otherLocal = new NodeExecutionEnv({ cwd });
    await mkdir(join(cwd, "real"));
    await symlink("real", join(cwd, "alias"), "dir");
    const realFile = join(cwd, "real", "file");
    const aliasFile = join(cwd, "alias", "file");
    await writeFile(realFile, "initial\n");
    const pendingAlias = await withEnvMutationQueue(env, [aliasFile], async () => {
      const write = await enqueue((signal) =>
        writeFilesInEnv(
          otherLocal,
          { files: [{ path: realFile, mode: "replace", content: before }] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      const replace = await enqueue((signal) =>
        replaceTextInEnv(
          env,
          { files: [edit(aliasFile)] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      assert.equal(await readFile(realFile, "utf8"), "initial\n");
      return { write, replace };
    });
    receipt(await pendingAlias.write.result, ["applied"], [realFile]);
    receipt(await pendingAlias.replace.result, ["applied"], [realFile]);
    assert.equal(await readFile(realFile, "utf8"), after);
  },
);

nodeTest(
  "distinct missing paths within one environment share the create lock",
  { timeout: 15000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const createdPath = join(cwd, "new");
    const pendingCreate = await withEnvMutationQueue(env, ["another"], async () => {
      const waiter = await enqueue((signal) =>
        writeFilesInEnv(
          env,
          { files: [{ path: createdPath, mode: "create", content: before }] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      await assert.rejects(lstat(createdPath), { code: "ENOENT" });
      return waiter;
    });
    receipt(await pendingCreate.result, ["applied"], [createdPath]);
    assert.equal(await readFile(createdPath, "utf8"), before);
  },
);

nodeTest(
  "aborting a queued waiter rejects before release without letting a follower bypass the writer",
  { timeout: 15000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const path = join(cwd, "file");
    await writeFile(path, before);
    const order: string[] = [];
    const follower = await withEnvMutationQueue(env, [path], async () => {
      const queued = () =>
        enqueue((signal) =>
          withEnvMutationQueue(
            env,
            [path],
            async () => {
              order.push("entered");
              return readFile(path, "utf8");
            },
            createDefaultEnvContext(signal),
          ),
        );
      const waiter = await queued();
      waiter.controller.abort(new Error("cancel queued edit"));
      await assert.rejects(waiter.result, /cancel queued edit/);
      const next = await queued();
      assert.equal(order.length, 0);
      await writeFile(path, after);
      order.push("published");
      return next;
    });
    assert.equal(await follower.result, after);
    assert.deepEqual(order, ["published", "entered"]);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

nodeTest(
  "withEnvMutationQueue drains active child claims before release, queues leaked scopes, and supports dangling symlinks",
  { timeout: 15000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const target = join(cwd, "claim.txt");
    await writeFile(target, before);
    const events: string[] = [];
    const childEntered: PromiseWithResolvers<void> = Promise.withResolvers();
    const childHold: PromiseWithResolvers<void> = Promise.withResolvers();
    let childPromise: Promise<void> | undefined;
    let externalPromise: Promise<void> | undefined;
    let leakedScope: Parameters<Parameters<typeof withEnvMutationQueue>[2]>[0] | undefined;
    const parentPromise = withEnvMutationQueue(env, [target], async (scopedContext) => {
      leakedScope = scopedContext;
      childPromise = withEnvMutationQueue(
        env,
        [target],
        async () => {
          events.push("child-start");
          childEntered.resolve();
          await childHold.promise;
          events.push("child-end");
        },
        scopedContext,
      );
      await childEntered.promise;
      externalPromise = withEnvMutationQueue(env, [target], async () => {
        events.push("external-start");
      });
      events.push("parent-exit");
    });
    await childEntered.promise;
    await delay(0);
    assert.notEqual(leakedScope, undefined);
    const lateScopedPromise = withEnvMutationQueue(
      env,
      [target],
      async () => {
        events.push("late-scoped-start");
      },
      leakedScope,
    );
    await delay(0);
    assert.deepEqual(events, ["child-start", "parent-exit"]);
    childHold.resolve();
    await Promise.all([parentPromise, childPromise, externalPromise, lateScopedPromise]);
    assert.deepEqual(events.slice(0, 3), ["child-start", "parent-exit", "child-end"]);
    assert.deepEqual(
      events.slice(3).toSorted((a, b) => a.localeCompare(b)),
      ["external-start", "late-scoped-start"],
    );

    const dangling = join(cwd, "dangling-link");
    await symlink("does-not-exist", dangling);
    assert.equal(
      await withEnvMutationQueue(env, [dangling], async () => "queued-dangling"),
      "queued-dangling",
    );
  },
);

nodeTest(
  "forwards scopedContext into resolveBatch and executeUnderLock without deadlocking",
  { timeout: 15000 },
  async (t) => {
    const { cwd, local } = await setup(t);
    const target = join(cwd, "reenter.txt");
    await writeFile(target, before);
    let resolveReentered = false;
    let writeReentered = false;
    const reenterEnv = overrideEnv(local, {
      fileInfo: async (path, ctx) => {
        if (path === target && !resolveReentered) {
          resolveReentered = true;
          await withEnvMutationQueue(reenterEnv, [target], async () => undefined, ctx);
        }
        return local.fileInfo(path, ctx);
      },
      writeFile: async (path, content, ctx) => {
        if (path === target && !writeReentered) {
          writeReentered = true;
          await withEnvMutationQueue(reenterEnv, [target], async () => undefined, ctx);
        }
        return local.writeFile(path, content, ctx);
      },
    });
    receipt(
      await replaceTextInEnv(reenterEnv, { files: [edit("reenter.txt")] }),
      ["applied"],
      [target],
    );
    assert.equal(resolveReentered, true);
    assert.equal(writeReentered, true);
    assert.equal(await readFile(target, "utf8"), after);
  },
);

nodeTest(
  "withEnvRefreshedLocks refreshes on uncontended retry after contention retargets keys",
  { timeout: 15000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const target = join(cwd, "retry.txt");
    await writeFile(target, before);
    let resolveCount = 0;
    const holderEntered: PromiseWithResolvers<void> = Promise.withResolvers();
    const firstGate: PromiseWithResolvers<void> = Promise.withResolvers();
    const holder = withEnvMutationQueue(env, [target], async () => {
      holderEntered.resolve();
      await firstGate.promise;
    });
    await holderEntered.promise;
    const contender = withEnvRefreshedLocks(
      env,
      async () => {
        resolveCount += 1;
        return {
          state: resolveCount,
          pathKeys: resolveCount === 1 ? [target] : [`${target}:retargeted`],
          needsCreateLock: false,
        };
      },
      async (state) => state,
      createDefaultEnvContext(),
    );
    await delay(10);
    firstGate.resolve();
    await holder;
    assert.equal(await contender, 3);
    assert.equal(resolveCount, 3);
  },
);

nodeTest("resolvePathKeys propagates aborted errors from fallback inspectEntryInfo", async (t) => {
  const { cwd, local } = await setup(t);
  const target = join(cwd, "dangling.txt");
  let inspectCalls = 0;
  const abortInspectEnv = overrideEnv(local, {
    id: "mock:abort-inspect",
    fileInfo: async (path) => {
      if (++inspectCalls === 1) {
        return {
          ok: true,
          value: { name: "dangling.txt", path, kind: "symlink", size: 0, mtimeMs: 0 },
        };
      }
      return { ok: false, error: new FileError("aborted", "fallback inspect canceled") };
    },
    canonicalPath: async () => ({ ok: false, error: new FileError("not_found", "dangling") }),
  });
  await assert.rejects(
    withEnvMutationQueue(abortInspectEnv, [target], async () => "never"),
    /fallback inspect canceled/,
  );
  assert.equal(inspectCalls, 2);
});
