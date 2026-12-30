import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { FileError } from "@earendil-works/pi-durable/env";
import type { EditingExecution } from "../src/editing/contracts.ts";
import { applyPatchInEnv, replaceTextInEnv, writeFilesInEnv } from "../src/env/apply-edits.ts";
import { runEnvToolExecution } from "../src/env/tool-runner.ts";
import { createDefaultEnvContext, type EnvExecutionEnv } from "../src/env/types.ts";
import {
  MAX_CHILD_CASE_PROBES,
  assertEnvFileAddress,
  decodeRawFileUrlPath,
  envBaseName,
  envDisplayPath,
  envParentDir,
  extractEnvTraversalPrefixes,
  normalizeEnvComparisonKey,
  resolveCanonicalEnvPath,
} from "../src/env/paths.ts";
import { withEnvMutationQueue } from "../src/env/queue.ts";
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

nodeTest("the environment OS controls lock keys and relative display paths", async (t) => {
  const { env, local } = await setup(t);
  local.fileInfo = async (path) => ({
    ok: true,
    value: { path, name: "File", kind: "file", size: 0, mtimeMs: 0 },
  });
  local.canonicalPath = async (path) => ({ ok: true, value: path });
  const context = createDefaultEnvContext();
  const drivePath = "C:\\Dir\\File";
  Reflect.deleteProperty(local, "os");
  const inferred = await resolveCanonicalEnvPath(env, drivePath, context, new Map());
  assert.equal(inferred.windows, true);
  assert.equal(inferred.targetKey, "c:\\dir\\file");
  const unc = "//server/share";
  assert.equal(resolvePatchPath("note", unc), "//server/share/note");
  assert.equal((await resolveCanonicalEnvPath(env, unc, context, new Map())).windows, false);
  Object.assign(local, { os: "linux" });
  const posix = await resolveCanonicalEnvPath(env, drivePath, context, new Map());
  assert.equal(posix.windows, false);
  assert.equal(posix.targetKey, drivePath);
  Object.assign(local, { os: "win32" });
  const share = await resolveCanonicalEnvPath(env, unc, context, new Map());
  assert.equal(share.windows, true);
  assert.equal(envBaseName(unc, share.windows), "");
  assert.equal(envParentDir(unc, share.windows), "//server/share/");
  const { windows, targetKey } = await resolveCanonicalEnvPath(
    env,
    "/Dir/File",
    context,
    new Map(),
  );
  assert.equal(windows, true);
  assert.equal(targetKey, "\\dir\\file");
  assert.equal(envDisplayPath("/Dir\\", "/Dir", windows), ".");
  assert.equal(envDisplayPath("/Dir\\File", "/Dir", windows), "File");
  assert.equal(envDisplayPath("/Dir/File", "/Dir", windows), "File");
  assert.equal(envDisplayPath("C:/Dir/File", "C:/Dir/", windows), "File");
  assert.equal(envDisplayPath("C:/Dir/Sub\\File", "C:\\Dir", windows), "Sub\\File");
  assert.equal(envDisplayPath("C:/Dir\\", "C:/Dir", posix.windows), "C:/Dir\\");
  assert.equal(envDisplayPath("C:/Dir\\File", "C:/Dir", posix.windows), "C:/Dir\\File");
  assert.equal(envDisplayPath("C:/Dir/File", "C:/Dir", posix.windows), "File");
});

nodeTest("Windows display paths preserve literal home names, case, and UNC roots", () => {
  for (const display of [displayRelativePath, envDisplayPath]) {
    assert.equal(display("C:\\Work\\File", "c:\\work"), "File");
    assert.equal(display("C:\\Work\\~\\note", "c:\\work"), ".\\~\\note");
    assert.equal(display("C:/Work/~/note", "c:\\work"), "./~/note");
    assert.equal(display("//SERVER/Share/File", "//server/share", true), "File");
  }
  assert.equal(envDisplayPath("C:\\Work", "c:/work/"), ".");
  assert.equal(envParentDir("//server/share/file", true), "//server/share/");
  assert.equal(envParentDir("//server/share/", true), "//server/share/");
  assert.equal(envBaseName("//server/share/file", true), "file");
});

nodeTest(
  "Windows move receipts match planning and error paths under a POSIX-style cwd",
  async (t) => {
    const { env, local, publications } = await setup(t);
    Object.assign(local, { os: "win32", cwd: "/Dir" });
    const input = patch("*** Update File: /Dir\\File\n*** Move to: /Dir\\Renamed");
    let occupied = false;
    local.absolutePath = async (path) => ({ ok: true, value: path });
    local.joinPath = async (parts) => ({ ok: true, value: parts.join("\\") });
    local.canonicalPath = async (path) => ({ ok: true, value: path });
    local.fileInfo = async (path) => {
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
    };
    const progress: string[] = [];
    const preview = await applyPatchInEnv(env, input, true, {
      onProgress: (summary) => progress.push(summary),
    });
    receipt(preview, ["unattempted"], []);
    assert.match(progress.join("\n"), /1\/1: File\./);
    assert.match(preview.summary, /File → Renamed/);
    occupied = true;
    const failed = await applyPatchInEnv(env, input);
    receipt(failed, ["failed"], [], /destination already exists: Renamed\./);
    assert.deepEqual(publications(), []);
    occupied = false;
    local.renameFile = async () => {
      occupied = true;
      return { ok: true, value: undefined };
    };
    local.flushDir = async () => ({ ok: true, value: undefined });
    const applied = await applyPatchInEnv(env, input);
    receipt(applied, ["applied"], ["/Dir\\File", "/Dir\\Renamed"]);
    for (const result of [preview, failed, applied]) {
      assert.equal(result.details.files[0]?.path, "/Dir\\File");
      assert.equal(result.details.files[0].moveTo, "/Dir\\Renamed");
    }
    assert.equal(occupied, true);
    assert.match(applied.summary, /File → Renamed/);
  },
);

nodeTest("a drive target identifies Windows throughout an OS-less batch", async (t) => {
  const { env, local, publications } = await setup(t);
  Reflect.deleteProperty(local, "os");
  local.cwd = "/Dir";
  local.absolutePath = async (path) => ({ ok: true, value: path });
  local.canonicalPath = async (path) => ({ ok: true, value: path });
  local.fileInfo = async (path) => {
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
  };
  const progress: string[] = [];
  const deletes = "*** Delete File: /dir\\~\\note\n*** Delete File: C:\\Other";
  const preview = await applyPatchInEnv(env, patch(deletes), true, {
    onProgress: (summary) => progress.push(summary),
  });
  receipt(preview, ["unattempted", "unattempted"], []);
  assert.match(preview.summary, /: \.\\~\\note, C:\\Other/);
  assert.match(progress.join("\n"), /1\/2: \.\\~\\note\./);
  assert.equal(preview.details.files[0]?.path, "/dir\\~\\note");
  local.remove = async () => ({ ok: false, error: new FileError("permission_denied", "denied") });
  const failed = await applyPatchInEnv(env, patch(`*** Delete File: /dir\\Missing\n${deletes}`));
  receipt(failed, ["failed", "failed", "unattempted"], [], /denied/);
  assert.match(failed.summary, /Failed or uncertain: Missing, \.\\~\\note\n/);
  assert.match(
    failed.summary,
    /Earlier planning failures \(not attempted\):\n\nfiles\[0\]: File does not exist: Missing\./,
  );
  assert.deepEqual(publications(), [["remove", "/dir\\~\\note"]]);
});

nodeTest(
  "OS-less Windows partial failures display applied corrections relative to cwd",
  async (t) => {
    const { env, local, cwd } = await setup(t);
    const path = join(cwd, "src");
    await writeFile(path, before);
    Reflect.deleteProperty(local, "os");
    local.cwd = cwd.toUpperCase();
    local.absolutePath = async (target) => ({ ok: true, value: target });
    const info = local.fileInfo.bind(local);
    const canonical = local.canonicalPath.bind(local);
    local.fileInfo = async (target, context) =>
      target === "C:\\missing"
        ? { ok: false, error: new FileError("not_found", "missing") }
        : info(target === "C:\\" ? cwd : target, context);
    local.canonicalPath = async (target, context) =>
      target === "C:\\" ? { ok: true, value: target } : canonical(target, context);
    const result = await replaceTextInEnv(env, {
      files: [edit(path, "old   "), edit("C:\\missing")],
    });
    receipt(
      result,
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
  const result = await applyPatchInEnv(env, patch("*** Update File: src\n*** Move to: alias/dst"));
  receipt(result, ["applied"], [src, join(cwd, "real", "dst")]);
  await assert.rejects(lstat(src), { code: "ENOENT" });
  assert.equal(await readlink(join(cwd, "alias")), "real");
  assert.equal(await readFile(join(cwd, "real", "dst"), "utf8"), before);
});

nodeTest("deleting a child of a removed directory symlink fails before publication", async (t) => {
  const { env, cwd, publications } = await setup(t);
  await mkdir(join(cwd, "real"));
  const file = join(cwd, "real", "file");
  await writeFile(file, before);
  await symlink("real", join(cwd, "link"), "dir");
  for (const removal of ["*** Delete File: link", "*** Update File: link\n*** Move to: link/dst"]) {
    const input = patch(`${removal}\n*** Delete File: link/file`);
    for (const preview of [true, false]) {
      receipt(
        await applyPatchInEnv(env, input, preview),
        ["unattempted", "unattempted"],
        [],
        /files\[1\] depends on an ancestor removed by files\[0\]/,
      );
    }
  }
  assert.deepEqual(publications(), []);
  assert.equal(await readlink(join(cwd, "link")), "real");
  assert.equal(await readFile(file, "utf8"), before);
});

nodeTest(
  "deleted directory links cannot be used by another target in the same batch",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    await mkdir(join(cwd, "actual"));
    await symlink("actual", join(cwd, "alias"), "dir");
    await writeFile(join(cwd, "src"), before);
    for (const operation of [
      "*** Add File: alias/new.txt\n+new",
      "*** Update File: src\n*** Move to: alias/new.txt",
    ]) {
      receipt(
        await applyPatchInEnv(env, patch("*** Delete File: alias\n" + operation)),
        ["unattempted", "unattempted"],
        [],
        /ancestor/,
      );
    }
    assert.deepEqual(publications(), []);
    assert.equal(await readlink(join(cwd, "alias")), "actual");
    assert.deepEqual(await readdir(join(cwd, "actual")), []);
    assert.equal(await readFile(join(cwd, "src"), "utf8"), before);
  },
);

for (const [sourceName, destinationName] of [
  ["src", "SRC"],
  ["Straße", "STRASSE"],
] as const) {
  nodeTest(
    `respelling kept-name verification reports edited source committed under the original name (${sourceName} -> ${destinationName})`,
    async (t) => {
      const { env, local, cwd } = await setup(t);
      const src = join(cwd, sourceName);
      const dst = join(cwd, destinationName);
      await writeFile(src, before);
      const info = local.fileInfo.bind(local);
      const canonical = local.canonicalPath.bind(local);
      const rename = local.renameFile.bind(local);
      const sourceInfo = await env.fileInfo(src, createDefaultEnvContext());
      assert(sourceInfo.ok);
      const canonicalSource = await env.canonicalPath(src, createDefaultEnvContext());
      assert(canonicalSource.ok);
      local.fileInfo = async (path, context) => {
        if (path === dst) {
          return { ok: true, value: { ...sourceInfo.value, name: destinationName, path: dst } };
        }
        return info(path, context);
      };
      local.canonicalPath = async (path, context) =>
        path === dst ? canonical(src, context) : canonical(path, context);
      local.renameFile = async (source, destination, context) => {
        if (source === src && destination === dst) {
          return { ok: true, value: undefined };
        }
        return rename(source, destination, context);
      };
      local.listDir = async () => ({
        ok: true,
        value: [{ ...sourceInfo.value, name: sourceName, path: src }],
      });
      const result = await applyPatchInEnv(
        env,
        patch(`*** Update File: ${sourceName}\n*** Move to: ${destinationName}\n@@\n-old\n+new`),
      );
      receipt(
        result,
        ["failed"],
        [canonicalSource.value],
        /kept the name.*published under the original name/,
      );
      assert.equal(result.details.files[0]?.path, canonicalSource.value);
      assert.deepEqual(await readdir(cwd), [sourceName]);
      assert.equal(await readFile(src, "utf8"), after);
    },
  );
}

nodeTest("case-only moves work with and without content changes", async (t) => {
  const { env, cwd } = await setup(t);
  const from = join(cwd, "a.txt");
  const to = join(cwd, "A.txt");
  await writeFile(from, before);
  receipt(
    await applyPatchInEnv(env, patch("*** Update File: a.txt\n*** Move to: A.txt")),
    ["applied"],
    [from, to],
  );
  assert.deepEqual(await readdir(cwd), ["A.txt"]);
  assert.equal(await readFile(to, "utf8"), before);
  receipt(
    await applyPatchInEnv(env, patch("*** Update File: A.txt\n*** Move to: a.txt\n@@\n-old\n+new")),
    ["applied"],
    [to, from],
  );
  assert.deepEqual(await readdir(cwd), ["a.txt"]);
  assert.equal(await readFile(from, "utf8"), after);
});

for (const [mount, insensitive] of [
  ["/mnt/Disk", true],
  ["/Volumes/Disk", false],
] as const) {
  nodeTest(`missing names use the case rules inside ${mount}, not its parent`, async (t) => {
    const { env, local } = await setup(t);
    const directory = {
      name: "Disk",
      path: mount,
      kind: "directory",
      size: 0,
      mtimeMs: 0,
    } as const;
    const child = { ...directory, name: "Probe", path: `${mount}/Probe`, kind: "file" } as const;
    const entries = new Map<string, typeof directory | typeof child>([
      [mount, directory],
      [child.path, child],
      insensitive ? [`${mount}/probe`, child] : [`${dirname(mount)}/disk`, directory],
    ]);
    local.fileInfo = async (path) => {
      const value = entries.get(path);
      return value === undefined
        ? { ok: false, error: new FileError("not_found", "missing") }
        : { ok: true, value };
    };
    local.canonicalPath = async (path) => ({ ok: true, value: entries.get(path)?.path ?? path });
    local.listDir = async (path) => ({ ok: true, value: path === mount ? [child] : [] });
    const context = createDefaultEnvContext();
    const cache = new Map<string, boolean>();
    const key = async (name: string) =>
      (await resolveCanonicalEnvPath(env, `${mount}/${name}`, context, cache)).targetKey;
    for (const [left, right] of [
      ["New", "new"],
      ["straße", "strasse"],
      ["Σ", "ς"],
      ["ẞ", "ss"],
    ] as const) {
      assert.equal((await key(left)) === (await key(right)), insensitive, left);
    }
    assert.notEqual(await key("ı"), await key("i"));
  });
}

nodeTest(
  "prospective sibling aliases follow the volume's case and normalization rules",
  async (t) => {
    const { env, cwd, calls, publications } = await setup(t);
    for (const [first, second] of [
      ["new.txt", "NEW.txt"],
      ["café.txt", "cafe\u0301.txt"],
    ] as const) {
      await writeFile(join(cwd, first), before);
      const aliases = await stat(join(cwd, second)).then(
        () => true,
        () => false,
      );
      await rm(join(cwd, first));
      const result = await writeFilesInEnv(env, {
        files: [first, second].map((path) => ({ path, content: path, mode: "create" })),
      });
      const expected = aliases ? [] : [join(cwd, first), join(cwd, second)];
      receipt(
        result,
        aliases ? ["unattempted", "unattempted"] : ["applied", "applied"],
        expected,
        aliases ? /same file/ : undefined,
      );
      assert.deepEqual(
        publications()
          .filter(([name]) => name === "writeFile")
          .map(([, path]) => path),
        expected,
      );
      for (const path of expected) {
        assert.equal(await readFile(path, "utf8"), path.slice(cwd.length + 1));
        await rm(path);
      }
      assert.deepEqual(await readdir(cwd), []);
      calls.length = 0;
    }
  },
);

nodeTest(
  "invalid move ancestors and directory creates fail the whole batch even in preview",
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
        const result = await applyPatchInEnv(
          env,
          patch("*** Add File: first\n+new\n" + operation),
          preview,
        );
        receipt(result, ["unattempted", "failed"], [], reason);
      }
    }
    assert.deepEqual(publications(), []);
    assert.deepEqual((await readdir(cwd)).sort(), ["dangling", "dir", "src"]);
    assert.equal(await readFile(join(cwd, "src"), "utf8"), before);
  },
);

nodeTest("failed and unreached targets retain the environment's resolved paths", async (t) => {
  const { env, cwd, publications } = await setup(t);
  const paths = ["~/missing.txt", pathToFileURL(join(cwd, "missing file")).href];
  const resolved = await Promise.all(
    paths.map(async (path) => {
      const result = await env.absolutePath(path, createDefaultEnvContext());
      assert(result.ok);
      return result.value;
    }),
  );
  const result = await replaceTextInEnv(env, { files: paths.map((path) => edit(path)) });
  receipt(result, ["failed", "failed"], [], /missing/);
  assert.deepEqual(
    result.details.files.map((file) => file.path),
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
  "rejects trailing-separator and dot-segment raw file addresses before resolving paths",
  async (t) => {
    const { env, cwd, calls, publications, local } = await setup(t);
    await writeFile(join(cwd, "foo.txt"), before);
    await writeFile(join(cwd, "dot.txt"), before);
    await writeFile(join(cwd, "del.txt"), before);
    await writeFile(join(cwd, "src.txt"), before);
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
      const result = await run();
      receipt(result, ["failed"], [], /Target is a directory path, not a regular file/);
      assert.equal(
        calls.some((call) => call.method === "absolutePath" && call.args[0] === badPath),
        false,
        badPath,
      );
      assert.deepEqual(publications(), []);
    }
    const multi = await replaceTextInEnv(env, { files: [edit("foo.txt"), edit("foo.txt/")] });
    receipt(multi, ["unattempted", "failed"], [], /files\[1\]: Target is a directory path/);
    assert.equal(await readFile(join(cwd, "foo.txt"), "utf8"), before);
    assert.equal(await readFile(join(cwd, "del.txt"), "utf8"), before);
    await assert.rejects(lstat(join(cwd, "newslash")), { code: "ENOENT" });
    await assert.rejects(lstat(join(cwd, "dst.txt")), { code: "ENOENT" });
    Object.assign(local, { os: "win32" });
    const winSlash = await writeFilesInEnv(env, {
      files: [{ path: "win.txt\\", content: "hi", mode: "create" }],
    });
    receipt(winSlash, ["failed"], [], /Target is a directory path, not a regular file/);
    const winDot = await writeFilesInEnv(env, {
      files: [{ path: "win\\.", content: "hi", mode: "create" }],
    });
    receipt(winDot, ["failed"], [], /Target is a directory path, not a regular file/);
    const winBareDrive = await writeFilesInEnv(env, {
      files: [{ path: "C:", content: "hi", mode: "create" }],
    });
    receipt(winBareDrive, ["failed"], [], /Target is a directory path, not a regular file/);
  },
);

nodeTest(
  "rejects non-directory traversal prefixes and batch conflicts through .. segments in preview and commit",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    await writeFile(join(cwd, "notdir"), "file\n");
    await writeFile(join(cwd, "escape.txt"), before);
    await mkdir(join(cwd, "sub"));
    await writeFile(join(cwd, "sub", "ok.txt"), before);
    for (const preview of [false, true]) {
      const nonDir = await replaceTextInEnv(env, {
        files: [edit("notdir/../escape.txt")],
        preview,
      });
      receipt(nonDir, ["failed"], [], /Parent path is not a directory/);
      const fileUrlNonDir = await replaceTextInEnv(env, {
        files: [edit(`${pathToFileURL(join(cwd, "notdir")).href}/../escape.txt`)],
        preview,
      });
      receipt(fileUrlNonDir, ["failed"], [], /Parent path is not a directory/);
      const missConflict = await writeFilesInEnv(env, {
        files: [
          { path: "miss/../b.txt", content: "b\n", mode: "create" },
          { path: "miss", content: "m\n", mode: "create" },
        ],
        preview,
      });
      receipt(missConflict, ["failed", "failed"], [], /conflict through path traversal prefix/);
      const ancestorConflict = await writeFilesInEnv(env, {
        files: [
          { path: "miss/deep/../b.txt", content: "b\n", mode: "create" },
          { path: "miss", content: "m\n", mode: "create" },
        ],
        preview,
      });
      receipt(ancestorConflict, ["failed", "failed"], [], /conflict through path traversal prefix/);
    }
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(join(cwd, "escape.txt"), "utf8"), before);
    await assert.rejects(lstat(join(cwd, "b.txt")), { code: "ENOENT" });
    await assert.rejects(lstat(join(cwd, "miss")), { code: "ENOENT" });
    const validSibling = await replaceTextInEnv(env, {
      files: [edit("sub/../escape.txt"), edit("sub/ok.txt")],
    });
    receipt(
      validSibling,
      ["applied", "applied"],
      [join(cwd, "escape.txt"), join(cwd, "sub", "ok.txt")],
    );
    assert.equal(await readFile(join(cwd, "escape.txt"), "utf8"), after);
    const winUrlPrefixes = await extractEnvTraversalPrefixes(
      env,
      "file:///C:/work/notdir/../escape.txt",
      "C:\\work",
      true,
      createDefaultEnvContext(),
    );
    assert.deepEqual(winUrlPrefixes, ["C:\\work\\notdir"]);
  },
);

nodeTest(
  "rejects inconsistent missing directory spellings on case-insensitive volumes while allowing distinct dirs on case-sensitive volumes",
  async (t) => {
    for (const [mount, insensitive] of [
      ["/mnt/CaseFold", true],
      ["/mnt/CaseSens", false],
    ] as const) {
      const { env, local, publications } = await setup(t);
      local.cwd = mount;
      const rootInfo = {
        name: mount.slice(mount.lastIndexOf("/") + 1),
        path: mount,
        kind: "directory" as const,
        size: 0,
        mtimeMs: 0,
      };
      const probeInfo = {
        name: "Probe",
        path: `${mount}/Probe`,
        kind: "file" as const,
        size: 0,
        mtimeMs: 0,
      };
      const entries = new Map<string, typeof rootInfo | typeof probeInfo>([
        [mount, rootInfo],
        [probeInfo.path, probeInfo],
        ...(insensitive ? [[`${mount}/probe`, probeInfo] as const] : []),
      ]);
      local.absolutePath = async (raw) => ({
        ok: true,
        value: raw.startsWith("/") ? raw : `${mount}/${raw}`,
      });
      local.joinPath = async (parts) => ({ ok: true, value: parts.join("/") });
      local.fileInfo = async (path) => {
        const entry = entries.get(path);
        return entry === undefined
          ? { ok: false, error: new FileError("not_found", "missing") }
          : { ok: true, value: entry };
      };
      local.canonicalPath = async (path) => ({
        ok: true,
        value: entries.get(path)?.path ?? path,
      });
      local.listDir = async (path) => ({ ok: true, value: path === mount ? [probeInfo] : [] });
      local.writeFile = async () => ({ ok: true, value: undefined });
      local.flushFile = async () => ({ ok: true, value: undefined });
      local.flushDir = async () => ({ ok: true, value: undefined });
      const target = await resolveCanonicalEnvPath(
        env,
        `${mount}/NewDir/a.txt`,
        createDefaultEnvContext(),
        new Map(),
      );
      assert.equal(target.existingAncestor, mount);
      assert.deepEqual(target.missingSegments, ["NewDir", "a.txt"]);
      assert.equal(target.caseInsensitive, insensitive);
      const files = [
        { path: "NewDir/a.txt", content: "a\n", mode: "create" as const },
        { path: "newdir/b.txt", content: "b\n", mode: "create" as const },
      ];
      const previewResult = await writeFilesInEnv(env, { files, preview: true });
      const liveResult = await writeFilesInEnv(env, { files, preview: false });
      const expectedError = insensitive ? /alias spellings for one missing directory/ : undefined;
      receipt(
        previewResult,
        insensitive ? ["failed", "failed"] : ["unattempted", "unattempted"],
        [],
        expectedError,
      );
      receipt(
        liveResult,
        insensitive ? ["failed", "failed"] : ["applied", "applied"],
        insensitive ? [] : [`${mount}/NewDir/a.txt`, `${mount}/newdir/b.txt`],
        expectedError,
      );
      assert.equal(publications().length > 0, !insensitive);
    }
  },
);

nodeTest(
  "resolveBatch leaves aborted files unattempted and parentChain/assertMoveDestinationAbsent rethrow non-not_found canonicalPath errors",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const controller = new AbortController();
    const origInfo = local.fileInfo.bind(local);
    local.fileInfo = async (path, ctx) => {
      controller.abort(new Error("abort in resolve"));
      return origInfo(path, ctx);
    };
    const abortedResolve = await writeFilesInEnv(
      env,
      {
        files: [
          { path: "one.txt", content: "1", mode: "create" },
          { path: "two.txt", content: "2", mode: "create" },
        ],
      },
      { context: createDefaultEnvContext(controller.signal) },
    );
    receipt(abortedResolve, ["unattempted", "unattempted"], [], /abort in resolve/);

    local.fileInfo = origInfo;
    await mkdir(join(cwd, "realdir"));
    await symlink("realdir", join(cwd, "linkdir"));
    const origCanonical = local.canonicalPath.bind(local);
    let linkCalls = 0;
    local.canonicalPath = async (path, ctx) => {
      if (path === join(cwd, "linkdir")) {
        linkCalls += 1;
        if (linkCalls > 1) {
          return {
            ok: false,
            error: new FileError("permission_denied", "parent canonical denied"),
          };
        }
      }
      return origCanonical(path, ctx);
    };
    const parentDenied = await writeFilesInEnv(env, {
      files: [{ path: "linkdir/new.txt", content: "x", mode: "create" }],
    });
    receipt(parentDenied, ["failed"], [], /parent canonical denied/);

    await writeFile(join(cwd, "case.txt"), before);
    const caseInsensitiveHost = await stat(join(cwd, "CASE.TXT")).then(
      () => true,
      () => false,
    );
    local.canonicalPath = origCanonical;
    const caseMount = "/mnt/RespellDeny";
    const srcPath = `${caseMount}/src.txt`;
    const dstPath = `${caseMount}/SRC.txt`;
    const mountDir = {
      name: "RespellDeny",
      path: caseMount,
      kind: "directory" as const,
      size: 0,
      mtimeMs: 0,
    };
    const srcInfo = { name: "src.txt", path: srcPath, kind: "file" as const, size: 0, mtimeMs: 1 };
    let dstCanonicalCalls = 0;
    const mockEnv = overrideEnv(local, {
      id: "mock:respell-deny",
      cwd: caseMount,
      absolutePath: async (raw) => ({
        ok: true,
        value: raw.startsWith("/") ? raw : `${caseMount}/${raw}`,
      }),
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === caseMount) {
          return { ok: true, value: mountDir };
        }
        if (path === srcPath || path === dstPath) {
          return { ok: true, value: srcInfo };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => {
        if (path === dstPath) {
          dstCanonicalCalls += 1;
          if (dstCanonicalCalls >= 3) {
            return { ok: false, error: new FileError("permission_denied", "dst canonical denied") };
          }
          return { ok: true, value: srcPath };
        }
        return { ok: true, value: path };
      },
      listDir: async () => ({ ok: true, value: [srcInfo] }),
    });
    const dstDenied = await applyPatchInEnv(
      mockEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt"),
    );
    receipt(dstDenied, ["failed"], [], /dst canonical denied/);
    assert.equal(typeof caseInsensitiveHost, "boolean");
  },
);

nodeTest(
  "paths: fresh caseCache on lock refresh, authoritative probe sharing, abort/transient error handling, distinct mounts, UNC roots, and unsupported symlink parent",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    // UNC root normalization in normalizeEnvComparisonKey & envDisplayPath
    assert.equal(
      normalizeEnvComparisonKey("//server/share", true),
      normalizeEnvComparisonKey("//server/share/", true),
    );
    assert.equal(
      normalizeEnvComparisonKey("//server/share", true),
      normalizeEnvComparisonKey("\\\\SERVER\\Share\\", true),
    );
    assert.equal(envDisplayPath("//server/share", "//server/share/", true), ".");
    assert.equal(envDisplayPath("\\\\SERVER\\Share", "//server/share/", true), ".");

    // Distinct case-insensitive mounts /mnt/Disk and /mnt/disk under case-sensitive /mnt
    const diskUpper = {
      name: "Disk",
      path: "/mnt/Disk",
      kind: "directory" as const,
      size: 0,
      mtimeMs: 0,
    };
    const diskLower = {
      name: "disk",
      path: "/mnt/disk",
      kind: "directory" as const,
      size: 0,
      mtimeMs: 0,
    };
    const probeUpper = {
      name: "Probe",
      path: "/mnt/Disk/Probe",
      kind: "file" as const,
      size: 0,
      mtimeMs: 0,
    };
    const probeLower = {
      name: "Probe",
      path: "/mnt/disk/Probe",
      kind: "file" as const,
      size: 0,
      mtimeMs: 0,
    };
    const mountEntries = new Map<string, typeof diskUpper | typeof probeUpper>([
      ["/mnt/Disk", diskUpper],
      ["/mnt/disk", diskLower],
      ["/mnt/Disk/Probe", probeUpper],
      ["/mnt/Disk/probe", probeUpper],
      ["/mnt/disk/Probe", probeLower],
      ["/mnt/disk/probe", probeLower],
    ]);
    const mountEnv = overrideEnv(local, {
      id: "mock:two-mounts",
      os: "linux",
      cwd: "/mnt",
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        const value = mountEntries.get(path);
        return value === undefined
          ? { ok: false, error: new FileError("not_found", "missing") }
          : { ok: true, value };
      },
      canonicalPath: async (path) => ({ ok: true, value: mountEntries.get(path)?.path ?? path }),
      listDir: async (path) => ({
        ok: true,
        value: path === "/mnt/Disk" ? [probeUpper] : [probeLower],
      }),
    });
    const mountCache = new Map<string, boolean>();
    const ctx = createDefaultEnvContext();
    const upperNew = await resolveCanonicalEnvPath(mountEnv, "/mnt/Disk/New.txt", ctx, mountCache);
    const upperLower = await resolveCanonicalEnvPath(
      mountEnv,
      "/mnt/Disk/new.txt",
      ctx,
      mountCache,
    );
    const lowerNew = await resolveCanonicalEnvPath(mountEnv, "/mnt/disk/new.txt", ctx, mountCache);
    assert.equal(upperNew.targetKey, upperLower.targetKey);
    assert.notEqual(upperNew.targetKey, lowerNew.targetKey);

    // Authoritative probe sharing: concurrent missing path awaits in-flight authoritative probe without calling listDir
    let listDirCalls = 0;
    let releaseProbe = () => {};
    const probeGate = new Promise<void>((done) => {
      releaseProbe = done;
    });
    const shareEnv = overrideEnv(mountEnv, {
      id: "mock:share-probe",
      fileInfo: async (path) => {
        if (path === "/mnt/Disk/probe") {
          await probeGate;
        }
        return mountEnv.fileInfo(path, ctx);
      },
      listDir: async (path, c) => {
        listDirCalls += 1;
        return mountEnv.listDir?.(path, c) ?? { ok: true, value: [] };
      },
    });
    const sharedCache = new Map<string, boolean>();
    const authPromise = resolveCanonicalEnvPath(shareEnv, "/mnt/Disk/Probe", ctx, sharedCache);
    await delay(5);
    const fallbackPromise = resolveCanonicalEnvPath(
      shareEnv,
      "/mnt/Disk/Missing",
      ctx,
      sharedCache,
    );
    releaseProbe();
    const [authRes, fallbackRes] = await Promise.all([authPromise, fallbackPromise]);
    assert.equal(authRes.caseInsensitive, true);
    assert.equal(fallbackRes.caseInsensitive, true);
    assert.equal(listDirCalls, 0);

    // probeCaseFold throws on aborted and does not cache authoritative false on transient errors
    let transientMode: "aborted" | "denied" | "ok" = "aborted";
    const probeErrEnv = overrideEnv(mountEnv, {
      id: "mock:probe-errors",
      fileInfo: async (path) => {
        if (path === "/mnt/Disk/probe") {
          if (transientMode === "aborted") {
            return { ok: false, error: new FileError("aborted", "probe canceled") };
          }
          if (transientMode === "denied") {
            return { ok: false, error: new FileError("permission_denied", "transient EACCES") };
          }
        }
        return mountEnv.fileInfo(path, ctx);
      },
    });
    const errCache = new Map<string, boolean>();
    await assert.rejects(
      resolveCanonicalEnvPath(probeErrEnv, "/mnt/Disk/Probe", ctx, errCache),
      /probe canceled/,
    );
    transientMode = "denied";
    const duringDenied = await resolveCanonicalEnvPath(
      probeErrEnv,
      "/mnt/Disk/Probe",
      ctx,
      errCache,
    );
    assert.equal(duringDenied.caseInsensitive, false);
    assert.equal(errCache.has("/mnt/Disk"), false);
    transientMode = "ok";
    const afterRecovery = await resolveCanonicalEnvPath(
      probeErrEnv,
      "/mnt/Disk/Probe",
      ctx,
      errCache,
    );
    assert.equal(afterRecovery.caseInsensitive, true);
    assert.equal(errCache.get("/mnt/Disk"), true);

    // Unsupported canonicalPath on symlink parent reports clear error
    await mkdir(join(cwd, "target-dir"));
    await symlink("target-dir", join(cwd, "sym-parent"));
    const origCanonical = local.canonicalPath.bind(local);
    local.canonicalPath = async () => ({
      ok: false,
      error: new FileError("not_supported", "no realpath"),
    });
    await assert.rejects(
      resolveCanonicalEnvPath(env, join(cwd, "sym-parent", "child.txt"), ctx, new Map()),
      /Cannot resolve symbolic link parent path because canonicalPath is not supported/,
    );
    local.canonicalPath = origCanonical;

    // Fresh caseCache per withEnvMutationQueue resolve pass (re-probes on contended refresh)
    let probeCount = 0;
    const retryEnv = overrideEnv(mountEnv, {
      id: "mock:fresh-cache",
      absolutePath: async (raw) => ({ ok: true, value: raw }),
      fileInfo: async (path) => {
        if (path === "/mnt/Disk/probe") {
          probeCount += 1;
        }
        return mountEnv.fileInfo(path, ctx);
      },
    });
    let queued: Promise<string> | undefined;
    await withEnvMutationQueue(retryEnv, ["/mnt/Disk/New.txt"], async () => {
      queued = withEnvMutationQueue(retryEnv, ["/mnt/Disk/New.txt"], async () => "done");
      await delay(10);
    });
    assert.equal(await queued, "done");
    assert.ok(probeCount >= 3, `expected fresh probe on retry, got ${probeCount}`);
  },
);

nodeTest(
  "parentChain rejects symlinks created inside missingSegments and retargeted existing symlink directories",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const outside = join(cwd, "outside");
    await mkdir(outside);
    const origInfo = local.fileInfo.bind(local);
    let missingDeepCalls = 0;
    local.fileInfo = async (path, ctx) => {
      if (path === join(cwd, "missing", "deep")) {
        missingDeepCalls += 1;
        if (missingDeepCalls === 2) {
          await symlink(outside, join(cwd, "missing"));
        }
      }
      return origInfo(path, ctx);
    };
    const createdInMissingLink = await writeFilesInEnv(env, {
      files: [{ path: "missing/deep/new.txt", content: "escape\n", mode: "create" }],
    });
    receipt(createdInMissingLink, ["failed"], [], /Parent path changed to a symbolic link/);
    await assert.rejects(lstat(join(outside, "deep")), { code: "ENOENT" });

    local.fileInfo = origInfo;
    const realA = join(cwd, "realA");
    const realB = join(cwd, "realB");
    await mkdir(realA);
    await mkdir(realB);
    const linkDir = join(cwd, "linkdir");
    await symlink(realA, linkDir);
    let retargeted = false;
    let seenLinkDir = 0;
    local.fileInfo = async (path, ctx) => {
      if (path === linkDir) {
        seenLinkDir += 1;
        if (seenLinkDir === 2 && !retargeted) {
          retargeted = true;
          await rm(linkDir);
          await symlink(realB, linkDir);
        }
      }
      return origInfo(path, ctx);
    };
    const retargetedCreate = await writeFilesInEnv(env, {
      files: [{ path: "linkdir/new.txt", content: "escape\n", mode: "create" }],
    });
    receipt(retargetedCreate, ["failed"], [], /Parent symbolic link changed on disk/);
    await assert.rejects(lstat(join(realB, "new.txt")), { code: "ENOENT" });

    local.fileInfo = origInfo;
    await rm(linkDir);
    await symlink(realA, linkDir);
    await writeFile(join(cwd, "src.txt"), before);
    let moveRetargeted = false;
    let moveLinkCalls = 0;
    local.fileInfo = async (path, ctx) => {
      if (path === linkDir) {
        moveLinkCalls += 1;
        if (moveLinkCalls === 2 && !moveRetargeted) {
          moveRetargeted = true;
          await rm(linkDir);
          await symlink(realB, linkDir);
        }
      }
      return origInfo(path, ctx);
    };
    const retargetedMove = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: linkdir/moved.txt"),
    );
    receipt(retargetedMove, ["failed"], [], /Parent symbolic link changed on disk/);
    assert.equal(await readFile(join(cwd, "src.txt"), "utf8"), before);
    await assert.rejects(lstat(join(realB, "moved.txt")), { code: "ENOENT" });
  },
);

nodeTest(
  "validates raw/decoded file URLs, ~, C:./C:.., post-absolutePath outputs, Windows traversal prefixes, and POSIX double-slash normalization",
  async (t) => {
    const { env, local, calls } = await setup(t);
    assert.equal(decodeRawFileUrlPath("file:///tmp/a%2Fb", false), undefined);
    assert.equal(decodeRawFileUrlPath("file:///C:/a%2Fb", true), undefined);
    assert.equal(decodeRawFileUrlPath("file:///C:/a%5Cb", true), undefined);
    assert.equal(decodeRawFileUrlPath("file:///tmp/a%5Cb", false), "/tmp/a\\b");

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
    const nulUrl = await writeFilesInEnv(env, {
      files: [{ path: "file:///tmp/bad%00.txt", content: "x", mode: "create" }],
    });
    receipt(nulUrl, ["failed"], [], /cannot contain NUL bytes/);
    assert.equal(
      calls.some((call) => call.method === "absolutePath"),
      false,
    );

    const badAbsEnv = overrideEnv(local, {
      absolutePath: async () => ({ ok: true, value: "/tmp/returned-dir/" }),
    });
    const badAbsDir = await writeFilesInEnv(badAbsEnv, {
      files: [{ path: "ok.txt", content: "x", mode: "create" }],
    });
    receipt(badAbsDir, ["failed"], [], /Target is a directory path/);

    const nulAbsEnv = overrideEnv(local, {
      absolutePath: async () => ({ ok: true, value: "/tmp/bad\0name.txt" }),
    });
    const badAbsNul = await writeFilesInEnv(nulAbsEnv, {
      files: [{ path: "ok.txt", content: "x", mode: "create" }],
    });
    receipt(badAbsNul, ["failed"], [], /cannot contain NUL bytes/);

    // Windows root-relative and drive-relative traversal prefixes + home failure propagation
    const ctx = createDefaultEnvContext();
    assert.deepEqual(
      await extractEnvTraversalPrefixes(env, "\\sub\\..\\file.txt", "C:\\work", true, ctx),
      ["C:\\sub"],
    );
    assert.deepEqual(
      await extractEnvTraversalPrefixes(env, "C:dir\\..\\file.txt", "D:\\work", true, ctx),
      [],
    );
    assert.deepEqual(
      await extractEnvTraversalPrefixes(env, "C:dir\\..\\file.txt", "C:\\work", true, ctx),
      ["C:\\work\\dir"],
    );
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

    // POSIX internal // collapse while preserving exact leading //
    assert.equal(normalizeEnvComparisonKey("/a//b///c/", false), "/a/b/c");
    assert.equal(normalizeEnvComparisonKey("//host//share/", false), "//host/share");
    assert.equal(normalizeEnvComparisonKey("//", false), "//");
    assert.equal(normalizeEnvComparisonKey("///", false), "/");
    assert.equal(envDisplayPath("/a//b", "/a/b", false), ".");
    assert.equal(envDisplayPath("/a//b/file.txt", "/a/b", false), "file.txt");
    assert.equal(envDisplayPath("//", "/", false), "//");
    assert.equal(envDisplayPath("//host//share", "//host/share/", false), ".");
  },
);

nodeTest(
  "assertValidTraversalPrefixes catches lexical removed symlink ancestors even when absolutePath resolves symlinks and memoizes shared prefixes",
  async (t) => {
    const { cwd, local } = await setup(t);
    const realDir = join(cwd, "real");
    await mkdir(join(realDir, "sub"), { recursive: true });
    await writeFile(join(realDir, "file.txt"), before);
    await symlink(realDir, join(cwd, "link"));
    const resolvingEnv = overrideEnv(local, {
      absolutePath: async (raw, ctx) => {
        const base = await local.absolutePath(raw, ctx);
        if (!base.ok) {
          return base;
        }
        if (base.value.startsWith(join(cwd, "link", ""))) {
          return { ok: true, value: join(realDir, base.value.slice(join(cwd, "link", "").length)) };
        }
        return base;
      },
    });
    const conflict = await applyPatchInEnv(
      resolvingEnv,
      patch("*** Delete File: link\n*** Update File: link/sub/../file.txt\n@@\n-old\n+new"),
    );
    receipt(conflict, ["failed", "failed"], [], /conflict through path traversal prefix/);

    // Memoize repeated traversal prefixes across files
    await mkdir(join(cwd, "shared"));
    await writeFile(join(cwd, "p1.txt"), before);
    await writeFile(join(cwd, "p2.txt"), before);
    await writeFile(join(cwd, "p3.txt"), before);
    let sharedStatCalls = 0;
    const sharedDir = join(cwd, "shared");
    const memoEnv = overrideEnv(local, {
      fileInfo: async (path, ctx) => {
        if (path === sharedDir) {
          sharedStatCalls += 1;
        }
        return local.fileInfo(path, ctx);
      },
    });
    const memoized = await replaceTextInEnv(memoEnv, {
      files: [edit("shared/../p1.txt"), edit("shared/../p2.txt"), edit("shared/../p3.txt")],
    });
    receipt(
      memoized,
      ["applied", "applied", "applied"],
      [join(cwd, "p1.txt"), join(cwd, "p2.txt"), join(cwd, "p3.txt")],
    );
    assert.equal(sharedStatCalls, 2);
  },
);

nodeTest(
  "paths probeCaseFold avoids caching false on vanished or symlink entries, listChildFold iterates past inconclusive children, isolates shared probe abort, folds dirs, and NFC-normalizes darwin",
  async (t) => {
    const { local } = await setup(t);
    const dir = "/mnt/ProbeVol";
    const dirInfo = {
      name: "ProbeVol",
      path: dir,
      kind: "directory" as const,
      size: 0,
      mtimeMs: 0,
    };
    const ctx = createDefaultEnvContext();

    // 1. Vanished existing entry during probeCaseFold does not poison cache with false
    let existingFetches = 0;
    const vanishEnv = overrideEnv(local, {
      id: "mock:vanish-probe",
      os: "linux",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return { ok: true, value: dirInfo };
        }
        if (path === `${dir}/Foo`) {
          existingFetches += 1;
          return existingFetches === 1
            ? { ok: true, value: { name: "Foo", path, kind: "file", size: 1, mtimeMs: 1 } }
            : { ok: false, error: new FileError("not_found", "vanished") };
        }
        if (path === `${dir}/foo`) {
          return { ok: true, value: { name: "foo", path, kind: "file", size: 1, mtimeMs: 1 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path }),
    });
    const vanishCache = new Map<string, boolean>();
    await resolveCanonicalEnvPath(vanishEnv, `${dir}/Foo`, ctx, vanishCache);
    assert.equal(vanishCache.has(dir), false);

    // 2. Both probeInfo and existingInfo symlinks -> inconclusive (not cached false)
    const symProbeEnv = overrideEnv(local, {
      id: "mock:sym-probe",
      os: "linux",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return { ok: true, value: dirInfo };
        }
        if (path === `${dir}/Link` || path === `${dir}/link`) {
          return { ok: true, value: { name: "Link", path, kind: "symlink", size: 1, mtimeMs: 1 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path }),
    });
    const symCache = new Map<string, boolean>();
    await resolveCanonicalEnvPath(symProbeEnv, `${dir}/Link`, ctx, symCache);
    assert.equal(symCache.has(dir), false);

    // 3. listChildFold iterates past inconclusive first ASCII child to conclusive second child
    const listRetryEnv = overrideEnv(local, {
      id: "mock:list-retry",
      os: "linux",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return { ok: true, value: dirInfo };
        }
        if (path === `${dir}/alpha`) {
          return { ok: false, error: new FileError("permission_denied", "inconclusive") };
        }
        if (path === `${dir}/Beta` || path === `${dir}/beta`) {
          return {
            ok: true,
            value: { name: "Beta", path: `${dir}/Beta`, kind: "file", size: 1, mtimeMs: 1 },
          };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({
        ok: true,
        value: path === `${dir}/beta` ? `${dir}/Beta` : path,
      }),
      listDir: async () => ({
        ok: true,
        value: [
          { name: "Alpha", path: `${dir}/Alpha`, kind: "file", size: 1, mtimeMs: 1 },
          { name: "Beta", path: `${dir}/Beta`, kind: "file", size: 1, mtimeMs: 1 },
        ],
      }),
    });
    const listCache = new Map<string, boolean>();
    const listRes = await resolveCanonicalEnvPath(listRetryEnv, `${dir}/New.txt`, ctx, listCache);
    assert.equal(listRes.caseInsensitive, true);
    assert.equal(listCache.get(dir), true);

    // 4. Shared in-flight fold probe isolates AbortSignal between peer callers
    let releaseFirstProbe = () => {};
    const firstProbeGate = new Promise<void>((done) => {
      releaseFirstProbe = done;
    });
    let probeCalls = 0;
    const sharedAbortEnv = overrideEnv(listRetryEnv, {
      id: "mock:shared-abort",
      fileInfo: async (path, callCtx) => {
        if (path === `${dir}/beta`) {
          probeCalls += 1;
          if (probeCalls === 1) {
            await firstProbeGate;
            if (callCtx.abortSignal?.aborted === true) {
              return { ok: false, error: new FileError("aborted", "peer A aborted") };
            }
          }
        }
        return listRetryEnv.fileInfo(path, callCtx);
      },
    });
    const sharedCache = new Map<string, boolean>();
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pA = resolveCanonicalEnvPath(
      sharedAbortEnv,
      `${dir}/Beta`,
      createDefaultEnvContext(ctrlA.signal),
      sharedCache,
    );
    await delay(5);
    const pB = resolveCanonicalEnvPath(
      sharedAbortEnv,
      `${dir}/Beta`,
      createDefaultEnvContext(ctrlB.signal),
      sharedCache,
    );
    ctrlA.abort(new Error("caller A canceled"));
    releaseFirstProbe();
    await assert.rejects(pA, /peer A aborted|caller A canceled/);
    const resB = await pB;
    assert.equal(resB.caseInsensitive, true);
    assert.equal(probeCalls, 2);

    // 5. buildTargetKey folds existing directory name on case-insensitive POSIX (keeping parentKey unfolded)
    const dirFoldEnv = overrideEnv(local, {
      id: "mock:dir-fold",
      os: "linux",
      cwd: "/mnt",
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === "/mnt/Disk") {
          return {
            ok: true,
            value: { name: "Disk", path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === "/mnt/Disk/Sub" || path === "/mnt/Disk/sub") {
          return { ok: true, value: { name: "Sub", path, kind: "directory", size: 0, mtimeMs: 0 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({
        ok: true,
        value: path === "/mnt/Disk/sub" ? "/mnt/Disk/Sub" : path,
      }),
    });
    const dirFoldCache = new Map<string, boolean>();
    const subUpper = await resolveCanonicalEnvPath(dirFoldEnv, "/mnt/Disk/Sub", ctx, dirFoldCache);
    assert.equal(subUpper.targetKey, "/mnt/Disk/sub");

    // 6. Darwin NFC normalization on case-sensitive POSIX volume
    const nfc = "caf\u00e9.txt";
    const nfd = "cafe\u0301.txt";
    const darwinSensEnv = overrideEnv(local, {
      id: "mock:darwin-sens",
      os: "darwin",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return { ok: true, value: dirInfo };
        }
        if (path === `${dir}/${nfc}` || path === `${dir}/${nfd}`) {
          return { ok: true, value: { name: nfc, path, kind: "file", size: 1, mtimeMs: 1 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path }),
    });
    const dCache = new Map<string, boolean>();
    const kNfc = await resolveCanonicalEnvPath(darwinSensEnv, `${dir}/${nfc}`, ctx, dCache);
    const kNfd = await resolveCanonicalEnvPath(darwinSensEnv, `${dir}/${nfd}`, ctx, dCache);
    assert.equal(kNfc.caseInsensitive, false);
    assert.equal(kNfc.targetKey, kNfd.targetKey);
  },
);

nodeTest(
  "paths: transient fold failure never poisons concurrent missing targets and mount probe never falls back to parent dir",
  async (t) => {
    const { local } = await setup(t);
    const ctx = createDefaultEnvContext();

    // 1. Transient failure on existing file's fold probe must not cause concurrent missing Foo/foo
    //    targets to inherit false and bypass case-insensitive duplicate detection.
    const dir = "/mnt/ci";
    let releaseProbe = () => {};
    const probeGate = new Promise<void>((done) => {
      releaseProbe = done;
    });
    let alphaProbeAttempts = 0;
    const ciEnv = overrideEnv(local, {
      id: "mock:transient-fold-share",
      os: "linux",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return { ok: true, value: { name: "ci", path, kind: "directory", size: 0, mtimeMs: 0 } };
        }
        if (path === `${dir}/Alpha`) {
          return {
            ok: true,
            value: { name: "Alpha", path, kind: "file", size: 1, mtimeMs: 1 },
          };
        }
        if (path === `${dir}/alpha`) {
          alphaProbeAttempts += 1;
          if (alphaProbeAttempts === 1) {
            await probeGate;
            return { ok: false, error: new FileError("unknown", "transient io blip") };
          }
          return {
            ok: true,
            value: { name: "Alpha", path, kind: "file", size: 1, mtimeMs: 1 },
          };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({
        ok: true,
        value: path === `${dir}/alpha` ? `${dir}/Alpha` : path,
      }),
      listDir: async () => ({
        ok: true,
        value: [{ name: "Alpha", path: `${dir}/Alpha`, kind: "file", size: 1, mtimeMs: 1 }],
      }),
    });
    const sharedCache = new Map<string, boolean>();
    const pExisting = resolveCanonicalEnvPath(ciEnv, `${dir}/Alpha`, ctx, sharedCache);
    await delay(5);
    const pFoo = resolveCanonicalEnvPath(ciEnv, `${dir}/Foo`, ctx, sharedCache);
    const pLower = resolveCanonicalEnvPath(ciEnv, `${dir}/foo`, ctx, sharedCache);
    releaseProbe();
    const [rExisting, rFoo, rLower] = await Promise.all([pExisting, pFoo, pLower]);
    assert.equal(rExisting.caseInsensitive, false);
    assert.equal(rFoo.caseInsensitive, true);
    assert.equal(rLower.caseInsensitive, true);
    assert.equal(rFoo.targetKey, rLower.targetKey);

    // 2. Case-sensitive mount /mnt/Mount inside case-insensitive parent /mnt:
    //    when listed children inside /mnt/Mount have inconclusive probes, never probe /mnt/mount!
    let probedParentDir = false;
    const mountEnv = overrideEnv(local, {
      id: "mock:cs-mount-in-ci-parent",
      os: "linux",
      cwd: "/mnt/Mount",
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === "/mnt" || path === "/mnt/Mount") {
          return {
            ok: true,
            value: { name: envBaseName(path, false), path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === "/mnt/mount") {
          probedParentDir = true;
          return {
            ok: true,
            value: { name: "Mount", path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === "/mnt/Mount/Child") {
          return {
            ok: true,
            value: { name: "Child", path, kind: "file", size: 1, mtimeMs: 1 },
          };
        }
        if (path === "/mnt/Mount/child") {
          return { ok: false, error: new FileError("unknown", "transient child error") };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({
        ok: true,
        value: path === "/mnt/mount" ? "/mnt/Mount" : path,
      }),
      listDir: async (path) => {
        if (path === "/mnt/Mount") {
          return {
            ok: true,
            value: [{ name: "Child", path: "/mnt/Mount/Child", kind: "file", size: 1, mtimeMs: 1 }],
          };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
    });
    const mountCache = new Map<string, boolean>();
    const mountRes = await resolveCanonicalEnvPath(mountEnv, "/mnt/Mount/New.txt", ctx, mountCache);
    assert.equal(probedParentDir, false);
    assert.equal(mountRes.caseInsensitive, false);
    assert.equal(mountCache.has("/mnt/Mount"), false);
  },
);

nodeTest(
  "paths: file:// URL scheme/query/backslash/localhost parity and POSIX leading // preservation",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const ctx = createDefaultEnvContext();

    // 1. Strict lowercase file:// scheme (matches Durable's startsWith("file://"))
    assert.equal(decodeRawFileUrlPath("FILE:///tmp/allowed%00.txt", false), undefined);
    assert.equal(decodeRawFileUrlPath("File:///tmp/a.txt", false), undefined);

    // 2. Strip raw ? and # before decoding while preserving %23 and %3F
    assert.equal(decodeRawFileUrlPath("file:///tmp/a%23b?c#d", false), "/tmp/a#b");
    assert.equal(decodeRawFileUrlPath("file:///tmp/a%3Fb?c#d", false), "/tmp/a?b");
    assert.equal(decodeRawFileUrlPath("file://localhost", false), "/");
    assert.equal(decodeRawFileUrlPath("file://", false), "/");

    // 3. Backslash and percent-encoded localhost file:// URLs match fileURLToPath traversal checks
    const regular = join(cwd, "regular");
    await writeFile(regular, "not a dir\n");
    const backslashUrl = `file://${cwd}/regular\\../out.txt`;
    const encodedLocalhostUrl = `file://%6cocalhost${cwd}/regular/../out.txt`;
    assert.deepEqual(await extractEnvTraversalPrefixes(local, backslashUrl, cwd, false, ctx), [
      regular,
    ]);
    assert.deepEqual(
      await extractEnvTraversalPrefixes(local, encodedLocalhostUrl, cwd, false, ctx),
      [regular],
    );
    const backslashRes = await writeFilesInEnv(env, {
      files: [{ path: backslashUrl, content: "x\n", mode: "create" }],
    });
    receipt(backslashRes, ["failed"], [], /not a directory/i);
    const encodedRes = await writeFilesInEnv(env, {
      files: [{ path: encodedLocalhostUrl, content: "x\n", mode: "create" }],
    });
    receipt(encodedRes, ["failed"], [], /not a directory/i);

    // 4. POSIX exact leading // preserved in envParentDir and extractEnvTraversalPrefixes
    assert.equal(envParentDir("//share", false), "//");
    assert.equal(envParentDir("//", false), "//");
    assert.equal(envParentDir("//share/sub", false), "//share");
    assert.deepEqual(await extractEnvTraversalPrefixes(local, "//share/../file", "/", false, ctx), [
      "//share",
    ]);
  },
);

nodeTest(
  "listChildFold bounds eligible child probes to MAX_CHILD_CASE_PROBES without crossing mounts",
  async (t) => {
    const { local } = await setup(t);
    const ctx = createDefaultEnvContext();
    const dir = "/mnt/LargeMount";
    let flippedProbes = 0;
    let parentMountProbed = false;

    const entries = [
      { name: "LinkOnly", path: `${dir}/LinkOnly`, kind: "symlink" as const, size: 0, mtimeMs: 0 },
      { name: "12345", path: `${dir}/12345`, kind: "file" as const, size: 1, mtimeMs: 1 },
      ...Array.from({ length: 20 }, (_, index) => {
        const name = `File${String(index).padStart(2, "0")}`;
        return { name, path: `${dir}/${name}`, kind: "file" as const, size: 1, mtimeMs: 1 };
      }),
    ];
    const largeDirEnv = overrideEnv(local, {
      id: "mock:bounded-child-probes",
      os: "linux",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === "/mnt" || path === dir) {
          return {
            ok: true,
            value: { name: envBaseName(path, false), path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === "/mnt/largeMount") {
          parentMountProbed = true;
          return {
            ok: true,
            value: { name: "LargeMount", path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path.startsWith(`${dir}/file`)) {
          flippedProbes += 1;
          return { ok: false, error: new FileError("permission_denied", "no access") };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path }),
      listDir: async (path) => {
        if (path === dir) {
          return { ok: true, value: entries };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
    });
    const cache = new Map<string, boolean>();
    const resolved = await resolveCanonicalEnvPath(largeDirEnv, `${dir}/New.txt`, ctx, cache);
    assert.equal(flippedProbes, MAX_CHILD_CASE_PROBES);
    assert.equal(parentMountProbed, false);
    assert.equal(resolved.caseInsensitive, false);
    assert.equal(cache.has(dir), false);
  },
);
