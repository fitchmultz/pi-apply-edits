import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { FileError } from "@earendil-works/pi-durable/env";
import type { EditingExecution } from "../src/editing/contracts.ts";
import { applyPatchInEnv, replaceTextInEnv, writeFilesInEnv } from "../src/env/apply-edits.ts";
import { runEnvToolExecution } from "../src/env/tool-runner.ts";
import { createDefaultEnvContext, type EnvExecutionEnv } from "../src/env/types.ts";
import {
  bytesEqual,
  flushDirectories,
  isDefinitePreWriteError,
  readRegularFileBytes,
} from "../src/env/fs-io.ts";
import { formatIndexedNoWriteError } from "../src/env/planning.ts";
import {
  after,
  before,
  edit,
  move,
  overrideEnv,
  patch,
  receipt,
  setup,
  type EnvOverrides,
} from "./env-engine-support.ts";

nodeTest("targeted edits and whole-file replacements retain executable mode", async (t) => {
  const { env, cwd } = await setup(t);
  const path = join(cwd, "script");
  const script = (word: string) => `#!/bin/sh\necho ${word}\nexit 0\n`;
  await writeFile(path, script("old"));
  await chmod(path, 0o755);
  receipt(await replaceTextInEnv(env, { files: [edit(path)] }), ["applied"], [path]);
  assert.equal((await stat(path)).mode & 0o777, 0o755);
  assert.equal(await readFile(path, "utf8"), script("new"));
  receipt(
    await writeFilesInEnv(env, {
      files: [{ path, mode: "replace", content: script("rewritten") }],
    }),
    ["applied"],
    [path],
  );
  assert.equal((await stat(path)).mode & 0o777, 0o755);
  assert.equal(await readFile(path, "utf8"), script("rewritten"));
});

// Official 1.12.0 lacks mode. Supply the same remote metadata on entry and reader snapshots.
async function setupMode(t: nodeTest.TestContext, mode?: number) {
  const fixture = await setup(t);
  const { local, cwd } = fixture;
  const src = join(cwd, "src");
  await writeFile(src, before);
  const metadata = { mode };
  const info = local.fileInfo.bind(local);
  function withMode(result: Awaited<ReturnType<typeof info>>) {
    if (!result.ok || result.value.path !== src) {
      return result;
    }
    const { path, name, kind, size, mtimeMs } = result.value;
    const value = { path, name, kind, size, mtimeMs };
    return {
      ...result,
      value: metadata.mode === undefined ? value : { ...value, mode: metadata.mode },
    };
  }
  local.fileInfo = async (...args) => withMode(await info(...args));
  const open = local.openBinaryReader.bind(local);
  local.openBinaryReader = async (...args) => {
    const opened = await open(...args);
    if (opened.ok) {
      const readerInfo = opened.value.info.bind(opened.value);
      opened.value.info = async (context) => withMode(await readerInfo(context));
    }
    return opened;
  };
  return { ...fixture, src, metadata };
}

for (const mode of [0o4755, 0o2755, 0o6755]) {
  nodeTest(`mode 0o${mode.toString(8)} blocks the entire replacement batch`, async (t) => {
    const { env, cwd, src, publications } = await setupMode(t, mode);
    const peer = join(cwd, "peer");
    await writeFile(peer, before);
    function refused(result: EditingExecution) {
      receipt(result, ["unattempted", "failed"], [], /setuid or setgid/);
      assert.equal(
        result.details.error,
        "files[1]: Refusing to replace setuid or setgid file src. No changes were written.",
      );
    }
    for (const match of ["old", "missing"]) {
      refused(await replaceTextInEnv(env, { files: [edit(peer), edit(src, match)] }));
    }
    refused(
      await writeFilesInEnv(env, {
        files: [peer, src].map((path) => ({ path, mode: "replace", content: after })),
      }),
    );
    for (const change of [
      "@@\n-old\n+new",
      "@@\n-missing\n+new",
      "*** Move to: dst\n@@\n-old\n+new",
      "*** Move to: dst\n@@\n-old\n+old",
      "*** Move to: dst\n@@\n-missing\n+new",
    ]) {
      refused(
        await applyPatchInEnv(
          env,
          patch(`*** Update File: peer\n@@\n-old\n+new\n*** Update File: src\n${change}`),
        ),
      );
    }
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(peer, "utf8"), before);
    assert.equal(await readFile(src, "utf8"), before);
    await assert.rejects(lstat(join(cwd, "dst")), { code: "ENOENT" });
  });
}

nodeTest(
  "set-ID files allow previews, byte-identical updates, pure moves, and deletes",
  async (t) => {
    const { env, cwd, src, publications } = await setupMode(t, 0o6755);
    const dst = join(cwd, "dst");
    receipt(
      await replaceTextInEnv(env, { preview: true, files: [edit(src)] }),
      ["unattempted"],
      [],
    );
    receipt(
      await writeFilesInEnv(env, {
        preview: true,
        files: [{ path: src, mode: "replace", content: after }],
      }),
      ["unattempted"],
      [],
    );
    receipt(await applyPatchInEnv(env, move, true), ["unattempted"], []);
    receipt(
      await applyPatchInEnv(env, patch("*** Update File: src\n@@\n-old\n+new"), true),
      ["unattempted"],
      [],
    );
    receipt(
      await writeFilesInEnv(env, { files: [{ path: src, mode: "replace", content: before }] }),
      ["unchanged"],
      [],
    );
    receipt(
      await applyPatchInEnv(env, patch("*** Update File: src\n@@\n-old\n+old")),
      ["unchanged"],
      [],
    );
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(src, "utf8"), before);
    receipt(
      await applyPatchInEnv(env, patch("*** Update File: src\n*** Move to: dst")),
      ["applied"],
      [src, dst],
    );
    assert.equal(await readFile(dst, "utf8"), before);
    await assert.rejects(lstat(src), { code: "ENOENT" });
    await writeFile(src, before);
    receipt(await applyPatchInEnv(env, patch("*** Delete File: src")), ["applied"], [src]);
    await assert.rejects(lstat(src), { code: "ENOENT" });
  },
);

for (const mode of [0o1755, 0o444]) {
  nodeTest(`mode 0o${mode.toString(8)} leaves write permission to the host`, async (t) => {
    const { env, src } = await setupMode(t, mode);
    receipt(await replaceTextInEnv(env, { files: [edit(src)] }), ["applied"], [src]);
    assert.equal(await readFile(src, "utf8"), after);
  });
}

nodeTest("a remote chmod during a binary read invalidates the snapshot", async (t) => {
  const { env, local, src, metadata, publications } = await setupMode(t, 0o644);
  const open = local.openBinaryReader.bind(local);
  local.openBinaryReader = async (...args) => {
    const opened = await open(...args);
    if (opened.ok) {
      const read = opened.value.read.bind(opened.value);
      opened.value.read = (...params) => {
        metadata.mode = 0o600;
        return read(...params);
      };
    }
    return opened;
  };
  receipt(
    await replaceTextInEnv(env, { files: [edit(src)] }),
    ["failed"],
    [],
    /changed while it was being read: src\. Re-read and retry/,
  );
  assert.deepEqual(publications(), []);
  assert.equal(await readFile(src, "utf8"), before);
});

for (const [operation, body] of [
  ["edit", "*** Update File: src\n@@\n-old\n+new"],
  ["move", "*** Update File: src\n*** Move to: dst"],
  ["delete", "*** Delete File: src"],
] as const) {
  nodeTest(`a remote chmod after planning stops ${operation} before publication`, async (t) => {
    const { env, src, cwd, metadata, publications } = await setupMode(t, 0o644);
    const result = await applyPatchInEnv(env, patch(body), false, {
      onProgress(summary) {
        if (summary.startsWith("Publishing")) {
          metadata.mode = 0o600;
        }
      },
    });
    receipt(result, ["failed"], [], new RegExp(`changed on disk during ${operation}`));
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(src, "utf8"), before);
    await assert.rejects(lstat(join(cwd, "dst")), { code: "ENOENT" });
  });
}

for (const phase of ["flush", "failed rename"]) {
  for (const mode of [0o644, 0o4755]) {
    nodeTest(`edited moves refuse mode 0o${mode.toString(8)} after ${phase}`, async (t) => {
      const { env, local, src, cwd, metadata, publications } = await setupMode(t, 0o600);
      const flush = local.flushFile.bind(local);
      if (phase === "flush") {
        local.flushFile = async (...args) => {
          const result = await flush(...args);
          metadata.mode = mode;
          return result;
        };
      } else {
        local.renameFile = async () => {
          metadata.mode = mode;
          return { ok: false, error: new FileError("permission_denied", "rename refused") };
        };
      }
      const result = await applyPatchInEnv(env, move);
      receipt(result, ["uncertain"], [], mode === 0o4755 ? /setuid or setgid/ : /mode changed/i);
      assert.doesNotMatch(result.summary, /No changes were written/);
      assert.deepEqual(publications(), [
        ["writeFile", src],
        ["flushFile", src],
        ...(phase === "flush" ? [] : [["renameFile", src]]),
      ]);
      assert.equal(await readFile(src, "utf8"), after);
      await assert.rejects(lstat(join(cwd, "dst")), { code: "ENOENT" });
    });
  }
}

nodeTest("official environments without mode or os can replace a file", async (t) => {
  const { env, local, src } = await setupMode(t);
  Reflect.deleteProperty(local, "os");
  const official: EnvExecutionEnv = env;
  const info = await official.fileInfo(src, createDefaultEnvContext());
  assert(info.ok);
  assert.equal(info.value.mode, undefined);
  assert.equal(official.os, undefined);
  receipt(await replaceTextInEnv(official, { files: [edit(src)] }), ["applied"], [src]);
  assert.equal(await readFile(src, "utf8"), after);
});

nodeTest(
  "a newer on-disk version between planning and publication is not overwritten",
  async (t) => {
    const { env, local, cwd, publications } = await setup(t);
    const path = join(cwd, "a");
    await writeFile(path, before);
    const open = local.openBinaryReader.bind(local);
    const newer = "external version\n";
    let opens = 0;
    local.openBinaryReader = async (...args) => {
      opens += 1;
      if (opens === 2) {
        await writeFile(path, newer);
      }
      return open(...args);
    };
    receipt(
      await replaceTextInEnv(env, { files: [edit(path)] }),
      ["failed"],
      [],
      /changed on disk/i,
    );
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(path, "utf8"), newer);
  },
);

for (const code of [
  "permission_denied",
  "aborted",
  "unknown",
  "transport",
  "is_directory",
] as const) {
  nodeTest(`the pre-write read distinguishes ${code} from other failures`, async (t) => {
    const { env, local, cwd, publications } = await setup(t);
    const path = join(cwd, "a");
    await writeFile(path, before);
    const open = local.openBinaryReader.bind(local);
    let opens = 0;
    local.openBinaryReader = async (...args) => {
      opens++;
      if (opens !== 2) {
        return open(...args);
      }
      if (code === "transport") {
        throw new Error("recheck failed");
      }
      return { ok: false, error: new FileError(code, "recheck failed") };
    };
    receipt(
      await replaceTextInEnv(env, { files: [edit(path)] }),
      ["failed"],
      [],
      code === "is_directory" ? /changed on disk during edit/ : /recheck failed/,
    );
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(path, "utf8"), before);
  });
}

nodeTest("failed file sync leaves bytes on disk but no verified paths", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "a");
  await writeFile(path, before);
  local.flushFile = async () => ({ ok: false, error: new FileError("unknown", "lost sync") });
  const result = await runEnvToolExecution("replace_text", { files: [edit(path)] }, { env });
  assert.equal(result.isError, true);
  assert.match(result.details.error ?? "", /lost sync/);
  assert.deepEqual(
    result.details.files.map((file) => file.status),
    ["uncertain"],
  );
  assert.deepEqual(result.details.modifiedFiles, []);
  assert.equal(await readFile(path, "utf8"), after);
});

nodeTest("a rejected write after publication leaves the target uncertain", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "a");
  await writeFile(path, before);
  const write = local.writeFile.bind(local);
  local.writeFile = async (...args) => {
    await write(...args);
    throw new Error("write response lost");
  };
  receipt(
    await replaceTextInEnv(env, { files: [edit(path)] }),
    ["uncertain"],
    [],
    /write response lost/,
  );
  assert.equal(await readFile(path, "utf8"), after);
});

nodeTest("a rejected remove after publication leaves the target uncertain", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "a");
  await writeFile(path, before);
  const remove = local.remove.bind(local);
  local.remove = async (...args) => {
    await remove(...args);
    throw new Error("delete response lost");
  };
  receipt(
    await applyPatchInEnv(env, patch("*** Delete File: a")),
    ["uncertain"],
    [],
    /delete response lost/,
  );
  await assert.rejects(lstat(path), { code: "ENOENT" });
});

for (const method of ["flushFile", "flushDir"] as const) {
  nodeTest(`a rejected ${method} leaves the written file uncertain`, async (t) => {
    const { env, local, cwd } = await setup(t);
    const path = join(cwd, "a");
    await writeFile(path, before);
    local[method] = async () => {
      throw new Error("transport dropped");
    };
    const result = await replaceTextInEnv(env, { files: [edit(path)] });
    receipt(result, ["uncertain"], [], /transport dropped/);
    assert.equal(await readFile(path, "utf8"), after);
  });
}

nodeTest("unsupported directory sync warns without retracting the committed edit", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "a");
  local.flushDir = async () => ({
    ok: false,
    error: new FileError("not_supported", "no directory sync"),
  });
  const result = await runEnvToolExecution(
    "write_files",
    { files: [{ path, mode: "create", content: before }] },
    { env },
  );
  assert.equal(result.isError, false);
  assert.equal(result.details.error, undefined);
  assert.deepEqual(
    result.details.files.map((file) => file.status),
    ["applied"],
  );
  assert.deepEqual(result.details.modifiedFiles, [path]);
  assert.match(result.details.files[0]?.warnings.join(" ") ?? "", /flushDir.*not supported/);
  assert.equal(await readFile(path, "utf8"), before);
});

nodeTest(
  "edited moves flush complete content before publishing with the source mode",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const src = join(cwd, "src");
    const dst = join(cwd, "dst");
    const script = "#!/bin/sh\nold\n";
    await writeFile(src, script);
    await chmod(src, 0o755);
    const original = await stat(src);
    receipt(await applyPatchInEnv(env, move), ["applied"], [src, dst]);
    assert.deepEqual(publications(), [
      ["writeFile", src],
      ["flushFile", src],
      ["renameFile", src],
      ["flushDir", cwd],
    ]);
    const moved = await stat(dst);
    assert.equal(moved.mode & 0o777, 0o755);
    assert.equal(moved.ino, original.ino);
    assert.equal(await readFile(dst, "utf8"), "#!/bin/sh\nnew\n");
    await assert.rejects(lstat(src), { code: "ENOENT" });
  },
);

nodeTest("a pure move whose rename throws reports uncertain paths", async (t) => {
  const { env, local, cwd } = await setup(t);
  const src = join(cwd, "src");
  const dst = join(cwd, "dst");
  await writeFile(src, before);
  local.renameFile = async () => {
    throw new Error("rename exploded");
  };
  const result = await applyPatchInEnv(env, patch("*** Update File: src\n*** Move to: dst"));
  receipt(result, ["uncertain"], [], /rename exploded/);
  assert.equal(await readFile(src, "utf8"), before);
  await assert.rejects(lstat(dst), { code: "ENOENT" });
});

for (const fault of ["write", "partial", "flush", "rename", "rollback"] as const) {
  nodeTest(
    `edited move restores the source or reports uncertainty after failed ${fault}`,
    async (t) => {
      const { env, local, cwd } = await setup(t);
      const src = join(cwd, "src");
      await writeFile(src, before);
      await chmod(src, 0o600);
      const failure = { ok: false, error: new FileError("unknown", "fault") } as const;
      const write = local.writeFile.bind(local);
      const flush = local.flushFile.bind(local);
      if (fault === "write" || fault === "partial") {
        local.writeFile = async () => {
          local.writeFile = write;
          if (fault === "partial") {
            await writeFile(src, "partial");
          }
          return failure;
        };
      } else if (fault === "flush") {
        local.flushFile = async () => {
          local.flushFile = flush;
          return failure;
        };
      } else {
        local.renameFile = async () => {
          if (fault === "rollback") {
            local.writeFile = async () => failure;
          }
          return failure;
        };
      }
      receipt(
        await applyPatchInEnv(env, move),
        [fault === "rollback" || fault === "partial" ? "uncertain" : "failed"],
        [],
        /fault/,
      );
      assert.deepEqual(await readdir(cwd), ["src"]);
      const expected = fault === "partial" ? "partial" : before;
      assert.equal(await readFile(src, "utf8"), fault === "rollback" ? after : expected);
      assert.equal((await stat(src)).mode & 0o777, 0o600);
    },
  );
}

for (const sync of ["failed", "successful"] as const) {
  nodeTest(
    `a ${sync} source flush never moves or rolls back an external replacement`,
    async (t) => {
      const { env, local, cwd } = await setup(t);
      const src = join(cwd, "src");
      await writeFile(src, before);
      const flush = local.flushFile.bind(local);
      local.flushFile = async (...args) => {
        local.flushFile = flush;
        const result = await flush(...args);
        await writeFile(src, "external replacement");
        return sync === "successful"
          ? result
          : { ok: false, error: new FileError("unknown", "lost sync") };
      };
      receipt(
        await applyPatchInEnv(env, move),
        ["uncertain"],
        [],
        sync === "successful" ? /changed/ : /lost sync.*changed/,
      );
      assert.deepEqual(await readdir(cwd), ["src"]);
      assert.equal(await readFile(src, "utf8"), "external replacement");
    },
  );
}

nodeTest(
  "failed edited move preserves created destination directories and discloses them",
  async (t) => {
    const { env, local, cwd, publications } = await setup(t);
    const src = join(cwd, "src");
    await writeFile(src, before);
    local.renameFile = async () => ({
      ok: false,
      error: new FileError("unknown", "fault"),
    });
    const result = await applyPatchInEnv(
      env,
      patch("*** Update File: src\n*** Move to: deep/nested/dst\n@@\n-old\n+new"),
    );
    receipt(
      result,
      ["failed"],
      [],
      /fault.*Destination directories were left in place: .*deep.*nested/,
    );
    assert.equal(await readFile(src, "utf8"), before);
    assert.deepEqual(await readdir(join(cwd, "deep")), ["nested"]);
    assert.deepEqual(await readdir(join(cwd, "deep", "nested")), []);
    assert(!publications().some(([method]) => method === "remove"));
  },
);

nodeTest(
  "respelling listing failure reports the move as uncertain without claiming the modified path",
  async (t) => {
    const { env, local, cwd } = await setup(t);
    const src = join(cwd, "src");
    const dst = join(cwd, "SRC");
    await writeFile(src, before);
    const info = local.fileInfo.bind(local);
    const canonical = local.canonicalPath.bind(local);
    local.fileInfo = async (path, context) => {
      if (path === dst) {
        const result = await info(src, context);
        return result.ok
          ? { ok: true, value: { ...result.value, name: "SRC", path: dst } }
          : result;
      }
      return info(path, context);
    };
    local.canonicalPath = async (path, context) =>
      path === dst ? canonical(src, context) : canonical(path, context);
    local.listDir = async () => ({
      ok: false as const,
      error: new FileError("unknown", "listing denied"),
    });
    const result = await applyPatchInEnv(
      env,
      patch("*** Update File: src\n*** Move to: SRC\n@@\n-old\n+new"),
    );
    receipt(result, ["uncertain"], [], /could not be verified.*listing denied/);
    assert.equal(await readFile(dst, "utf8"), after);
  },
);

nodeTest("nested creates and moves sync every new directory and the existing parent", async (t) => {
  const { env, cwd, publications, calls, local } = await setup(t);
  const path = join(cwd, "a", "b", "c.txt");
  receipt(
    await applyPatchInEnv(env, patch("*** Add File: a/b/c.txt\n+hello")),
    ["applied"],
    [path],
  );
  assert.deepEqual(publications().slice(-3), [
    ["flushDir", dirname(path)],
    ["flushDir", join(cwd, "a")],
    ["flushDir", cwd],
  ]);
  calls.length = 0;
  local.flushDir = async () => ({
    ok: false,
    error: new FileError("not_supported", "unsupported"),
  });
  const dst = join(cwd, "x", "y", "dst");
  const result = await applyPatchInEnv(
    env,
    patch("*** Update File: a/b/c.txt\n*** Move to: x/y/dst"),
  );
  receipt(result, ["applied"], [path, dst]);
  assert.deepEqual(publications().slice(-4), [
    ["flushDir", dirname(dst)],
    ["flushDir", join(cwd, "x")],
    ["flushDir", cwd],
    ["flushDir", dirname(path)],
  ]);
  assert.equal(result.details.files[0]?.warnings.length, 1);
  assert.equal(await readFile(dst, "utf8"), "hello\n");
});

nodeTest("a stale pure move creates no destination directories", async (t) => {
  const { env, cwd, publications, local } = await setup(t);
  const src = join(cwd, "src");
  await writeFile(src, before);
  const info = local.fileInfo.bind(local);
  const result = await applyPatchInEnv(
    env,
    patch("*** Update File: src\n*** Move to: x/y/dst"),
    false,
    {
      onProgress(summary) {
        if (summary.startsWith("Publishing")) {
          local.fileInfo = async (...args) => {
            local.fileInfo = info;
            await writeFile(src, "newer");
            return info(...args);
          };
        }
      },
    },
  );
  receipt(result, ["failed"], [], /changed on disk/);
  assert.deepEqual(publications(), []);
  assert.deepEqual(await readdir(cwd), ["src"]);
  assert.equal(await readFile(src, "utf8"), "newer");
});

nodeTest(
  "bytesEqual uses zero-copy Buffer fast path when available and DataView fallback without Buffer",
  () => {
    const backing = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const sliceA = backing.subarray(1, 10);
    const sliceB = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const sliceDiff = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 0]);
    const origBuffer = globalThis.Buffer;
    let fastCalls = 0;
    const origFrom = origBuffer.from.bind(origBuffer);
    const wrappedBuffer = new Proxy(origBuffer, {
      get(target, prop): unknown {
        if (prop === "from") {
          return (...args: Parameters<typeof origBuffer.from>) => {
            fastCalls += 1;
            return origFrom(...args);
          };
        }
        return Reflect.get(target, prop);
      },
    });
    try {
      Reflect.set(globalThis, "Buffer", wrappedBuffer);
      assert.equal(bytesEqual(sliceA, sliceB), true);
      assert.equal(bytesEqual(sliceA, sliceDiff), false);
      assert.equal(fastCalls, 2);
      Reflect.set(globalThis, "Buffer", undefined);
      assert.equal(bytesEqual(new Uint8Array(0), new Uint8Array(0)), true);
      for (const length of [1, 3, 4, 7, 9]) {
        const left = backing.subarray(1, 1 + length);
        const right = new Uint8Array(left);
        assert.equal(bytesEqual(left, right), true, `equal length ${length}`);
        right[length - 1] = (right[length - 1] ?? 0) ^ 0xff;
        assert.equal(bytesEqual(left, right), false, `unequal length ${length}`);
      }
    } finally {
      Reflect.set(globalThis, "Buffer", origBuffer);
    }
  },
);

nodeTest(
  "isDefinitePreWriteError includes not_found and readRegularFileBytes closes with cleanup context",
  async (t) => {
    assert.equal(isDefinitePreWriteError("not_found"), true);
    const { env, cwd, local } = await setup(t);
    local.writeFile = async () => ({ ok: false, error: new FileError("not_found", "missing") });
    const missingWrite = await writeFilesInEnv(env, {
      files: [{ path: "x.txt", content: "hi", mode: "create" }],
    });
    receipt(missingWrite, ["failed"], [], /missing/);
    const controller = new AbortController();
    let closeSignal: AbortSignal | undefined = controller.signal;
    const readerEnv = overrideEnv(local, {
      openBinaryReader: async (path) => ({
        ok: true,
        value: {
          info: async () => ({
            ok: true,
            value: { name: "x.txt", path, kind: "file", size: 4, mtimeMs: 1 },
          }),
          read: async () => {
            controller.abort(new Error("aborted during read"));
            return { ok: false, error: new FileError("unknown", "primary read boom") };
          },
          close: async (ctx) => {
            closeSignal = ctx.abortSignal;
            throw new Error("secondary close boom");
          },
        },
      }),
    });
    await assert.rejects(
      readRegularFileBytes(
        readerEnv,
        join(cwd, "x.txt"),
        "x.txt",
        createDefaultEnvContext(controller.signal),
      ),
      /primary read boom/,
    );
    assert.equal(closeSignal, undefined);
  },
);

nodeTest(
  "assertRegularFileCurrent treats invalid open errors as file conflicts unless aborted",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const path = join(cwd, "swap.txt");
    await writeFile(path, before);
    const origOpen = local.openBinaryReader.bind(local);
    const origInfo = local.fileInfo.bind(local);
    let opens = 0;
    local.openBinaryReader = async (target, opts, ctx) => {
      opens += 1;
      if (opens === 2) {
        return { ok: false, error: new FileError("invalid", "FIFO device") };
      }
      return origOpen(target, opts, ctx);
    };
    local.fileInfo = async (target, ctx) => {
      if (opens === 2) {
        return { ok: false, error: new FileError("not_found", "fifo") };
      }
      return origInfo(target, ctx);
    };
    const swapped = await replaceTextInEnv(env, { files: [edit("swap.txt")] });
    receipt(swapped, ["failed"], [], /File changed on disk during edit/);
    assert.equal(await readFile(path, "utf8"), before);
    opens = 0;
    const controller = new AbortController();
    local.openBinaryReader = async (target, opts, ctx) => {
      opens += 1;
      if (opens === 2) {
        controller.abort(new Error("cancel during verify"));
        return { ok: false, error: new FileError("invalid", "FIFO aborted") };
      }
      return origOpen(target, opts, ctx);
    };
    const aborted = await replaceTextInEnv(
      env,
      { files: [edit("swap.txt")] },
      { context: createDefaultEnvContext(controller.signal) },
    );
    receipt(aborted, ["failed"], [], /FIFO aborted/);
    assert.equal(await readFile(path, "utf8"), before);
  },
);

nodeTest(
  "move respelling verifies original basename on ambiguous rename failure, narrows pre-write uncertainty, uses cleanup context for verification, and formats Windows forward-slash keptPath",
  async (t) => {
    const { cwd, local } = await setup(t);
    const dir = "/mnt/MoveRespell";
    const srcPath = `${dir}/src.txt`;
    const dstPath = `${dir}/SRC.txt`;
    const srcBytes = new TextEncoder().encode(before);
    const makeRespellEnv = (
      overrides: EnvOverrides,
      onWrite?: (count: number) => Error | null,
    ): EnvExecutionEnv => {
      let currentBytes = srcBytes;
      let writeIndex = 0;
      const dirInfo = {
        name: "MoveRespell",
        path: dir,
        kind: "directory" as const,
        size: 0,
        mtimeMs: 0,
      };
      const fileInfoObj = () => ({
        name: "src.txt",
        path: srcPath,
        kind: "file" as const,
        size: currentBytes.byteLength,
        mtimeMs: 1,
        mode: 0o644,
      });
      return overrideEnv(local, {
        id: `mock:move-${Math.random()}`,
        os: "linux",
        cwd: dir,
        absolutePath: async (raw) => ({
          ok: true,
          value: raw.startsWith("/") ? raw : `${dir}/${raw}`,
        }),
        joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
        fileInfo: async (path) => {
          if (path === dir) {
            return { ok: true, value: dirInfo };
          }
          if (path === srcPath || path === dstPath) {
            return { ok: true, value: fileInfoObj() };
          }
          return { ok: false, error: new FileError("not_found", "missing") };
        },
        canonicalPath: async (path) => ({
          ok: true,
          value: path === dstPath ? srcPath : path,
        }),
        openBinaryReader: async () => {
          const snap = currentBytes;
          const info = fileInfoObj();
          return {
            ok: true,
            value: {
              info: async () => ({ ok: true, value: info }),
              read: async (offset, length) => ({
                ok: true,
                value: snap.subarray(offset, offset + length),
              }),
              close: async () => undefined,
            },
          };
        },
        writeFile: async (_path, content) => {
          writeIndex += 1;
          const err = onWrite?.(writeIndex) ?? null;
          if (err !== null) {
            return { ok: false, error: new FileError("unknown", err.message) };
          }
          currentBytes =
            typeof content === "string"
              ? new TextEncoder().encode(content)
              : new Uint8Array(content);
          return { ok: true, value: undefined };
        },
        flushFile: async () => ({ ok: true, value: undefined }),
        flushDir: async () => ({ ok: true, value: undefined }),
        renameFile: async () => ({ ok: true, value: undefined }),
        listDir: async () => ({ ok: true, value: [{ ...fileInfoObj(), name: "SRC.txt" }] }),
        ...overrides,
      });
    };

    // 1. Ambiguous rename failure when file is already renamed to SRC.txt must NOT revert SRC.txt
    let writes = 0;
    const ambiguousEnv = makeRespellEnv(
      {
        renameFile: async () => {
          throw new Error("transport dropped after rename");
        },
        listDir: async () => ({
          ok: true,
          value: [{ name: "SRC.txt", path: dstPath, kind: "file", size: 1, mtimeMs: 1 }],
        }),
      },
      (count) => {
        writes = count;
        return null;
      },
    );
    const ambiguous = await applyPatchInEnv(
      ambiguousEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(ambiguous, ["uncertain"], [], /Original name src\.txt is no longer present/);
    assert.equal(writes, 1);

    // 1b. Ambiguous rename failure when listDir is unavailable explicitly reports unavailable listDir
    let noListWrites = 0;
    const noListAmbiguousEnv = makeRespellEnv(
      {
        listDir: undefined,
        renameFile: async () => {
          throw new Error("transport dropped without listDir");
        },
      },
      (count) => {
        noListWrites = count;
        return null;
      },
    );
    const noListAmbiguous = await applyPatchInEnv(
      noListAmbiguousEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(
      noListAmbiguous,
      ["uncertain"],
      [],
      /Cannot verify whether original name src\.txt is still present because listDir is unavailable/,
    );
    assert.equal(noListWrites, 1);

    // 1c. Definite pre-write rename error with listDir unavailable still restores source cleanly
    let noListDefiniteWrites = 0;
    const noListDefiniteEnv = makeRespellEnv(
      {
        listDir: undefined,
        renameFile: async () => ({
          ok: false,
          error: new FileError("permission_denied", "rename denied without listDir"),
        }),
      },
      (count) => {
        noListDefiniteWrites = count;
        return null;
      },
    );
    const noListDefinite = await applyPatchInEnv(
      noListDefiniteEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(noListDefinite, ["failed"], [], /The original content of src\.txt is intact\./);
    assert.equal(noListDefiniteWrites, 2);

    // 2. Definite pre-write rename error narrows rollback uncertainty to source only (not destination)
    const definiteEnv = makeRespellEnv(
      {
        renameFile: async () => ({
          ok: false,
          error: new FileError("permission_denied", "rename denied"),
        }),
        listDir: async () => ({
          ok: true,
          value: [{ name: "src.txt", path: srcPath, kind: "file", size: 1, mtimeMs: 1 }],
        }),
      },
      (count) => (count === 2 ? new Error("rollback write failed") : null),
    );
    const definite = await applyPatchInEnv(
      definiteEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(definite, ["uncertain"], [], /Uncertain paths: \/mnt\/MoveRespell\/src\.txt$/);
    assert.doesNotMatch(definite.details.error ?? "", /Uncertain paths:.*SRC\.txt/);

    // 3. verifyMoveRespelling uses cleanup context (abortSignal === undefined) even if aborted in flushDir
    const controller = new AbortController();
    let listSignal: AbortSignal | undefined = controller.signal;
    const cleanupEnv = makeRespellEnv({
      flushDir: async () => {
        controller.abort(new Error("aborted after rename"));
        return { ok: true, value: undefined };
      },
      listDir: async (_path, ctx) => {
        listSignal = ctx.abortSignal;
        return {
          ok: true,
          value: [{ name: "SRC.txt", path: dstPath, kind: "file", size: 1, mtimeMs: 1 }],
        };
      },
    });
    const verified = await applyPatchInEnv(
      cleanupEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt"),
      false,
      { context: createDefaultEnvContext(controller.signal) },
    );
    receipt(verified, ["applied"], [srcPath, dstPath]);
    assert.equal(listSignal, undefined);

    // 4. Windows forward-slash keptPath formatting does not insert stray backslash
    const winDir = "C:/Work";
    const winSrc = `${winDir}/src.txt`;
    const winDst = `${winDir}/SRC.txt`;
    const winEnv = makeRespellEnv({
      os: "win32",
      cwd: winDir,
      absolutePath: async (raw) => ({ ok: true, value: `${winDir}/${raw}` }),
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === winDir || path === `${winDir}/`) {
          return {
            ok: true,
            value: { name: "Work", path: winDir, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === winSrc || path === winDst) {
          return {
            ok: true,
            value: {
              name: "src.txt",
              path: winSrc,
              kind: "file",
              size: srcBytes.byteLength,
              mtimeMs: 1,
            },
          };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path === winDst ? winSrc : path }),
      listDir: async () => ({
        ok: true,
        value: [
          { name: "src.txt", path: winSrc, kind: "file", size: srcBytes.byteLength, mtimeMs: 1 },
        ],
      }),
    });
    const keptWin = await applyPatchInEnv(
      winEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt"),
    );
    receipt(keptWin, ["failed"], [], /The filesystem kept the name C:\/Work\/src\.txt;/);
    assert.equal(cwd.length > 0, true);
  },
);

nodeTest(
  "checks abortSignal right before mutating writeFile, remove, edited move write, and renameFile",
  async (t) => {
    const { env, cwd, local, publications } = await setup(t);
    const target = join(cwd, "abort-write.txt");
    await writeFile(target, before);
    const origOpen = local.openBinaryReader.bind(local);
    const origInfo = local.fileInfo.bind(local);
    const origWrite = local.writeFile.bind(local);
    const origRemove = local.remove.bind(local);
    const origRename = local.renameFile.bind(local);

    // 1. Pre-writeFile guard: abort AFTER assertRegularFileCurrent finishes its post-read fileInfo;
    //    local.writeFile ignores abortSignal so missing the guard would actually write.
    let opens = 0;
    let writeCalls = 0;
    const writeAbort = new AbortController();
    local.openBinaryReader = async (path, opts, ctx) => {
      opens += 1;
      return origOpen(path, opts, ctx);
    };
    local.fileInfo = async (path, ctx) => {
      const result = await origInfo(path, ctx);
      if (path === target && opens === 2) {
        writeAbort.abort(new Error("abort before writeFile"));
      }
      return result;
    };
    local.writeFile = async (path, content, _ctx) => {
      writeCalls += 1;
      return origWrite(path, content, createDefaultEnvContext());
    };
    const editRes = await replaceTextInEnv(
      env,
      { files: [edit("abort-write.txt")] },
      { context: createDefaultEnvContext(writeAbort.signal) },
    );
    receipt(editRes, ["failed"], [], /abort before writeFile/);
    assert.equal(writeCalls, 0);
    assert.deepEqual(publications(), []);

    // 2. Pre-remove guard: abort AFTER commitPlan's delete inspectEntryInfo;
    //    local.remove ignores abortSignal so missing the guard would delete the file.
    local.openBinaryReader = origOpen;
    local.writeFile = origWrite;
    const delAbort = new AbortController();
    let delInfos = 0;
    let removeCalls = 0;
    local.fileInfo = async (path, ctx) => {
      const result = await origInfo(path, ctx);
      if (path === target) {
        delInfos += 1;
        if (delInfos === 3) {
          delAbort.abort(new Error("abort before remove"));
        }
      }
      return result;
    };
    local.remove = async (path, opts, _ctx) => {
      removeCalls += 1;
      return origRemove(path, opts, createDefaultEnvContext());
    };
    const delRes = await applyPatchInEnv(env, patch("*** Delete File: abort-write.txt"), false, {
      context: createDefaultEnvContext(delAbort.signal),
    });
    receipt(delRes, ["failed"], [], /abort before remove/);
    assert.equal(removeCalls, 0);
    assert.deepEqual(publications(), []);

    // 3. Pre-edited-move writeFile guard: abort AFTER parentChain's canonicalPath(cwd) completes
    //    (immediately before line 360 throwIfEnvAborted -> writeAndVerifyEditedMove);
    //    local.writeFile ignores abortSignal so missing the guard would overwrite the source.
    local.remove = origRemove;
    const origCanonical = local.canonicalPath.bind(local);
    const moveWriteAbort = new AbortController();
    let moveWriteCalls = 0;
    let sawMoveRead = false;
    local.openBinaryReader = async (path, opts, ctx) => {
      const reader = await origOpen(path, opts, ctx);
      if (path === target) {
        sawMoveRead = true;
      }
      return reader;
    };
    let moveParentCanonicals = 0;
    local.canonicalPath = async (path, ctx) => {
      const result = await origCanonical(path, ctx);
      if (sawMoveRead && path === cwd) {
        moveParentCanonicals += 1;
        if (moveParentCanonicals === 1) {
          moveWriteAbort.abort(new Error("abort before move writeFile"));
        }
      }
      return result;
    };
    local.fileInfo = origInfo;
    local.writeFile = async (path, content, _ctx) => {
      moveWriteCalls += 1;
      return origWrite(path, content, createDefaultEnvContext());
    };
    const moveWriteRes = await applyPatchInEnv(
      env,
      patch("*** Update File: abort-write.txt\n*** Move to: abort-move-dst.txt\n@@\n-old\n+new"),
      false,
      { context: createDefaultEnvContext(moveWriteAbort.signal) },
    );
    receipt(moveWriteRes, ["failed"], [], /abort before move writeFile/);
    assert.equal(moveWriteCalls, 0);
    assert.equal(await readFile(target, "utf8"), before);

    // 4. Pre-renameFile guard on edited move: abort AFTER writeAndVerifyEditedMove +
    //    assertMoveDestinationAbsent complete; local.renameFile ignores abortSignal so missing the
    //    guard would rename, while the guard skips rename and restores original source bytes cleanly.
    local.canonicalPath = origCanonical;
    local.openBinaryReader = origOpen;
    local.writeFile = origWrite;
    const dst = join(cwd, "abort-move-dst.txt");
    const moveRenameAbort = new AbortController();
    let wroteEditedSource = false;
    let renameCalls = 0;
    local.writeFile = async (path, content, ctx) => {
      if (path === target) {
        wroteEditedSource = true;
      }
      return origWrite(path, content, ctx);
    };
    local.fileInfo = async (path, ctx) => {
      const result = await origInfo(path, ctx);
      if (wroteEditedSource && path === dst) {
        moveRenameAbort.abort(new Error("abort before renameFile"));
      }
      return result;
    };
    local.renameFile = async (from, to, _ctx) => {
      renameCalls += 1;
      return origRename(from, to, createDefaultEnvContext());
    };
    const moveRes = await applyPatchInEnv(
      env,
      patch("*** Update File: abort-write.txt\n*** Move to: abort-move-dst.txt\n@@\n-old\n+new"),
      false,
      { context: createDefaultEnvContext(moveRenameAbort.signal) },
    );
    receipt(moveRes, ["failed"], [], /abort before renameFile/);
    assert.equal(renameCalls, 0);
    assert.equal(await readFile(target, "utf8"), before);
    assert.equal((await local.fileInfo(dst, createDefaultEnvContext())).ok, false);
  },
);

nodeTest(
  "restoreMoveSource inspects non-respelling destination on uncertain rename, flushes source parent on restore, and commitMove reports maybeCreatedDirectories",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const src = join(cwd, "src.txt");
    const dst = join(cwd, "dst.txt");
    await writeFile(src, before);
    let writeCount = 0;
    const origWrite = local.writeFile.bind(local);
    local.writeFile = async (path, content, ctx) => {
      writeCount += 1;
      return origWrite(path, content, ctx);
    };
    local.renameFile = async () => {
      await writeFile(dst, after);
      throw new Error("ambiguous rename after dst appeared");
    };
    const dstExists = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-old\n+new"),
    );
    receipt(dstExists, ["uncertain"], [], /exists after rename failure/);
    assert.equal(writeCount, 1);
    assert.equal(await readFile(src, "utf8"), after);
    assert.equal(await readFile(dst, "utf8"), after);

    // Source parent flushDir called on restore; not_supported is non-fatal, real error marks uncertain
    await rm(dst);
    await writeFile(src, before);
    const origFlushDir = local.flushDir.bind(local);
    let restoreFlushes = 0;
    local.writeFile = origWrite;
    local.renameFile = async () => ({
      ok: false,
      error: new FileError("permission_denied", "rename blocked"),
    });
    local.flushDir = async () => {
      restoreFlushes += 1;
      return { ok: false, error: new FileError("not_supported", "no dir sync") };
    };
    const restored = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-old\n+new"),
    );
    receipt(restored, ["failed"], [], /The original content of src\.txt is intact\./);
    assert.equal(restoreFlushes, 1);
    assert.equal(await readFile(src, "utf8"), before);

    local.flushDir = async () => ({
      ok: false,
      error: new FileError("permission_denied", "dir sync boom"),
    });
    const restoreFlushFail = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-old\n+new"),
    );
    receipt(restoreFlushFail, ["failed"], [], /The original content of src\.txt is intact\./);
    assert.match(restoreFlushFail.details.error ?? "", /dir sync boom/);
    const flushFailFile = restoreFlushFail.details.files[0];
    assert.ok(flushFailFile !== undefined);
    assert.equal(flushFailFile.warnings.length, 1);
    assert.match(flushFailFile.warnings[0] ?? "", /dir sync boom/);
    assert.equal(await readFile(src, "utf8"), before);

    // createDir failure appends "Destination directories may have been left in place" except not_found/not_supported
    local.flushDir = origFlushDir;
    local.createDir = async () => ({
      ok: false,
      error: new FileError("permission_denied", "mkdir failed midway"),
    });
    const maybeDirs = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: a/b/dst.txt"),
    );
    receipt(maybeDirs, ["failed"], [], /Destination directories may have been left in place:/);

    local.createDir = async () => ({
      ok: false,
      error: new FileError("not_supported", "mkdir unsupported"),
    });
    const noMaybeDirs = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: a/b/dst.txt"),
    );
    receipt(noMaybeDirs, ["failed"], [], /mkdir unsupported/);
    assert.doesNotMatch(noMaybeDirs.details.error ?? "", /left in place/);
  },
);

nodeTest(
  "preserves Original name label on thrown listDir, falls back to summary on whitespace output, formats indexed errors cleanly, and checks sameFileInfo for respelling",
  async (t) => {
    const { env, local } = await setup(t);
    assert.equal(formatIndexedNoWriteError(0, new Error("")), "files[0]: No changes were written.");
    assert.equal(
      formatIndexedNoWriteError(1, new Error("No changes were written.")),
      "files[1]: No changes were written.",
    );
    assert.equal(
      formatIndexedNoWriteError(2, new Error("Bad path. No changes were written. Extra")),
      "files[2]: Bad path. Extra. No changes were written.",
    );

    // Whitespace-only formatted text falls back to structuredOutput.summary
    const blankToolErr = await runEnvToolExecution(
      "apply_patch",
      {
        input: patch("*** Add File: blank.txt\n+x"),
        get preview(): boolean {
          throw new Error("   ");
        },
      },
      { env },
    );
    assert.equal(blankToolErr.isError, true);
    assert.equal(blankToolErr.output[0]?.text, blankToolErr.structuredOutput.summary);
    assert.ok(blankToolErr.structuredOutput.summary.trim().length > 0);

    // Thrown listDir in assertOriginalRespellingNameIntact preserves "Original name ... could not be verified"
    const dir = "/mnt/RespellThrow";
    const srcPath = `${dir}/src.txt`;
    const dstPath = `${dir}/SRC.txt`;
    const srcBytes = new TextEncoder().encode(before);
    let currentBytes = srcBytes;
    const infoObj = () => ({
      name: "src.txt",
      path: srcPath,
      kind: "file" as const,
      size: currentBytes.byteLength,
      mtimeMs: 1,
      mode: 0o644,
    });
    const respellThrowEnv = overrideEnv(local, {
      id: "mock:respell-throw",
      os: "linux",
      cwd: dir,
      absolutePath: async (raw) => ({ ok: true, value: `${dir}/${raw}` }),
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return {
            ok: true,
            value: { name: "RespellThrow", path: dir, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === srcPath || path === dstPath) {
          return { ok: true, value: infoObj() };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path === dstPath ? srcPath : path }),
      openBinaryReader: async () => {
        const snap = currentBytes;
        const info = infoObj();
        return {
          ok: true,
          value: {
            info: async () => ({ ok: true, value: info }),
            read: async (offset, length) => ({
              ok: true,
              value: snap.subarray(offset, offset + length),
            }),
            close: async () => undefined,
          },
        };
      },
      writeFile: async (_p, content) => {
        currentBytes =
          typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
        return { ok: true, value: undefined };
      },
      flushFile: async () => ({ ok: true, value: undefined }),
      flushDir: async () => ({ ok: true, value: undefined }),
      renameFile: async () => {
        throw new Error("rename dropped");
      },
      listDir: async () => {
        throw new Error("listDir exploded");
      },
    });
    const thrownList = await applyPatchInEnv(
      respellThrowEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(
      thrownList,
      ["uncertain"],
      [],
      /Original name src\.txt could not be verified: listDir exploded/,
    );

    // planMoveEntry rejects respelling when sameFileInfo(entry, dstInfo) is false
    const mismatchInfoEnv = overrideEnv(respellThrowEnv, {
      id: "mock:respell-mismatch",
      fileInfo: async (path) => {
        if (path === dir) {
          return {
            ok: true,
            value: { name: "RespellThrow", path: dir, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === srcPath) {
          return { ok: true, value: { ...infoObj(), mtimeMs: 1 } };
        }
        if (path === dstPath) {
          return { ok: true, value: { ...infoObj(), mtimeMs: 999 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
    });
    const mismatched = await applyPatchInEnv(
      mismatchInfoEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt"),
    );
    receipt(mismatched, ["failed"], [], /Move destination already exists/);
  },
);

nodeTest(
  "fs-io catches atomic rename mid-read, propagates aborted in readErrorForOpen, validates reader size/abort, deduplicates flushDirectories, and short-circuits empty bytesEqual",
  async (t) => {
    const { cwd, local } = await setup(t);
    // bytesEqual empty fast path avoids Buffer.from
    const origBuffer = globalThis.Buffer;
    let emptyBufferCalls = 0;
    const origFrom = origBuffer.from.bind(origBuffer);
    Reflect.set(
      globalThis,
      "Buffer",
      new Proxy(origBuffer, {
        get(target, prop): unknown {
          if (prop === "from") {
            return (...args: Parameters<typeof origBuffer.from>) => {
              emptyBufferCalls += 1;
              return origFrom(...args);
            };
          }
          return Reflect.get(target, prop);
        },
      }),
    );
    try {
      assert.equal(bytesEqual(new Uint8Array(0), new Uint8Array(0)), true);
      assert.equal(emptyBufferCalls, 0);
    } finally {
      Reflect.set(globalThis, "Buffer", origBuffer);
    }

    // Atomic rename replacement mid-read caught by post-read env.fileInfo
    const target = join(cwd, "atomic.txt");
    await writeFile(target, before);
    const replacement = join(cwd, "replacement.txt");
    await writeFile(replacement, "replaced with different size!\n");
    const renameMidReadEnv = overrideEnv(local, {
      openBinaryReader: async (path, opts, ctx) => {
        const opened = await local.openBinaryReader(path, opts, ctx);
        if (!opened.ok) {
          return opened;
        }
        return {
          ok: true,
          value: {
            info: (c) => opened.value.info(c),
            read: async (offset, length, c) => {
              const chunk = await opened.value.read(offset, length, c);
              await local.renameFile(replacement, target, c);
              return chunk;
            },
            close: (c) => opened.value.close(c),
          },
        };
      },
    });
    await assert.rejects(
      readRegularFileBytes(renameMidReadEnv, target, "atomic.txt", createDefaultEnvContext()),
      /File changed while it was being read/,
    );

    // readErrorForOpen propagates FileError("aborted") from diagnostic env.fileInfo
    const openAbortEnv = overrideEnv(local, {
      openBinaryReader: async () => ({ ok: false, error: new FileError("invalid", "open err") }),
      fileInfo: async () => ({ ok: false, error: new FileError("aborted", "diag aborted") }),
    });
    await assert.rejects(
      readRegularFileBytes(openAbortEnv, target, "atomic.txt", createDefaultEnvContext()),
      /diag aborted/,
    );

    // Pre-aborted signal skips openBinaryReader; invalid negative/NaN size rejected
    const preAborted = new AbortController();
    preAborted.abort(new Error("pre-aborted read"));
    let openCalled = false;
    const preAbortEnv = overrideEnv(local, {
      openBinaryReader: async () => {
        openCalled = true;
        return { ok: false, error: new FileError("not_found", "nope") };
      },
    });
    await assert.rejects(
      readRegularFileBytes(
        preAbortEnv,
        target,
        "atomic.txt",
        createDefaultEnvContext(preAborted.signal),
      ),
      /pre-aborted read/,
    );
    assert.equal(openCalled, false);

    for (const badSize of [-1, Number.NaN, 1.5]) {
      const badSizeEnv = overrideEnv(local, {
        openBinaryReader: async (path) => ({
          ok: true,
          value: {
            info: async () => ({
              ok: true,
              value: { name: "atomic.txt", path, kind: "file", size: badSize, mtimeMs: 1 },
            }),
            read: async () => ({ ok: true, value: new Uint8Array(0) }),
            close: async () => undefined,
          },
        }),
      });
      await assert.rejects(
        readRegularFileBytes(badSizeEnv, target, "atomic.txt", createDefaultEnvContext()),
        /Invalid file size/,
      );
    }

    // Single-chunk fast path checks abortSignal after read
    const chunkAbort = new AbortController();
    const chunkAbortEnv = overrideEnv(local, {
      openBinaryReader: async (path) => ({
        ok: true,
        value: {
          info: async () => ({
            ok: true,
            value: { name: "atomic.txt", path, kind: "file", size: 3, mtimeMs: 1 },
          }),
          read: async () => {
            chunkAbort.abort(new Error("aborted on single chunk"));
            return { ok: true, value: new Uint8Array([1, 2, 3]) };
          },
          close: async () => undefined,
        },
      }),
    });
    await assert.rejects(
      readRegularFileBytes(
        chunkAbortEnv,
        target,
        "atomic.txt",
        createDefaultEnvContext(chunkAbort.signal),
      ),
      /aborted on single chunk/,
    );

    // flushDirectories deduplicates normalized POSIX and Windows directory spellings
    const flushedPosix: string[] = [];
    const posixFlushEnv = overrideEnv(local, {
      os: "linux",
      flushDir: async (dirPath) => {
        flushedPosix.push(dirPath);
        return { ok: true, value: undefined };
      },
    });
    await flushDirectories(
      posixFlushEnv,
      ["/dir", "/dir/", "/dir//"],
      ["/dir/a"],
      "a",
      createDefaultEnvContext(),
      false,
    );
    assert.deepEqual(flushedPosix, ["/dir"]);

    const flushedWin: string[] = [];
    const winFlushEnv = overrideEnv(local, {
      os: "win32",
      flushDir: async (dirPath) => {
        flushedWin.push(dirPath);
        return { ok: true, value: undefined };
      },
    });
    await flushDirectories(
      winFlushEnv,
      ["C:\\Dir", "C:/Dir", "c:\\dir\\"],
      ["C:\\Dir\\a"],
      "a",
      createDefaultEnvContext(),
      true,
    );
    assert.deepEqual(flushedWin, ["C:\\Dir"]);
  },
);

nodeTest(
  "parentChain rejects retargeted ancestor directory symlink before create or move publication",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const dirA = join(cwd, "a", "deep");
    const dirB = join(cwd, "b", "deep");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const alias = join(cwd, "alias");
    await symlink(join(cwd, "a"), alias);

    // 1. Retarget alias -> b right before create publish calls parentChain
    let deepChecks = 0;
    let retargeted = false;
    const origInfo = local.fileInfo.bind(local);
    local.fileInfo = async (path, ctx) => {
      if (path === join(alias, "deep")) {
        deepChecks += 1;
        if (!retargeted && deepChecks === 2) {
          retargeted = true;
          await rm(alias);
          await symlink(join(cwd, "b"), alias);
        }
      }
      return origInfo(path, ctx);
    };
    const createRes = await writeFilesInEnv(env, {
      files: [{ path: "alias/deep/new.txt", content: "secret\n", mode: "create" }],
    });
    receipt(createRes, ["failed"], [], /Parent path changed on disk/);
    assert.equal((await origInfo(join(dirB, "new.txt"), createDefaultEnvContext())).ok, false);
    assert.equal((await origInfo(join(dirA, "new.txt"), createDefaultEnvContext())).ok, false);

    // 2. Retarget alias -> b right before move publish calls parentChain
    await rm(alias);
    await symlink(join(cwd, "a"), alias);
    await writeFile(join(cwd, "src.txt"), before);
    deepChecks = 0;
    retargeted = false;
    const moveRes = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: alias/deep/moved.txt"),
    );
    receipt(moveRes, ["failed"], [], /Parent path changed on disk/);
    assert.equal((await origInfo(join(dirB, "moved.txt"), createDefaultEnvContext())).ok, false);
    assert.equal(await readFile(join(cwd, "src.txt"), "utf8"), before);
  },
);
