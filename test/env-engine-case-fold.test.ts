import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FileError } from "@earendil-works/pi-durable/env";
import { applyPatchInEnv, writeFilesInEnv } from "../src/env/apply-edits.ts";
import { MAX_CHILD_CASE_PROBES, resolveCanonicalEnvPath } from "../src/env/paths.ts";
import { withEnvMutationQueue } from "../src/env/queue.ts";
import {
  createDefaultEnvContext,
  type EnvExecutionEnv,
  type EnvFileInfo,
} from "../src/env/types.ts";
import {
  after,
  before,
  createVirtualMountEnv,
  entryInfo,
  overrideEnv,
  patch,
  receipt,
  setup,
} from "./env-engine-support.ts";

function createTwoMountEnv(local: EnvExecutionEnv, id: string): EnvExecutionEnv {
  const diskUpper = entryInfo("/mnt/Disk", "directory");
  const diskLower = entryInfo("/mnt/disk", "directory");
  const probeUpper = entryInfo("/mnt/Disk/Probe", "file");
  const probeLower = entryInfo("/mnt/disk/Probe", "file");
  return createVirtualMountEnv(local, {
    id,
    cwd: "/mnt",
    entries: new Map([
      ["/mnt/Disk", diskUpper],
      ["/mnt/disk", diskLower],
      ["/mnt/Disk/Probe", probeUpper],
      ["/mnt/Disk/probe", probeUpper],
      ["/mnt/disk/Probe", probeLower],
      ["/mnt/disk/probe", probeLower],
    ]),
    dirEntries: new Map([
      ["/mnt/Disk", [probeUpper]],
      ["/mnt/disk", [probeLower]],
    ]),
  });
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

nodeTest("missing names follow the mount's case rules and Unicode folding", async (t) => {
  const { local } = await setup(t);
  const ctx = createDefaultEnvContext();
  for (const [mount, insensitive] of [
    ["/mnt/Disk", true],
    ["/Volumes/Disk", false],
  ] as const) {
    const dir = entryInfo(mount, "directory");
    const child = entryInfo(`${mount}/Probe`, "file");
    const entries = new Map<string, EnvFileInfo>([
      [mount, dir],
      [child.path, child],
      insensitive ? [`${mount}/probe`, child] : [`${dirname(mount)}/disk`, dir],
    ]);
    const mountEnv = createVirtualMountEnv(local, {
      id: `mock:case-rules:${mount}`,
      cwd: mount,
      entries,
      dirEntries: new Map([[mount, [child]]]),
    });
    const cache = new Map<string, boolean>();
    const key = async (name: string) =>
      (await resolveCanonicalEnvPath(mountEnv, `${mount}/${name}`, ctx, cache)).targetKey;
    for (const [left, right] of [
      ["New", "new"],
      ["straße", "strasse"],
      ["Σ", "ς"],
      ["ẞ", "ss"],
    ] as const) {
      assert.equal((await key(left)) === (await key(right)), insensitive, `${mount}:${left}`);
    }
    assert.notEqual(await key("ı"), await key("i"));
  }
});

nodeTest(
  "existing directory names fold on case-insensitive POSIX and Darwin NFC-normalizes case-sensitive volumes",
  async (t) => {
    const { local } = await setup(t);
    const ctx = createDefaultEnvContext();

    const disk = entryInfo("/mnt/Disk", "directory");
    const sub = entryInfo("/mnt/Disk/Sub", "directory");
    const dirFoldEnv = createVirtualMountEnv(local, {
      id: "mock:dir-fold",
      cwd: "/mnt",
      entries: new Map([
        ["/mnt/Disk", disk],
        ["/mnt/Disk/Sub", sub],
        ["/mnt/Disk/sub", sub],
      ]),
      canonical: new Map([["/mnt/Disk/sub", "/mnt/Disk/Sub"]]),
    });
    const subUpper = await resolveCanonicalEnvPath(dirFoldEnv, "/mnt/Disk/Sub", ctx, new Map());
    assert.equal(subUpper.targetKey, "/mnt/Disk/sub");

    const dir = "/mnt/DarwinSens";
    const nfc = "caf\u00e9.txt";
    const nfd = "cafe\u0301.txt";
    const nfcInfo = entryInfo(`${dir}/${nfc}`, "file");
    const darwinEnv = createVirtualMountEnv(local, {
      id: "mock:darwin-sens",
      os: "darwin",
      cwd: dir,
      entries: new Map([
        [dir, entryInfo(dir, "directory")],
        [`${dir}/${nfc}`, nfcInfo],
        [`${dir}/${nfd}`, nfcInfo],
      ]),
      canonical: new Map([
        [`${dir}/${nfc}`, `${dir}/${nfc}`],
        [`${dir}/${nfd}`, `${dir}/${nfd}`],
      ]),
    });
    const dCache = new Map<string, boolean>();
    const kNfc = await resolveCanonicalEnvPath(darwinEnv, `${dir}/${nfc}`, ctx, dCache);
    const kNfd = await resolveCanonicalEnvPath(darwinEnv, `${dir}/${nfd}`, ctx, dCache);
    assert.equal(kNfc.caseInsensitive, false);
    assert.equal(kNfc.targetKey, kNfd.targetKey);
  },
);

nodeTest(
  "inconsistent missing directory spellings fail on case-insensitive volumes and succeed on case-sensitive volumes",
  async (t) => {
    const { local } = await setup(t);
    const ctx = createDefaultEnvContext();
    for (const [mount, insensitive] of [
      ["/mnt/CaseFold", true],
      ["/mnt/CaseSens", false],
    ] as const) {
      const probe = entryInfo(`${mount}/Probe`, "file");
      const entries = new Map<string, EnvFileInfo>([
        [mount, entryInfo(mount, "directory")],
        [probe.path, probe],
        ...(insensitive ? [[`${mount}/probe`, probe] as const] : []),
      ]);
      let writes = 0;
      const mountEnv = createVirtualMountEnv(local, {
        id: `mock:missing-dir:${mount}`,
        cwd: mount,
        entries,
        dirEntries: new Map([[mount, [probe]]]),
        overrides: {
          writeFile: async () => {
            writes += 1;
            return { ok: true, value: undefined };
          },
          flushFile: async () => ({ ok: true, value: undefined }),
          flushDir: async () => ({ ok: true, value: undefined }),
        },
      });
      const target = await resolveCanonicalEnvPath(
        mountEnv,
        `${mount}/NewDir/a.txt`,
        ctx,
        new Map(),
      );
      assert.equal(target.existingAncestor, mount);
      assert.deepEqual(target.missingSegments, ["NewDir", "a.txt"]);
      assert.equal(target.caseInsensitive, insensitive);

      const files = [
        { path: "NewDir/a.txt", content: "a\n", mode: "create" as const },
        { path: "newdir/b.txt", content: "b\n", mode: "create" as const },
      ];
      const expectedError = insensitive ? /alias spellings for one missing directory/ : undefined;
      receipt(
        await writeFilesInEnv(mountEnv, { files, preview: true }),
        insensitive ? ["failed", "failed"] : ["unattempted", "unattempted"],
        [],
        expectedError,
      );
      receipt(
        await writeFilesInEnv(mountEnv, { files, preview: false }),
        insensitive ? ["failed", "failed"] : ["applied", "applied"],
        insensitive ? [] : [`${mount}/NewDir/a.txt`, `${mount}/newdir/b.txt`],
        expectedError,
      );
      assert.equal(writes > 0, !insensitive);
    }
  },
);

nodeTest(
  "distinct case-insensitive mounts under a case-sensitive parent never collide",
  async (t) => {
    const { local } = await setup(t);
    const ctx = createDefaultEnvContext();
    const mountEnv = createTwoMountEnv(local, "mock:two-mounts");
    const cache = new Map<string, boolean>();
    const upperNew = await resolveCanonicalEnvPath(mountEnv, "/mnt/Disk/New.txt", ctx, cache);
    const upperLower = await resolveCanonicalEnvPath(mountEnv, "/mnt/Disk/new.txt", ctx, cache);
    const lowerNew = await resolveCanonicalEnvPath(mountEnv, "/mnt/disk/new.txt", ctx, cache);
    assert.equal(upperNew.targetKey, upperLower.targetKey);
    assert.notEqual(upperNew.targetKey, lowerNew.targetKey);
  },
);

nodeTest(
  "concurrent missing target shares an in-flight authoritative fold probe without calling listDir",
  async (t) => {
    const { local } = await setup(t);
    const ctx = createDefaultEnvContext();
    const mountEnv = createTwoMountEnv(local, "mock:share-base");
    let listDirCalls = 0;
    const probeGate: PromiseWithResolvers<void> = Promise.withResolvers();
    const shareEnv = overrideEnv(mountEnv, {
      id: "mock:share-probe",
      fileInfo: async (path) => {
        if (path === "/mnt/Disk/probe") {
          await probeGate.promise;
        }
        return mountEnv.fileInfo(path, ctx);
      },
      listDir: async (path, c) => {
        listDirCalls += 1;
        return mountEnv.listDir?.(path, c) ?? { ok: true, value: [] };
      },
    });
    const cache = new Map<string, boolean>();
    const authPromise = resolveCanonicalEnvPath(shareEnv, "/mnt/Disk/Probe", ctx, cache);
    await delay(5);
    const fallbackPromise = resolveCanonicalEnvPath(shareEnv, "/mnt/Disk/Missing", ctx, cache);
    probeGate.resolve();
    const [authRes, fallbackRes] = await Promise.all([authPromise, fallbackPromise]);
    assert.equal(authRes.caseInsensitive, true);
    assert.equal(fallbackRes.caseInsensitive, true);
    assert.equal(listDirCalls, 0);
  },
);

nodeTest("probeCaseFold throws on abort and skips caching false on transient errors", async (t) => {
  const { local } = await setup(t);
  const ctx = createDefaultEnvContext();
  const mountEnv = createTwoMountEnv(local, "mock:probe-err-base");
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
  const cache = new Map<string, boolean>();
  await assert.rejects(
    resolveCanonicalEnvPath(probeErrEnv, "/mnt/Disk/Probe", ctx, cache),
    /probe canceled/,
  );
  transientMode = "denied";
  const duringDenied = await resolveCanonicalEnvPath(probeErrEnv, "/mnt/Disk/Probe", ctx, cache);
  assert.equal(duringDenied.caseInsensitive, false);
  assert.equal(cache.has("/mnt/Disk"), false);
  transientMode = "ok";
  const afterRecovery = await resolveCanonicalEnvPath(probeErrEnv, "/mnt/Disk/Probe", ctx, cache);
  assert.equal(afterRecovery.caseInsensitive, true);
  assert.equal(cache.get("/mnt/Disk"), true);
});

nodeTest("unsupported canonicalPath on a symlink parent reports a clear error", async (t) => {
  const { env, cwd } = await setup(t);
  await mkdir(join(cwd, "target-dir"));
  await symlink("target-dir", join(cwd, "sym-parent"));
  const noCanonEnv = overrideEnv(env, {
    canonicalPath: async () => ({
      ok: false,
      error: new FileError("not_supported", "no realpath"),
    }),
  });
  await assert.rejects(
    resolveCanonicalEnvPath(
      noCanonEnv,
      join(cwd, "sym-parent", "child.txt"),
      createDefaultEnvContext(),
      new Map(),
    ),
    /Cannot resolve symbolic link parent path because canonicalPath is not supported/,
  );
});

nodeTest("withEnvMutationQueue uses a fresh caseCache on contended lock refresh", async (t) => {
  const { local } = await setup(t);
  const ctx = createDefaultEnvContext();
  const mountEnv = createTwoMountEnv(local, "mock:fresh-base");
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
});

nodeTest(
  "probeCaseFold treats vanished and symlink entries as inconclusive without caching false",
  async (t) => {
    const { local } = await setup(t);
    const dir = "/mnt/ProbeVol";
    const dirInfo = entryInfo(dir, "directory");
    const ctx = createDefaultEnvContext();

    let existingFetches = 0;
    const vanishEnv = createVirtualMountEnv(local, {
      id: "mock:vanish-probe",
      cwd: dir,
      entries: new Map([[dir, dirInfo]]),
      overrides: {
        fileInfo: async (path) => {
          if (path === dir) {
            return { ok: true, value: dirInfo };
          }
          if (path === `${dir}/Foo`) {
            return ++existingFetches === 1
              ? { ok: true, value: entryInfo(path, "file") }
              : { ok: false, error: new FileError("not_found", "vanished") };
          }
          if (path === `${dir}/foo`) {
            return { ok: true, value: entryInfo(path, "file") };
          }
          return { ok: false, error: new FileError("not_found", "missing") };
        },
      },
    });
    const vanishCache = new Map<string, boolean>();
    await resolveCanonicalEnvPath(vanishEnv, `${dir}/Foo`, ctx, vanishCache);
    assert.equal(vanishCache.has(dir), false);

    const linkInfo = entryInfo(`${dir}/Link`, "symlink", { size: 1, mtimeMs: 1 });
    const symEnv = createVirtualMountEnv(local, {
      id: "mock:sym-probe",
      cwd: dir,
      entries: new Map([
        [dir, dirInfo],
        [`${dir}/Link`, linkInfo],
        [`${dir}/link`, linkInfo],
      ]),
    });
    const symCache = new Map<string, boolean>();
    await resolveCanonicalEnvPath(symEnv, `${dir}/Link`, ctx, symCache);
    assert.equal(symCache.has(dir), false);
  },
);

nodeTest(
  "listChildFold skips inconclusive children until a conclusive probe succeeds",
  async (t) => {
    const { local } = await setup(t);
    const dir = "/mnt/ProbeVol";
    const dirInfo = entryInfo(dir, "directory");
    const alpha = entryInfo(`${dir}/Alpha`, "file");
    const beta = entryInfo(`${dir}/Beta`, "file");
    const env = createVirtualMountEnv(local, {
      id: "mock:list-retry",
      cwd: dir,
      entries: new Map([
        [dir, dirInfo],
        [`${dir}/Beta`, beta],
        [`${dir}/beta`, beta],
      ]),
      canonical: new Map([[`${dir}/beta`, `${dir}/Beta`]]),
      dirEntries: new Map([[dir, [alpha, beta]]]),
      overrides: {
        fileInfo: async (path) => {
          if (path === `${dir}/alpha`) {
            return { ok: false, error: new FileError("permission_denied", "inconclusive") };
          }
          if (path === dir) {
            return { ok: true, value: dirInfo };
          }
          if (path === `${dir}/Beta` || path === `${dir}/beta`) {
            return { ok: true, value: beta };
          }
          return { ok: false, error: new FileError("not_found", "missing") };
        },
      },
    });
    const cache = new Map<string, boolean>();
    const resolved = await resolveCanonicalEnvPath(
      env,
      `${dir}/New.txt`,
      createDefaultEnvContext(),
      cache,
    );
    assert.equal(resolved.caseInsensitive, true);
    assert.equal(cache.get(dir), true);
  },
);

nodeTest("shared in-flight fold probe isolates AbortSignal between peer callers", async (t) => {
  const { local } = await setup(t);
  const dir = "/mnt/ProbeVol";
  const dirInfo = entryInfo(dir, "directory");
  const beta = entryInfo(`${dir}/Beta`, "file");
  const baseEnv = createVirtualMountEnv(local, {
    id: "mock:shared-abort-base",
    cwd: dir,
    entries: new Map([
      [dir, dirInfo],
      [`${dir}/Beta`, beta],
      [`${dir}/beta`, beta],
    ]),
    canonical: new Map([[`${dir}/beta`, `${dir}/Beta`]]),
  });
  const firstProbeGate: PromiseWithResolvers<void> = Promise.withResolvers();
  let probeCalls = 0;
  const sharedAbortEnv = overrideEnv(baseEnv, {
    id: "mock:shared-abort",
    fileInfo: async (path, callCtx) => {
      if (path === `${dir}/beta`) {
        probeCalls += 1;
        if (probeCalls === 1) {
          await firstProbeGate.promise;
          if (callCtx.abortSignal?.aborted === true) {
            return { ok: false, error: new FileError("aborted", "peer A aborted") };
          }
        }
      }
      return baseEnv.fileInfo(path, callCtx);
    },
  });
  const cache = new Map<string, boolean>();
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  const pA = resolveCanonicalEnvPath(
    sharedAbortEnv,
    `${dir}/Beta`,
    createDefaultEnvContext(ctrlA.signal),
    cache,
  );
  await delay(5);
  const pB = resolveCanonicalEnvPath(
    sharedAbortEnv,
    `${dir}/Beta`,
    createDefaultEnvContext(ctrlB.signal),
    cache,
  );
  ctrlA.abort(new Error("caller A canceled"));
  firstProbeGate.resolve();
  await assert.rejects(pA, /peer A aborted|caller A canceled/);
  assert.equal((await pB).caseInsensitive, true);
  assert.equal(probeCalls, 2);
});

nodeTest(
  "transient fold failure on an existing file never poisons concurrent missing targets",
  async (t) => {
    const { local } = await setup(t);
    const dir = "/mnt/ci";
    const alpha = entryInfo(`${dir}/Alpha`, "file");
    const transientGate: PromiseWithResolvers<void> = Promise.withResolvers();
    let alphaProbeAttempts = 0;
    const env = createVirtualMountEnv(local, {
      id: "mock:transient-fold-share",
      cwd: dir,
      entries: new Map([
        [dir, entryInfo(dir, "directory")],
        [`${dir}/Alpha`, alpha],
      ]),
      canonical: new Map([[`${dir}/alpha`, `${dir}/Alpha`]]),
      dirEntries: new Map([[dir, [alpha]]]),
      overrides: {
        fileInfo: async (path) => {
          if (path === `${dir}/alpha`) {
            alphaProbeAttempts += 1;
            if (alphaProbeAttempts === 1) {
              await transientGate.promise;
              return { ok: false, error: new FileError("unknown", "transient io blip") };
            }
            return { ok: true, value: alpha };
          }
          if (path === dir) {
            return { ok: true, value: entryInfo(dir, "directory") };
          }
          if (path === `${dir}/Alpha`) {
            return { ok: true, value: alpha };
          }
          return { ok: false, error: new FileError("not_found", "missing") };
        },
      },
    });
    const ctx = createDefaultEnvContext();
    const cache = new Map<string, boolean>();
    const pExisting = resolveCanonicalEnvPath(env, `${dir}/Alpha`, ctx, cache);
    await delay(5);
    const pFoo = resolveCanonicalEnvPath(env, `${dir}/Foo`, ctx, cache);
    const pLower = resolveCanonicalEnvPath(env, `${dir}/foo`, ctx, cache);
    transientGate.resolve();
    const [rExisting, rFoo, rLower] = await Promise.all([pExisting, pFoo, pLower]);
    assert.equal(rExisting.caseInsensitive, false);
    assert.equal(rFoo.caseInsensitive, true);
    assert.equal(rLower.caseInsensitive, true);
    assert.equal(rFoo.targetKey, rLower.targetKey);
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
      entryInfo(`${dir}/LinkOnly`, "symlink"),
      entryInfo(`${dir}/12345`, "file"),
      ...Array.from({ length: 20 }, (_, index) =>
        entryInfo(`${dir}/File${String(index).padStart(2, "0")}`, "file"),
      ),
    ];
    const largeDirEnv = createVirtualMountEnv(local, {
      id: "mock:bounded-child-probes",
      cwd: dir,
      entries: new Map([
        ["/mnt", entryInfo("/mnt", "directory")],
        [dir, entryInfo(dir, "directory")],
      ]),
      dirEntries: new Map([[dir, entries]]),
      canonical: new Map([["/mnt/largemount", dir]]),
      overrides: {
        fileInfo: async (path) => {
          if (path === "/mnt" || path === dir) {
            return { ok: true, value: entryInfo(path, "directory") };
          }
          if (path === "/mnt/largemount" || path === "/mnt/largeMount") {
            parentMountProbed = true;
            return { ok: true, value: entryInfo(dir, "directory") };
          }
          if (path.startsWith(`${dir}/file`)) {
            flippedProbes += 1;
            return { ok: false, error: new FileError("permission_denied", "no access") };
          }
          return { ok: false, error: new FileError("not_found", "missing") };
        },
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
