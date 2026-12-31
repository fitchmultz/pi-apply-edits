import assert from "node:assert/strict";
import { chmod, lstat, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { FileError } from "@earendil-works/pi-durable/env";
import { applyPatchInEnv } from "../src/env/apply-edits.ts";
import { createDefaultEnvContext } from "../src/env/types.ts";
import {
  after,
  before,
  createRespellEnv,
  move,
  overrideEnv,
  patch,
  receipt,
  setup,
} from "./env-engine-support.ts";

nodeTest("edited moves flush complete content before publishing with source mode", async (t) => {
  const { env, cwd, publications } = await setup(t);
  const src = join(cwd, "src");
  const dst = join(cwd, "dst");
  await writeFile(src, "#!/bin/sh\nold\n");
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
});

nodeTest("a pure move whose rename throws reports uncertain paths", async (t) => {
  const { cwd, local } = await setup(t);
  const src = join(cwd, "src");
  const dst = join(cwd, "dst");
  await writeFile(src, before);
  const throwRenameEnv = overrideEnv(local, {
    renameFile: async () => {
      throw new Error("rename exploded");
    },
  });
  receipt(
    await applyPatchInEnv(throwRenameEnv, patch("*** Update File: src\n*** Move to: dst")),
    ["uncertain"],
    [],
    /rename exploded/,
  );
  assert.equal(await readFile(src, "utf8"), before);
  await assert.rejects(lstat(dst), { code: "ENOENT" });
});

nodeTest("a stale pure move creates no destination directories", async (t) => {
  const { cwd, local } = await setup(t);
  const src = join(cwd, "src");
  await writeFile(src, before);
  let armed = false;
  let createDirCalls = 0;
  const stalePureEnv = overrideEnv(local, {
    fileInfo: async (...args) => {
      if (armed) {
        armed = false;
        await writeFile(src, "newer");
      }
      return local.fileInfo(...args);
    },
    createDir: async (...args) => {
      createDirCalls += 1;
      return local.createDir(...args);
    },
  });
  receipt(
    await applyPatchInEnv(
      stalePureEnv,
      patch("*** Update File: src\n*** Move to: x/y/dst"),
      false,
      {
        onProgress(summary) {
          if (summary.startsWith("Publishing")) {
            armed = true;
          }
        },
      },
    ),
    ["failed"],
    [],
    /changed on disk/,
  );
  assert.equal(createDirCalls, 0);
  assert.deepEqual(await readdir(cwd), ["src"]);
  assert.equal(await readFile(src, "utf8"), "newer");
});

nodeTest(
  "edited moves refuse mode changes after flush or failed rename across regular and set-ID modes",
  async (t) => {
    for (const phase of ["flush", "failed rename"] as const) {
      for (const mode of [0o644, 0o4755] as const) {
        const { env, local, cwd, publications } = await setup(t);
        const src = join(cwd, "src");
        await writeFile(src, before);
        const metadata = { mode: 0o600 };
        const info = local.fileInfo.bind(local);
        const withMode = (result: Awaited<ReturnType<typeof info>>) =>
          result.ok && result.value.path === src
            ? { ...result, value: { ...result.value, mode: metadata.mode } }
            : result;
        local.fileInfo = async (...args) => withMode(await info(...args));
        const open = local.openBinaryReader.bind(local);
        local.openBinaryReader = async (...args) => {
          const opened = await open(...args);
          if (opened.ok) {
            const readerInfo = opened.value.info.bind(opened.value);
            opened.value.info = async (ctx) => withMode(await readerInfo(ctx));
          }
          return opened;
        };
        if (phase === "flush") {
          const flush = local.flushFile.bind(local);
          local.flushFile = async (...args) => {
            const res = await flush(...args);
            metadata.mode = mode;
            return res;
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
      }
    }
  },
);

nodeTest(
  "edited move restores source or reports uncertainty after write, partial, flush, rename, and rollback faults",
  async (t) => {
    const failure = { ok: false, error: new FileError("unknown", "fault") } as const;
    const cases: readonly {
      fault: "write" | "partial" | "flush" | "rename" | "rollback";
      status: "failed" | "uncertain";
      content: string;
    }[] = [
      { fault: "write", status: "failed", content: before },
      { fault: "partial", status: "uncertain", content: "partial" },
      { fault: "flush", status: "failed", content: before },
      { fault: "rename", status: "failed", content: before },
      { fault: "rollback", status: "uncertain", content: after },
    ];
    for (const { fault, status, content } of cases) {
      const { cwd, local } = await setup(t);
      const src = join(cwd, "src");
      await writeFile(src, before);
      await chmod(src, 0o600);
      let failOnce = true;
      let failRollbackWrite = false;
      const faultEnv = overrideEnv(local, {
        writeFile: async (...args) => {
          if (failRollbackWrite) {
            return failure;
          }
          if ((fault === "write" || fault === "partial") && failOnce) {
            failOnce = false;
            if (fault === "partial") {
              await writeFile(src, "partial");
            }
            return failure;
          }
          return local.writeFile(...args);
        },
        flushFile: async (...args) => {
          if (fault === "flush" && failOnce) {
            failOnce = false;
            return failure;
          }
          return local.flushFile(...args);
        },
        renameFile: async (...args) => {
          if (fault === "rename" || fault === "rollback") {
            if (fault === "rollback") {
              failRollbackWrite = true;
            }
            return failure;
          }
          return local.renameFile(...args);
        },
      });
      receipt(await applyPatchInEnv(faultEnv, move), [status], [], /fault/);
      assert.deepEqual(await readdir(cwd), ["src"]);
      assert.equal(await readFile(src, "utf8"), content, fault);
      assert.equal((await stat(src)).mode & 0o777, 0o600, fault);
    }
  },
);

nodeTest(
  "external replacement during failed or successful source flush is never moved or rolled back",
  async (t) => {
    for (const sync of ["failed", "successful"] as const) {
      const { cwd, local } = await setup(t);
      const src = join(cwd, "src");
      await writeFile(src, before);
      let injected = false;
      const extEnv = overrideEnv(local, {
        flushFile: async (...args) => {
          const res = await local.flushFile(...args);
          if (!injected) {
            injected = true;
            await writeFile(src, "external replacement");
            return sync === "successful"
              ? res
              : { ok: false, error: new FileError("unknown", "lost sync") };
          }
          return res;
        },
      });
      receipt(
        await applyPatchInEnv(extEnv, move),
        ["uncertain"],
        [],
        sync === "successful" ? /changed/ : /lost sync.*changed/,
      );
      assert.deepEqual(await readdir(cwd), ["src"]);
      assert.equal(await readFile(src, "utf8"), "external replacement");
    }
  },
);

nodeTest(
  "non-respelling destination appearing after ambiguous rename blocks source revert",
  async (t) => {
    const { cwd, local } = await setup(t);
    const src = join(cwd, "src.txt");
    const dst = join(cwd, "dst.txt");
    await writeFile(src, before);
    let writeCount = 0;
    const dstAppearedEnv = overrideEnv(local, {
      writeFile: async (...args) => {
        writeCount += 1;
        return local.writeFile(...args);
      },
      renameFile: async () => {
        await writeFile(dst, after);
        throw new Error("ambiguous rename after dst appeared");
      },
    });
    receipt(
      await applyPatchInEnv(
        dstAppearedEnv,
        patch("*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-old\n+new"),
      ),
      ["uncertain"],
      [],
      /exists after rename failure/,
    );
    assert.equal(writeCount, 1);
    assert.equal(await readFile(src, "utf8"), after);
    assert.equal(await readFile(dst, "utf8"), after);
  },
);

nodeTest(
  "move source restore flushes parent and surfaces non-unsupported flush errors as warnings",
  async (t) => {
    for (const [code, message, expectWarning] of [
      ["not_supported", "no dir sync", false],
      ["permission_denied", "dir sync boom", true],
    ] as const) {
      const { cwd, local } = await setup(t);
      const src = join(cwd, "src.txt");
      await writeFile(src, before);
      let restoreFlushes = 0;
      const restoreEnv = overrideEnv(local, {
        renameFile: async () => ({
          ok: false,
          error: new FileError("permission_denied", "rename blocked"),
        }),
        flushDir: async () => {
          restoreFlushes += 1;
          return { ok: false, error: new FileError(code, message) };
        },
      });
      const result = await applyPatchInEnv(
        restoreEnv,
        patch("*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-old\n+new"),
      );
      receipt(result, ["failed"], [], /The original content of src\.txt is intact\./);
      assert.equal(restoreFlushes, 1);
      assert.equal(await readFile(src, "utf8"), before);
      const [file] = result.details.files;
      assert(file !== undefined);
      if (expectWarning) {
        assert.match(result.details.error ?? "", new RegExp(message));
        assert.equal(file.warnings.length, 1);
        assert.match(file.warnings[0] ?? "", new RegExp(message));
      } else {
        assert.equal(file.warnings.length, 0);
      }
    }
  },
);

nodeTest(
  "failed edited move preserves created destination directories and discloses them",
  async (t) => {
    const { cwd, local } = await setup(t);
    const src = join(cwd, "src.txt");
    await writeFile(src, before);
    let removeCalls = 0;
    const keptDirsEnv = overrideEnv(local, {
      renameFile: async () => ({ ok: false, error: new FileError("unknown", "fault") }),
      remove: async (...args) => {
        removeCalls += 1;
        return local.remove(...args);
      },
    });
    receipt(
      await applyPatchInEnv(
        keptDirsEnv,
        patch("*** Update File: src.txt\n*** Move to: deep/nested/dst\n@@\n-old\n+new"),
      ),
      ["failed"],
      [],
      /fault.*Destination directories were left in place: .*deep.*nested/,
    );
    assert.equal(removeCalls, 0);
    assert.deepEqual(await readdir(join(cwd, "deep")), ["nested"]);
    assert.deepEqual(await readdir(join(cwd, "deep", "nested")), []);
    assert.equal(await readFile(src, "utf8"), before);
  },
);

nodeTest(
  "createDir failure discloses maybe-created directories except for not_supported",
  async (t) => {
    for (const [code, message, expectDisclosure] of [
      ["permission_denied", "mkdir failed midway", true],
      ["not_supported", "mkdir unsupported", false],
    ] as const) {
      const { cwd, local } = await setup(t);
      await writeFile(join(cwd, "src.txt"), before);
      const env = overrideEnv(local, {
        createDir: async () => ({ ok: false, error: new FileError(code, message) }),
      });
      const result = await applyPatchInEnv(
        env,
        patch("*** Update File: src.txt\n*** Move to: a/b/dst.txt"),
      );
      receipt(
        result,
        ["failed"],
        [],
        expectDisclosure
          ? /Destination directories may have been left in place:/
          : new RegExp(message),
      );
      if (!expectDisclosure) {
        assert.doesNotMatch(result.details.error ?? "", /left in place/);
      }
    }
  },
);

nodeTest(
  "an unverified case-only rename reports uncertainty despite publishing the edit",
  async (t) => {
    const { local, cwd } = await setup(t);
    const src = join(cwd, "src");
    const dst = join(cwd, "SRC");
    await writeFile(src, before);
    // Model case-insensitive lookup on Linux too, leaving writes and the rename real.
    const env = overrideEnv(local, {
      fileInfo: async (path, context) => {
        const result = await local.fileInfo(path === dst ? src : path, context);
        return path === dst && result.ok
          ? { ok: true, value: { ...result.value, name: "SRC", path: dst } }
          : result;
      },
      canonicalPath: (path, context) => local.canonicalPath(path === dst ? src : path, context),
      listDir: async () => ({ ok: false, error: new FileError("unknown", "listing denied") }),
    });
    const result = await applyPatchInEnv(
      env,
      patch("*** Update File: src\n*** Move to: SRC\n@@\n-old\n+new"),
    );
    receipt(result, ["uncertain"], [], /could not be verified.*listing denied/);
    assert.deepEqual(await readdir(cwd), ["SRC"]);
    assert.equal(await readFile(dst, "utf8"), after);
  },
);

nodeTest(
  "respelling kept-name verification reports ASCII, Unicode, and Windows forward-slash kept paths",
  async (t) => {
    const { local } = await setup(t);
    const cases: readonly {
      id: string;
      os?: string;
      dir?: string;
      srcName: string;
      dstName: string;
      edited: boolean;
      expectedError: RegExp;
    }[] = [
      {
        id: "mock:kept:ascii",
        srcName: "src",
        dstName: "SRC",
        edited: true,
        expectedError: /kept the name.*published under the original name/,
      },
      {
        id: "mock:kept:unicode",
        srcName: "Straße",
        dstName: "STRASSE",
        edited: true,
        expectedError: /kept the name.*published under the original name/,
      },
      {
        id: "mock:kept:win",
        os: "win32",
        dir: "C:/Work",
        srcName: "src.txt",
        dstName: "SRC.txt",
        edited: false,
        expectedError: /The filesystem kept the name C:\/Work\/src\.txt;/,
      },
    ];
    for (const c of cases) {
      const fixture = createRespellEnv(local, {
        id: c.id,
        os: c.os,
        dir: c.dir,
        srcName: c.srcName,
        dstName: c.dstName,
        overrides: {
          listDir: async () => ({ ok: true, value: [fixture.infoObj()] }),
        },
      });
      const body = c.edited
        ? `*** Update File: ${c.srcName}\n*** Move to: ${c.dstName}\n@@\n-old\n+new`
        : `*** Update File: ${c.srcName}\n*** Move to: ${c.dstName}`;
      const res = await applyPatchInEnv(fixture.env, patch(body));
      receipt(res, ["failed"], c.edited ? [fixture.srcPath] : [], c.expectedError);
      assert.equal(res.details.files[0]?.path, fixture.srcPath);
    }
  },
);

nodeTest("verifyMoveRespelling uses cleanup context even if aborted during flushDir", async (t) => {
  const { local } = await setup(t);
  const controller = new AbortController();
  let listSignal: AbortSignal | undefined = controller.signal;
  const fixture = createRespellEnv(local, {
    id: "mock:respell-cleanup",
    overrides: {
      flushDir: async () => {
        controller.abort(new Error("aborted after rename"));
        return { ok: true, value: undefined };
      },
      listDir: async (_path, ctx) => {
        listSignal = ctx.abortSignal;
        return { ok: true, value: [{ ...fixture.infoObj(), name: "SRC.txt" }] };
      },
    },
  });
  receipt(
    await applyPatchInEnv(
      fixture.env,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt"),
      false,
      { context: createDefaultEnvContext(controller.signal) },
    ),
    ["applied"],
    [fixture.srcPath, fixture.dstPath],
  );
  assert.equal(listSignal, undefined);
});

nodeTest("respelling planning rejects mismatched destination file info", async (t) => {
  const { local } = await setup(t);
  const fixture = createRespellEnv(local, {
    id: "mock:respell-mismatch",
    overrides: {
      fileInfo: async (path) => {
        if (path === fixture.dir) {
          return {
            ok: true,
            value: { name: "MoveRespell", path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === fixture.srcPath) {
          return { ok: true, value: { ...fixture.infoObj(), mtimeMs: 1 } };
        }
        if (path === fixture.dstPath) {
          return { ok: true, value: { ...fixture.infoObj(), mtimeMs: 999 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
    },
  });
  receipt(
    await applyPatchInEnv(fixture.env, patch("*** Update File: src.txt\n*** Move to: SRC.txt")),
    ["failed"],
    [],
    /Move destination already exists/,
  );
});

nodeTest(
  "assertMoveDestinationAbsent propagates non-not_found canonicalPath errors on respelling",
  async (t) => {
    const { local } = await setup(t);
    let dstCanonCalls = 0;
    const fixture = createRespellEnv(local, {
      id: "mock:respell-canon-deny",
      overrides: {
        canonicalPath: async (path) => {
          if (path === fixture.dstPath) {
            if (++dstCanonCalls >= 3) {
              return {
                ok: false,
                error: new FileError("permission_denied", "dst canonical denied"),
              };
            }
            return { ok: true, value: fixture.srcPath };
          }
          return { ok: true, value: path };
        },
      },
    });
    receipt(
      await applyPatchInEnv(fixture.env, patch("*** Update File: src.txt\n*** Move to: SRC.txt")),
      ["failed"],
      [],
      /dst canonical denied/,
    );
  },
);

nodeTest(
  "respelling rollback on ambiguous rename reports uncertain without reverting across listDir outcomes",
  async (t) => {
    const { local } = await setup(t);
    const editRespell = patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new");
    const cases: readonly {
      id: string;
      listDir?: "default" | "unavailable" | "throws";
      expectedError: RegExp;
    }[] = [
      {
        id: "mock:respell-ambiguous-renamed",
        listDir: "default",
        expectedError: /Original name src\.txt is no longer present/,
      },
      {
        id: "mock:respell-ambiguous-nolist",
        listDir: "unavailable",
        expectedError:
          /Cannot verify whether original name src\.txt is still present because listDir is unavailable/,
      },
      {
        id: "mock:respell-ambiguous-throw",
        listDir: "throws",
        expectedError: /Original name src\.txt could not be verified: listDir exploded/,
      },
    ];
    for (const c of cases) {
      let writes = 0;
      const overrides: Parameters<typeof createRespellEnv>[1] = {
        id: c.id,
        onWrite: (count) => {
          writes = count;
          return null;
        },
        overrides: {
          renameFile: async () => {
            throw new Error("rename dropped");
          },
          ...(c.listDir === "unavailable" ? { listDir: undefined } : {}),
          ...(c.listDir === "throws"
            ? {
                listDir: async () => {
                  throw new Error("listDir exploded");
                },
              }
            : {}),
        },
      };
      const fixture = createRespellEnv(local, overrides);
      receipt(await applyPatchInEnv(fixture.env, editRespell), ["uncertain"], [], c.expectedError);
      assert.equal(writes, 1, c.id);
    }
  },
);

nodeTest(
  "respelling rollback on definite pre-write rename error restores cleanly without listDir",
  async (t) => {
    const { local } = await setup(t);
    let writes = 0;
    const fixture = createRespellEnv(local, {
      id: "mock:respell-nolist-definite",
      onWrite: (count) => {
        writes = count;
        return null;
      },
      overrides: {
        listDir: undefined,
        renameFile: async () => ({
          ok: false,
          error: new FileError("permission_denied", "rename denied without listDir"),
        }),
      },
    });
    receipt(
      await applyPatchInEnv(
        fixture.env,
        patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
      ),
      ["failed"],
      [],
      /The original content of src\.txt is intact\./,
    );
    assert.equal(writes, 2);
  },
);

nodeTest(
  "respelling rollback failure after definite pre-write rename error narrows uncertainty to source",
  async (t) => {
    const { local } = await setup(t);
    const fixture = createRespellEnv(local, {
      id: "mock:respell-definite-narrow",
      onWrite: (count) => (count === 2 ? new Error("rollback write failed") : null),
      overrides: {
        renameFile: async () => ({
          ok: false,
          error: new FileError("permission_denied", "rename denied"),
        }),
        listDir: async () => ({ ok: true, value: [fixture.infoObj()] }),
      },
    });
    const res = await applyPatchInEnv(
      fixture.env,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(res, ["uncertain"], [], /Uncertain paths: \/mnt\/MoveRespell\/src\.txt$/);
    assert.doesNotMatch(res.details.error ?? "", /Uncertain paths:.*SRC\.txt/);
  },
);

nodeTest("abortSignal stops edited move right before writeFile", async (t) => {
  const { cwd, local } = await setup(t);
  const target = join(cwd, "abort-move.txt");
  await writeFile(target, before);
  const moveWriteAbort = new AbortController();
  let moveWriteCalls = 0;
  let sawMoveRead = false;
  let moveParentCanonicals = 0;
  const moveWriteEnv = overrideEnv(local, {
    openBinaryReader: async (path, opts, ctx) => {
      const reader = await local.openBinaryReader(path, opts, ctx);
      if (path === target) {
        sawMoveRead = true;
      }
      return reader;
    },
    canonicalPath: async (path, ctx) => {
      const result = await local.canonicalPath(path, ctx);
      if (sawMoveRead && path === cwd && ++moveParentCanonicals === 1) {
        moveWriteAbort.abort(new Error("abort before move writeFile"));
      }
      return result;
    },
    writeFile: async (path, content) => {
      moveWriteCalls += 1;
      return local.writeFile(path, content, createDefaultEnvContext());
    },
  });
  receipt(
    await applyPatchInEnv(
      moveWriteEnv,
      patch("*** Update File: abort-move.txt\n*** Move to: abort-move-dst.txt\n@@\n-old\n+new"),
      false,
      { context: createDefaultEnvContext(moveWriteAbort.signal) },
    ),
    ["failed"],
    [],
    /abort before move writeFile/,
  );
  assert.equal(moveWriteCalls, 0);
  assert.equal(await readFile(target, "utf8"), before);
});

nodeTest("abortSignal stops edited move right before renameFile and restores source", async (t) => {
  const { cwd, local } = await setup(t);
  const target = join(cwd, "abort-move.txt");
  const dst = join(cwd, "abort-move-dst.txt");
  await writeFile(target, before);
  const moveRenameAbort = new AbortController();
  let wroteEditedSource = false;
  let renameCalls = 0;
  const moveRenameEnv = overrideEnv(local, {
    writeFile: async (path, content, ctx) => {
      if (path === target) {
        wroteEditedSource = true;
      }
      return local.writeFile(path, content, ctx);
    },
    fileInfo: async (path, ctx) => {
      const result = await local.fileInfo(path, ctx);
      if (wroteEditedSource && path === dst) {
        moveRenameAbort.abort(new Error("abort before renameFile"));
      }
      return result;
    },
    renameFile: async (from, to) => {
      renameCalls += 1;
      return local.renameFile(from, to, createDefaultEnvContext());
    },
  });
  receipt(
    await applyPatchInEnv(
      moveRenameEnv,
      patch("*** Update File: abort-move.txt\n*** Move to: abort-move-dst.txt\n@@\n-old\n+new"),
      false,
      { context: createDefaultEnvContext(moveRenameAbort.signal) },
    ),
    ["failed"],
    [],
    /abort before renameFile/,
  );
  assert.equal(renameCalls, 0);
  assert.equal(await readFile(target, "utf8"), before);
  assert.equal((await local.fileInfo(dst, createDefaultEnvContext())).ok, false);
});
