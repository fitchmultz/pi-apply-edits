import assert from "node:assert/strict";
import { chmod, lstat, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { FileError } from "@earendil-works/pi-durable/env";
import type { EditingExecution } from "../src/editing/contracts.ts";
import { applyPatchInEnv, replaceTextInEnv, writeFilesInEnv } from "../src/env/apply-edits.ts";
import { bytesEqual, flushDirectories, readRegularFileBytes } from "../src/env/fs-io.ts";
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

nodeTest("targeted edits and whole-file replacements preserve executable mode", async (t) => {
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

nodeTest(
  "non-set-ID modes and mode-less official environments allow file replacement",
  async (t) => {
    for (const mode of [0o1755, 0o444, undefined] as const) {
      const { env, src } = await setupMode(t, mode);
      const targetEnv: EnvExecutionEnv =
        mode === undefined ? overrideEnv(env, { os: undefined }) : env;
      if (mode === undefined) {
        const info = await targetEnv.fileInfo(src, createDefaultEnvContext());
        assert(info.ok);
        assert.equal(info.value.mode, undefined);
        assert.equal(targetEnv.os, undefined);
      }
      receipt(await replaceTextInEnv(targetEnv, { files: [edit(src)] }), ["applied"], [src]);
      assert.equal(await readFile(src, "utf8"), after);
    }
  },
);

nodeTest("setuid and setgid modes block replacement batches without publishing", async (t) => {
  const { env, cwd, src, metadata, publications } = await setupMode(t, 0o4755);
  const peer = join(cwd, "peer");
  await writeFile(peer, before);
  function refused(result: EditingExecution) {
    receipt(result, ["unattempted", "failed"], [], /setuid or setgid/);
    assert.equal(
      result.details.error,
      "files[1]: Refusing to replace setuid or setgid file src. No changes were written.",
    );
  }

  for (const mode of [0o4755, 0o2755, 0o6755]) {
    metadata.mode = mode;
    refused(await replaceTextInEnv(env, { files: [edit(peer), edit(src)] }));
  }

  refused(await replaceTextInEnv(env, { files: [edit(peer), edit(src, "missing")] }));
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

nodeTest("remote chmod during a binary read invalidates the snapshot", async (t) => {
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

nodeTest(
  "remote chmod after planning stops edit, move, and delete before publication",
  async (t) => {
    for (const [operation, body] of [
      ["edit", "*** Update File: src\n@@\n-old\n+new"],
      ["move", "*** Update File: src\n*** Move to: dst"],
      ["delete", "*** Delete File: src"],
    ] as const) {
      const { env, cwd, src, metadata, publications } = await setupMode(t, 0o644);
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
    }
  },
);

nodeTest(
  "a newer on-disk version between planning and publication is not overwritten",
  async (t) => {
    const { cwd, local } = await setup(t);
    const path = join(cwd, "a");
    await writeFile(path, before);
    let opens = 0;
    let writes = 0;
    const newer = "external version\n";
    const staleEnv = overrideEnv(local, {
      openBinaryReader: async (...args) => {
        if (++opens === 2) {
          await writeFile(path, newer);
        }
        return local.openBinaryReader(...args);
      },
      writeFile: async (...args) => {
        writes += 1;
        return local.writeFile(...args);
      },
    });
    receipt(
      await replaceTextInEnv(staleEnv, { files: [edit(path)] }),
      ["failed"],
      [],
      /changed on disk/i,
    );
    assert.equal(writes, 0);
    assert.equal(await readFile(path, "utf8"), newer);
  },
);

nodeTest("pre-write read distinguishes open error codes from file conflicts", async (t) => {
  const { cwd, local } = await setup(t);
  const path = join(cwd, "a");
  await writeFile(path, before);
  for (const code of [
    "permission_denied",
    "aborted",
    "unknown",
    "transport",
    "is_directory",
  ] as const) {
    let attempt = 0;
    const errEnv = overrideEnv(local, {
      openBinaryReader: async (...args) => {
        if (++attempt !== 2) {
          return local.openBinaryReader(...args);
        }
        if (code === "transport") {
          throw new Error("recheck failed");
        }
        return { ok: false, error: new FileError(code, "recheck failed") };
      },
    });
    receipt(
      await replaceTextInEnv(errEnv, { files: [edit(path)] }),
      ["failed"],
      [],
      code === "is_directory" ? /changed on disk during edit/ : /recheck failed/,
    );
  }
  assert.equal(await readFile(path, "utf8"), before);
});

nodeTest(
  "invalid open error during pre-write verification is a conflict unless aborted",
  async (t) => {
    for (const aborted of [false, true]) {
      const { cwd, local } = await setup(t);
      const path = join(cwd, "a");
      await writeFile(path, before);
      let opens = 0;
      const controller = new AbortController();
      const invalidEnv = overrideEnv(local, {
        openBinaryReader: async (target, opts, ctx) => {
          if (++opens === 2) {
            if (aborted) {
              controller.abort(new Error("cancel during verify"));
            }
            return {
              ok: false,
              error: new FileError("invalid", aborted ? "FIFO aborted" : "FIFO device"),
            };
          }
          return local.openBinaryReader(target, opts, ctx);
        },
        fileInfo: async (target, ctx) =>
          opens === 2
            ? { ok: false, error: new FileError("not_found", "fifo") }
            : local.fileInfo(target, ctx),
      });
      receipt(
        await replaceTextInEnv(
          invalidEnv,
          { files: [edit(path)] },
          aborted ? { context: createDefaultEnvContext(controller.signal) } : undefined,
        ),
        ["failed"],
        [],
        aborted ? /FIFO aborted/ : /File changed on disk during edit/,
      );
      assert.equal(await readFile(path, "utf8"), before);
    }
  },
);

nodeTest("definite pre-write not_found reports failed rather than uncertain", async (t) => {
  const { local } = await setup(t);
  const missingWriteEnv = overrideEnv(local, {
    writeFile: async () => ({ ok: false, error: new FileError("not_found", "missing") }),
  });
  receipt(
    await writeFilesInEnv(missingWriteEnv, {
      files: [{ path: "x.txt", content: "hi", mode: "create" }],
    }),
    ["failed"],
    [],
    /missing/,
  );
});

nodeTest(
  "failed or thrown writeFile, flushFile, and flushDir leave edited targets uncertain",
  async (t) => {
    for (const fault of ["flushFile-error", "writeFile", "flushFile", "flushDir"] as const) {
      const { cwd, local } = await setup(t);
      const path = join(cwd, "a");
      await writeFile(path, before);
      if (fault === "flushFile-error") {
        const flushErrEnv = overrideEnv(local, {
          flushFile: async () => ({ ok: false, error: new FileError("unknown", "lost sync") }),
        });
        const result = await runEnvToolExecution(
          "replace_text",
          { files: [edit(path)] },
          { env: flushErrEnv },
        );
        assert.equal(result.isError, true);
        assert.match(result.details.error ?? "", /lost sync/);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["uncertain"],
        );
        assert.deepEqual(result.details.modifiedFiles, []);
      } else {
        const throwEnv = overrideEnv(
          local,
          fault === "writeFile"
            ? {
                writeFile: async (target, content, ctx) => {
                  await local.writeFile(target, content, ctx);
                  throw new Error("writeFile dropped");
                },
              }
            : {
                [fault]: async () => {
                  throw new Error(`${fault} dropped`);
                },
              },
        );
        receipt(
          await replaceTextInEnv(throwEnv, { files: [edit(path)] }),
          ["uncertain"],
          [],
          new RegExp(`${fault} dropped`),
        );
      }
      assert.equal(await readFile(path, "utf8"), after);
    }
  },
);

nodeTest("a rejected remove after publication leaves the target uncertain", async (t) => {
  const { cwd, local } = await setup(t);
  const path = join(cwd, "a");
  await writeFile(path, before);
  const removeThrowEnv = overrideEnv(local, {
    remove: async (...args) => {
      await local.remove(...args);
      throw new Error("delete response lost");
    },
  });
  receipt(
    await applyPatchInEnv(removeThrowEnv, patch("*** Delete File: a")),
    ["uncertain"],
    [],
    /delete response lost/,
  );
  await assert.rejects(lstat(path), { code: "ENOENT" });
});

nodeTest("unsupported directory sync warns without retracting a committed edit", async (t) => {
  const { cwd, local } = await setup(t);
  const path = join(cwd, "a");
  const noDirSyncEnv = overrideEnv(local, {
    flushDir: async () => ({
      ok: false,
      error: new FileError("not_supported", "no directory sync"),
    }),
  });
  const created = await runEnvToolExecution(
    "write_files",
    { files: [{ path, mode: "create", content: before }] },
    { env: noDirSyncEnv },
  );
  assert.equal(created.isError, false);
  assert.equal(created.details.error, undefined);
  assert.deepEqual(
    created.details.files.map((file) => file.status),
    ["applied"],
  );
  assert.deepEqual(created.details.modifiedFiles, [path]);
  assert.match(created.details.files[0]?.warnings.join(" ") ?? "", /flushDir.*not supported/);
  assert.equal(await readFile(path, "utf8"), before);
});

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

nodeTest("readRegularFileBytes catches atomic rename replacement mid-read", async (t) => {
  const { cwd, local } = await setup(t);
  const target = join(cwd, "atomic.txt");
  const replacement = join(cwd, "replacement.txt");
  await writeFile(target, before);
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
});

nodeTest(
  "readRegularFileBytes closes with cleanup context and preserves primary read error",
  async (t) => {
    const { cwd, local } = await setup(t);
    const target = join(cwd, "x.txt");
    const readAbort = new AbortController();
    let closeSignal: AbortSignal | undefined = readAbort.signal;
    const closeEnv = overrideEnv(local, {
      openBinaryReader: async (path) => ({
        ok: true,
        value: {
          info: async () => ({
            ok: true,
            value: { name: "x.txt", path, kind: "file", size: 4, mtimeMs: 1 },
          }),
          read: async () => {
            readAbort.abort(new Error("aborted during read"));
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
      readRegularFileBytes(closeEnv, target, "x.txt", createDefaultEnvContext(readAbort.signal)),
      /primary read boom/,
    );
    assert.equal(closeSignal, undefined);
  },
);

nodeTest(
  "readRegularFileBytes propagates abort signals and rejects invalid reader sizes",
  async (t) => {
    const { cwd, local } = await setup(t);
    const target = join(cwd, "atomic.txt");

    const openAbortEnv = overrideEnv(local, {
      openBinaryReader: async () => ({ ok: false, error: new FileError("invalid", "open err") }),
      fileInfo: async () => ({ ok: false, error: new FileError("aborted", "diag aborted") }),
    });
    await assert.rejects(
      readRegularFileBytes(openAbortEnv, target, "atomic.txt", createDefaultEnvContext()),
      /diag aborted/,
    );

    const preAborted = new AbortController();
    preAborted.abort(new Error("pre-aborted read"));
    let openCalled = false;
    await assert.rejects(
      readRegularFileBytes(
        overrideEnv(local, {
          openBinaryReader: async () => {
            openCalled = true;
            return { ok: false, error: new FileError("not_found", "nope") };
          },
        }),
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
  },
);

nodeTest(
  "flushDirectories deduplicates normalized POSIX and Windows directory spellings",
  async (t) => {
    const { local } = await setup(t);
    const cases: readonly {
      os: string;
      windows: boolean;
      dirs: readonly string[];
      target: string;
      expected: readonly string[];
    }[] = [
      {
        os: "linux",
        windows: false,
        dirs: ["/dir", "/dir/", "/dir//"],
        target: "/dir/a",
        expected: ["/dir"],
      },
      {
        os: "win32",
        windows: true,
        dirs: ["C:\\Dir", "C:/Dir", "c:\\dir\\"],
        target: "C:\\Dir\\a",
        expected: ["C:\\Dir"],
      },
    ];
    for (const { os, windows, dirs, target, expected } of cases) {
      const flushed: string[] = [];
      await flushDirectories(
        overrideEnv(local, {
          os,
          flushDir: async (dirPath) => {
            flushed.push(dirPath);
            return { ok: true, value: undefined };
          },
        }),
        dirs,
        [target],
        "a",
        createDefaultEnvContext(),
        windows,
      );
      assert.deepEqual(flushed, expected, os);
    }
  },
);

nodeTest("bytesEqual matches subarray slices with and without global Buffer", () => {
  const backing = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const check = () => {
    assert.equal(bytesEqual(new Uint8Array(0), new Uint8Array(0)), true);
    assert.equal(bytesEqual(new Uint8Array([1]), new Uint8Array([1, 2])), false);
    for (const length of [1, 3, 4, 7, 9]) {
      const left = backing.subarray(1, 1 + length);
      const right = new Uint8Array(left);
      assert.equal(bytesEqual(left, right), true, `equal length ${length}`);
      right[length - 1] = (right[length - 1] ?? 0) ^ 0xff;
      assert.equal(bytesEqual(left, right), false, `unequal length ${length}`);
    }
  };
  check();
  const origBuffer = globalThis.Buffer;
  try {
    Reflect.set(globalThis, "Buffer", undefined);
    check();
  } finally {
    Reflect.set(globalThis, "Buffer", origBuffer);
  }
});

nodeTest("abortSignal stops edit right before writeFile", async (t) => {
  const { cwd, local } = await setup(t);
  const target = join(cwd, "abort-write.txt");
  await writeFile(target, before);
  let opens = 0;
  let writeCalls = 0;
  const writeAbort = new AbortController();
  const writeGuardEnv = overrideEnv(local, {
    openBinaryReader: async (path, opts, ctx) => {
      opens += 1;
      return local.openBinaryReader(path, opts, ctx);
    },
    fileInfo: async (path, ctx) => {
      const result = await local.fileInfo(path, ctx);
      if (path === target && opens === 2) {
        writeAbort.abort(new Error("abort before writeFile"));
      }
      return result;
    },
    writeFile: async (path, content) => {
      writeCalls += 1;
      return local.writeFile(path, content, createDefaultEnvContext());
    },
  });
  receipt(
    await replaceTextInEnv(
      writeGuardEnv,
      { files: [edit("abort-write.txt")] },
      { context: createDefaultEnvContext(writeAbort.signal) },
    ),
    ["failed"],
    [],
    /abort before writeFile/,
  );
  assert.equal(writeCalls, 0);
  assert.equal(await readFile(target, "utf8"), before);
});

nodeTest("abortSignal stops delete right before remove", async (t) => {
  const { cwd, local } = await setup(t);
  const target = join(cwd, "abort-remove.txt");
  await writeFile(target, before);
  const delAbort = new AbortController();
  let delInfos = 0;
  let removeCalls = 0;
  const removeGuardEnv = overrideEnv(local, {
    fileInfo: async (path, ctx) => {
      const result = await local.fileInfo(path, ctx);
      if (path === target && ++delInfos === 3) {
        delAbort.abort(new Error("abort before remove"));
      }
      return result;
    },
    remove: async (path, opts) => {
      removeCalls += 1;
      return local.remove(path, opts, createDefaultEnvContext());
    },
  });
  receipt(
    await applyPatchInEnv(removeGuardEnv, patch("*** Delete File: abort-remove.txt"), false, {
      context: createDefaultEnvContext(delAbort.signal),
    }),
    ["failed"],
    [],
    /abort before remove/,
  );
  assert.equal(removeCalls, 0);
  assert.equal(await readFile(target, "utf8"), before);
});
