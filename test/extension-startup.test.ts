import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test as nodeTest } from "node:test";

nodeTest("startup defers native addons and subprocesses until the first edit", async (t) => {
  const dlopen = t.mock.method(process, "dlopen");
  const execFile = t.mock.method(childProcess, "execFile");
  syncBuiltinESMExports();
  try {
    const { harness } = await import("./extension-harness.ts");
    const { session, tools } = await harness(t);
    const runner = session.extensionRunner;
    await runner.emit({ type: "session_start", reason: "new" });
    assert.equal(dlopen.mock.callCount(), 0);
    assert.equal(execFile.mock.callCount(), 0);

    await t.test(
      "macOS arm64 loads its addon once without spawning subprocesses",
      {
        skip: process.platform !== "darwin" || process.arch !== "arm64",
      },
      async () => {
        const replace = tools.get("replace_text");
        assert(replace);
        const ctx = runner.createToolContext("edit", undefined);
        const path = join(ctx.cwd, "sample.txt");
        await writeFile(path, "before\n");
        for (const [before, after] of [
          ["before", "after"],
          ["after", "final"],
        ] as const) {
          const result = await replace.execute(
            after,
            {
              files: [{ path, edits: [{ oldText: before, newText: after }] }],
            },
            undefined,
            undefined,
            ctx,
          );
          assert.equal(result.isError, false);
          assert.equal(await readFile(path, "utf8"), `${after}\n`);
          assert.equal(execFile.mock.callCount(), 0);
          assert.equal(dlopen.mock.callCount(), 1);
          assert.match(String(dlopen.mock.calls[0]?.arguments[1]), /darwin-arm64\.node$/u);
        }
      },
    );
  } finally {
    execFile.mock.restore();
    dlopen.mock.restore();
    syncBuiltinESMExports();
  }
});
