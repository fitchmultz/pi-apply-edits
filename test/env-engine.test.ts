import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { FileError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { parseSync, Visitor } from "oxc-parser";
import type { EditingExecution, FileStatus } from "../src/editing/contracts.ts";
import {
  applyPatchInEnv,
  createDefaultEnvContext,
  replaceTextInEnv,
  runEnvToolExecution,
  withEnvMutationQueue,
  writeFilesInEnv,
  type EnvExecutionEnv,
  type HostFileMutationQueues,
} from "../src/env/index.ts";
import {
  envBaseName,
  envDisplayPath,
  envParentDir,
  resolveCanonicalEnvPath,
} from "../src/env/paths.ts";
import { displayRelativePath, resolvePatchPath } from "../src/patch/parser.ts";

const before = "header\nold\nfooter\n";
const after = "header\nnew\nfooter\n";
const edit = (path: string, oldText = "old") => ({ path, edits: [{ oldText, newText: "new" }] });
const patch = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;
const move = patch("*** Update File: src\n*** Move to: dst\n@@\n-old\n+new");

async function setup(t: nodeTest.TestContext) {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "apply-edits-env-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const local = new NodeExecutionEnv({ cwd });
  const calls: { method: string; args: unknown[] }[] = [];
  const env = new Proxy(local, {
    get(target, key): unknown {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]): unknown => {
        calls.push({ method: String(key), args });
        return Reflect.apply(value, target, args);
      };
    },
  });
  const publications = () =>
    calls
      .filter(({ method }) =>
        ["writeFile", "createDir", "remove", "renameFile", "flushFile", "flushDir"].includes(
          method,
        ),
      )
      .map(({ method, args }) => [method, args[0]]);
  return { cwd, env, local, calls, publications };
}

function receipt(
  { details, summary }: EditingExecution,
  statuses: FileStatus[],
  modified: string[],
  error?: RegExp,
) {
  assert.deepEqual(
    details.files.map((file) => file.status),
    statuses,
    summary,
  );
  assert.deepEqual(details.modifiedFiles, modified, summary);
  assert.equal(
    error === undefined ? details.error === undefined : error.test(details.error ?? ""),
    true,
    summary,
  );
}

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
  assert.match(failed.summary, /Failed or uncertain: \.\\~\\note\n/);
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

// Observe the queue's abort subscription instead of relying on a particular resolution syscall.
async function enqueue<T>(run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const resolved: PromiseWithResolvers<void> = Promise.withResolvers();
  const { signal } = controller;
  const add = signal.addEventListener.bind(signal);
  signal.addEventListener = (...args) => {
    add(...args);
    if (args[0] === "abort") {
      resolved.resolve();
    }
  };
  const result = run(signal);
  await resolved.promise;
  assert.equal(
    getEventListeners(controller.signal, "abort").length,
    1,
    "waiter has not reached a held queue slot",
  );
  return { result, controller };
}

// An independent queue namespace and a fresh context model a non-reentrant host.
function simulatedHost(env: EnvExecutionEnv) {
  const host = new Proxy(env, {
    get(target, key): unknown {
      return key === "id" ? `host:${target.id}` : Reflect.get(target, key);
    },
  });
  const reservations: string[][] = [];
  const requested: PromiseWithResolvers<void> = Promise.withResolvers();
  const hostFileMutationQueues: HostFileMutationQueues = (target, paths, fn, context) => {
    assert.equal(target, env);
    reservations.push([...paths]);
    requested.resolve();
    return withEnvMutationQueue(host, paths, fn, createDefaultEnvContext(context.abortSignal));
  };
  async function waitForHost<T>(result: Promise<T>) {
    await Promise.race([requested.promise, result]);
    assert(reservations.length > 0, "operation finished without reserving the host queue");
    // Give the independent queue time to resolve its own aliases behind the held writer.
    await delay(25);
    return { result };
  }
  return { host, hostFileMutationQueues, reservations, waitForHost };
}

nodeTest(
  "the host reserves raw move paths and previews before reading through directory aliases",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, calls } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    await mkdir(join(cwd, "real"));
    await symlink("real", join(cwd, "Alias"), "dir");
    const src = join(cwd, "real", "Source");
    const dst = join(cwd, "real", "Dest");
    const source = join(cwd, "Alias", "Source");
    const destination = join(cwd, "Alias", "Dest");
    await writeFile(src, "initial\n");
    const pending = await withEnvMutationQueue(host, [src], async () => {
      const waiter = await waitForHost(
        runEnvToolExecution(
          "replace_text",
          { files: [edit("Alias/Source")], preview: true },
          { env, hostFileMutationQueues },
        ),
      );
      assert(!calls.some(({ method }) => method === "openBinaryReader"));
      await writeFile(src, before);
      return waiter;
    });
    const preview = await pending.result;
    assert.equal(preview.details.error, undefined);
    assert.equal(preview.details.preview, true);
    assert.equal(await readFile(src, "utf8"), before);
    const moved = await applyPatchInEnv(
      env,
      patch("*** Update File: Alias/Source\n*** Move to: Alias/Dest\n@@\n-old\n+new"),
      false,
      { hostFileMutationQueues },
    );
    receipt(moved, ["applied"], [src, dst]);
    assert.deepEqual(reservations, [[source], [source, destination]]);
    await assert.rejects(lstat(src), { code: "ENOENT" });
    assert.equal(await readFile(dst, "utf8"), after);
  },
);

nodeTest(
  "retargeting a directory while the host queue waits reacquires both locks",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const alias = join(cwd, "alias");
    const a = join(cwd, "a", "src");
    const b = join(cwd, "b", "src");
    for (const path of [a, b]) {
      await mkdir(dirname(path));
      await writeFile(path, before);
    }
    await symlink("a", alias, "dir");
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const path = join(alias, "src");
    const pending = await withEnvMutationQueue(host, [a], async () => {
      const waiter = await waitForHost(
        replaceTextInEnv(env, { files: [edit(path)] }, { hostFileMutationQueues }),
      );
      await rm(alias);
      await symlink("b", alias, "dir");
      assert.deepEqual(publications(), []);
      return waiter;
    });
    receipt(await pending.result, ["applied"], [b]);
    assert.deepEqual(reservations, [[path], [path]]);
    assert.equal(await readFile(a, "utf8"), before);
    assert.equal(await readFile(b, "utf8"), after);
  },
);

nodeTest(
  "symlink deletes reserve every host path while holding the local loop entry lock",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const loop = join(cwd, "loop");
    const dangling = join(cwd, "dangling");
    const normal = join(cwd, "normal");
    const target = join(cwd, "target");
    await writeFile(target, before);
    await symlink("loop", loop);
    await symlink("absent", dangling);
    await symlink("target", normal);
    const reservations: string[][] = [];
    let competingPreview: Promise<EditingExecution> | undefined;
    const hostFileMutationQueues: HostFileMutationQueues = async (host, paths, fn, context) => {
      reservations.push([...paths]);
      const keys: string[] = [];
      for (const path of paths) {
        const resolved = await host.canonicalPath(path, context);
        if (resolved.ok) {
          keys.push(resolved.value);
        } else {
          // The host keys dangling and looping links by canonical parent plus entry name.
          assert(resolved.error.code === "not_found" || /ELOOP/u.test(resolved.error.message));
          const parent = await host.canonicalPath(dirname(path), context);
          assert(parent.ok);
          keys.push(join(parent.value, envBaseName(path)));
        }
      }
      assert.deepEqual(keys, [loop, dangling, target]);
      return fn();
    };
    const input = patch(
      "*** Delete File: loop\n*** Delete File: dangling\n*** Delete File: normal",
    );
    const preview = await applyPatchInEnv(env, input, true, { hostFileMutationQueues });
    receipt(preview, ["unattempted", "unattempted", "unattempted"], []);
    assert.deepEqual(publications(), []);
    assert.equal(await readlink(loop), "loop");
    const applied = await applyPatchInEnv(env, input, false, {
      hostFileMutationQueues: async (...args) => {
        // A local-only preview of just the loop must wait for the delete to finish.
        const waiter = await enqueue((signal) =>
          applyPatchInEnv(env, patch("*** Delete File: loop"), true, {
            context: createDefaultEnvContext(signal),
          }),
        );
        competingPreview = waiter.result;
        return hostFileMutationQueues(...args);
      },
    });
    receipt(applied, ["applied", "applied", "applied"], [loop, dangling, normal]);
    assert(competingPreview);
    receipt(await competingPreview, ["failed"], [], /does not exist/);
    assert.deepEqual(reservations, [
      [loop, dangling, normal],
      [loop, dangling, normal],
    ]);
    assert.deepEqual(await readdir(cwd), ["target"]);
    assert.equal(await readFile(target, "utf8"), before);
  },
);

nodeTest(
  "opposite-order batches wait locally before reserving the host queue and plan on fresh bytes",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const a = join(cwd, "A");
    const b = join(cwd, "B");
    const pending = await withEnvMutationQueue(host, [a, b], async () => {
      const write = await waitForHost(
        writeFilesInEnv(
          env,
          { files: [b, a].map((path) => ({ path, content: before, mode: "replace" })) },
          { hostFileMutationQueues },
        ),
      );
      const replace = await enqueue((signal) =>
        replaceTextInEnv(
          env,
          { files: [edit(a), edit(b)] },
          { context: createDefaultEnvContext(signal), hostFileMutationQueues },
        ),
      );
      assert.deepEqual(reservations, [[b, a]]);
      assert.deepEqual(publications(), []);
      await writeFile(a, "initial\n");
      await writeFile(b, "initial\n");
      return { write, replace };
    });
    receipt(await pending.write.result, ["applied", "applied"], [b, a]);
    receipt(await pending.replace.result, ["applied", "applied"], [a, b]);
    assert.deepEqual(reservations, [
      [b, a],
      [a, b],
    ]);
    assert.equal(await readFile(a, "utf8"), after);
    assert.equal(await readFile(b, "utf8"), after);
  },
);

nodeTest(
  "the host can coalesce a symlink delete and target edit into one reservation",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const link = join(cwd, "Link");
    const target = join(cwd, "Target");
    await writeFile(target, "initial\n");
    await symlink("Target", link);
    const pending = await withEnvMutationQueue(host, [target], async () => {
      const waiter = await waitForHost(
        applyPatchInEnv(
          env,
          patch("*** Delete File: Link\n*** Update File: Target\n@@\n-old\n+new"),
          false,
          { hostFileMutationQueues },
        ),
      );
      assert.equal(await readlink(link), "Target");
      await writeFile(target, before);
      return waiter;
    });
    receipt(await pending.result, ["applied", "applied"], [link, target]);
    assert.deepEqual(reservations, [[link, target]]);
    await assert.rejects(lstat(link), { code: "ENOENT" });
    assert.equal(await readFile(target, "utf8"), after);
  },
);

nodeTest(
  "aborting a host wait frees the local queue for a reentrant built-in write wrapper",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const path = join(cwd, "File");
    await writeFile(path, before);
    await withEnvMutationQueue(host, [path], async () => {
      const controller = new AbortController();
      const waiter = await waitForHost(
        replaceTextInEnv(
          env,
          { files: [edit(path)] },
          { context: createDefaultEnvContext(controller.signal), hostFileMutationQueues },
        ),
      );
      controller.abort(new Error("cancel host wait"));
      receipt(await waiter.result, ["unattempted"], [], /cancel host wait/);
      assert.deepEqual(publications(), []);
      assert.equal(await withEnvMutationQueue(env, [path], () => readFile(path, "utf8")), before);
    });
    const context = createDefaultEnvContext(t.signal);
    const write = () => hostFileMutationQueues(env, [path], () => writeFile(path, after), context);
    await withEnvMutationQueue(
      env,
      [path],
      (scopedContext) => withEnvMutationQueue(env, [path], write, scopedContext),
      context,
    );
    assert.deepEqual(reservations, [[path], [path]]);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

nodeTest(
  "independent calls sharing one reusable context serialize and nested scoped work reenters",
  async (t) => {
    const { env, cwd } = await setup(t);
    const path = join(cwd, "shared");
    await writeFile(path, before);
    const context = createDefaultEnvContext(t.signal);
    const entered: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const order: string[] = [];
    const first = withEnvMutationQueue(
      env,
      [path],
      async (scopedContext) => {
        order.push("first-enter");
        entered.resolve();
        await release.promise;
        await withEnvMutationQueue(
          env,
          [path],
          async () => {
            order.push("nested");
          },
          scopedContext,
        );
        order.push("first-exit");
      },
      context,
    );
    await entered.promise;
    const second = withEnvMutationQueue(
      env,
      [path],
      async () => {
        order.push("second-enter");
      },
      context,
    );
    await delay(25);
    assert.deepEqual(order, ["first-enter"]);
    release.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first-enter", "nested", "first-exit", "second-enter"]);
    assert.equal(await readFile(path, "utf8"), before);
  },
);

nodeTest(
  "concurrent edits using one callback scoped context serialize on locked and unrelated files",
  async (t) => {
    const { env, local, cwd } = await setup(t);
    const locked = join(cwd, "locked");
    const other = join(cwd, "other");
    await writeFile(locked, before);
    await writeFile(other, before);
    const write = local.writeFile.bind(local);
    const lockedWriteEntered: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseLockedWrite: PromiseWithResolvers<void> = Promise.withResolvers();
    let lockedWrites = 0;
    local.writeFile = async (path, content, context) => {
      if (path === locked) {
        lockedWrites += 1;
        if (lockedWrites === 1) {
          lockedWriteEntered.resolve();
          await releaseLockedWrite.promise;
        }
      }
      return write(path, content, context);
    };
    await withEnvMutationQueue(
      env,
      [locked],
      async (scopedContext) => {
        const first = replaceTextInEnv(
          env,
          { files: [{ path: "locked", edits: [{ oldText: "old", newText: "first" }] }] },
          { context: scopedContext },
        );
        await lockedWriteEntered.promise;
        const second = replaceTextInEnv(
          env,
          { files: [{ path: "locked", edits: [{ oldText: "first", newText: "second" }] }] },
          { context: scopedContext },
        );
        const otherEdit = replaceTextInEnv(
          env,
          { files: [{ path: "other", edits: [{ oldText: "old", newText: "other-new" }] }] },
          { context: scopedContext },
        );
        receipt(await otherEdit, ["applied"], [other]);
        await delay(25);
        assert.equal(lockedWrites, 1);
        releaseLockedWrite.resolve();
        receipt(await first, ["applied"], [locked]);
        receipt(await second, ["applied"], [locked]);
      },
      createDefaultEnvContext(t.signal),
    );
    assert.equal(lockedWrites, 2);
    assert.equal(await readFile(locked, "utf8"), "header\nsecond\nfooter\n");
    assert.equal(await readFile(other, "utf8"), "header\nother-new\nfooter\n");
  },
);

nodeTest("reusing an expired scoped context does not bypass file locks", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "expired");
  await writeFile(path, before);
  let expiredContext = createDefaultEnvContext(t.signal);
  await withEnvMutationQueue(
    env,
    [path],
    async (scopedContext) => {
      expiredContext = scopedContext;
    },
    createDefaultEnvContext(t.signal),
  );
  const write = local.writeFile.bind(local);
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let writes = 0;
  local.writeFile = async (target, content, context) => {
    if (target === path) {
      writes += 1;
      if (writes === 1) {
        entered.resolve();
        await release.promise;
      }
    }
    return write(target, content, context);
  };
  const first = replaceTextInEnv(
    env,
    { files: [{ path: "expired", edits: [{ oldText: "old", newText: "first" }] }] },
    { context: expiredContext },
  );
  await entered.promise;
  const second = replaceTextInEnv(
    env,
    { files: [{ path: "expired", edits: [{ oldText: "first", newText: "second" }] }] },
    { context: expiredContext },
  );
  await delay(25);
  assert.equal(writes, 1);
  release.resolve();
  receipt(await first, ["applied"], [path]);
  receipt(await second, ["applied"], [path]);
  assert.equal(writes, 2);
  assert.equal(await readFile(path, "utf8"), "header\nsecond\nfooter\n");
});

nodeTest(
  "parallel branches cannot deadlock by expanding opposite inherited claims",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const a = join(cwd, "a");
    const b = join(cwd, "b");
    await writeFile(a, before);
    await writeFile(b, before);
    const outcomes = await withEnvMutationQueue(env, [a, b], async (outer) => {
      const bothEntered: PromiseWithResolvers<void> = Promise.withResolvers();
      let entered = 0;
      const branch = (first: string, second: string) =>
        withEnvMutationQueue(
          env,
          [first],
          async (context) => {
            entered++;
            if (entered === 2) {
              bothEntered.resolve();
            }
            await bothEntered.promise;
            return withEnvMutationQueue(env, [second], () => readFile(second, "utf8"), context);
          },
          outer,
        );
      return Promise.allSettled([branch(a, b), branch(b, a)]);
    });
    const failures = outcomes.filter((outcome) => outcome.status === "rejected");
    assert(failures.length > 0);
    for (const failure of failures) {
      assert.match(String(failure.reason), /contended file lock/);
    }
    assert.equal(await withEnvMutationQueue(env, [a, b], () => readFile(a, "utf8")), before);
  },
);

nodeTest(
  "a branch owning a fresh lock cannot wait for a contended inherited claim",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const x = join(cwd, "x");
    const y = join(cwd, "y");
    await writeFile(x, before);
    await writeFile(y, before);
    const aEntered: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseA: PromiseWithResolvers<void> = Promise.withResolvers();
    await withEnvMutationQueue(
      env,
      [x],
      async (outerScoped) => {
        const a = withEnvMutationQueue(
          env,
          [x],
          async () => {
            aEntered.resolve();
            await releaseA.promise;
          },
          outerScoped,
        );
        await aEntered.promise;
        try {
          await assert.rejects(
            withEnvMutationQueue(
              env,
              [y],
              (yScoped) => withEnvMutationQueue(env, [x], () => writeFile(x, after), yScoped),
              outerScoped,
            ),
            /contended file lock/,
          );
        } finally {
          releaseA.resolve();
          await a;
        }
      },
      createDefaultEnvContext(t.signal),
    );
    assert.equal(await readFile(x, "utf8"), before);
  },
);

for (const mode of ["create", "replace"] as const) {
  nodeTest(
    `different environment IDs never contend for the same ${mode} path`,
    { timeout: 5000 },
    async (t) => {
      const { env, cwd } = await setup(t);
      const path = join(cwd, "a");
      if (mode === "replace") {
        await writeFile(path, before);
      }
      const other = new Proxy(env, {
        get(target, key): unknown {
          return key === "id" ? "remote:other" : Reflect.get(target, key);
        },
      });
      const result = await withEnvMutationQueue(env, [path], () =>
        writeFilesInEnv(other, { files: [{ path, content: after, mode }] }),
      );
      receipt(result, ["applied"], [path]);
      assert.equal(await readFile(path, "utf8"), after);
    },
  );
}

nodeTest(
  "nested locks allow reentry and free paths but reject expansion behind a queued batch",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const x = join(cwd, "x");
    const y = join(cwd, "y");
    await writeFile(x, before);
    await writeFile(y, before);
    const context = createDefaultEnvContext(t.signal);
    const pending = await withEnvMutationQueue(
      env,
      [x],
      async (scopedContext) => {
        await withEnvMutationQueue(env, [y], () => writeFile(y, after), scopedContext);
        const batch = await enqueue((signal) =>
          withEnvMutationQueue(
            env,
            [x, y],
            () => readFile(x, "utf8"),
            createDefaultEnvContext(signal),
          ),
        );
        await withEnvMutationQueue(env, [x], () => writeFile(x, after), scopedContext);
        await assert.rejects(
          withEnvMutationQueue(env, [y], () => writeFile(y, before), scopedContext),
          /contended file lock/,
        );
        return batch;
      },
      context,
    );
    assert.equal(await pending.result, after);
    assert.equal(await readFile(y, "utf8"), after);
  },
);

nodeTest(
  "canonical aliases in separate local environments serialize queue, rewrite, and targeted edit",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const other = new NodeExecutionEnv({ cwd });
    await mkdir(join(cwd, "real"));
    await symlink("real", join(cwd, "alias"), "dir");
    const path = join(cwd, "real", "file");
    const alias = join(cwd, "alias", "file");
    await writeFile(path, "initial\n");
    const pending = await withEnvMutationQueue(env, [alias], async () => {
      const write = await enqueue((signal) =>
        writeFilesInEnv(
          other,
          { files: [{ path, mode: "replace", content: before }] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      const replace = await enqueue((signal) =>
        replaceTextInEnv(
          env,
          { files: [edit(alias)] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      assert.equal(await readFile(path, "utf8"), "initial\n");
      return { write, replace };
    });
    receipt(await pending.write.result, ["applied"], [path]);
    receipt(await pending.replace.result, ["applied"], [path]);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

nodeTest(
  "distinct missing paths within one environment share the create lock",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const path = join(cwd, "new");
    const pending = await withEnvMutationQueue(env, ["another"], async () => {
      const waiter = await enqueue((signal) =>
        writeFilesInEnv(
          env,
          { files: [{ path, mode: "create", content: before }] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      await assert.rejects(lstat(path), { code: "ENOENT" });
      return waiter;
    });
    receipt(await pending.result, ["applied"], [path]);
    assert.equal(await readFile(path, "utf8"), before);
  },
);

nodeTest(
  "aborting a queued waiter rejects before release but never lets a follower bypass the writer",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const path = join(cwd, "file");
    await writeFile(path, before);
    const order: string[] = [];
    const follower = await withEnvMutationQueue(env, [path], async () => {
      const queued = () =>
        enqueue((signal) =>
          withEnvMutationQueue(
            env,
            [path],
            async () => {
              order.push("entered");
              return readFile(path, "utf8");
            },
            createDefaultEnvContext(signal),
          ),
        );
      const waiter = await queued();
      waiter.controller.abort(new Error("cancel queued edit"));
      await assert.rejects(waiter.result, /cancel queued edit/);
      const next = await queued();
      assert.equal(order.length, 0);
      await writeFile(path, after);
      order.push("published");
      return next;
    });
    assert.equal(await follower.result, after);
    assert.deepEqual(order, ["published", "entered"]);
    assert.equal(await readFile(path, "utf8"), after);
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
