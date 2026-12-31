import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { runWithUnsupportedFilesystemHandler } from "../src/file-system.ts";
import { androidMetadata, type LinuxAddon } from "../src/fs/linux-fs.ts";
import {
  execText,
  readPreservableAndroidMetadata,
  type assertAndroidPublicationSupport,
  type movePreparedFileNoReplace,
  type replacementSupportInfo,
} from "../src/fs/platform.ts";
import { withFsMocks } from "./file-system-support.ts";
import { runtimeWorkspace } from "./runtime-support.ts";

async function fixture(t: TestContext): Promise<string> {
  const { root } = await runtimeWorkspace(t, "pi-edit-android-probe-");
  await writeFile(join(root, "code.py"), "print('hello')\n");
  return root;
}

function isAndroidProbe(value: unknown): value is {
  readonly assertAndroidPublicationSupport: typeof assertAndroidPublicationSupport;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "assertAndroidPublicationSupport" in value &&
    typeof value.assertAndroidPublicationSupport === "function"
  );
}

function isAndroidPlatform(value: unknown): value is {
  readonly replacementSupportInfo: typeof replacementSupportInfo;
  readonly movePreparedFileNoReplace: typeof movePreparedFileNoReplace;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "replacementSupportInfo" in value &&
    typeof value.replacementSupportInfo === "function" &&
    "movePreparedFileNoReplace" in value &&
    typeof value.movePreparedFileNoReplace === "function"
  );
}

nodeTest(
  "Android mv probe reports capability failures but not interruption or cleanup errors",
  { skip: process.platform !== "darwin" && process.platform !== "linux" },
  async (t) => {
    const cwd = await fixture(t);
    const bin = join(cwd, "bin");
    const probeDirectory = join(cwd, "probe");
    await mkdir(bin);
    await mkdir(probeDirectory);
    for (const tool of ["cp", "getfacl", "getfattr"]) {
      await writeFile(join(bin, tool), '#!/bin/sh\nprintf "%s\\n" "GNU coreutils 9.5"\n', {
        mode: 0o755,
      });
    }
    await writeFile(
      join(bin, "mv"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' 'GNU coreutils 9.5'
  exit 0
fi
if [ "$LC_MESSAGES:$LC_CTYPE:$LC_ALL" != "C:C.UTF-8:" ]; then
  printf '%s\\n' "Unexpected mv locale: $LC_MESSAGES:$LC_CTYPE:$LC_ALL" >&2
  exit 2
fi
if [ -n "$PI_TEST_MV_DIAGNOSTIC" ]; then
  printf 'mv: cannot exchange files: %s\\n' "$PI_TEST_MV_DIAGNOSTIC" >&2
  exit 1
fi
case "$PI_TEST_MV_SCENARIO" in
  killed)
    kill -KILL "$$"
    ;;
  working)
    case "$1" in
      --exchange)
        /bin/mv -- "$3" "$3.swap" && /bin/mv -- "$4" "$3" && /bin/mv -- "$3.swap" "$4"
        ;;
      --no-clobber)
        if [ ! -e "$4" ]; then /bin/mv -- "$3" "$4"; fi
        ;;
    esac
    ;;
  *)
    /bin/rm -- "$3"
    ;;
esac
`,
      { mode: 0o755 },
    );
    t.mock.property(process, "platform", "android");
    t.mock.property(process, "env", {
      ...process.env,
      PREFIX: cwd,
      LC_ALL: "C.UTF-8",
      LC_MESSAGES: "fr_FR.UTF-8",
      PI_TEST_MV_DIAGNOSTIC: "",
      PI_TEST_MV_SCENARIO: "",
    });
    const loaded: unknown = await import(
      new URL("../src/fs/platform.ts?android-failures", import.meta.url).href
    );
    assert(isAndroidProbe(loaded));
    const listener = t.mock.fn();
    const verify = () =>
      runWithUnsupportedFilesystemHandler(listener, () =>
        loaded.assertAndroidPublicationSupport(probeDirectory, "publication"),
      );
    for (const diagnostic of [
      "Permission denied",
      "Operation not permitted",
      "No space left on device",
      "Input/output error",
      "Disk quota exceeded",
      "Cannot allocate memory",
      "I/O error",
      "Quota exceeded",
      "Out of memory",
      "Try again",
      "Resource temporarily unavailable",
      "Device or resource busy",
      "Too many open files",
      "Too many open files in system",
      "File table overflow",
      "Read-only file system",
      "Stale file handle",
      "Stale NFS file handle",
    ]) {
      process.env["PI_TEST_MV_DIAGNOSTIC"] = diagnostic;
      await assert.rejects(verify, (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /Atomic replacement.*unavailable.*No changes were written/s);
        assert(error.message.includes(diagnostic));
        return true;
      });
      assert.equal(listener.mock.callCount(), 0);
      assert.deepEqual(await readdir(probeDirectory), []);
    }
    delete process.env["PI_TEST_MV_DIAGNOSTIC"];
    process.env["PI_TEST_MV_SCENARIO"] = "killed";
    await assert.rejects(verify, (error: unknown) => {
      assert(error instanceof Error);
      const cause = error.cause;
      assert(cause instanceof Error && "signal" in cause);
      assert.equal(cause.signal, "SIGKILL");
      return true;
    });
    assert.equal(listener.mock.callCount(), 0);
    assert.deepEqual(await readdir(probeDirectory), []);

    process.env["PI_TEST_MV_SCENARIO"] = "working";
    const originalRm = rm;
    const busy = Object.assign(new Error("probe directory is busy"), { code: "EBUSY" });
    let busyDirectory = "";
    const cleanup = t.mock.method(
      nodeFs.promises,
      "rm",
      async (...[path, options]: Parameters<typeof rm>) => {
        if (typeof path === "string" && dirname(path) === probeDirectory) {
          busyDirectory = path;
          throw busy;
        }
        await originalRm(path, options);
      },
    );
    syncBuiltinESMExports();
    try {
      await assert.rejects(verify, {
        message: /Atomic replacement.*unavailable.*probe directory is busy/u,
        cause: busy,
      });
    } finally {
      cleanup.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(listener.mock.callCount(), 0);
    assert.deepEqual((await readdir(busyDirectory)).sort(), ["left", "right", "target"]);
    await originalRm(busyDirectory, { recursive: true, force: true });

    delete process.env["PI_TEST_MV_SCENARIO"];
    await assert.rejects(
      verify,
      /Atomic replacement.*unavailable.*ENOENT.*left.*No changes were written/s,
    );
    assert.equal(listener.mock.callCount(), 1);
    assert.deepEqual(await readdir(probeDirectory), []);
  },
);

nodeTest("pre-aborted command execution never starts a child", async (t) => {
  const cwd = await fixture(t);
  const marker = join(cwd, "marker");
  const cause = new Error("already stopped");
  await assert.rejects(
    execText(
      process.execPath,
      ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
      AbortSignal.abort(cause),
    ),
    {
      name: "AbortError",
      code: "ABORT_ERR",
      cause,
    },
  );
  await assert.rejects(lstat(marker), /ENOENT/);
  await assert.rejects(execText("", [], AbortSignal.abort(cause)), {
    name: "AbortError",
    code: "ABORT_ERR",
    cause,
  });
});

nodeTest(
  "Android native metadata rejects cancellation and xattr errors before pathname I/O",
  async () => {
    for (const cancel of [true, false]) {
      const controller = new AbortController();
      const addon: LinuxAddon = {
        sourceDigest: "",
        listXattrs: () => Promise.resolve(Buffer.alloc(0)),
        getXattr: (_path, name) => {
          if (name === "security.selinux") {
            if (cancel) {
              controller.abort();
            }
            return Promise.resolve(constants.errno.EIO);
          }
          return Promise.resolve(constants.errno.EOPNOTSUPP);
        },
        exchange: () => Promise.resolve(0),
        noReplace: () => Promise.resolve(0),
      };
      await assert.rejects(
        androidMetadata(addon, "/not-a-real-metadata-file", controller.signal),
        cancel ? /Operation aborted before file content was committed/ : { code: "EIO" },
      );
    }
  },
);

nodeTest(
  "Termux utility metadata preserves sticky flags and parses empty xattr names intact",
  { skip: process.platform === "win32" },
  async (t) => {
    const cwd = await fixture(t);
    const getfacl = join(cwd, "getfacl");
    const getfattr = join(cwd, "getfattr");
    const path = join(cwd, "code.py");
    await writeFile(
      getfacl,
      `#!/bin/sh
case "$*" in *--omit-header*) ;; *) printf '%s\\n' '# file: path' '# owner: someone' '# group: group' '# flags: --t' ;; esac
printf '%s\\n' user::rw- group::r-- other::r--
`,
      { mode: 0o755 },
    );
    await writeFile(getfattr, "#!/bin/sh\nprintf '%s\\n' security.selinux\n", { mode: 0o755 });
    const support = {
      supported: true,
      strategy: "exchange",
      copy: "cp",
      cp: "/unused",
      mv: "/unused",
      metadata: { getfacl, getfattr },
    } as const;
    assert.equal(
      await readPreservableAndroidMetadata(path, support),
      "security.selinux\n# flags: --t\ngroup::r--\nother::r--\nuser::rw-",
    );
    await writeFile(getfattr, "#!/bin/sh\nprintf '%s\\n' user.foreign\n");
    await assert.rejects(
      readPreservableAndroidMetadata(path, support),
      /extended attribute user\.foreign$/,
    );
  },
);

nodeTest(
  "Android tool discovery does not probe the current directory through empty PATH entries",
  async (t) => {
    const accessed: string[] = [];
    t.mock.property(process, "platform", "android");
    t.mock.property(process, "env", { ...process.env, PATH: ":", PREFIX: undefined });
    const originalAccess = nodeFs.promises.access;
    t.mock.method(nodeFs.promises, "access", (path: Parameters<typeof originalAccess>[0]) => {
      accessed.push(String(path));
      return originalAccess("/nonexistent-pi-command");
    });
    await withFsMocks(t, async () => {
      const loaded: unknown = await import(
        new URL("../src/fs/platform.ts?empty-path", import.meta.url).href
      );
      assert(isAndroidPlatform(loaded));
      assert.equal((await loaded.replacementSupportInfo()).supported, false);
      assert.deepEqual(
        accessed.sort(),
        [join(dirname(process.execPath), "cp"), join(dirname(process.execPath), "mv")].sort(),
      );
    });
  },
);

nodeTest(
  "Android no-clobber move retains a non-collision command failure even with a destination",
  { skip: process.platform === "win32" },
  async (t) => {
    const cwd = await fixture(t);
    const bin = join(cwd, "bin");
    await mkdir(bin);
    for (const tool of ["cp", "mv", "getfacl", "getfattr"]) {
      await writeFile(
        join(bin, tool),
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'GNU coreutils 9.5'; exit 0; fi
echo "mv: Permission denied" >&2
exit 1
`,
        { mode: 0o755 },
      );
    }
    t.mock.property(process, "platform", "android");
    t.mock.property(process, "env", { ...process.env, PREFIX: cwd });
    const loaded: unknown = await import(
      new URL("../src/fs/platform.ts?move-command-error", import.meta.url).href
    );
    assert(isAndroidPlatform(loaded));
    const source = join(cwd, "code.py");
    const target = join(cwd, "occupied");
    await writeFile(target, "neighbor");
    const outcome = await loaded.movePreparedFileNoReplace(
      source,
      target,
      await lstat(source, { bigint: true }),
    );
    assert(outcome.kind === "not-published");
    assert.match(outcome.cause?.message ?? "", /Permission denied/);
    assert.equal(await readFile(source, "utf8"), "print('hello')\n");
    assert.equal(await readFile(target, "utf8"), "neighbor");
  },
);
