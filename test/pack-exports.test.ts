import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { isRecord } from "../src/editing/contracts.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

nodeTest(
  "built Node entries share queue state and one diff worker while staying lazy at startup",
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-built-graph-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const oldText = Array.from({ length: 1300 }, (_, index) => `before ${index}\n`).join("");
    await writeFile(join(cwd, "big.txt"), oldText);
    const rootUrl = pathToFileURL(join(REPO_ROOT, "dist/index.js")).href;
    const extensionUrl = pathToFileURL(join(REPO_ROOT, "dist/extensions/apply-edits.js")).href;
    const script = `
      import childProcess from "node:child_process";
      import { readFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      import workerThreads from "node:worker_threads";

      const cwd = ${JSON.stringify(cwd)};
      const workerUrls = [];
      const OriginalWorker = workerThreads.Worker;
      workerThreads.Worker = class extends OriginalWorker {
        constructor(url, options) {
          workerUrls.push(String(url));
          super(url, options);
        }
      };
      const dlopened = [];
      const originalDlopen = process.dlopen;
      process.dlopen = function patchedDlopen(moduleRef, filename, ...rest) {
        dlopened.push(String(filename));
        return originalDlopen.call(this, moduleRef, filename, ...rest);
      };
      const spawned = [];
      const originalExecFile = childProcess.execFile;
      childProcess.execFile = function patchedExecFile(file, ...rest) {
        spawned.push(String(file));
        return originalExecFile.call(this, file, ...rest);
      };
      syncBuiltinESMExports();
      const snapshot = () => ({
        workerUrls: [...workerUrls],
        dlopened: [...dlopened],
        spawned: [...spawned],
      });

      const root = await import(${JSON.stringify(rootUrl)});
      const afterRoot = snapshot();
      const { default: extension } = await import(${JSON.stringify(extensionUrl)});
      const tools = new Map();
      const handlers = new Map();
      let active = ["read", "edit", "write"];
      const builtinSource = {
        path: "builtin",
        source: "builtin",
        scope: "builtin",
        origin: "top-level",
      };
      const allTools = () => [
        { name: "read", sourceInfo: builtinSource, parameters: {} },
        { name: "edit", sourceInfo: builtinSource, parameters: {} },
        { name: "write", sourceInfo: builtinSource, parameters: {} },
        ...[...tools.values()].map((tool) => ({
          name: tool.name,
          sourceInfo: { path: "ext", source: "ext", scope: "user", origin: "top-level" },
          parameters: tool.parameters,
        })),
      ];
      extension({
        registerFlag() {},
        getFlag() { return false; },
        registerTool(tool) {
          tools.set(tool.name, tool);
          active.push(tool.name);
        },
        getAllTools: allTools,
        getActiveTools: () => [...active],
        setActiveTools(next) { active = [...next]; },
        getCommands: () => [],
        events: { emit() {} },
        on(event, handler) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
      });
      const ctx = { cwd, sessionManager: {} };
      for (const handler of handlers.get("session_start") ?? []) {
        await handler({ type: "session_start", reason: "new" }, ctx);
      }
      const afterStart = snapshot();

      const oldText = readFileSync(join(cwd, "big.txt"), "utf8");
      const newText = oldText.replaceAll(/before (\\d*7)\\n/g, "after $1\\n");
      const files = [{ path: "big.txt", content: newText, mode: "replace" }];
      const rootPreview = await root.writeFiles({ files, preview: true }, cwd);
      if (rootPreview.details.error !== undefined) {
        throw new Error("built root preview failed: " + rootPreview.details.error);
      }
      const afterRootDiff = snapshot();
      const extensionPreview = await tools
        .get("write_files")
        .execute("preview-1", { files, preview: true }, undefined, undefined, ctx);
      if (extensionPreview.isError === true) {
        throw new Error("built extension preview failed");
      }
      const afterExtensionDiff = snapshot();

      let queueCalls = 0;
      root.setDefaultMutationQueueAdapter({
        withFileMutationQueue: (_path, fn) => {
          queueCalls++;
          return fn();
        },
      });
      const edit = await tools
        .get("replace_text")
        .execute(
          "edit-1",
          {
            files: [
              {
                path: "big.txt",
                edits: [{ oldText: "before 0\\n", newText: "changed 0\\n" }],
              },
            ],
          },
          undefined,
          undefined,
          ctx,
        );
      process.stdout.write(
        JSON.stringify({
          afterRoot,
          afterStart,
          afterRootDiff,
          afterExtensionDiff,
          queueCalls,
          editIsError: edit.isError === true,
        }),
      );
    `;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, PI_OFFLINE: "1" },
    });
    assert.equal(run.error, undefined);
    assert.equal(run.status, 0, `stderr:\n${run.stderr}\nstdout:\n${run.stdout}`);
    const workerUrl = pathToFileURL(join(REPO_ROOT, "dist/diff-worker.js")).href;
    const observed: unknown = JSON.parse(run.stdout);
    assert.deepEqual(observed, {
      afterRoot: { workerUrls: [], dlopened: [], spawned: [] },
      afterStart: { workerUrls: [], dlopened: [], spawned: [] },
      afterRootDiff: { workerUrls: [workerUrl], dlopened: [], spawned: [] },
      afterExtensionDiff: { workerUrls: [workerUrl, workerUrl], dlopened: [], spawned: [] },
      queueCalls: 1,
      editIsError: false,
    });
    assert.equal((await readFile(join(cwd, "big.txt"), "utf8")).startsWith("changed 0\n"), true);
  },
);

nodeTest("package exports point at emitted declarations and built entries", async () => {
  const parsed: unknown = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8"));
  if (!isRecord(parsed) || !isRecord(parsed.exports)) {
    throw new Error("package.json must define package exports");
  }
  assert.deepEqual(parsed.exports["."], {
    types: "./dist/src/index.d.ts",
    import: "./dist/index.js",
  });
  assert.deepEqual(parsed.exports["./durable"], {
    types: "./dist/src/durable/index.d.ts",
    import: "./dist/durable/index.js",
  });
  assert.deepEqual(parsed.exports["./roam/contract"], {
    types: "./dist/roam/contract.d.ts",
    import: "./dist/roam/contract.js",
  });
  for (const path of [
    "dist/src/index.d.ts",
    "dist/src/durable/index.d.ts",
    "dist/roam/contract.d.ts",
    "dist/index.js",
    "dist/durable/index.js",
    "dist/roam/contract.js",
  ]) {
    assert.equal((await stat(join(REPO_ROOT, path))).isFile(), true, path);
  }
});
