import assert from "node:assert/strict";
import { lstat, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  BACKGROUND_CONTEXT as context,
  createContextKey,
  withContextValue,
  type Context,
} from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
  defineExtension,
  defineTool,
  wrapTool,
  type JsonObject,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { FileError, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import * as durableTools from "@earendil-works/pi-durable/tools";
import {
  applyPatchInEnv,
  buildEditingSubject,
  createApplyEditsExtension,
  createApplyEditsTools,
  patchSchema,
  replaceTextInEnv,
  withEnvMutationQueue,
  writeFilesInEnv,
  type EnvExecutionOptions,
} from "../src/durable/index.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { MAX_DIFF_LINES } from "../src/editing/diff.ts";
import { getHostFileMutationQueues, runEnvToolExecution } from "../src/env/tool-runner.ts";
import { PATCH_GRAMMAR } from "../src/patch/parser.ts";
import {
  changed,
  chat,
  lastResult,
  original,
  patch,
  transcript,
} from "./durable-compat-support.ts";

const { CodingTools, createWriteTool } = durableTools;

function names(tools: readonly ToolRegistration[]) {
  return tools.map((tool) => tool.name).toSorted((a, b) => a.localeCompare(b));
}

nodeTest(
  "Durable composes all seven tools in either extension order and distinguishes direct from nested removal",
  async (t) => {
    const all = ["apply_patch", "bash", "edit", "read", "replace_text", "write", "write_files"];
    const filtered = ["apply_patch", "bash", "read", "replace_text", "write_files"];
    for (const first of ["coding-tools", "apply-edits"] as const) {
      const editing = createApplyEditsExtension();
      const { root } = await chat(
        t,
        first === "coding-tools" ? [CodingTools, editing] : [editing, CodingTools],
      );
      const initial = await root.agent(context);
      assert.deepEqual(names(initial.tools), all, first);
      assert.deepEqual(names(initial.callable), all, first);
      const remove = initial.tools.filter((tool) => ["edit", "write"].includes(tool.name));
      await root.configure({ tools: { remove } }, context);
      const disabled = await root.agent(context);
      assert.deepEqual(names(disabled.tools), filtered, first);
      assert.deepEqual(names(disabled.callable), filtered, first);
      await root.configure({ tools: null, modelTools: { remove } }, context);
      const hidden = await root.agent(context);
      assert.deepEqual(names(hidden.tools), filtered, first);
      assert.deepEqual(names(hidden.callable), all, first);
    }
  },
);

nodeTest(
  "a foreign patch provider sharing the very same schema is absent from editing guidance",
  async (t) => {
    const foreign = defineTool({
      name: "apply_patch",
      description: "another provider",
      parameters: patchSchema,
      execute: async () => ({}),
    });
    const { root, turn } = await chat(t, [
      createApplyEditsExtension(),
      defineExtension({ name: "other", tools: [foreign] }),
    ]);
    await turn();
    const agent = await root.agent(context);
    assert.equal(
      agent.tools.find((tool) => tool.name === "apply_patch"),
      foreign,
    );
    const section = (await transcript(root)).system[0]?.sections?.["apply-edits"] ?? "";
    assert.match(section, /replace_text.*write_files/);
    assert.doesNotMatch(section, /apply_patch/);
  },
);

nodeTest(
  "system entries preserve constrained sampling and emit only changed editing guidance",
  async (t) => {
    const { root, turn } = await chat(t, [createApplyEditsExtension()]);
    await turn();
    await turn();
    const { system } = await transcript(root);
    assert.equal(system.length, 1);
    assert.match(
      system[0]?.sections?.["apply-edits"] ?? "",
      /Use apply_patch for focused edits.*replace_text for repeats/,
    );
    assert.deepEqual(
      system[0]?.toolsAdded?.map((tool) => [tool.name, tool.constrainedSampling]),
      [
        ["apply_patch", { type: "grammar", variants: { openai_lark: PATCH_GRAMMAR } }],
        ["replace_text", { type: "json_schema", strict: "prefer" }],
        ["write_files", { type: "json_schema", strict: "prefer" }],
      ],
    );
    for (const modelId of ["gemini-4-pro", "gemini-helium", "faux-1"]) {
      await root.configure({ model: { provider: "faux", modelId } }, context);
      await turn();
      await turn();
    }
    const sections = (await transcript(root)).system.map(
      (message) => message.sections?.["apply-edits"],
    );
    assert.equal(sections.length, 3);
    assert.match(
      sections[1] ?? "",
      /Prefer replace_text for targeted edits, apply_patch for moves\/deletes/,
    );
    assert.equal(sections[2], sections[0]);
  },
);

nodeTest("missing api.env is a clean tool failure, even for an absolute local path", async (t) => {
  const { root, cwd, turn } = await chat(t, [createApplyEditsExtension()], { noEnv: true });
  const path = join(cwd, "untouched");
  await turn("write_files", { files: [{ path, mode: "create", content: original }] });
  const result = await lastResult(root);
  assert.equal(result.isError, true);
  assert.match(
    result.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
    /No execution environment is configured/,
  );
  await assert.rejects(lstat(path), { code: "ENOENT" });
});

nodeTest("direct edits accept a host queue requiring the full Durable ExecutionEnv", async (t) => {
  const { cwd, env: local } = await chat(t, []);
  const env: ExecutionEnv = local;
  const path = join(cwd, "file");
  const reservations: string[][] = [];
  function hostFileMutationQueues<T>(
    target: ExecutionEnv,
    paths: readonly string[],
    fn: () => Promise<T>,
    ctx: Context,
  ): Promise<T> {
    assert.equal(target, env);
    assert.equal(ctx.abortSignal, undefined);
    reservations.push([...paths]);
    return fn();
  }
  const options: EnvExecutionOptions<ExecutionEnv> = { hostFileMutationQueues };
  assert.equal(
    getHostFileMutationQueues({ withFileMutationQueues: hostFileMutationQueues }),
    hostFileMutationQueues,
  );
  assert.equal(getHostFileMutationQueues({ withFileMutationQueues: false }), undefined);
  assert.equal(getHostFileMutationQueues({}), undefined);

  const created = await writeFilesInEnv(
    env,
    { files: [{ path, mode: "create", content: original }] },
    options,
  );
  assert.equal(created.details.error, undefined);
  assert.deepEqual(created.details.modifiedFiles, [path]);
  assert.equal(await readFile(path, "utf8"), original);

  const edited = await replaceTextInEnv(
    env,
    { files: [{ path, edits: [{ oldText: "old", newText: "new" }] }] },
    { hostFileMutationQueues },
  );
  assert.equal(edited.details.error, undefined);
  assert.deepEqual(edited.details.modifiedFiles, [path]);
  assert.equal(await readFile(path, "utf8"), changed);

  const input = patch("*** Delete File: file");
  const preview = await runEnvToolExecution(
    "apply_patch",
    { input, preview: true },
    { env, hostFileMutationQueues },
  );
  assert.equal(preview.details.error, undefined);
  assert.equal(await readFile(path, "utf8"), changed);

  const deleted = await applyPatchInEnv(env, input, false, { hostFileMutationQueues });
  assert.equal(deleted.details.error, undefined);
  assert.deepEqual(deleted.details.modifiedFiles, [path]);
  await assert.rejects(lstat(path), { code: "ENOENT" });
  assert.deepEqual(reservations, [[path], [path], [path], [path]]);
});

for (const scenario of ["no initial spelling", "initial spelling replaced"] as const) {
  nodeTest(`Durable edit queues new spelling: ${scenario}`, { timeout: 5000 }, async (t) => {
    const { env, cwd, root, turn } = await chat(t, [CodingTools, createApplyEditsExtension()]);
    const path = "Team's\u00a0file";
    const initial = join(cwd, "Team’s\u00a0file");
    const alternate = join(cwd, "Team's file");
    if (scenario === "initial spelling replaced") {
      await writeFile(initial, original);
    }

    const initialLocked: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseInitial: PromiseWithResolvers<void> = Promise.withResolvers();
    const first = withEnvMutationQueue(env, [path], async () => {
      initialLocked.resolve();
      await releaseInitial.promise;
    });
    await initialLocked.promise;

    const discovered: PromiseWithResolvers<void> = Promise.withResolvers();
    let pathLookups = 0;
    let initialScope: Context | undefined;
    const absolutePath = env.absolutePath.bind(env);
    t.mock.method(env, "absolutePath", async (target: string, ctx: Context) => {
      if (target === path && ++pathLookups === 2) {
        initialScope = ctx;
        discovered.resolve();
      }
      return absolutePath(target, ctx);
    });
    const observed = Promise.withResolvers<"reserve" | "read">();
    const releaseAlternate: PromiseWithResolvers<void> = Promise.withResolvers();
    const running = turn("edit", { path, edits: [{ oldText: "old", newText: "new" }] });
    let second: Promise<void> | undefined;
    try {
      await discovered.promise;
      if (scenario === "initial spelling replaced") {
        await rename(initial, alternate);
      } else {
        await writeFile(alternate, original);
      }
      const alternateLocked: PromiseWithResolvers<void> = Promise.withResolvers();
      second = withEnvMutationQueue(env, [alternate], async () => {
        alternateLocked.resolve();
        await releaseAlternate.promise;
      });
      await alternateLocked.promise;

      const canonicalPath = env.canonicalPath.bind(env);
      t.mock.method(env, "canonicalPath", async (target: string, ctx: Context) => {
        // Both queues canonicalize the target, but only our retry enters a fresh lock scope.
        if (target === alternate && ctx !== initialScope) {
          observed.resolve("reserve");
        }
        return canonicalPath(target, ctx);
      });
      const readTextFile = env.readTextFile.bind(env);
      const reads = t.mock.method(env, "readTextFile", async (target: string, ctx: Context) => {
        observed.resolve("read");
        return readTextFile(target, ctx);
      });
      releaseInitial.resolve();
      assert.equal(await observed.promise, "reserve", "edit read the spelling without queuing it");
      assert.equal(reads.mock.callCount(), 0);
      assert.equal(await readFile(alternate, "utf8"), original);
    } finally {
      releaseInitial.resolve();
      releaseAlternate.resolve();
      await Promise.all([first, second, running]);
    }
    assert.equal((await lastResult(root)).isError, false);
    assert.deepEqual(await readdir(cwd), ["Team's file"]);
    assert.equal(await readFile(alternate, "utf8"), changed);
  });
}

nodeTest("Durable writes reenter with a frozen context", { timeout: 5000 }, async (t) => {
  const key = createContextKey<string>("write path");
  const owner = defineExtension({
    name: "owner",
    wraps: [
      wrapTool(createWriteTool(), (base) => ({
        ...base,
        async execute(args, api, ctx) {
          assert(api.env);
          const parent = withContextValue(key, args.path, ctx);
          const frozen = Object.freeze({
            abortSignal: parent.abortSignal,
            telemetry: parent.telemetry,
            value: parent.value.bind(parent),
            toString: () => parent.toString(),
          });
          return withEnvMutationQueue(
            api.env,
            [args.path],
            (scopedContext) => {
              assert.equal(scopedContext.abortSignal, frozen.abortSignal);
              assert.equal(scopedContext.telemetry, frozen.telemetry);
              assert.equal(scopedContext.value(key), args.path);
              assert.equal(scopedContext.toString(), frozen.toString());
              return base.execute(args, api, scopedContext);
            },
            frozen,
          );
        },
      })),
    ],
  });
  const { cwd, root, turn } = await chat(t, [CodingTools, createApplyEditsExtension(), owner]);
  await turn("write", { path: "file", content: original });
  assert.equal((await lastResult(root)).isError, false);
  assert.equal(await readFile(join(cwd, "file"), "utf8"), original);
});

nodeTest(
  "Durable receives strict JSON receipts and newline-terminated progress chunks for every outcome and diff variant",
  async (t) => {
    const observed: { result: ToolExecutionResult; subject: unknown }[] = [];
    const chunks: (string | Uint8Array)[] = [];
    const inspect = defineExtension({
      name: "observe",
      wraps: createApplyEditsTools().map((tool) =>
        wrapTool(tool, (base) => ({
          ...base,
          async execute(args, api, ctx) {
            const result = await base.execute(
              args,
              {
                ...api,
                output(chunk, skipped) {
                  chunks.push(chunk);
                  api.output(chunk, skipped);
                },
              },
              ctx,
            );
            if (result.kind !== undefined) {
              throw new Error("Unexpected tool park");
            }
            observed.push({ result, subject: base.subject?.(args) });
            return result;
          },
        })),
      ),
    });
    const { cwd, turn, env } = await chat(t, [createApplyEditsExtension(), inspect]);
    const a = join(cwd, "a");
    const b = join(cwd, "b");
    const other = join(cwd, "other");
    await writeFile(other, "neighbor\n");
    async function check(
      name: string,
      args: JsonObject,
      expected: string[][],
      modifiedFiles: string[],
      error?: RegExp,
    ) {
      await turn(name, args);
      assert.equal(observed.length, 1);
      const captured = observed.pop();
      if (captured === undefined) {
        throw new Error("Missing raw tool result");
      }
      const { result } = captured;
      for (const value of [result.details, result.structuredOutput, captured.subject]) {
        assert.deepEqual(copyJson(value), value);
      }
      assert.equal(result.isError, error !== undefined);
      const { details, structuredOutput } = result;
      if (!isRecord(details) || !Array.isArray(details["files"]) || !isRecord(structuredOutput)) {
        throw new Error("Missing receipt channels");
      }
      assert.equal(
        error === undefined
          ? details["error"] === undefined
          : typeof details["error"] === "string" && error.test(details["error"]),
        true,
        JSON.stringify(details["error"]),
      );
      assert.deepEqual(details["modifiedFiles"], modifiedFiles);
      assert.deepEqual(structuredOutput["files"], details["files"]);
      assert.deepEqual(structuredOutput["modifiedFiles"], modifiedFiles);
      assert.equal(structuredOutput["error"], details["error"]);
      assert.equal(structuredOutput["preview"], details["preview"]);
      const files: unknown[] = details["files"];
      assert.deepEqual(
        files.map((file) => (isRecord(file) ? [file["operation"], file["status"]] : null)),
        expected,
      );
      const file = files[0];
      if (!isRecord(file)) {
        throw new Error("Missing first file receipt");
      }
      return file;
    }
    const rewrite = (content: string) => ({ files: [{ path: "a", mode: "replace", content }] });
    const edit = (path: string) => ({
      path,
      edits: [{ oldText: "old", newText: "new", all: true }],
    });
    await check(
      "write_files",
      { files: [{ path: "a", mode: "create", content: original }] },
      [["create", "applied"]],
      [a],
    );
    assert.equal(await readFile(a, "utf8"), original);
    await check("write_files", rewrite(original), [["no_change", "unchanged"]], []);
    assert.equal(await readFile(a, "utf8"), original);
    const preview = await check(
      "replace_text",
      { preview: true, files: [edit("a")] },
      [["edit", "unattempted"]],
      [],
    );
    assert.partialDeepStrictEqual(preview, { preview: true, editsApplied: 0 });
    assert.equal(await readFile(a, "utf8"), original);
    await check(
      "replace_text",
      { files: [edit("a"), edit("other")] },
      [
        ["edit", "applied"],
        ["edit", "failed"],
      ],
      [a],
      /oldText/,
    );
    assert.equal(await readFile(a, "utf8"), changed);
    assert.equal(await readFile(other, "utf8"), "neighbor\n");
    await check(
      "apply_patch",
      { input: patch("*** Update File: a\n@@\n-new\n+old") },
      [["patch", "applied"]],
      [a],
    );
    assert.equal(await readFile(a, "utf8"), original);
    const many = "old\n".repeat(40);
    await check("write_files", rewrite(many), [["rewrite", "applied"]], [a]);
    assert.equal(await readFile(a, "utf8"), many);
    const truncated = await check(
      "replace_text",
      { files: [edit("a")] },
      [["edit", "applied"]],
      [a],
    );
    assert.partialDeepStrictEqual(truncated, {
      matches: [{ replacements: 40, linesTruncated: true }],
    });
    assert.equal(await readFile(a, "utf8"), "new\n".repeat(40));
    const large = "larger\n".repeat(MAX_DIFF_LINES + 1);
    const omitted = await check("write_files", rewrite(large), [["rewrite", "applied"]], [a]);
    assert.equal(omitted["diffTruncated"], true);
    assert.equal(Object.hasOwn(omitted, "addedLines"), false);
    assert.equal(Object.hasOwn(omitted, "deletedLines"), false);
    assert.equal(await readFile(a, "utf8"), large);
    await check(
      "apply_patch",
      { input: patch("*** Update File: a\n*** Move to: b") },
      [["move", "applied"]],
      [a, b],
    );
    await assert.rejects(lstat(a), { code: "ENOENT" });
    assert.equal(await readFile(b, "utf8"), large);
    await check(
      "apply_patch",
      { input: patch("*** Delete File: b") },
      [["delete", "applied"]],
      [b],
    );
    await assert.rejects(lstat(b), { code: "ENOENT" });
    env.flushFile = async () => ({
      ok: false,
      error: new FileError("unknown", "sync interrupted"),
    });
    await check(
      "write_files",
      { files: [{ path: "a", mode: "create", content: original }] },
      [["create", "uncertain"]],
      [],
      /sync interrupted/,
    );
    assert.equal(await readFile(a, "utf8"), original);
    assert.equal(await readFile(other, "utf8"), "neighbor\n");

    assert.ok(chunks.length >= 6, `expected streamed progress chunks, got ${chunks.length}`);
    for (const chunk of chunks) {
      assert.equal(typeof chunk, "string");
      assert.equal(
        typeof chunk === "string" && chunk.endsWith("\n"),
        true,
        `chunk missing trailing newline: ${JSON.stringify(chunk)}`,
      );
    }
  },
);

function subject(name: Parameters<typeof buildEditingSubject>[0], args: unknown) {
  const result = buildEditingSubject(name, args);
  assert.deepEqual(copyJson(result), result);
  assert(JSON.stringify(result).length <= 1024);
  return result;
}

nodeTest("subjects retain both move paths and bound escaped, oversized, and non-BMP names", () => {
  const input = patch("*** Update File: here\n*** Move to: there");
  assert.deepEqual(subject("apply_patch", { input, preview: true }), {
    count: 1,
    paths: ["here", "there"],
    preview: true,
  });
  const moves = Array.from(
    { length: 64 },
    (_, index) =>
      `*** Update File: ${String(index).padStart(2, "0")}${"a".repeat(4094)}\n*** Move to: ${String(index).padStart(2, "0")}${"b".repeat(4094)}`,
  );
  const moved = subject("apply_patch", patch(moves.join("\n")));
  assert.equal(moved.count, 64);
  assert.match(moved.pathTail ?? "", /a+$/);
  for (const unit of ["a", "\u0001", '\r\n\t"\\', "😀", "\ud800", "\udc00"]) {
    const files = Array.from({ length: 64 }, (_, i) => ({
      path: `${i}`.padStart(2, "0") + unit.repeat(4096).slice(0, 4094),
    }));
    for (const tool of ["write_files", "replace_text"] as const) {
      const oversized = subject(tool, { files, preview: true });
      assert.equal(oversized.count, 64);
      assert.equal(oversized.preview, true);
      assert(oversized.pathTail !== undefined && oversized.pathTail.length > 0);
      assert.equal(files[0]?.path.endsWith(oversized.pathTail), true);
      const escaped = Array.from({ length: 64 }, (_, i) => ({ path: `${i}-${unit.repeat(40)}` }));
      const clipped = subject(tool, { files: escaped });
      assert.equal(clipped.count, 64);
      assert((clipped.paths?.length ?? 0) > 0);
      assert.deepEqual(
        clipped.paths,
        escaped.slice(0, clipped.paths?.length).map((file) => file.path),
      );
    }
  }
  const split = subject("write_files", {
    files: [{ path: "x".repeat(1200) + "😀" + "a".repeat(127) }],
  });
  assert.equal(split.pathTail?.isWellFormed(), true);
});

nodeTest("malformed subject inputs, including throwing accessors, yield strict empty JSON", () => {
  const broken = {
    get files(): never {
      throw new Error("unreadable");
    },
  };
  const malformed = [
    undefined,
    null,
    false,
    1,
    "not a patch",
    {},
    broken,
    { files: null },
    { files: [null] },
    { files: [{ path: 42 }] },
    { input: "*** Begin Patch" },
  ];
  for (const name of ["apply_patch", "replace_text", "write_files"] as const) {
    assert.deepEqual(
      malformed.map((args) => subject(name, args)),
      malformed.map(() => ({})),
    );
  }
});
