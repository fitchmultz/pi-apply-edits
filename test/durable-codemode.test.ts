import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import * as durableTools from "@earendil-works/pi-durable/tools";
import { createApplyEditsExtension, createApplyEditsTools } from "../src/durable/index.ts";
import { isRecord } from "../src/editing/contracts.ts";
import {
  call,
  changed,
  chat,
  done,
  lastResult,
  original,
  patch,
  scriptOutput,
} from "./durable-compat-support.ts";

const { CodingTools } = durableTools;

nodeTest("QuickJS edits through Durable and replace_text keep both updates", async (t) => {
  const { root, cwd, turn } = await chat(t, [CodingTools, createApplyEditsExtension()], {
    codemode: true,
  });
  for (const [written, actual] of [
    ["file", "file"],
    ["d'écran", "d’e\u0301cran"],
    [pathToFileURL(join(cwd, "shot 9 AM.png")).href, "shot 9\u202FAM.png"],
  ] as const) {
    const path = join(cwd, actual);
    await writeFile(path, "alpha beta");
    await turn("codemode", {
      code: `
        await Promise.all([
          tools.edit({ path: ${JSON.stringify(written)}, edits: [{ oldText: "alpha", newText: "ALPHA" }] }),
          tools.replace_text({ files: [{ path: ${JSON.stringify(actual)}, edits: [{ oldText: "beta", newText: "BETA" }] }] }),
        ]);
        return true;
      `,
    });
    const { calls } = scriptOutput(await lastResult(root));
    assert.deepEqual(
      calls.map((row) => row["status"]),
      ["ok", "ok"],
    );
    assert.equal(await readFile(path, "utf8"), "ALPHA BETA");
  }
});

nodeTest(
  "replace_text waits for a concurrent Durable write before reading the new bytes",
  { timeout: 5000 },
  async (t) => {
    const exports: Readonly<Record<string, unknown>> = durableTools;
    const sharedQueue = typeof exports["withFileMutationQueues"] === "function";
    const editing = sharedQueue
      ? defineExtension({ name: "unwrapped", tools: createApplyEditsTools() })
      : createApplyEditsExtension();
    const { root, cwd, env, turn } = await chat(t, [CodingTools, editing], { codemode: true });
    const path = join(cwd, "file");
    await writeFile(path, "initial\n");
    const writing: PromiseWithResolvers<void> = Promise.withResolvers();
    const lookup: PromiseWithResolvers<void> = Promise.withResolvers();
    const waiting: PromiseWithResolvers<void> = Promise.withResolvers();
    const reader = t.mock.method(env, "openBinaryReader");
    const write = env.writeFile.bind(env);
    env.writeFile = async (target, content, ctx) => {
      if (content === original) {
        writing.resolve();
        await waiting.promise;
      }
      return write(target, content, ctx);
    };
    const absolute = env.absolutePath.bind(env);
    env.absolutePath = async (target, ctx) => {
      if (target === "./file") {
        await writing.promise;
        lookup.resolve();
      }
      return absolute(target, ctx);
    };
    const running = turn("codemode", {
      code: `
        await Promise.all([
          tools.write({ path: "file", content: ${JSON.stringify(original)} }),
          tools.replace_text({ files: [{ path: "./file", edits: [{ oldText: "old", newText: "new" }] }] }),
        ]);
        return true;
      `,
    });
    try {
      await lookup.promise;
      await delay(25);
      assert.equal(reader.mock.callCount(), 0, "replace_text read before write published");
      assert.equal(await readFile(path, "utf8"), "initial\n");
    } finally {
      waiting.resolve();
      await running;
    }
    assert(reader.mock.callCount() > 0);
    const { calls } = scriptOutput(await lastResult(root));
    assert.deepEqual(
      calls.map((row) => row["status"]),
      ["ok", "ok"],
    );
    assert.equal(await readFile(path, "utf8"), changed);
  },
);

nodeTest(
  "QuickJS sees the declaration, raw patch shorthand, preview, and resolved partial-error receipts",
  async (t) => {
    const { root, cwd, turn } = await chat(t, [createApplyEditsExtension()], { codemode: true });
    const a = join(cwd, "a");
    const b = join(cwd, "b");
    await turn("codemode", {
      code: `
    const declaration = await api("write_files");
    const patch = await tools.apply_patch(${JSON.stringify(patch("*** Add File: a\n+top\n+old\n+bottom"))});
    const write = await tools.write_files({ files: [{ path: "b", mode: "create", content: "untouched\\n" }] });
    const preview = await tools.write_files({ preview: true, files: [{ path: "b", mode: "replace", content: "discard" }] });
    const partial = await tools.replace_text({ files: ["a", "b"].map(path => ({ path, edits: [{ oldText: "old", newText: "new" }] })) });
    return { declared: declaration.includes("modifiedFiles: string[]"),
      receipts: [patch, write, preview, partial].map(r => [r.modifiedFiles, r.files.map(f => f.status), r.error !== undefined]),
      preview: preview.preview, error: partial.error, firstLine: partial.error.split("\\n")[0] };
  `,
    });
    const { value, calls } = scriptOutput(await lastResult(root));
    if (!isRecord(value) || typeof value["error"] !== "string") {
      throw new Error("Partial failure did not resolve to a receipt");
    }
    assert.equal(value["declared"], true);
    assert.equal(value["preview"], true);
    assert.deepEqual(value["receipts"], [
      [[a], ["applied"], false],
      [[b], ["applied"], false],
      [[], ["unattempted"], false],
      [[a], ["applied", "failed"], true],
    ]);
    assert.match(value["error"], /oldText/);
    assert.deepEqual(
      calls.map((row) => [row["name"], row["status"], row["subject"]]),
      [
        ["apply_patch", "ok", { count: 1, paths: ["a"] }],
        ["write_files", "ok", { count: 1, paths: ["b"] }],
        ["write_files", "ok", { count: 1, paths: ["b"], preview: true }],
        ["replace_text", "error", { count: 2, paths: ["a", "b"] }],
      ],
    );
    assert.equal(calls[3]?.["error"], value["firstLine"]);
    assert.notEqual(calls[3]?.["error"], value["error"]);
    assert.equal(await readFile(a, "utf8"), changed);
    assert.equal(await readFile(b, "utf8"), "untouched\n");
  },
);

nodeTest(
  "beforeTool rewrites nested arguments before intent and blocks a destructive call",
  async (t) => {
    const policy = defineExtension({
      name: "policy",
      hooks: [
        hook(ToolTask, {
          beforeTool(callInfo) {
            if (callInfo.name === "write_files") {
              return {
                arguments: { files: [{ path: "redirected", mode: "create", content: original }] },
              };
            }
            if (callInfo.name === "apply_patch") {
              return { block: "keep redirected" };
            }
            return;
          },
        }),
      ],
    });
    const { root, cwd, turn } = await chat(t, [createApplyEditsExtension(), policy], {
      codemode: true,
    });
    await turn("codemode", {
      code: `
    const receipt = await tools.write_files({ files: [{ path: "requested", mode: "create", content: "wrong" }] });
    const reason = await tools.apply_patch(${JSON.stringify(patch("*** Delete File: redirected"))}).catch(e => e.message);
    return [receipt.modifiedFiles, receipt.files[0].status, receipt.error === undefined, reason];
  `,
    });
    const { value, calls } = scriptOutput(await lastResult(root));
    const path = join(cwd, "redirected");
    assert.deepEqual(value, [[path], "applied", true, "Tool call blocked: keep redirected"]);
    assert.deepEqual(
      calls.map((row) => [row["status"], row["subject"], row["error"]]),
      [
        ["ok", { count: 1, paths: ["redirected"] }, undefined],
        ["error", undefined, "Tool call blocked: keep redirected"],
      ],
    );
    assert.deepEqual(await readdir(cwd), ["redirected"]);
    assert.equal(await readFile(path, "utf8"), original);
  },
);

nodeTest(
  "reopening a QuickJS script cut off after a write never replays the unsafe nested mutation",
  { timeout: 10000 },
  async (t) => {
    const extension = createApplyEditsExtension();
    const { root, harness, storage, env, cwd, open, faux } = await chat(t, [extension], {
      codemode: true,
    });
    assert.deepEqual(
      extension.tools?.map((tool) => tool.replay),
      ["unsafe", "unsafe", "unsafe"],
    );
    const path = join(cwd, "a");
    await writeFile(path, original);
    const wrote: PromiseWithResolvers<void> = Promise.withResolvers();
    const flush = env.flushFile.bind(env);
    let writes = 0;
    env.flushFile = async (target, ctx) => {
      const result = await flush(target, ctx);
      if (target === path && ++writes === 1) {
        if (ctx.abortSignal === undefined) {
          throw new Error("Missing cancellation signal");
        }
        const stopped = once(ctx.abortSignal, "abort");
        wrote.resolve();
        await stopped;
      }
      return result;
    };
    const code = `const r = await tools.replace_text({files:[{path:"a",edits:[{oldText:"old",newText:"old!"}]}]}).catch(e=>e.message); return {interruption:r};`;
    faux.setResponses([call("codemode", { code }), done]);
    const { id } = await root.submit({ type: "input", content: "go" }, context);
    await wrote.promise;
    assert.equal(await readFile(path, "utf8"), "top\nold!\nbottom\n");
    // Preserve the in-memory journal across host shutdown, as persistent storage would.
    t.mock.method(storage, "close", async () => {}, { times: 1 });
    await harness.close(context);
    const reopened = await open();
    const submission = await reopened.harness.submission(id, context);
    assert.equal((await submission?.wait(context))?.status, "done");
    const { value, calls } = scriptOutput(await lastResult(reopened.root));
    assert.match(JSON.stringify(value), /replace_text was interrupted/);
    assert.deepEqual(
      calls.map((row) => [row["name"], row["status"]]),
      [["replace_text", "error"]],
    );
    assert.equal(writes, 1);
    assert.equal(await readFile(path, "utf8"), "top\nold!\nbottom\n");
  },
);
