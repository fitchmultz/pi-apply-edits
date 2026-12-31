import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FileError } from "@earendil-works/pi-durable/env";
import { parseSync, Visitor } from "oxc-parser";
import type { EditingExecution } from "../src/editing/contracts.ts";
import { applyPatchInEnv, replaceTextInEnv, writeFilesInEnv } from "../src/env/apply-edits.ts";
import { MAX_ENV_FILE_BYTES } from "../src/env/fs-io.ts";
import { formatIndexedNoWriteError } from "../src/env/planning.ts";
import { runEnvToolExecution } from "../src/env/tool-runner.ts";
import { createDefaultEnvContext, type EnvExecutionEnv } from "../src/env/types.ts";
import {
  after,
  before,
  edit,
  move,
  overrideEnv,
  patch,
  receipt,
  setup,
} from "./env-engine-support.ts";

nodeTest(
  "node:local operations use the supplied environment for reads, publication, and sync",
  async (t) => {
    const { env, cwd, calls, publications } = await setup(t);
    assert.equal(env.id, "node:local");
    const path = join(cwd, "a");
    const dst = join(cwd, "b");
    const written = [
      ["writeFile", path],
      ["flushFile", path],
      ["flushDir", cwd],
    ];
    function check(expected: string[][], reads: boolean) {
      assert(calls.some((call) => call.method === "absolutePath"));
      assert(calls.some((call) => call.method === "fileInfo" && call.args[0] === expected[0]?.[1]));
      const opens = calls.filter((call) => call.method === "openBinaryReader");
      assert.equal(opens.length > 0, reads);
      assert.deepEqual(
        opens.map(({ args }) => args.slice(0, 2)),
        opens.map(() => [path, { noFollow: true }]),
      );
      assert.deepEqual(publications(), expected);
      calls.length = 0;
    }
    receipt(
      await writeFilesInEnv(env, { files: [{ path: "a", content: before, mode: "create" }] }),
      ["applied"],
      [path],
    );
    check(written, false);
    assert.equal(await readFile(path, "utf8"), before);

    const replaced = await replaceTextInEnv(env, { files: [edit("a")] });
    receipt(replaced, ["applied"], [path]);
    assert.match(replaced.details.files[0]?.diff ?? "", /-old\n\+new/u);
    check(written, true);
    assert.equal(await readFile(path, "utf8"), after);

    receipt(
      await applyPatchInEnv(env, patch("*** Update File: a\n@@\n-new\n+old")),
      ["applied"],
      [path],
    );
    check(written, true);
    assert.equal(await readFile(path, "utf8"), before);

    receipt(
      await applyPatchInEnv(env, patch("*** Update File: a\n*** Move to: b")),
      ["applied"],
      [path, dst],
    );
    assert.equal(calls.find((call) => call.method === "renameFile")?.args[1], dst);
    check(
      [
        ["renameFile", path],
        ["flushDir", cwd],
      ],
      false,
    );
    await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.equal(await readFile(dst, "utf8"), before);

    receipt(await applyPatchInEnv(env, patch("*** Delete File: b")), ["applied"], [dst]);
    check(
      [
        ["remove", dst],
        ["flushDir", cwd],
      ],
      false,
    );
    await assert.rejects(lstat(dst), { code: "ENOENT" });

    receipt(
      await applyPatchInEnv(env, patch("*** Add File: a\n+header\n+old\n+footer")),
      ["applied"],
      [path],
    );
    check(written, false);
    assert.equal(await readFile(path, "utf8"), before);

    receipt(
      await writeFilesInEnv(env, { files: [{ path, content: after, mode: "replace" }] }),
      ["applied"],
      [path],
    );
    check(written, true);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

nodeTest(
  "all preview paths read through env and leave no files, directories, or syncs behind",
  async (t) => {
    const { env, cwd, calls, publications } = await setup(t);
    const path = join(cwd, "src");
    await writeFile(path, before);
    function preview(result: EditingExecution, operations: string[]) {
      receipt(
        result,
        operations.map((op) => (op === "no_change" ? "unchanged" : "unattempted")),
        [],
      );
      assert.deepEqual(
        result.details.files.map((file) => file.operation),
        operations,
      );
      assert.equal(result.details.preview, true);
      assert(calls.some((call) => call.method === "fileInfo" && call.args[0] === path));
      assert.equal(
        calls.some((call) => call.method === "openBinaryReader"),
        operations[0] !== "delete",
      );
      assert.deepEqual(publications(), []);
      calls.length = 0;
      for (const file of result.details.files) {
        assert.equal(file.preview, true);
        assert.equal(file.editsApplied, 0);
      }
    }
    preview(
      await writeFilesInEnv(env, {
        preview: true,
        files: [
          { path, content: before, mode: "replace" },
          { path: "new/file", content: after, mode: "create" },
        ],
      }),
      ["no_change", "create"],
    );
    preview(await replaceTextInEnv(env, { preview: true, files: [edit(path)] }), ["edit"]);
    preview(await applyPatchInEnv(env, move, true), ["move"]);
    preview(await applyPatchInEnv(env, patch("*** Delete File: src"), true), ["delete"]);
    assert.deepEqual(await readdir(cwd), ["src"]);
    assert.equal(await readFile(path, "utf8"), before);
  },
);

nodeTest(
  "one missing literal fails only its file, including earlier edits to that file",
  async (t) => {
    const { env, cwd } = await setup(t);
    const good = join(cwd, "good");
    const bad = join(cwd, "bad");
    await writeFile(good, before);
    await writeFile(bad, before);
    const result = await runEnvToolExecution(
      "replace_text",
      {
        files: [
          edit(good),
          { path: bad, edits: [...edit(bad).edits, ...edit(bad, "absent").edits] },
        ],
      },
      { env },
    );
    assert.equal(result.isError, true);
    assert.match(result.details.error ?? "", /oldText/);
    assert.deepEqual(result.details.modifiedFiles, [good]);
    assert.deepEqual(
      result.details.files.map((f) => [f.path, f.status]),
      [
        [good, "applied"],
        [bad, "failed"],
      ],
    );
    assert.equal(await readFile(good, "utf8"), after);
    assert.equal(await readFile(bad, "utf8"), before);
  },
);

const hostImports = /^(?:@earendil-works\/pi-(?:coding-agent|tui|ai|roam)|typebox|react)(?:\/|$)/u;
const sourceImports =
  /^(?:@earendil-works\/pi-(?:durable|schema|coding-agent|ai)|typebox)(?:\/|$)/u;

async function violations(entries: string[], kind: "native" | "durable" | "source") {
  const pending = new Set(entries.map((path) => resolve(path)));
  const failures: string[] = [];
  for (const path of pending) {
    const parsed = parseSync(path, await readFile(path, "utf8"));
    assert.deepEqual(parsed.errors, [], path);
    const dependency = (name: string) => {
      if (name.startsWith(".") && !name.endsWith(".css")) {
        pending.add(resolve(dirname(path), name));
      }
      const forbidden = kind === "source" ? sourceImports : hostImports;
      if (
        forbidden.test(name) ||
        (kind !== "native" && (name.startsWith("node:") || isBuiltin(name)))
      ) {
        failures.push(`${path}: ${name}`);
      }
    };
    new Visitor({
      ImportDeclaration: (node) => {
        if (kind === "source" && node.importKind === "type") {
          return;
        }
        dependency(node.source.value);
      },
      TSImportType: (node) => dependency(node.source.value),
      TSExternalModuleReference: (node) => dependency(node.expression.value),
      ExportAllDeclaration: (node) => dependency(node.source.value),
      ExportNamedDeclaration(node) {
        if (node.source !== null) {
          dependency(node.source.value);
        }
      },
      ImportExpression(node) {
        if (
          kind === "source" ||
          node.source.type !== "Literal" ||
          typeof node.source.value !== "string"
        ) {
          failures.push(`${path}: import()`);
        } else {
          dependency(node.source.value);
        }
      },
      CallExpression(node) {
        const arg = node.arguments[0];
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "require" &&
          arg?.type === "Literal" &&
          typeof arg.value === "string"
        ) {
          dependency(arg.value);
        }
      },
      MetaProperty(node) {
        if (kind === "source" && node.meta.name === "import") {
          failures.push(`${path}: import.meta`);
        }
      },
      Identifier(node) {
        if (kind === "source" && ["Buffer", "__dirname", "__filename"].includes(node.name)) {
          failures.push(`${path}: ${node.name}`);
        }
      },
    }).visit(parsed.program);
  }
  return failures;
}

nodeTest(
  "built entry points and portable source graph isolate host dependencies and Node builtins",
  async () => {
    assert.deepEqual(await violations(["dist/index.js"], "native"), []);
    assert.deepEqual(await violations(["dist/durable/index.js"], "durable"), []);

    const roots = ["roam/plugin.ts", "roam/server.ts", "roam/worker.ts", "roam/web.tsx"];
    const nativeOnly = new Set([
      "batch.ts",
      "planning.ts",
      "queue.ts",
      "diff-runner.ts",
      "diff-worker.ts",
    ]);
    for (const dir of ["src/env", "src/editing", "src/patch"]) {
      for (const name of await readdir(dir)) {
        if (name.endsWith(".ts") && !(dir === "src/editing" && nativeOnly.has(name))) {
          roots.push(join(dir, name));
        }
      }
    }
    assert.deepEqual(await violations(roots, "source"), []);
  },
);

nodeTest(
  "oversized fileInfo rejects before openBinaryReader and reports bytesBefore",
  async (t) => {
    const { cwd, local } = await setup(t);
    const existing = join(cwd, "exists.txt");
    await writeFile(existing, before, "utf8");
    let openedOversized = 0;
    const oversizedInfoEnv = overrideEnv(local, {
      fileInfo: async (path, ctx) => {
        if (path === existing) {
          return {
            ok: true,
            value: {
              name: "exists.txt",
              path,
              kind: "file",
              size: MAX_ENV_FILE_BYTES + 5,
              mtimeMs: 1,
            },
          };
        }
        return local.fileInfo(path, ctx);
      },
      openBinaryReader: async (path, opts, ctx) => {
        openedOversized += 1;
        return local.openBinaryReader(path, opts, ctx);
      },
    });
    const oversizedEdit = await replaceTextInEnv(oversizedInfoEnv, { files: [edit("exists.txt")] });
    receipt(oversizedEdit, ["failed"], [], /16777216-byte limit/u);
    assert.equal(oversizedEdit.details.files[0]?.bytesBefore, MAX_ENV_FILE_BYTES + 5);
    receipt(
      await applyPatchInEnv(
        oversizedInfoEnv,
        patch("*** Update File: exists.txt\n*** Move to: moved.txt\n@@\n-old\n+new"),
      ),
      ["failed"],
      [],
      /16777216-byte limit/u,
    );
    assert.equal(openedOversized, 0);
  },
);

nodeTest("oversized reader metadata rejects before streaming any bytes", async (t) => {
  const { cwd, local } = await setup(t);
  await writeFile(join(cwd, "exists.txt"), before, "utf8");
  let readCalls = 0;
  const oversizedReaderEnv = overrideEnv(local, {
    openBinaryReader: async (path, options, context) => {
      const opened = await local.openBinaryReader(path, options, context);
      if (!opened.ok) {
        return opened;
      }
      return {
        ok: true as const,
        value: {
          info: async () => ({
            ok: true as const,
            value: {
              name: "exists.txt",
              path,
              kind: "file" as const,
              size: MAX_ENV_FILE_BYTES + 1,
              mtimeMs: 1,
            },
          }),
          read: (offset, length, ctx) => {
            readCalls += 1;
            return opened.value.read(offset, length, ctx);
          },
          close: (ctx) => opened.value.close(ctx),
        },
      };
    },
  });
  receipt(
    await replaceTextInEnv(
      oversizedReaderEnv,
      { files: [edit("exists.txt")], preview: true },
      { context: createDefaultEnvContext() },
    ),
    ["failed"],
    [],
    /16777216-byte limit/u,
  );
  assert.equal(readCalls, 0);
});

nodeTest(
  "MAX_ENV_FILE_BYTES is enforced across create, rewrite, edit, patch, and edited move outputs",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const oversized = "x".repeat(MAX_ENV_FILE_BYTES + 1);
    const tail = "\nend\n";
    const nearLimit = `${"a".repeat(MAX_ENV_FILE_BYTES - tail.length)}${tail}`;
    const nearPath = join(cwd, "near.txt");
    const movedDst = join(cwd, "near-moved.txt");
    await writeFile(nearPath, nearLimit, "utf8");
    const growingMove = patch(
      "*** Update File: near.txt\n*** Move to: near-moved.txt\n@@\n-end\n+end-overflow",
    );
    for (const preview of [true, false]) {
      receipt(
        await writeFilesInEnv(env, {
          files: [{ path: "new-big.txt", content: oversized, mode: "create" }],
          preview,
        }),
        ["failed"],
        [],
        /16777216-byte limit/u,
      );
      receipt(
        await writeFilesInEnv(env, {
          files: [{ path: "near.txt", content: oversized, mode: "replace" }],
          preview,
        }),
        ["failed"],
        [],
        /16777216-byte limit/u,
      );
      receipt(
        await replaceTextInEnv(env, {
          files: [{ path: "near.txt", edits: [{ oldText: "end", newText: "end-overflow" }] }],
          preview,
        }),
        ["failed"],
        [],
        /16777216-byte limit/u,
      );
      receipt(
        await applyPatchInEnv(
          env,
          patch("*** Update File: near.txt\n@@\n-end\n+end-overflow"),
          preview,
        ),
        ["failed"],
        [],
        /16777216-byte limit/u,
      );
      receipt(
        await applyPatchInEnv(env, growingMove, preview),
        ["failed"],
        [],
        /16777216-byte limit/u,
      );
    }
    assert.deepEqual(publications(), []);
    await assert.rejects(lstat(join(cwd, "new-big.txt")), { code: "ENOENT" });
    await assert.rejects(lstat(movedDst), { code: "ENOENT" });
    assert.equal(await readFile(nearPath, "utf8"), nearLimit);
  },
);

nodeTest(
  "receipt bytesBefore reports existing file length on create conflict and omits directory inode size",
  async (t) => {
    const { env, cwd } = await setup(t);
    await writeFile(join(cwd, "exists.txt"), before);
    const createExists = await writeFilesInEnv(env, {
      files: [{ path: "exists.txt", content: "new\n", mode: "create" }],
    });
    receipt(createExists, ["failed"], [], /now exists/);
    assert.equal(createExists.details.files[0]?.bytesBefore, Buffer.byteLength(before));

    await mkdir(join(cwd, "adir"));
    const dirDel = await applyPatchInEnv(env, patch("*** Delete File: adir"));
    receipt(dirDel, ["failed"], [], /Cannot delete directory/);
    assert.equal(dirDel.details.files[0]?.bytesBefore, undefined);

    const dirMove = await applyPatchInEnv(env, patch("*** Update File: adir\n*** Move to: adir2"));
    receipt(dirMove, ["failed"], [], /Cannot move directory/);
    assert.equal(dirMove.details.files[0]?.bytesBefore, undefined);
  },
);

nodeTest(
  "bounds resolveBatch and planFiles concurrency to 4 and stops before later windows on fatal error",
  async (t) => {
    const { cwd, local } = await setup(t);
    const names = Array.from({ length: 10 }, (_, index) => `f${index}.txt`);
    await Promise.all(names.map((name) => writeFile(join(cwd, name), before)));

    let activeFileInfo = 0;
    let peakFileInfo = 0;
    let activeOpen = 0;
    let peakOpen = 0;
    const meteredEnv = overrideEnv(local, {
      fileInfo: async (path, ctx) => {
        activeFileInfo += 1;
        peakFileInfo = Math.max(peakFileInfo, activeFileInfo);
        await delay(10);
        try {
          return await local.fileInfo(path, ctx);
        } finally {
          activeFileInfo -= 1;
        }
      },
      openBinaryReader: async (path, opts, ctx) => {
        activeOpen += 1;
        peakOpen = Math.max(peakOpen, activeOpen);
        await delay(10);
        try {
          return await local.openBinaryReader(path, opts, ctx);
        } finally {
          activeOpen -= 1;
        }
      },
    });
    receipt(
      await replaceTextInEnv(meteredEnv, { files: names.map((name) => edit(name)) }),
      names.map(() => "applied"),
      names.map((name) => join(cwd, name)),
    );
    assert.ok(peakFileInfo <= 4, `expected fileInfo concurrency <= 4, got ${peakFileInfo}`);
    assert.ok(peakOpen <= 4, `expected openBinaryReader concurrency <= 4, got ${peakOpen}`);

    const resolvedLater: string[] = [];
    const failResolveEnv = overrideEnv(local, {
      fileInfo: async (path, ctx) => {
        if (path.endsWith("/f0.txt")) {
          return { ok: false, error: new FileError("permission_denied", "stop resolve") };
        }
        if (/\/f[4-9]\.txt$/u.test(path)) {
          resolvedLater.push(path);
        }
        return local.fileInfo(path, ctx);
      },
    });
    receipt(
      await replaceTextInEnv(failResolveEnv, { files: names.map((name) => edit(name, "new")) }),
      ["failed", ...names.slice(1).map(() => "unattempted" as const)],
      [],
      /stop resolve/,
    );
    assert.deepEqual(resolvedLater, []);

    const openedLater: string[] = [];
    const failPlanEnv = overrideEnv(local, {
      openBinaryReader: async (path, opts, ctx) => {
        if (path.endsWith("/f0.txt")) {
          return { ok: false, error: new FileError("permission_denied", "stop plan") };
        }
        if (/\/f[4-9]\.txt$/u.test(path)) {
          openedLater.push(path);
        }
        return local.openBinaryReader(path, opts, ctx);
      },
    });
    receipt(
      await replaceTextInEnv(failPlanEnv, { files: names.map((name) => edit(name, "new")) }),
      ["failed", ...names.slice(1).map(() => "unattempted" as const)],
      [],
      /stop plan/,
    );
    assert.deepEqual(openedLater, []);
  },
);

nodeTest("windows fallback absolutePath concurrency to 4 for malformed batches", async (t) => {
  const { local } = await setup(t);
  let activeAbs = 0;
  let peakAbs = 0;
  const fallbackWindowEnv = overrideEnv(local, {
    absolutePath: async (raw, ctx) => {
      activeAbs += 1;
      peakAbs = Math.max(peakAbs, activeAbs);
      await delay(10);
      try {
        return await local.absolutePath(raw, ctx);
      } finally {
        activeAbs -= 1;
      }
    },
  });
  const badBatch = await runEnvToolExecution(
    "replace_text",
    { files: Array.from({ length: 10 }, (_, i) => ({ path: `w${i}.txt`, edits: null })) },
    { env: fallbackWindowEnv },
  );
  assert.equal(badBatch.isError, true);
  assert.ok(peakAbs <= 4, `expected fallback absolutePath concurrency <= 4, got ${peakAbs}`);
  assert.ok(peakAbs >= 2, `expected parallel fallback windowing, got ${peakAbs}`);
});

nodeTest(
  "per-index absolutePath failure reuses resolved paths without duplicate lookups",
  async (t) => {
    const { cwd, local } = await setup(t);
    const absCounts = new Map<string, number>();
    const countedEnv = overrideEnv(local, {
      absolutePath: async (raw, ctx) => {
        absCounts.set(raw, (absCounts.get(raw) ?? 0) + 1);
        if (raw === "bad.txt") {
          return { ok: false, error: new FileError("invalid", "bad path") };
        }
        return local.absolutePath(raw, ctx);
      },
    });
    const failedAbs = await replaceTextInEnv(countedEnv, {
      files: [edit("a.txt"), edit("bad.txt"), edit("c.txt")],
    });
    receipt(
      failedAbs,
      ["unattempted", "failed", "unattempted"],
      [],
      /files\[1\]: bad path\. No changes were written\./,
    );
    assert.equal(absCounts.get("a.txt"), 1);
    assert.equal(absCounts.get("bad.txt"), 1);
    assert.equal(absCounts.get("c.txt"), 1);
    assert.equal(failedAbs.details.files[0]?.path, join(cwd, "a.txt"));
    assert.equal(failedAbs.details.files[2]?.path, join(cwd, "c.txt"));
  },
);

nodeTest(
  "pre-aborted batches skip fallback path resolution and malformed batches cap at MAX_BATCH_FILES",
  async (t) => {
    const { local } = await setup(t);
    let absCalls = 0;
    const countedEnv = overrideEnv(local, {
      absolutePath: async (raw, ctx) => {
        absCalls += 1;
        return local.absolutePath(raw, ctx);
      },
    });
    const preAborted = new AbortController();
    preAborted.abort(new Error("already canceled"));
    receipt(
      await replaceTextInEnv(
        countedEnv,
        { files: [edit("a.txt"), edit("c.txt")] },
        { context: createDefaultEnvContext(preAborted.signal) },
      ),
      ["unattempted", "unattempted"],
      [],
      /already canceled/,
    );
    assert.equal(absCalls, 0);

    const hugeMalformed = Array.from({ length: 70 }, (_, index) => ({
      path: `m${index}.txt`,
      edits: null,
    }));
    const capped = await runEnvToolExecution(
      "replace_text",
      { files: hugeMalformed },
      { env: countedEnv },
    );
    assert.equal(capped.isError, true);
    assert.equal(absCalls, 64);
  },
);

nodeTest("writeFilesInEnv snapshots env.cwd once per batch", async (t) => {
  const { cwd, local } = await setup(t);
  let cwdReads = 0;
  const altDir = join(cwd, "other");
  await mkdir(altDir);
  const snapshotEnv: EnvExecutionEnv = new Proxy(local, {
    get(target, prop): unknown {
      if (prop === "cwd") {
        cwdReads += 1;
        return cwdReads === 1 ? cwd : altDir;
      }
      const value: unknown = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const snapped = await writeFilesInEnv(snapshotEnv, {
    files: [{ path: "snap.txt", content: "ok\n", mode: "create" }],
  });
  receipt(snapped, ["applied"], [join(cwd, "snap.txt")]);
  assert.equal(cwdReads, 1);
  assert.match(snapped.summary, /\bsnap\.txt\b/);
});

nodeTest(
  "daemon FileError(aborted) fails fast over permission_denied without waiting on gated siblings",
  async (t) => {
    const { cwd, local } = await setup(t);
    let fallbackLookups = 0;
    const entryGate: PromiseWithResolvers<void> = Promise.withResolvers();
    const entryEnv = overrideEnv(local, {
      id: "mock:daemon-abort-entries",
      absolutePath: async (raw, ctx) => {
        if (raw === "a.txt") {
          return { ok: false, error: new FileError("permission_denied", "denied a") };
        }
        if (raw === "b.txt") {
          return { ok: false, error: new FileError("aborted", "daemon aborted b") };
        }
        if (raw === "c.txt") {
          await entryGate.promise;
          return local.absolutePath(raw, ctx);
        }
        if (raw === "e.txt") {
          fallbackLookups += 1;
        }
        return local.absolutePath(raw, ctx);
      },
    });
    const entryRes = await replaceTextInEnv(entryEnv, {
      files: [edit("a.txt"), edit("b.txt"), edit("c.txt"), edit("d.txt"), edit("e.txt")],
    });
    receipt(
      entryRes,
      ["unattempted", "unattempted", "unattempted", "unattempted", "unattempted"],
      [],
      /daemon aborted b/,
    );
    assert.doesNotMatch(entryRes.details.error ?? "", /denied a/);
    assert.equal(fallbackLookups, 0);
    entryGate.resolve();

    const batchGate: PromiseWithResolvers<void> = Promise.withResolvers();
    const batchEnv = overrideEnv(local, {
      id: "mock:daemon-abort-batch",
      fileInfo: async (path, ctx) => {
        if (path === join(cwd, "a.txt")) {
          return { ok: false, error: new FileError("permission_denied", "denied info a") };
        }
        if (path === join(cwd, "b.txt")) {
          return { ok: false, error: new FileError("aborted", "daemon info aborted b") };
        }
        if (path === join(cwd, "c.txt")) {
          await batchGate.promise;
          return local.fileInfo(path, ctx);
        }
        return local.fileInfo(path, ctx);
      },
    });
    const batchRes = await replaceTextInEnv(batchEnv, {
      files: [edit("a.txt"), edit("b.txt"), edit("c.txt")],
    });
    receipt(batchRes, ["unattempted", "unattempted", "unattempted"], [], /daemon info aborted b/);
    assert.doesNotMatch(batchRes.details.error ?? "", /denied info a/);
    batchGate.resolve();
  },
);

nodeTest(
  "runEnvToolExecution validates apply_patch preview, catches throwing getters, and formats indexed errors",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const addPatch = patch("*** Add File: guarded.txt\n+should not write");

    const stringTrue = await runEnvToolExecution(
      "apply_patch",
      { input: addPatch, preview: "true" },
      { env },
    );
    assert.equal(stringTrue.isError, false);
    assert.equal(stringTrue.details.preview, true);
    assert.deepEqual(stringTrue.details.modifiedFiles, []);

    const stringMaybe = await runEnvToolExecution(
      "apply_patch",
      { input: addPatch, preview: "maybe" },
      { env },
    );
    assert.equal(stringMaybe.isError, true);
    assert.match(stringMaybe.details.error ?? "", /preview must be a boolean/);

    const getterResult = await runEnvToolExecution(
      "apply_patch",
      {
        input: addPatch,
        get preview(): boolean {
          throw new Error("preview getter boom");
        },
      },
      { env },
    );
    assert.equal(getterResult.isError, true);
    assert.match(getterResult.details.error ?? "", /preview getter boom/);

    const blankToolErr = await runEnvToolExecution(
      "apply_patch",
      {
        input: addPatch,
        get preview(): boolean {
          throw new Error("   ");
        },
      },
      { env },
    );
    assert.equal(blankToolErr.isError, true);
    assert.equal(blankToolErr.output[0]?.text, blankToolErr.structuredOutput.summary);
    assert.ok(blankToolErr.structuredOutput.summary.trim().length > 0);

    assert.deepEqual(publications(), []);
    await assert.rejects(lstat(join(cwd, "guarded.txt")), { code: "ENOENT" });

    assert.equal(formatIndexedNoWriteError(0, new Error("")), "files[0]: No changes were written.");
    assert.equal(
      formatIndexedNoWriteError(1, new Error("No changes were written.")),
      "files[1]: No changes were written.",
    );
    assert.equal(
      formatIndexedNoWriteError(2, new Error("Bad path. No changes were written. Extra")),
      "files[2]: Bad path. Extra. No changes were written.",
    );
  },
);
