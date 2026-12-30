import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FileError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { EditingExecution } from "../src/editing/contracts.ts";
import { applyPatchInEnv, replaceTextInEnv, writeFilesInEnv } from "../src/env/apply-edits.ts";
import { runEnvToolExecution } from "../src/env/tool-runner.ts";
import {
  createDefaultEnvContext,
  type EnvExecutionEnv,
  type HostFileMutationQueues,
} from "../src/env/types.ts";
import { envBaseName } from "../src/env/paths.ts";
import { withEnvMutationQueue, withEnvRefreshedLocks } from "../src/env/queue.ts";
import { after, before, edit, overrideEnv, patch, receipt, setup } from "./env-engine-support.ts";

// Observe the queue's abort subscription instead of relying on a particular resolution syscall.
async function enqueue<T>(run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const resolved: PromiseWithResolvers<void> = Promise.withResolvers();
  const { signal } = controller;
  const add = signal.addEventListener.bind(signal);
  signal.addEventListener = (...args) => {
    add(...args);
    if (args[0] === "abort") {
      resolved.resolve();
    }
  };
  const result = run(signal);
  await resolved.promise;
  assert.equal(
    getEventListeners(controller.signal, "abort").length,
    1,
    "waiter has not reached a held queue slot",
  );
  return { result, controller };
}

// An independent queue namespace and a fresh context model a non-reentrant host.
function simulatedHost(env: EnvExecutionEnv) {
  const host = new Proxy(env, {
    get(target, key): unknown {
      return key === "id" ? `host:${target.id}` : Reflect.get(target, key);
    },
  });
  const reservations: string[][] = [];
  const requested: PromiseWithResolvers<void> = Promise.withResolvers();
  const hostFileMutationQueues: HostFileMutationQueues = (target, paths, fn, context) => {
    assert.equal(target, env);
    reservations.push([...paths]);
    requested.resolve();
    return withEnvMutationQueue(host, paths, fn, createDefaultEnvContext(context.abortSignal));
  };
  async function waitForHost<T>(result: Promise<T>) {
    await Promise.race([requested.promise, result]);
    assert(reservations.length > 0, "operation finished without reserving the host queue");
    // Give the independent queue time to resolve its own aliases behind the held writer.
    await delay(25);
    return { result };
  }
  return { host, hostFileMutationQueues, reservations, waitForHost };
}

nodeTest(
  "the host reserves raw move paths and previews before reading through directory aliases",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, calls } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    await mkdir(join(cwd, "real"));
    await symlink("real", join(cwd, "Alias"), "dir");
    const src = join(cwd, "real", "Source");
    const dst = join(cwd, "real", "Dest");
    const source = join(cwd, "Alias", "Source");
    const destination = join(cwd, "Alias", "Dest");
    await writeFile(src, "initial\n");
    const pending = await withEnvMutationQueue(host, [src], async () => {
      const waiter = await waitForHost(
        runEnvToolExecution(
          "replace_text",
          { files: [edit("Alias/Source")], preview: true },
          { env, hostFileMutationQueues },
        ),
      );
      assert(!calls.some(({ method }) => method === "openBinaryReader"));
      await writeFile(src, before);
      return waiter;
    });
    const preview = await pending.result;
    assert.equal(preview.details.error, undefined);
    assert.equal(preview.details.preview, true);
    assert.equal(await readFile(src, "utf8"), before);
    const moved = await applyPatchInEnv(
      env,
      patch("*** Update File: Alias/Source\n*** Move to: Alias/Dest\n@@\n-old\n+new"),
      false,
      { hostFileMutationQueues },
    );
    receipt(moved, ["applied"], [src, dst]);
    assert.deepEqual(reservations, [[source], [source, destination]]);
    await assert.rejects(lstat(src), { code: "ENOENT" });
    assert.equal(await readFile(dst, "utf8"), after);
  },
);

nodeTest(
  "retargeting a directory while the host queue waits reacquires both locks",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const alias = join(cwd, "alias");
    const a = join(cwd, "a", "src");
    const b = join(cwd, "b", "src");
    for (const path of [a, b]) {
      await mkdir(dirname(path));
      await writeFile(path, before);
    }
    await symlink("a", alias, "dir");
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const path = join(alias, "src");
    const pending = await withEnvMutationQueue(host, [a], async () => {
      const waiter = await waitForHost(
        replaceTextInEnv(env, { files: [edit(path)] }, { hostFileMutationQueues }),
      );
      await rm(alias);
      await symlink("b", alias, "dir");
      assert.deepEqual(publications(), []);
      return waiter;
    });
    receipt(await pending.result, ["applied"], [b]);
    assert.deepEqual(reservations, [[path], [path]]);
    assert.equal(await readFile(a, "utf8"), before);
    assert.equal(await readFile(b, "utf8"), after);
  },
);

nodeTest(
  "symlink deletes reserve every host path while holding the local loop entry lock",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const loop = join(cwd, "loop");
    const dangling = join(cwd, "dangling");
    const normal = join(cwd, "normal");
    const target = join(cwd, "target");
    await writeFile(target, before);
    await symlink("loop", loop);
    await symlink("absent", dangling);
    await symlink("target", normal);
    const reservations: string[][] = [];
    let competingPreview: Promise<EditingExecution> | undefined;
    const hostFileMutationQueues: HostFileMutationQueues = async (host, paths, fn, context) => {
      reservations.push([...paths]);
      const keys: string[] = [];
      for (const path of paths) {
        const resolved = await host.canonicalPath(path, context);
        if (resolved.ok) {
          keys.push(resolved.value);
        } else {
          // The host keys dangling and looping links by canonical parent plus entry name.
          assert(resolved.error.code === "not_found" || /ELOOP/u.test(resolved.error.message));
          const parent = await host.canonicalPath(dirname(path), context);
          assert(parent.ok);
          keys.push(join(parent.value, envBaseName(path)));
        }
      }
      assert.deepEqual(keys, [loop, dangling, target]);
      return fn();
    };
    const input = patch(
      "*** Delete File: loop\n*** Delete File: dangling\n*** Delete File: normal",
    );
    const preview = await applyPatchInEnv(env, input, true, { hostFileMutationQueues });
    receipt(preview, ["unattempted", "unattempted", "unattempted"], []);
    assert.deepEqual(publications(), []);
    assert.equal(await readlink(loop), "loop");
    const applied = await applyPatchInEnv(env, input, false, {
      hostFileMutationQueues: async (...args) => {
        // A local-only preview of just the loop must wait for the delete to finish.
        const waiter = await enqueue((signal) =>
          applyPatchInEnv(env, patch("*** Delete File: loop"), true, {
            context: createDefaultEnvContext(signal),
          }),
        );
        competingPreview = waiter.result;
        return hostFileMutationQueues(...args);
      },
    });
    receipt(applied, ["applied", "applied", "applied"], [loop, dangling, normal]);
    assert(competingPreview);
    receipt(await competingPreview, ["failed"], [], /does not exist/);
    assert.deepEqual(reservations, [
      [loop, dangling, normal],
      [loop, dangling, normal],
    ]);
    assert.deepEqual(await readdir(cwd), ["target"]);
    assert.equal(await readFile(target, "utf8"), before);
  },
);

nodeTest(
  "opposite-order batches wait locally before reserving the host queue and plan on fresh bytes",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const a = join(cwd, "A");
    const b = join(cwd, "B");
    const pending = await withEnvMutationQueue(host, [a, b], async () => {
      const write = await waitForHost(
        writeFilesInEnv(
          env,
          { files: [b, a].map((path) => ({ path, content: before, mode: "replace" })) },
          { hostFileMutationQueues },
        ),
      );
      const replace = await enqueue((signal) =>
        replaceTextInEnv(
          env,
          { files: [edit(a), edit(b)] },
          { context: createDefaultEnvContext(signal), hostFileMutationQueues },
        ),
      );
      assert.deepEqual(reservations, [[b, a]]);
      assert.deepEqual(publications(), []);
      await writeFile(a, "initial\n");
      await writeFile(b, "initial\n");
      return { write, replace };
    });
    receipt(await pending.write.result, ["applied", "applied"], [b, a]);
    receipt(await pending.replace.result, ["applied", "applied"], [a, b]);
    assert.deepEqual(reservations, [
      [b, a],
      [a, b],
    ]);
    assert.equal(await readFile(a, "utf8"), after);
    assert.equal(await readFile(b, "utf8"), after);
  },
);

nodeTest(
  "the host can coalesce a symlink delete and target edit into one reservation",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const link = join(cwd, "Link");
    const target = join(cwd, "Target");
    await writeFile(target, "initial\n");
    await symlink("Target", link);
    const pending = await withEnvMutationQueue(host, [target], async () => {
      const waiter = await waitForHost(
        applyPatchInEnv(
          env,
          patch("*** Delete File: Link\n*** Update File: Target\n@@\n-old\n+new"),
          false,
          { hostFileMutationQueues },
        ),
      );
      assert.equal(await readlink(link), "Target");
      await writeFile(target, before);
      return waiter;
    });
    receipt(await pending.result, ["applied", "applied"], [link, target]);
    assert.deepEqual(reservations, [[link, target]]);
    await assert.rejects(lstat(link), { code: "ENOENT" });
    assert.equal(await readFile(target, "utf8"), after);
  },
);

nodeTest(
  "aborting a host wait frees the local queue for a reentrant built-in write wrapper",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const path = join(cwd, "File");
    await writeFile(path, before);
    await withEnvMutationQueue(host, [path], async () => {
      const controller = new AbortController();
      const waiter = await waitForHost(
        replaceTextInEnv(
          env,
          { files: [edit(path)] },
          { context: createDefaultEnvContext(controller.signal), hostFileMutationQueues },
        ),
      );
      controller.abort(new Error("cancel host wait"));
      receipt(await waiter.result, ["unattempted"], [], /cancel host wait/);
      assert.deepEqual(publications(), []);
      assert.equal(await withEnvMutationQueue(env, [path], () => readFile(path, "utf8")), before);
    });
    const context = createDefaultEnvContext(t.signal);
    const write = () => hostFileMutationQueues(env, [path], () => writeFile(path, after), context);
    await withEnvMutationQueue(
      env,
      [path],
      (scopedContext) => withEnvMutationQueue(env, [path], write, scopedContext),
      context,
    );
    assert.deepEqual(reservations, [[path], [path]]);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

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
  { timeout: 5000 },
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
            entered++;
            if (entered === 2) {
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
  { timeout: 5000 },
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
        const a = withEnvMutationQueue(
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
          await a;
        }
      },
      createDefaultEnvContext(t.signal),
    );
    assert.equal(await readFile(x, "utf8"), before);
  },
);

for (const mode of ["create", "replace"] as const) {
  nodeTest(
    `different environment IDs never contend for the same ${mode} path`,
    { timeout: 5000 },
    async (t) => {
      const { env, cwd } = await setup(t);
      const path = join(cwd, "a");
      if (mode === "replace") {
        await writeFile(path, before);
      }
      const other = new Proxy(env, {
        get(target, key): unknown {
          return key === "id" ? "remote:other" : Reflect.get(target, key);
        },
      });
      const result = await withEnvMutationQueue(env, [path], () =>
        writeFilesInEnv(other, { files: [{ path, content: after, mode }] }),
      );
      receipt(result, ["applied"], [path]);
      assert.equal(await readFile(path, "utf8"), after);
    },
  );
}

nodeTest(
  "nested locks allow reentry and free paths but reject expansion behind a queued batch",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const x = join(cwd, "x");
    const y = join(cwd, "y");
    await writeFile(x, before);
    await writeFile(y, before);
    const context = createDefaultEnvContext(t.signal);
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
      context,
    );
    assert.equal(await pending.result, after);
    assert.equal(await readFile(y, "utf8"), after);
  },
);

nodeTest(
  "canonical aliases in separate local environments serialize queue, rewrite, and targeted edit",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const other = new NodeExecutionEnv({ cwd });
    await mkdir(join(cwd, "real"));
    await symlink("real", join(cwd, "alias"), "dir");
    const path = join(cwd, "real", "file");
    const alias = join(cwd, "alias", "file");
    await writeFile(path, "initial\n");
    const pending = await withEnvMutationQueue(env, [alias], async () => {
      const write = await enqueue((signal) =>
        writeFilesInEnv(
          other,
          { files: [{ path, mode: "replace", content: before }] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      const replace = await enqueue((signal) =>
        replaceTextInEnv(
          env,
          { files: [edit(alias)] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      assert.equal(await readFile(path, "utf8"), "initial\n");
      return { write, replace };
    });
    receipt(await pending.write.result, ["applied"], [path]);
    receipt(await pending.replace.result, ["applied"], [path]);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

nodeTest(
  "distinct missing paths within one environment share the create lock",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const path = join(cwd, "new");
    const pending = await withEnvMutationQueue(env, ["another"], async () => {
      const waiter = await enqueue((signal) =>
        writeFilesInEnv(
          env,
          { files: [{ path, mode: "create", content: before }] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      await assert.rejects(lstat(path), { code: "ENOENT" });
      return waiter;
    });
    receipt(await pending.result, ["applied"], [path]);
    assert.equal(await readFile(path, "utf8"), before);
  },
);

nodeTest(
  "aborting a queued waiter rejects before release but never lets a follower bypass the writer",
  { timeout: 5000 },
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
  "withEnvMutationQueue drains active child claims before releasing lock and supports dangling symlinks",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const target = join(cwd, "claim.txt");
    await writeFile(target, before);
    const events: string[] = [];
    let markChildEntered = () => {};
    const childEntered = new Promise<void>((done) => {
      markChildEntered = done;
    });
    let releaseChild = () => {};
    const childHold = new Promise<void>((done) => {
      releaseChild = done;
    });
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
          markChildEntered();
          await childHold;
          events.push("child-end");
        },
        scopedContext,
      );
      await childEntered;
      externalPromise = withEnvMutationQueue(env, [target], async () => {
        events.push("external-start");
      });
      events.push("parent-exit");
    });
    await childEntered;
    await delay(0);
    // Parent is now draining child claims with frame revoked; a late caller using the leaked
    // scoped context must queue behind scope.pending rather than attaching a new claim.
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
    releaseChild();
    await Promise.all([parentPromise, childPromise, externalPromise, lateScopedPromise]);
    assert.deepEqual(events.slice(0, 3), ["child-start", "parent-exit", "child-end"]);
    assert.deepEqual(events.slice(3).sort(), ["external-start", "late-scoped-start"]);

    const dangling = join(cwd, "dangling-link");
    await symlink("does-not-exist", dangling);
    const result = await withEnvMutationQueue(env, [dangling], async () => "queued-dangling");
    assert.equal(result, "queued-dangling");
  },
);

nodeTest(
  "forwards scopedContext into resolveBatch and executeUnderLock and prevents reentrant hostFileMutationQueues deadlock",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const target = join(cwd, "reenter.txt");
    await writeFile(target, before);
    let resolveReentered = false;
    let writeReentered = false;
    const origInfo = local.fileInfo.bind(local);
    const origWrite = local.writeFile.bind(local);
    local.fileInfo = async (path, ctx) => {
      if (path === target && !resolveReentered) {
        resolveReentered = true;
        await withEnvMutationQueue(env, [target], async () => undefined, ctx);
      }
      return origInfo(path, ctx);
    };
    local.writeFile = async (path, content, ctx) => {
      if (path === target && !writeReentered) {
        writeReentered = true;
        await withEnvMutationQueue(env, [target], async () => undefined, ctx);
      }
      return origWrite(path, content, ctx);
    };
    const edited = await replaceTextInEnv(env, { files: [edit("reenter.txt")] });
    receipt(edited, ["applied"], [target]);
    assert.equal(resolveReentered, true);
    assert.equal(writeReentered, true);
    assert.equal(await readFile(target, "utf8"), after);

    // Reentrant hostFileMutationQueues skips ancestor-held normalized host keys without deadlocking
    local.fileInfo = origInfo;
    local.writeFile = origWrite;
    const other = join(cwd, "other.txt");
    await writeFile(target, before);
    await writeFile(other, before);
    const { hostFileMutationQueues, reservations } = simulatedHost(env);
    let innerExecuted = false;
    local.writeFile = async (path, content, ctx) => {
      if (path === target && !innerExecuted) {
        innerExecuted = true;
        const inner = await replaceTextInEnv(
          env,
          { files: [edit("other.txt")] },
          { context: ctx, hostFileMutationQueues },
        );
        assert.equal(inner.details.error, undefined);
        const sameTarget = await writeFilesInEnv(
          env,
          { files: [{ path: "reenter.txt", content: before, mode: "replace" }], preview: true },
          { context: ctx, hostFileMutationQueues },
        );
        assert.equal(sameTarget.details.error, undefined);
      }
      return origWrite(path, content, ctx);
    };
    const outer = await replaceTextInEnv(
      env,
      { files: [edit("reenter.txt")] },
      { hostFileMutationQueues },
    );
    receipt(outer, ["applied"], [target]);
    assert.equal(innerExecuted, true);
    assert.deepEqual(reservations, [[target], [other]]);
    assert.equal(await readFile(other, "utf8"), after);
  },
);

nodeTest(
  "queue refreshes on uncontended retry without host, propagates aborted from resolvePathKeys inspectEntryInfo, and normalizes/deduplicates hostPaths",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const target = join(cwd, "retry.txt");
    await writeFile(target, before);
    let resolveCount = 0;
    const retried = await withEnvRefreshedLocks(
      env,
      async () => {
        resolveCount += 1;
        return {
          state: resolveCount,
          pathKeys: resolveCount === 1 ? [target] : [`${target}:v2`],
          needsCreateLock: false,
        };
      },
      async (state) => state,
      createDefaultEnvContext(),
    );
    // Simulate contention on attempt 0 to trigger attempt 1 uncontended refresh without host
    resolveCount = 0;
    let markHolderEntered = () => {};
    const holderEntered = new Promise<void>((done) => {
      markHolderEntered = done;
    });
    let releaseFirst = () => {};
    const firstGate = new Promise<void>((done) => {
      releaseFirst = done;
    });
    const holder = withEnvMutationQueue(env, [target], async () => {
      markHolderEntered();
      await firstGate;
    });
    await holderEntered;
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
    releaseFirst();
    await holder;
    const finalState = await contender;
    assert.equal(retried, 1);
    assert.equal(finalState, 3);
    assert.equal(resolveCount, 3);

    // resolvePathKeys propagates FileError("aborted") from fallback inspectEntryInfo
    // Call 1 returns a dangling symlink so resolveCanonicalEnvPath throws dangling-symlink error;
    // call 2 (inside resolvePathKeys catch fallback inspectEntryInfo) returns FileError("aborted").
    let inspectCalls = 0;
    const abortInspectEnv = overrideEnv(local, {
      id: "mock:abort-inspect",
      fileInfo: async (path) => {
        inspectCalls += 1;
        if (inspectCalls === 1) {
          return {
            ok: true,
            value: { name: "a.txt", path, kind: "symlink", size: 0, mtimeMs: 0 },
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

    // hostPaths deduplication preserving first-seen order and normalized locksCover comparison
    const seenHostPaths: string[][] = [];
    const hostQueue: HostFileMutationQueues = async (_e, paths, fn) => {
      seenHostPaths.push([...paths]);
      return fn();
    };
    let hostAttempt = 0;
    await withEnvRefreshedLocks(
      overrideEnv(local, { os: "win32", cwd: "C:\\Work" }),
      async () => {
        hostAttempt += 1;
        return {
          state: hostAttempt,
          pathKeys: ["c:\\work\\b.txt", "c:\\work\\a.txt"],
          hostPaths:
            hostAttempt === 1
              ? ["C:\\Work\\b.txt", "c:/work/b.txt", "C:\\Work\\a.txt"]
              : ["c:/work/b.txt", "C:/Work/a.txt"],
          needsCreateLock: false,
        };
      },
      async (state) => state,
      createDefaultEnvContext(),
      hostQueue,
    );
    assert.deepEqual(seenHostPaths, [["C:\\Work\\b.txt", "C:\\Work\\a.txt"]]);
  },
);

nodeTest(
  "hostFileMutationQueues stays held until inherited LockFrame child claims drain",
  async (t) => {
    const { cwd, local } = await setup(t);
    const target = join(cwd, "shared.txt");
    await writeFile(target, before);

    // Strict exclusive host queue tracking active occupancy
    let hostTail = Promise.resolve();
    const events: string[] = [];
    const hostQueue: HostFileMutationQueues = async (_env, _paths, fn) => {
      const prev = hostTail;
      let release = () => {};
      hostTail = new Promise<void>((done) => {
        release = done;
      });
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    };

    let releaseChild = () => {};
    const childGate = new Promise<void>((done) => {
      releaseChild = done;
    });
    let childStarted = () => {};
    const childRunning = new Promise<void>((done) => {
      childStarted = done;
    });

    let childDone: Promise<void> | undefined;
    const parentDone = withEnvRefreshedLocks(
      local,
      async () => ({
        state: undefined,
        pathKeys: [target],
        hostPaths: [target],
        needsCreateLock: false,
      }),
      async (_state, scopedContext) => {
        events.push("parent-enter");
        // Launch unawaited inherited child claim on scopedContext before parent returns
        childDone = withEnvMutationQueue(
          local,
          [target],
          async () => {
            events.push("child-enter");
            childStarted();
            await childGate;
            events.push("child-exit");
          },
          scopedContext,
        );
        await childRunning;
        events.push("parent-return");
      },
      createDefaultEnvContext(),
      hostQueue,
    );

    // Wait briefly so parent callback has returned and is draining the inherited child
    await delay(15);
    let hostWriterStarted = false;
    const hostWriter = hostQueue(
      local,
      [target],
      async () => {
        hostWriterStarted = true;
        events.push("unwrapped-host-writer");
      },
      createDefaultEnvContext(),
    );
    await delay(15);
    assert.equal(hostWriterStarted, false);
    releaseChild();
    await Promise.all([parentDone, childDone, hostWriter]);
    assert.deepEqual(events, [
      "parent-enter",
      "child-enter",
      "parent-return",
      "child-exit",
      "unwrapped-host-writer",
    ]);
  },
);

nodeTest(
  "two queued withEnvRefreshedLocks siblings keep parent host coverage during parent drain without deadlocking",
  async (t) => {
    const { cwd, local } = await setup(t);
    const target = join(cwd, "queued-siblings.txt");
    await writeFile(target, before);

    // Strict exclusive host queue — re-entering while parent holds it would deadlock forever.
    let hostTail = Promise.resolve();
    let hostCalls = 0;
    const events: string[] = [];
    const hostQueue: HostFileMutationQueues = async (_env, _paths, fn) => {
      hostCalls += 1;
      const prev = hostTail;
      let release = () => {};
      hostTail = new Promise<void>((done) => {
        release = done;
      });
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    };

    let releaseChild1 = () => {};
    const child1Gate = new Promise<void>((done) => {
      releaseChild1 = done;
    });
    let child1Started = () => {};
    const child1Running = new Promise<void>((done) => {
      child1Started = done;
    });
    let child2Queued = () => {};
    const child2Registered = new Promise<void>((done) => {
      child2Queued = done;
    });

    const lockPlan = async () => ({
      state: undefined,
      pathKeys: [target],
      hostPaths: [target],
      needsCreateLock: false,
    });

    let child1Done: Promise<void> | undefined;
    let child2Done: Promise<void> | undefined;
    const parentDone = withEnvRefreshedLocks(
      local,
      lockPlan,
      async (_state, scopedContext) => {
        events.push("parent-enter");
        child1Done = withEnvRefreshedLocks(
          local,
          lockPlan,
          async () => {
            events.push("child1-enter");
            child1Started();
            await child1Gate;
            events.push("child1-exit");
          },
          scopedContext,
          hostQueue,
        );
        await child1Running;
        child2Done = withEnvRefreshedLocks(
          local,
          async () => {
            const plan = await lockPlan();
            // Yield a microtask after resolve returns so child2 registers on parent.claims before parent exits.
            queueMicrotask(child2Queued);
            return plan;
          },
          async () => {
            events.push("child2-enter");
            events.push("child2-exit");
          },
          scopedContext,
          hostQueue,
        );
        await child2Registered;
        await delay(5);
        events.push("parent-return");
      },
      createDefaultEnvContext(),
      hostQueue,
    );

    // Wait until parent has returned and entered drainFrameClaims (parent.active === false)
    await delay(15);
    let hostWriterStarted = false;
    const hostWriter = hostQueue(
      local,
      [target],
      async () => {
        hostWriterStarted = true;
        events.push("unwrapped-host-writer");
      },
      createDefaultEnvContext(),
    );
    await delay(15);
    assert.equal(hostWriterStarted, false);

    // Release child1: child2 must wake up during parent drain, keep parent host coverage, and finish cleanly.
    releaseChild1();
    await Promise.all([parentDone, child1Done, child2Done, hostWriter]);
    assert.equal(hostCalls, 2);
    assert.deepEqual(events, [
      "parent-enter",
      "child1-enter",
      "parent-return",
      "child1-exit",
      "child2-enter",
      "child2-exit",
      "unwrapped-host-writer",
    ]);
  },
);
