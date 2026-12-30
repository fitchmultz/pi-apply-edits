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
import { runEnvToolExecution } from "../src/env/tool-runner.ts";
import { createDefaultEnvContext, type EnvExecutionEnv } from "../src/env/types.ts";
import { MAX_ENV_FILE_BYTES } from "../src/env/fs-io.ts";
import { resolveCanonicalEnvPath } from "../src/env/paths.ts";
import {
  encodeBoundedOutput,
  toReceiptPlan,
  type EnvPlannedMutation,
} from "../src/env/planning.ts";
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
    receipt(await replaceTextInEnv(env, { files: [edit("a")] }), ["applied"], [path]);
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
  "built entry points and their chunks isolate host packages and keep Durable free of Node imports",
  async () => {
    assert.deepEqual(await violations(["dist/index.js"], "native"), []);
    assert.deepEqual(await violations(["dist/durable/index.js"], "durable"), []);
  },
);

nodeTest(
  "ExecutionEnv rejects files over the 16 MiB read budget before allocating or streaming bytes",
  async (t) => {
    const { cwd, local } = await setup(t);
    await writeFile(join(cwd, "huge.txt"), before, "utf8");
    let readCalls = 0;
    const wrapped = new Proxy(local, {
      get(target, prop): unknown {
        if (prop === "openBinaryReader") {
          return async (
            path: string,
            options: { noFollow?: boolean } | undefined,
            context: Parameters<EnvExecutionEnv["openBinaryReader"]>[2],
          ) => {
            const opened = await target.openBinaryReader(path, options, context);
            if (!opened.ok) {
              return opened;
            }
            return {
              ok: true as const,
              value: {
                info: () =>
                  Promise.resolve({
                    ok: true as const,
                    value: {
                      name: "huge.txt",
                      path,
                      kind: "file" as const,
                      size: 16 * 1024 * 1024 + 1,
                      mtimeMs: 1,
                    },
                  }),
                read: (
                  offset: number,
                  length: number,
                  ctx: Parameters<EnvExecutionEnv["openBinaryReader"]>[2],
                ) => {
                  readCalls += 1;
                  return opened.value.read(offset, length, ctx);
                },
                close: (ctx: Parameters<EnvExecutionEnv["openBinaryReader"]>[2]) =>
                  opened.value.close(ctx),
              },
            };
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const result = await replaceTextInEnv(
      wrapped,
      { files: [edit("huge.txt")], preview: true },
      { context: createDefaultEnvContext() },
    );
    assert.equal(readCalls, 0);
    receipt(result, ["failed"], [], /16777216-byte limit/u);
  },
);

nodeTest(
  "ExecutionEnv rejects an edited move that grows past the 16 MiB budget before mutating the source",
  async (t) => {
    const { cwd, env } = await setup(t);
    const tail = "\nend\n";
    const prefix = "a".repeat(16 * 1024 * 1024 - tail.length);
    const original = `${prefix}${tail}`;
    const src = join(cwd, "big.txt");
    const dst = join(cwd, "big-moved.txt");
    await writeFile(src, original, "utf8");
    const growingMove = patch(
      "*** Update File: big.txt\n*** Move to: big-moved.txt\n@@\n-end\n+end-overflow",
    );
    const preview = await applyPatchInEnv(env, growingMove, true, {
      context: createDefaultEnvContext(),
    });
    receipt(preview, ["failed"], [], /16777216-byte limit/u);
    const live = await applyPatchInEnv(env, growingMove, false, {
      context: createDefaultEnvContext(),
    });
    receipt(live, ["failed"], [], /16777216-byte limit/u);
    assert.equal(await readFile(src, "utf8"), original);
    await assert.rejects(lstat(dst), { code: "ENOENT" });
  },
);

nodeTest(
  "Roam and the portable source graph contain no Node globals, host dependencies, or dynamic loading",
  async () => {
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
  "enforces MAX_ENV_FILE_BYTES on create, rewrite, edit, and patch outputs in preview and commit",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const oversized = "x".repeat(MAX_ENV_FILE_BYTES + 1);
    for (const preview of [true, false]) {
      const created = await writeFilesInEnv(env, {
        files: [{ path: "new-big.txt", content: oversized, mode: "create" }],
        preview,
      });
      receipt(created, ["failed"], [], /16777216-byte limit/);
    }
    await assert.rejects(lstat(join(cwd, "new-big.txt")), { code: "ENOENT" });
    const tail = "\nend\n";
    const nearLimit = `${"a".repeat(MAX_ENV_FILE_BYTES - tail.length)}${tail}`;
    const existing = join(cwd, "near.txt");
    await writeFile(existing, nearLimit, "utf8");
    for (const preview of [true, false]) {
      const rewritten = await writeFilesInEnv(env, {
        files: [{ path: "near.txt", content: oversized, mode: "replace" }],
        preview,
      });
      receipt(rewritten, ["failed"], [], /16777216-byte limit/);
      const edited = await replaceTextInEnv(env, {
        files: [{ path: "near.txt", edits: [{ oldText: "end", newText: "end-overflow" }] }],
        preview,
      });
      receipt(edited, ["failed"], [], /16777216-byte limit/);
      const patched = await applyPatchInEnv(
        env,
        patch("*** Update File: near.txt\n@@\n-end\n+end-overflow"),
        preview,
      );
      receipt(patched, ["failed"], [], /16777216-byte limit/);
    }
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(existing, "utf8"), nearLimit);
  },
);

nodeTest(
  "bounds resolveBatch and planFiles concurrency to 4 and stops before later windows on fatal error",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const names = Array.from({ length: 10 }, (_, index) => `f${index}.txt`);
    await Promise.all(names.map((name) => writeFile(join(cwd, name), before)));
    let activeFileInfo = 0;
    let peakFileInfo = 0;
    let activeOpen = 0;
    let peakOpen = 0;
    const origFileInfo = local.fileInfo.bind(local);
    const origOpen = local.openBinaryReader.bind(local);
    local.fileInfo = async (path, ctx) => {
      activeFileInfo += 1;
      peakFileInfo = Math.max(peakFileInfo, activeFileInfo);
      await delay(10);
      try {
        return await origFileInfo(path, ctx);
      } finally {
        activeFileInfo -= 1;
      }
    };
    local.openBinaryReader = async (path, opts, ctx) => {
      activeOpen += 1;
      peakOpen = Math.max(peakOpen, activeOpen);
      await delay(10);
      try {
        return await origOpen(path, opts, ctx);
      } finally {
        activeOpen -= 1;
      }
    };
    const ok = await replaceTextInEnv(env, { files: names.map((name) => edit(name)) });
    receipt(
      ok,
      names.map(() => "applied"),
      names.map((name) => join(cwd, name)),
    );
    assert.ok(peakFileInfo <= 4, `expected fileInfo concurrency <= 4, got ${peakFileInfo}`);
    assert.ok(peakOpen <= 4, `expected openBinaryReader concurrency <= 4, got ${peakOpen}`);
    const resolvedLater: string[] = [];
    local.fileInfo = async (path, ctx) => {
      if (path.endsWith("/f0.txt")) {
        return { ok: false, error: new FileError("permission_denied", "stop resolve") };
      }
      if (/\/f[4-9]\.txt$/u.test(path)) {
        resolvedLater.push(path);
      }
      return origFileInfo(path, ctx);
    };
    const failedResolve = await replaceTextInEnv(env, {
      files: names.map((name) => edit(name, "new")),
    });
    receipt(
      failedResolve,
      ["failed", ...names.slice(1).map(() => "unattempted" as const)],
      [],
      /stop resolve/,
    );
    assert.deepEqual(resolvedLater, []);
    local.fileInfo = origFileInfo;
    const openedLater: string[] = [];
    local.openBinaryReader = async (path, opts, ctx) => {
      if (path.endsWith("/f0.txt")) {
        return { ok: false, error: new FileError("permission_denied", "stop plan") };
      }
      if (/\/f[4-9]\.txt$/u.test(path)) {
        openedLater.push(path);
      }
      return origOpen(path, opts, ctx);
    };
    const failedPlan = await replaceTextInEnv(env, {
      files: names.map((name) => edit(name, "new")),
    });
    receipt(
      failedPlan,
      ["failed", ...names.slice(1).map(() => "unattempted" as const)],
      [],
      /stop plan/,
    );
    assert.deepEqual(openedLater, []);
  },
);

nodeTest(
  "strips originalText and nextText from EnvPlannedMutation while preserving diffs",
  async (t) => {
    const source = await readFile("src/env/planning.ts", "utf8");
    const parsed = parseSync("src/env/planning.ts", source);
    const contentFields: string[] = [];
    new Visitor({
      TSInterfaceDeclaration(node) {
        if (node.id.name !== "EnvPlannedContent") {
          return;
        }
        for (const member of node.body.body) {
          if (member.type === "TSPropertySignature" && member.key.type === "Identifier") {
            contentFields.push(member.key.name);
          }
        }
      },
    }).visit(parsed.program);
    assert.equal(contentFields.includes("originalText"), false);
    assert.equal(contentFields.includes("nextText"), false);
    const stripped: EnvPlannedMutation = {
      inputPath: "/tmp/a.txt",
      canonicalTarget: "/tmp/a.txt",
      displayPath: "a.txt",
      windows: false,
      operation: "create",
      nextBytes: new TextEncoder().encode("hi\n"),
      matches: [],
    };
    assert.equal(toReceiptPlan(stripped).bytesAfter, 3);
    const { env, cwd } = await setup(t);
    await writeFile(join(cwd, "diff.txt"), before);
    const applied = await replaceTextInEnv(env, { files: [edit("diff.txt")] });
    receipt(applied, ["applied"], [join(cwd, "diff.txt")]);
    assert.match(applied.details.files[0]?.diff ?? "", /-old\n\+new/u);
  },
);

nodeTest(
  "reports per-index absolutePath failure, reuses resolved paths, skips aborted fallback, caps at MAX_BATCH_FILES, and snapshots cwd once",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const absCounts = new Map<string, number>();
    const origAbs = local.absolutePath.bind(local);
    local.absolutePath = async (raw, ctx) => {
      absCounts.set(raw, (absCounts.get(raw) ?? 0) + 1);
      if (raw === "bad.txt") {
        return { ok: false, error: new FileError("invalid", "bad path") };
      }
      return origAbs(raw, ctx);
    };
    const failedAbs = await replaceTextInEnv(env, {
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

    absCounts.clear();
    const preAborted = new AbortController();
    preAborted.abort(new Error("already canceled"));
    const abortedResult = await replaceTextInEnv(
      env,
      { files: [edit("a.txt"), edit("c.txt")] },
      { context: createDefaultEnvContext(preAborted.signal) },
    );
    receipt(abortedResult, ["unattempted", "unattempted"], [], /already canceled/);
    assert.equal(absCounts.size, 0);

    absCounts.clear();
    const hugeMalformed = Array.from({ length: 70 }, (_, index) => ({
      path: `m${index}.txt`,
      edits: null,
    }));
    const capped = await runEnvToolExecution("replace_text", { files: hugeMalformed }, { env });
    assert.equal(capped.isError, true);
    assert.equal(absCounts.size, 64);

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
  },
);

nodeTest(
  "runEnvToolExecution apply_patch rejects non-boolean preview without writing and catches throwing getters",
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
    const throwingArgs = {
      input: addPatch,
      get preview(): boolean {
        throw new Error("preview getter boom");
      },
    };
    const getterResult = await runEnvToolExecution("apply_patch", throwingArgs, { env });
    assert.equal(getterResult.isError, true);
    assert.match(getterResult.details.error ?? "", /preview getter boom/);
    assert.deepEqual(publications(), []);
    await assert.rejects(lstat(join(cwd, "guarded.txt")), { code: "ENOENT" });
  },
);

nodeTest(
  "pre-checks utf8ByteLength before encodeUtf8, reuses snapshot bytes when unchanged, records bytesBefore accurately, and rejects oversized info before openBinaryReader",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const oversized = "x".repeat(MAX_ENV_FILE_BYTES + 1);
    const encodeDescriptor = Object.getOwnPropertyDescriptor(TextEncoder.prototype, "encode");
    const origEncode: unknown = encodeDescriptor?.value;
    let encodeCalls = 0;
    Object.defineProperty(TextEncoder.prototype, "encode", {
      configurable: true,
      writable: true,
      value(this: unknown, input?: string): unknown {
        encodeCalls += 1;
        return typeof origEncode === "function"
          ? Reflect.apply(origEncode, this, [input])
          : new Uint8Array(0);
      },
    });
    try {
      assert.throws(
        () => encodeBoundedOutput(oversized, "Output", "big.txt"),
        /16777216-byte limit/,
      );
      assert.equal(encodeCalls, 0);
      const snap = new Uint8Array([97, 98, 99]);
      const reused = encodeBoundedOutput("abc", "Output", "same.txt", { text: "abc", bytes: snap });
      assert.equal(reused.unchanged, true);
      assert.equal(reused.bytes, snap);
      assert.equal(encodeCalls, 0);
    } finally {
      if (encodeDescriptor !== undefined) {
        Object.defineProperty(TextEncoder.prototype, "encode", encodeDescriptor);
      }
    }

    // bytesBefore on existing-file create failure and oversized file without openBinaryReader
    const existing = join(cwd, "exists.txt");
    await writeFile(existing, before);
    const createExists = await writeFilesInEnv(env, {
      files: [{ path: "exists.txt", content: "new\n", mode: "create" }],
    });
    receipt(createExists, ["failed"], [], /now exists/);
    assert.equal(createExists.details.files[0]?.bytesBefore, Buffer.byteLength(before));

    let openedOversized = 0;
    const oversizedEnv = overrideEnv(local, {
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
    const oversizedEdit = await replaceTextInEnv(oversizedEnv, { files: [edit("exists.txt")] });
    receipt(oversizedEdit, ["failed"], [], /16777216-byte limit/);
    assert.equal(openedOversized, 0);
    assert.equal(oversizedEdit.details.files[0]?.bytesBefore, MAX_ENV_FILE_BYTES + 5);

    const oversizedMove = await applyPatchInEnv(
      oversizedEnv,
      patch("*** Update File: exists.txt\n*** Move to: moved.txt\n@@\n-old\n+new"),
    );
    receipt(oversizedMove, ["failed"], [], /16777216-byte limit/);
    assert.equal(openedOversized, 0);

    // Directory delete/move must NOT report directory inode size as bytesBefore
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
  "skips fallback absolutePath on daemon FileError(aborted), stops assertNoRemovedAncestors before root, and windows resolveMutationEntry and resolveFallbackPaths",
  async (t) => {
    const { cwd, local } = await setup(t);
    const absSeen: string[] = [];
    const daemonAbortEnv = overrideEnv(local, {
      absolutePath: async (raw) => {
        absSeen.push(raw);
        if (raw === "f0.txt") {
          return { ok: false, error: new FileError("aborted", "daemon aborted") };
        }
        return { ok: true, value: join(cwd, raw) };
      },
    });
    const aborted = await writeFilesInEnv(daemonAbortEnv, {
      files: Array.from({ length: 8 }, (_, i) => ({
        path: `f${i}.txt`,
        content: "x",
        mode: "create" as const,
      })),
    });
    receipt(
      aborted,
      Array.from({ length: 8 }, () => "unattempted"),
      [],
      /daemon aborted/,
    );
    assert.equal(
      absSeen.some((p) => /^f[4-7]\.txt$/u.test(p)),
      false,
    );

    // assertNoRemovedAncestors never queries filesystem root ("/"), and resolveCanonicalEnvPath("/") never calls listDir("/")
    await writeFile(join(cwd, "del.txt"), before);
    await writeFile(join(cwd, "keep.txt"), before);
    const rootOps: string[] = [];
    let rootListDirCalls = 0;
    const rootGuardEnv = overrideEnv(local, {
      fileInfo: async (path, ctx) => {
        if (path === "/") {
          rootOps.push("fileInfo:/");
        }
        return local.fileInfo(path, ctx);
      },
      canonicalPath: async (path, ctx) => {
        if (path === "/") {
          rootOps.push("canonicalPath:/");
        }
        return local.canonicalPath(path, ctx);
      },
      listDir: async (path, ctx) => {
        if (path === "/") {
          rootListDirCalls += 1;
          rootOps.push("listDir:/");
        }
        return local.listDir(path, ctx);
      },
    });
    const delAndEdit = await applyPatchInEnv(
      rootGuardEnv,
      patch("*** Delete File: del.txt\n*** Update File: keep.txt\n@@\n-old\n+new"),
    );
    receipt(delAndEdit, ["applied", "applied"], [join(cwd, "del.txt"), join(cwd, "keep.txt")]);
    assert.deepEqual(rootOps, []);

    await resolveCanonicalEnvPath(rootGuardEnv, "/", createDefaultEnvContext(), new Map());
    assert.equal(rootListDirCalls, 0);

    // Concurrency windowing on resolveMutationEntry & resolveFallbackPaths (max 4, stop before window 1)
    let activeAbs = 0;
    let peakAbs = 0;
    const windowEnv = overrideEnv(local, {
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
      { env: windowEnv },
    );
    assert.equal(badBatch.isError, true);
    assert.ok(peakAbs <= 4, `expected fallback absolutePath concurrency <= 4, got ${peakAbs}`);
    assert.ok(peakAbs >= 2, `expected parallel fallback windowing, got ${peakAbs}`);
  },
);

nodeTest(
  "daemon FileError(aborted) fails fast without waiting on gated siblings or being masked by permission_denied",
  async (t) => {
    const { cwd, local } = await setup(t);
    let fallbackLookups = 0;
    let releaseGated = () => {};
    const gated = new Promise<void>((done) => {
      releaseGated = done;
    });

    // 1. resolveMutationEntries: window 1 has a.txt (permission_denied), b.txt (daemon aborted),
    //    c.txt (gated forever), d.txt; window 2 has e.txt (must never be looked up by window 2 or fallback).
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
          await gated;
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
    releaseGated();

    // 2. resolveBatch: file 0 permission_denied, file 1 daemon aborted, file 2 gated
    let releaseBatchGate = () => {};
    const batchGate = new Promise<void>((done) => {
      releaseBatchGate = done;
    });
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
          await batchGate;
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
    releaseBatchGate();
  },
);
