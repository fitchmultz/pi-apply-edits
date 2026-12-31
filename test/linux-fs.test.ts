import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import nodeFs from "node:fs";
import { open, readFile, rename, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { sourceDigest } from "../scripts/build-linux-addon.mjs";
import { linuxAddon } from "../src/fs/linux-fs.ts";
import { execFile, filePath, inTemporaryDirectory } from "./editing-support.ts";
import { withRacingEditing } from "./racing.ts";

const targets = ["linux-x64", "android-arm64"];
const addon = linuxAddon();
const skip =
  !targets.includes(`${process.platform}-${process.arch}`) ||
  (addon === undefined && process.env["PI_APPLY_EDITS_REQUIRE_NATIVE"] !== "1");

nodeTest(
  "the Linux sanitizer check fails without a C23 compiler",
  { skip: process.platform !== "linux" },
  () => {
    const result = spawnSync(process.execPath, ["scripts/check.ts", "native"], {
      env: { PATH: "" },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /C23 compiler/);
  },
);

for (const target of targets) {
  nodeTest(`shipped ${target} addon embeds the source and recipe digest`, async () => {
    const binary = await readFile(new URL(`../native/${target}.node`, import.meta.url));
    assert(binary.includes(sourceDigest()), `Rebuild ${target} with npm run build:linux`);
  });
}

nodeTest("native replacement works without fallback metadata tools", { skip }, async () => {
  assert(addon, "Required Linux filesystem addon failed to load");
  const unavailable = new Set(["getcap", "getfacl", "getfattr"]);
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file");
    await writeFile(path, "before\nunchanged\n");
    const access = nodeFs.promises.access;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "access",
          async (...args: Readonly<Parameters<typeof access>>) => {
            if (unavailable.has(basename(filePath(args[0])))) {
              throw Object.assign(new Error("Metadata tool unavailable"), { code: "ENOENT" });
            }
            await access(...args);
          },
        );
      },
      async (module) => {
        const result = await module.replaceTextInFiles(
          { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
          directory,
        );
        assert.equal(result.details.error, undefined, result.summary);
        assert.equal(result.details.files[0]?.status, "applied");
        assert.equal(await readFile(path, "utf8"), "after\nunchanged\n");
      },
      { coldStart: true },
    );
  });
});

nodeTest(
  "Linux addon distinguishes missing, empty and binary xattrs on a pinned file",
  { skip },
  async () => {
    assert(addon, "Required Linux filesystem addon failed to load");
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "test");
      const original = join(directory, "original");
      const name = "user.pi-apply-edits-test";
      await using handle = await open(path, "wx");
      assert.equal(await addon.getXattr(path, name), constants.errno.ENODATA);
      await execFile("setfattr", ["-n", name, "-v", "", path]);
      assert.deepEqual(await addon.getXattr(path, name), Buffer.alloc(0));
      const value = Buffer.alloc(1024, 0xfe);
      await execFile("setfattr", ["-n", name, "-v", `0x${value.toString("hex")}`, path]);
      await rename(path, original);
      assert.equal(await addon.getXattr(path, name), constants.errno.ENOENT);
      await writeFile(path, "different file");
      const names = await addon.listXattrs(handle.fd);
      assert(Buffer.isBuffer(names) && names.toString().split("\0").includes(name));
      assert.deepEqual(await addon.getXattr(handle.fd, name), value);
      assert.equal(await addon.getXattr(path, name), constants.errno.ENODATA);
      assert.throws(() => addon.getXattr(-1, name), TypeError);
      assert.throws(() => addon.listXattrs(`${path}\0suffix`), TypeError);
    });
  },
);
