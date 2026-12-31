import assert from "node:assert/strict";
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
import type { EditingExecution } from "../src/editing/contracts.ts";
import { applyPatchInEnv, replaceTextInEnv, writeFilesInEnv } from "../src/env/apply-edits.ts";
import { envBaseName } from "../src/env/paths.ts";
import { withEnvMutationQueue, withEnvRefreshedLocks } from "../src/env/queue.ts";
import { runEnvToolExecution } from "../src/env/tool-runner.ts";
import {
  createDefaultEnvContext,
  type EnvExecutionEnv,
  type HostFileMutationQueues,
} from "../src/env/types.ts";
import {
  after,
  before,
  edit,
  enqueue,
  overrideEnv,
  patch,
  receipt,
  setup,
} from "./env-engine-support.ts";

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

// Strict exclusive non-reentrant host queue tracking active occupancy and invocation count.
function exclusiveHostQueue() {
  let tail = Promise.resolve();
  let calls = 0;
  const queue: HostFileMutationQueues = async (_env, _paths, fn) => {
    calls += 1;
    const prev = tail;
    const gate: PromiseWithResolvers<void> = Promise.withResolvers();
    tail = gate.promise;
    await prev;
    try {
      return await fn();
    } finally {
      gate.resolve();
    }
  };
  return { queue, callCount: () => calls };
}

nodeTest(
  "the host reserves raw move paths and previews before reading through directory aliases",
  { timeout: 15000 },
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
    receipt(
      await applyPatchInEnv(
        env,
        patch("*** Update File: Alias/Source\n*** Move to: Alias/Dest\n@@\n-old\n+new"),
        false,
        { hostFileMutationQueues },
      ),
      ["applied"],
      [src, dst],
    );
    assert.deepEqual(reservations, [[source], [source, destination]]);
    await assert.rejects(lstat(src), { code: "ENOENT" });
    assert.equal(await readFile(dst, "utf8"), after);
  },
);

nodeTest(
  "retargeting a directory while the host queue waits reacquires both locks",
  { timeout: 15000 },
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
  { timeout: 15000 },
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
    receipt(
      await applyPatchInEnv(env, input, true, { hostFileMutationQueues }),
      ["unattempted", "unattempted", "unattempted"],
      [],
    );
    assert.deepEqual(publications(), []);
    assert.equal(await readlink(loop), "loop");
    const applied = await applyPatchInEnv(env, input, false, {
      hostFileMutationQueues: async (...args) => {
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
  { timeout: 15000 },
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
  { timeout: 15000 },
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
  { timeout: 15000 },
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
    const ctx = createDefaultEnvContext(t.signal);
    const write = () => hostFileMutationQueues(env, [path], () => writeFile(path, after), ctx);
    await withEnvMutationQueue(
      env,
      [path],
      (scopedContext) => withEnvMutationQueue(env, [path], write, scopedContext),
      ctx,
    );
    assert.deepEqual(reservations, [[path], [path]]);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

nodeTest(
  "reentrant hostFileMutationQueues skips ancestor-held keys without deadlocking",
  { timeout: 15000 },
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const path = join(cwd, "File");
    const other = join(cwd, "other.txt");
    await writeFile(path, before);
    await writeFile(other, before);
    const { hostFileMutationQueues, reservations } = simulatedHost(env);
    let innerExecuted = false;
    const origWrite = local.writeFile.bind(local);
    local.writeFile = async (target, content, callCtx) => {
      if (target === path && !innerExecuted) {
        innerExecuted = true;
        const inner = await replaceTextInEnv(
          env,
          { files: [edit("other.txt")] },
          { context: callCtx, hostFileMutationQueues },
        );
        assert.equal(inner.details.error, undefined);
        const sameTarget = await writeFilesInEnv(
          env,
          { files: [{ path: "File", content: before, mode: "replace" }], preview: true },
          { context: callCtx, hostFileMutationQueues },
        );
        assert.equal(sameTarget.details.error, undefined);
      }
      return origWrite(target, content, callCtx);
    };
    receipt(
      await replaceTextInEnv(env, { files: [edit("File")] }, { hostFileMutationQueues }),
      ["applied"],
      [path],
    );
    assert.equal(innerExecuted, true);
    assert.deepEqual(reservations, [[path], [other]]);
    assert.equal(await readFile(other, "utf8"), after);
  },
);

nodeTest(
  "withEnvRefreshedLocks deduplicates hostPaths in first-seen order and normalizes locksCover",
  async (t) => {
    const { local } = await setup(t);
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
  "hostFileMutationQueues stays held across child claim drain and queued withEnvRefreshedLocks sibling keeps parent host coverage",
  { timeout: 15000 },
  async (t) => {
    const { cwd, local } = await setup(t);
    const target = join(cwd, "queued-siblings.txt");
    await writeFile(target, before);

    const { queue: hostQueue, callCount } = exclusiveHostQueue();
    const events: string[] = [];
    const child1Started: PromiseWithResolvers<void> = Promise.withResolvers();
    const child1Gate: PromiseWithResolvers<void> = Promise.withResolvers();
    const child2Registered: PromiseWithResolvers<void> = Promise.withResolvers();
    const parentReturned: PromiseWithResolvers<void> = Promise.withResolvers();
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
        child1Done = withEnvMutationQueue(
          local,
          [target],
          async () => {
            events.push("child1-enter");
            child1Started.resolve();
            await child1Gate.promise;
            events.push("child1-exit");
          },
          scopedContext,
        );
        await child1Started.promise;
        child2Done = withEnvRefreshedLocks(
          local,
          async () => {
            const plan = await lockPlan();
            queueMicrotask(() => child2Registered.resolve());
            return plan;
          },
          async () => {
            events.push("child2-enter");
            events.push("child2-exit");
          },
          scopedContext,
          hostQueue,
        );
        await child2Registered.promise;
        await delay(5);
        events.push("parent-return");
        parentReturned.resolve();
      },
      createDefaultEnvContext(),
      hostQueue,
    );

    await parentReturned.promise;
    await delay(10);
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

    child1Gate.resolve();
    await Promise.all([parentDone, child1Done, child2Done, hostWriter]);
    assert.equal(callCount(), 2);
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
