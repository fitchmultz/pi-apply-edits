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
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import { FileError } from "@earendil-works/pi-durable/env";
import type { EditingExecution } from "../src/editing/contracts.ts";
import { applyPatchInEnv, replaceTextInEnv, writeFilesInEnv } from "../src/env/apply-edits.ts";
import {
  assertEnvFileAddress,
  decodeRawFileUrlPath,
  envBaseName,
  envDisplayPath,
  envParentDir,
  extractEnvTraversalPrefixes,
  normalizeEnvComparisonKey,
  resolveCanonicalEnvPath,
} from "../src/env/paths.ts";
import { runEnvToolExecution } from "../src/env/tool-runner.ts";
import { createDefaultEnvContext, type EnvExecutionEnv } from "../src/env/types.ts";
import { displayRelativePath, resolvePatchPath } from "../src/patch/parser.ts";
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
  "environment OS controls lock keys, UNC/POSIX normalization, and relative display paths",
  async (t) => {
    const { env, local } = await setup(t);
    local.fileInfo = async (path) => ({
      ok: true,
      value: { path, name: "File", kind: "file", size: 0, mtimeMs: 0 },
    });
    local.canonicalPath = async (path) => ({ ok: true, value: path });
    const context = createDefaultEnvContext();
    const drivePath = "C:\\Dir\\File";
    const unc = "//server/share";

    Reflect.deleteProperty(local, "os");
    const inferred = await resolveCanonicalEnvPath(env, drivePath, context, new Map());
    assert.equal(inferred.windows, true);
    assert.equal(inferred.targetKey, "c:\\dir\\file");
    assert.equal(resolvePatchPath("note", unc), "//server/share/note");
    assert.equal((await resolveCanonicalEnvPath(env, unc, context, new Map())).windows, false);

    Object.assign(local, { os: "linux" });
    const posix = await resolveCanonicalEnvPath(env, drivePath, context, new Map());
    assert.equal(posix.windows, false);
    assert.equal(posix.targetKey, drivePath);

    Object.assign(local, { os: "win32" });
    const share = await resolveCanonicalEnvPath(env, unc, context, new Map());
    assert.equal(share.windows, true);
    assert.equal(envBaseName(unc, true), "");
    assert.equal(envBaseName("//server/share/file", true), "file");
    assert.equal(envParentDir(unc, true), "//server/share/");
    assert.equal(envParentDir("//server/share/file", true), "//server/share/");
    assert.equal(envParentDir("//server/share/", true), "//server/share/");

    const { windows, targetKey } = await resolveCanonicalEnvPath(
      env,
      "/Dir/File",
      context,
      new Map(),
    );
    assert.equal(windows, true);
    assert.equal(targetKey, "\\dir\\file");

    for (const display of [displayRelativePath, envDisplayPath]) {
      assert.equal(display("C:\\Work\\File", "c:\\work"), "File");
      assert.equal(display("C:\\Work\\~\\note", "c:\\work"), ".\\~\\note");
      assert.equal(display("C:/Work/~/note", "c:\\work"), "./~/note");
      assert.equal(display("//SERVER/Share/File", "//server/share", true), "File");
    }
    const displayCases: readonly [string, string, boolean, string][] = [
      ["/Dir\\", "/Dir", true, "."],
      ["/Dir\\File", "/Dir", true, "File"],
      ["/Dir/File", "/Dir", true, "File"],
      ["C:/Dir/File", "C:/Dir/", true, "File"],
      ["C:/Dir/Sub\\File", "C:\\Dir", true, "Sub\\File"],
      ["C:\\Work", "c:/work/", true, "."],
      ["//server/share", "//server/share/", true, "."],
      ["\\\\SERVER\\Share", "//server/share/", true, "."],
      ["C:/Dir\\", "C:/Dir", false, "C:/Dir\\"],
      ["C:/Dir\\File", "C:/Dir", false, "C:/Dir\\File"],
      ["C:/Dir/File", "C:/Dir", false, "File"],
      ["/a//b", "/a/b", false, "."],
      ["/a//b/file.txt", "/a/b", false, "file.txt"],
      ["//", "/", false, "//"],
      ["//host//share", "//host/share/", false, "."],
    ];
    for (const [target, base, win, expected] of displayCases) {
      assert.equal(envDisplayPath(target, base, win), expected, `${target} vs ${base}`);
    }

    assert.equal(
      normalizeEnvComparisonKey("//server/share", true),
      normalizeEnvComparisonKey("//server/share/", true),
    );
    assert.equal(
      normalizeEnvComparisonKey("//server/share", true),
      normalizeEnvComparisonKey("\\\\SERVER\\Share\\", true),
    );
    assert.equal(normalizeEnvComparisonKey("/a//b///c/", false), "/a/b/c");
    assert.equal(normalizeEnvComparisonKey("//host//share/", false), "//host/share");
    assert.equal(normalizeEnvComparisonKey("//", false), "//");
    assert.equal(normalizeEnvComparisonKey("///", false), "/");
    assert.equal(envParentDir("//share", false), "//");
    assert.equal(envParentDir("//", false), "//");
    assert.equal(envParentDir("//share/sub", false), "//share");
  },
);

nodeTest(
  "Windows move receipts match planning and error paths under a POSIX-style cwd",
  async (t) => {
    const { local } = await setup(t);
    let occupied = false;
    const winPosixEnv = overrideEnv(local, {
      os: "win32",
      cwd: "/Dir",
      absolutePath: async (path) => ({ ok: true, value: path }),
      joinPath: async (parts) => ({ ok: true, value: parts.join("\\") }),
      canonicalPath: async (path) => ({ ok: true, value: path }),
      fileInfo: async (path) => {
        if (path === "/Dir\\Renamed" && !occupied) {
          return { ok: false, error: new FileError("not_found", "missing") };
        }
        return {
          ok: true,
          value: {
            path,
            name: path,
            kind: path === "/Dir" ? "directory" : "file",
            size: 0,
            mtimeMs: 0,
          },
        };
      },
      renameFile: async () => {
        occupied = true;
        return { ok: true, value: undefined };
      },
      flushDir: async () => ({ ok: true, value: undefined }),
    });
    const moveInput = patch("*** Update File: /Dir\\File\n*** Move to: /Dir\\Renamed");
    const progress: string[] = [];
    const preview = await applyPatchInEnv(winPosixEnv, moveInput, true, {
      onProgress: (summary) => progress.push(summary),
    });
    receipt(preview, ["unattempted"], []);
    assert.match(progress.join("\n"), /1\/1: File\./);
    assert.match(preview.summary, /File → Renamed/);

    occupied = true;
    const failedMove = await applyPatchInEnv(winPosixEnv, moveInput);
    receipt(failedMove, ["failed"], [], /destination already exists: Renamed\./);

    occupied = false;
    const appliedMove = await applyPatchInEnv(winPosixEnv, moveInput);
    receipt(appliedMove, ["applied"], ["/Dir\\File", "/Dir\\Renamed"]);
    for (const result of [preview, failedMove, appliedMove]) {
      const [file] = result.details.files;
      assert(file !== undefined);
      assert.equal(file.path, "/Dir\\File");
      assert.equal(file.moveTo, "/Dir\\Renamed");
    }
    assert.match(appliedMove.summary, /File → Renamed/);
  },
);

nodeTest("a drive target identifies Windows throughout an OS-less batch", async (t) => {
  const { local } = await setup(t);
  const removed: string[] = [];
  const osless = overrideEnv(local, {
    os: undefined,
    cwd: "/Dir",
    absolutePath: async (path) => ({ ok: true, value: path }),
    canonicalPath: async (path) => ({ ok: true, value: path }),
    fileInfo: async (path) => {
      if (path === "/dir\\Missing") {
        return { ok: false, error: new FileError("not_found", "missing") };
      }
      return {
        ok: true,
        value: {
          path,
          name: path,
          kind: ["/dir", "/", "C:\\"].includes(path) ? "directory" : "file",
          size: 0,
          mtimeMs: 0,
        },
      };
    },
    remove: async (path) => {
      removed.push(path);
      return { ok: false, error: new FileError("permission_denied", "denied") };
    },
  });
  const delProgress: string[] = [];
  const deletes = "*** Delete File: /dir\\~\\note\n*** Delete File: C:\\Other";
  const delPreview = await applyPatchInEnv(osless, patch(deletes), true, {
    onProgress: (summary) => delProgress.push(summary),
  });
  receipt(delPreview, ["unattempted", "unattempted"], []);
  assert.match(delPreview.summary, /: \.\\~\\note, C:\\Other/);
  assert.match(delProgress.join("\n"), /1\/2: \.\\~\\note\./);
  assert.equal(delPreview.details.files[0]?.path, "/dir\\~\\note");

  const delFailed = await applyPatchInEnv(
    osless,
    patch(`*** Delete File: /dir\\Missing\n${deletes}`),
  );
  receipt(delFailed, ["failed", "failed", "unattempted"], [], /denied/);
  assert.match(delFailed.summary, /Failed or uncertain: Missing, \.\\~\\note\n/);
  assert.match(
    delFailed.summary,
    /Earlier planning failures \(not attempted\):\n\nfiles\[0\]: File does not exist: Missing\./,
  );
  assert.deepEqual(removed, ["/dir\\~\\note"]);
});

nodeTest(
  "OS-less Windows partial failures display applied corrections relative to cwd",
  async (t) => {
    const { local, cwd } = await setup(t);
    const path = join(cwd, "src");
    await writeFile(path, before);
    const partialEnv = overrideEnv(local, {
      os: undefined,
      cwd: cwd.toUpperCase(),
      absolutePath: async (target) => ({ ok: true, value: target }),
      fileInfo: async (target, context) =>
        target === "C:\\missing"
          ? { ok: false, error: new FileError("not_found", "missing") }
          : local.fileInfo(target === "C:\\" ? cwd : target, context),
      canonicalPath: async (target, context) =>
        target === "C:\\" ? { ok: true, value: target } : local.canonicalPath(target, context),
    });
    receipt(
      await replaceTextInEnv(partialEnv, { files: [edit(path, "old   "), edit("C:\\missing")] }),
      ["applied", "failed"],
      [path],
      /Applied corrections: src: edits\[0\] used normalized/,
    );
    assert.equal(await readFile(path, "utf8"), after);
  },
);

async function refuseNonFile(env: EnvExecutionEnv, reason: RegExp) {
  receipt(await replaceTextInEnv(env, { files: [edit("src")] }), ["failed"], [], reason);
  receipt(
    await writeFilesInEnv(env, { files: [{ path: "src", mode: "replace", content: after }] }),
    ["failed"],
    [],
    reason,
  );
  receipt(
    await writeFilesInEnv(env, { files: [{ path: "src", mode: "create", content: after }] }),
    ["failed"],
    [],
    reason,
  );
  receipt(await applyPatchInEnv(env, move), ["failed"], [], reason);
  receipt(
    await applyPatchInEnv(env, patch("*** Update File: src\n*** Move to: dst")),
    ["failed"],
    [],
    reason,
  );
  await assert.rejects(lstat(join(env.cwd, "dst")), { code: "ENOENT" });
}

nodeTest("a final symlink is never opened for editing or moved as its referent", async (t) => {
  const { env, cwd, calls, publications } = await setup(t);
  const target = join(cwd, "target");
  await writeFile(target, before);
  await symlink("target", join(cwd, "src"));
  await refuseNonFile(env, /symbolic link/i);
  assert.deepEqual(publications(), []);
  assert.equal(
    calls.some((call) => call.method === "openBinaryReader"),
    false,
  );
  assert.equal(await readlink(join(cwd, "src")), "target");
  assert.equal(await readFile(target, "utf8"), before);
});

nodeTest("a directory and its children survive every file operation", async (t) => {
  const { env, cwd, publications } = await setup(t);
  await mkdir(join(cwd, "src"));
  const child = join(cwd, "src", "child");
  await writeFile(child, before);
  await refuseNonFile(env, /directory/i);
  receipt(await applyPatchInEnv(env, patch("*** Delete File: src")), ["failed"], [], /directory/i);
  assert.deepEqual(publications(), []);
  assert.equal(await readFile(child, "utf8"), before);
});

nodeTest("a move can traverse a symbolic link to a destination directory", async (t) => {
  const { env, cwd } = await setup(t);
  const src = join(cwd, "src");
  await writeFile(src, before);
  await mkdir(join(cwd, "real"));
  await symlink("real", join(cwd, "alias"), "dir");
  receipt(
    await applyPatchInEnv(env, patch("*** Update File: src\n*** Move to: alias/dst")),
    ["applied"],
    [src, join(cwd, "real", "dst")],
  );
  await assert.rejects(lstat(src), { code: "ENOENT" });
  assert.equal(await readlink(join(cwd, "alias")), "real");
  assert.equal(await readFile(join(cwd, "real", "dst"), "utf8"), before);
});

nodeTest(
  "removed directory symlinks reject dependent batch targets in preview and commit",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    await mkdir(join(cwd, "real"));
    const file = join(cwd, "real", "file");
    await writeFile(file, before);
    await writeFile(join(cwd, "src"), before);
    await symlink("real", join(cwd, "link"), "dir");

    const cases: readonly [string, RegExp][] = [
      [
        "*** Delete File: link\n*** Delete File: link/file",
        /files\[1\] depends on an ancestor removed by files\[0\]/,
      ],
      [
        "*** Update File: link\n*** Move to: link/dst\n*** Delete File: link/file",
        /files\[1\] depends on an ancestor removed by files\[0\]/,
      ],
      ["*** Delete File: link\n*** Add File: link/new.txt\n+new", /ancestor/],
      ["*** Delete File: link\n*** Update File: src\n*** Move to: link/new.txt", /ancestor/],
    ];
    for (const [body, reason] of cases) {
      for (const preview of [true, false]) {
        receipt(
          await applyPatchInEnv(env, patch(body), preview),
          ["unattempted", "unattempted"],
          [],
          reason,
        );
      }
    }
    assert.deepEqual(publications(), []);
    assert.equal(await readlink(join(cwd, "link")), "real");
    assert.deepEqual(await readdir(join(cwd, "real")), ["file"]);
    assert.equal(await readFile(file, "utf8"), before);
    assert.equal(await readFile(join(cwd, "src"), "utf8"), before);
  },
);

nodeTest(
  "assertNoRemovedAncestors never queries root and resolveCanonicalEnvPath('/') never lists root",
  async (t) => {
    const { cwd, local } = await setup(t);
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
    receipt(
      await applyPatchInEnv(
        rootGuardEnv,
        patch("*** Delete File: del.txt\n*** Update File: keep.txt\n@@\n-old\n+new"),
      ),
      ["applied", "applied"],
      [join(cwd, "del.txt"), join(cwd, "keep.txt")],
    );
    assert.deepEqual(rootOps, []);
    await resolveCanonicalEnvPath(rootGuardEnv, "/", createDefaultEnvContext(), new Map());
    assert.equal(rootListDirCalls, 0);
  },
);

nodeTest(
  "invalid move ancestors and directory creates fail the whole batch in preview and commit",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    await writeFile(join(cwd, "src"), before);
    await mkdir(join(cwd, "dir"));
    await symlink("missing", join(cwd, "dangling"));
    for (const preview of [false, true]) {
      for (const [operation, reason] of [
        ["*** Update File: src\n*** Move to: dangling/dst", /dangling symbolic link/i],
        ["*** Update File: src\n*** Move to: src/dst", /not a directory/i],
        ["*** Add File: dir\n+wrong", /directory/i],
      ] as const) {
        receipt(
          await applyPatchInEnv(env, patch("*** Add File: first\n+new\n" + operation), preview),
          ["unattempted", "failed"],
          [],
          reason,
        );
      }
    }
    assert.deepEqual(publications(), []);
    assert.deepEqual(
      (await readdir(cwd)).toSorted((a, b) => a.localeCompare(b)),
      ["dangling", "dir", "src"],
    );
    assert.equal(await readFile(join(cwd, "src"), "utf8"), before);
  },
);

nodeTest("failed and malformed targets retain environment-resolved paths", async (t) => {
  const { env, cwd, publications } = await setup(t);
  const paths = ["~/missing.txt", pathToFileURL(join(cwd, "missing file")).href];
  const resolved = await Promise.all(
    paths.map(async (path) => {
      const result = await env.absolutePath(path, createDefaultEnvContext());
      assert(result.ok);
      return result.value;
    }),
  );
  const missing = await replaceTextInEnv(env, { files: paths.map((path) => edit(path)) });
  receipt(missing, ["failed", "failed"], [], /missing/);
  assert.deepEqual(
    missing.details.files.map((file) => file.path),
    resolved,
  );
  const malformed = await runEnvToolExecution(
    "replace_text",
    { files: paths.map((path) => ({ path, edits: null })) },
    { env },
  );
  assert.deepEqual(
    malformed.details.files.map((file) => file.path),
    resolved,
  );
  assert.deepEqual(publications(), []);
});

nodeTest(
  "raw directory addresses, file:// URLs, NUL bytes, and invalid absolutePath outputs are rejected",
  async (t) => {
    const { env, cwd, calls, publications, local } = await setup(t);
    for (const name of ["foo.txt", "dot.txt", "del.txt", "src.txt"]) {
      await writeFile(join(cwd, name), before);
    }

    const badCases: readonly [string, () => Promise<EditingExecution>][] = [
      ["foo.txt/", () => replaceTextInEnv(env, { files: [edit("foo.txt/")] })],
      ["dot.txt/.", () => replaceTextInEnv(env, { files: [edit("dot.txt/.")] })],
      ["dot.txt/..", () => replaceTextInEnv(env, { files: [edit("dot.txt/..")] })],
      ["del.txt/", () => applyPatchInEnv(env, patch("*** Delete File: del.txt/"))],
      ["newslash/", () => applyPatchInEnv(env, patch("*** Add File: newslash/\n+hi"))],
      [
        "dst.txt/",
        () => applyPatchInEnv(env, patch("*** Update File: src.txt\n*** Move to: dst.txt/")),
      ],
    ];
    for (const [badPath, run] of badCases) {
      calls.length = 0;
      receipt(await run(), ["failed"], [], /Target is a directory path, not a regular file/);
      assert.equal(
        calls.some((call) => call.method === "absolutePath" && call.args[0] === badPath),
        false,
        badPath,
      );
    }
    receipt(
      await replaceTextInEnv(env, { files: [edit("foo.txt"), edit("foo.txt/")] }),
      ["unattempted", "failed"],
      [],
      /files\[1\]: Target is a directory path/,
    );

    const winEnv = overrideEnv(local, { os: "win32" });
    for (const badWin of ["win.txt\\", "win\\.", "C:"]) {
      receipt(
        await writeFilesInEnv(winEnv, { files: [{ path: badWin, content: "hi", mode: "create" }] }),
        ["failed"],
        [],
        /Target is a directory path, not a regular file/,
      );
    }

    const urlDecodeCases: readonly [string, boolean, string | undefined][] = [
      ["file:///tmp/a%2Fb", false, undefined],
      ["file:///C:/a%2Fb", true, undefined],
      ["file:///C:/a%5Cb", true, undefined],
      ["file:///tmp/a%5Cb", false, "/tmp/a\\b"],
      ["FILE:///tmp/allowed%00.txt", false, undefined],
      ["File:///tmp/a.txt", false, undefined],
      ["file:///tmp/a%23b?c#d", false, "/tmp/a#b"],
      ["file:///tmp/a%3Fb?c#d", false, "/tmp/a?b"],
      ["file://localhost", false, "/"],
      ["file://", false, "/"],
    ];
    for (const [raw, windows, expected] of urlDecodeCases) {
      assert.equal(decodeRawFileUrlPath(raw, windows), expected, raw);
    }
    for (const [bad, windows] of [
      ["~", false],
      ["C:.", true],
      ["C:..", true],
      ["file:///C:", true],
      ["file:///tmp/dir/?q=1", false],
      ["file:///tmp/dir/#frag", false],
      ["file:///tmp/%2e%2e", false],
      ["file:///tmp/%2e?a=1", false],
    ] as const) {
      assert.throws(() => assertEnvFileAddress(bad, windows), /Target is a directory path/, bad);
    }

    calls.length = 0;
    receipt(
      await writeFilesInEnv(env, {
        files: [{ path: "file:///tmp/bad%00.txt", content: "x", mode: "create" }],
      }),
      ["failed"],
      [],
      /cannot contain NUL bytes/,
    );
    assert.equal(
      calls.some((call) => call.method === "absolutePath"),
      false,
    );

    receipt(
      await writeFilesInEnv(
        overrideEnv(local, {
          absolutePath: async () => ({ ok: true, value: "/tmp/returned-dir/" }),
        }),
        { files: [{ path: "ok.txt", content: "x", mode: "create" }] },
      ),
      ["failed"],
      [],
      /Target is a directory path/,
    );
    receipt(
      await writeFilesInEnv(
        overrideEnv(local, {
          absolutePath: async () => ({ ok: true, value: "/tmp/bad\0name.txt" }),
        }),
        { files: [{ path: "ok.txt", content: "x", mode: "create" }] },
      ),
      ["failed"],
      [],
      /cannot contain NUL bytes/,
    );
    assert.deepEqual(publications(), []);
  },
);

nodeTest(
  "non-directory traversal prefixes and batch conflicts through .. fail in preview and commit",
  async (t) => {
    const { env, cwd, local, publications } = await setup(t);
    const ctx = createDefaultEnvContext();
    const notdir = join(cwd, "notdir");
    await writeFile(notdir, "file\n");
    await writeFile(join(cwd, "escape.txt"), before);
    await mkdir(join(cwd, "sub"));
    await writeFile(join(cwd, "sub", "ok.txt"), before);

    const backslashUrl = `file://${cwd}/notdir\\../escape.txt`;
    const encodedLocalhostUrl = `file://%6cocalhost${cwd}/notdir/../escape.txt`;
    assert.deepEqual(await extractEnvTraversalPrefixes(local, backslashUrl, cwd, false, ctx), [
      notdir,
    ]);
    assert.deepEqual(
      await extractEnvTraversalPrefixes(local, encodedLocalhostUrl, cwd, false, ctx),
      [notdir],
    );
    assert.deepEqual(await extractEnvTraversalPrefixes(local, "//share/../file", "/", false, ctx), [
      "//share",
    ]);

    for (const preview of [false, true]) {
      for (const badPath of [
        "notdir/../escape.txt",
        `${pathToFileURL(notdir).href}/../escape.txt`,
        backslashUrl,
        encodedLocalhostUrl,
      ]) {
        receipt(
          await replaceTextInEnv(env, { files: [edit(badPath)], preview }),
          ["failed"],
          [],
          /Parent path is not a directory/,
        );
      }
      for (const conflictPath of ["miss/../b.txt", "miss/deep/../b.txt"]) {
        receipt(
          await writeFilesInEnv(env, {
            files: [
              { path: conflictPath, content: "b\n", mode: "create" },
              { path: "miss", content: "m\n", mode: "create" },
            ],
            preview,
          }),
          ["failed", "failed"],
          [],
          /conflict through path traversal prefix/,
        );
      }
    }
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(join(cwd, "escape.txt"), "utf8"), before);
    await assert.rejects(lstat(join(cwd, "b.txt")), { code: "ENOENT" });
    await assert.rejects(lstat(join(cwd, "miss")), { code: "ENOENT" });

    receipt(
      await replaceTextInEnv(env, { files: [edit("sub/../escape.txt"), edit("sub/ok.txt")] }),
      ["applied", "applied"],
      [join(cwd, "escape.txt"), join(cwd, "sub", "ok.txt")],
    );
    assert.equal(await readFile(join(cwd, "escape.txt"), "utf8"), after);
  },
);

nodeTest(
  "extractEnvTraversalPrefixes handles Windows root/drive-relative paths and propagates home errors",
  async (t) => {
    const { env, local } = await setup(t);
    const ctx = createDefaultEnvContext();
    const cases: readonly [string, string, readonly string[]][] = [
      ["file:///C:/work/notdir/../escape.txt", "C:\\work", ["C:\\work\\notdir"]],
      ["\\sub\\..\\file.txt", "C:\\work", ["C:\\sub"]],
      ["C:dir\\..\\file.txt", "D:\\work", []],
      ["C:dir\\..\\file.txt", "C:\\work", ["C:\\work\\dir"]],
    ];
    for (const [raw, cwd, expected] of cases) {
      assert.deepEqual(await extractEnvTraversalPrefixes(env, raw, cwd, true, ctx), expected, raw);
    }
    const homeFailEnv = overrideEnv(local, {
      absolutePath: async () => ({
        ok: false,
        error: new FileError("permission_denied", "no home"),
      }),
    });
    await assert.rejects(
      extractEnvTraversalPrefixes(homeFailEnv, "~/sub/../file.txt", "/work", false, ctx),
      /no home/,
    );
  },
);

nodeTest(
  "lexical removed symlink traversal is caught even when absolutePath resolves symlinks",
  async (t) => {
    const { cwd, local } = await setup(t);
    const realDir = join(cwd, "real");
    await mkdir(join(realDir, "sub"), { recursive: true });
    await writeFile(join(realDir, "file.txt"), before);
    await symlink(realDir, join(cwd, "link"));
    const resolvingEnv = overrideEnv(local, {
      absolutePath: async (raw, c) => {
        const base = await local.absolutePath(raw, c);
        if (!base.ok) {
          return base;
        }
        const prefix = join(cwd, "link", "");
        if (base.value.startsWith(prefix)) {
          return { ok: true, value: join(realDir, base.value.slice(prefix.length)) };
        }
        return base;
      },
    });
    receipt(
      await applyPatchInEnv(
        resolvingEnv,
        patch("*** Delete File: link\n*** Update File: link/sub/../file.txt\n@@\n-old\n+new"),
      ),
      ["failed", "failed"],
      [],
      /conflict through path traversal prefix/,
    );
  },
);

nodeTest("shared traversal prefixes are memoized across files in a batch", async (t) => {
  const { cwd, local } = await setup(t);
  const sharedDir = join(cwd, "shared");
  await mkdir(sharedDir);
  for (const name of ["p1.txt", "p2.txt", "p3.txt"]) {
    await writeFile(join(cwd, name), before);
  }
  let sharedStatCalls = 0;
  const memoEnv = overrideEnv(local, {
    fileInfo: async (path, c) => {
      if (path === sharedDir) {
        sharedStatCalls += 1;
      }
      return local.fileInfo(path, c);
    },
  });
  receipt(
    await replaceTextInEnv(memoEnv, {
      files: [edit("shared/../p1.txt"), edit("shared/../p2.txt"), edit("shared/../p3.txt")],
    }),
    ["applied", "applied", "applied"],
    [join(cwd, "p1.txt"), join(cwd, "p2.txt"), join(cwd, "p3.txt")],
  );
  assert.equal(sharedStatCalls, 2);
});

nodeTest("aborting during resolveBatch leaves all files unattempted", async (t) => {
  const { local } = await setup(t);
  const controller = new AbortController();
  const abortResolveEnv = overrideEnv(local, {
    fileInfo: async (path, c) => {
      controller.abort(new Error("abort in resolve"));
      return local.fileInfo(path, c);
    },
  });
  receipt(
    await writeFilesInEnv(
      abortResolveEnv,
      {
        files: [
          { path: "one.txt", content: "1", mode: "create" },
          { path: "two.txt", content: "2", mode: "create" },
        ],
      },
      { context: createDefaultEnvContext(controller.signal) },
    ),
    ["unattempted", "unattempted"],
    [],
    /abort in resolve/,
  );
});

nodeTest("resolveParentChain propagates non-not_found canonicalPath errors", async (t) => {
  const { cwd, local } = await setup(t);
  const realDir = join(cwd, "realdir");
  const linkDir = join(cwd, "linkdir");
  await mkdir(realDir);
  await symlink(realDir, linkDir);
  let linkCanonCalls = 0;
  const canonDenyEnv = overrideEnv(local, {
    canonicalPath: async (path, c) => {
      if (path === linkDir && ++linkCanonCalls > 1) {
        return {
          ok: false,
          error: new FileError("permission_denied", "parent canonical denied"),
        };
      }
      return local.canonicalPath(path, c);
    },
  });
  receipt(
    await writeFilesInEnv(canonDenyEnv, {
      files: [{ path: "linkdir/new.txt", content: "x", mode: "create" }],
    }),
    ["failed"],
    [],
    /parent canonical denied/,
  );
});

nodeTest("resolveParentChain rejects symlinks injected into missingSegments", async (t) => {
  const { cwd, local } = await setup(t);
  const outside = join(cwd, "outside");
  await mkdir(outside);
  let missingDeepCalls = 0;
  const injectLinkEnv = overrideEnv(local, {
    fileInfo: async (path, c) => {
      if (path === join(cwd, "missing", "deep") && ++missingDeepCalls === 2) {
        await symlink(outside, join(cwd, "missing"));
      }
      return local.fileInfo(path, c);
    },
  });
  receipt(
    await writeFilesInEnv(injectLinkEnv, {
      files: [{ path: "missing/deep/new.txt", content: "escape\n", mode: "create" }],
    }),
    ["failed"],
    [],
    /Parent path changed to a symbolic link/,
  );
  await assert.rejects(lstat(join(outside, "deep")), { code: "ENOENT" });
});

nodeTest(
  "resolveParentChain rejects retargeted direct and ancestor symlink directories during create and move",
  async (t) => {
    const ctx = createDefaultEnvContext();
    const cases: readonly {
      sub: "" | "deep";
      op: "create" | "move";
      expectedError: RegExp;
    }[] = [
      { sub: "", op: "create", expectedError: /Parent symbolic link changed on disk/ },
      { sub: "", op: "move", expectedError: /Parent symbolic link changed on disk/ },
      { sub: "deep", op: "create", expectedError: /Parent path changed on disk/ },
      { sub: "deep", op: "move", expectedError: /Parent path changed on disk/ },
    ];
    for (const { sub, op, expectedError } of cases) {
      const { cwd, local } = await setup(t);
      const realA = join(cwd, "realA");
      const realB = join(cwd, "realB");
      await mkdir(join(realA, "deep"), { recursive: true });
      await mkdir(join(realB, "deep"), { recursive: true });
      const linkDir = join(cwd, "linkdir");
      await symlink(realA, linkDir);
      await writeFile(join(cwd, "src.txt"), before);

      const watchPath = sub === "" ? linkDir : join(linkDir, sub);
      const relPrefix = sub === "" ? "linkdir" : "linkdir/deep";
      let checks = 0;
      let retargeted = false;
      const retargetEnv = overrideEnv(local, {
        fileInfo: async (path, c) => {
          if (path === watchPath && !retargeted && ++checks === 2) {
            retargeted = true;
            await rm(linkDir);
            await symlink(realB, linkDir);
          }
          return local.fileInfo(path, c);
        },
      });
      const res =
        op === "create"
          ? await writeFilesInEnv(retargetEnv, {
              files: [{ path: `${relPrefix}/new.txt`, content: "escape\n", mode: "create" }],
            })
          : await applyPatchInEnv(
              retargetEnv,
              patch(`*** Update File: src.txt\n*** Move to: ${relPrefix}/moved.txt`),
            );
      receipt(res, ["failed"], [], expectedError);
      const fileName = op === "create" ? "new.txt" : "moved.txt";
      assert.equal((await local.fileInfo(join(realB, sub, fileName), ctx)).ok, false);
      assert.equal((await local.fileInfo(join(realA, sub, fileName), ctx)).ok, false);
      assert.equal(await readFile(join(cwd, "src.txt"), "utf8"), before);
    }
  },
);
