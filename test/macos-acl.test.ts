import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { promisify } from "node:util";
import { sourceDigest } from "../scripts/build-macos-addon.mjs";
import { macosAddon, transferMacosAcl } from "../src/fs/macos-acl.ts";

const execFile = promisify(execFileCallback);
const skip = process.platform !== "darwin" || process.arch !== "arm64";

async function acl(path: string): Promise<string> {
  const result = await execFile("/bin/ls", ["-lde", path]);
  return result.stdout.split("\n").slice(1).join("\n");
}

nodeTest("shipped macOS addon matches its C source and build script", { skip }, () => {
  assert.equal(macosAddon().sourceDigest, sourceDigest(), "Rebuild with npm run build:macos");
});

nodeTest(
  "exact ACL transfer uses the pinned destination even after rename",
  { skip },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-edit-acl-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, "source");
    const target = join(directory, "target");
    const pinned = join(directory, "pinned");
    await writeFile(source, "");
    await chmod(source, 0o200);
    await execFile("/bin/chmod", ["+a", "user:_www allow read", source]);
    const handle = await open(target, "wx");
    t.after(() => handle.close());
    await rename(target, pinned);
    await writeFile(target, "");
    const untouched = await acl(target);
    await transferMacosAcl(source, handle.fd);
    assert.notEqual(await acl(source), untouched);
    assert.equal(await acl(pinned), await acl(source));
    assert.equal(await acl(target), untouched);
    const missing = join(directory, "missing");
    await assert.rejects(transferMacosAcl(missing, handle.fd), { code: "ENOENT" });
    await assert.rejects(transferMacosAcl(missing, directory), { code: "ENOENT" });
    assert.equal(await acl(pinned), await acl(source));
    await execFile("/bin/chmod", ["-N", source]);
    await transferMacosAcl(source, handle.fd);
    assert.equal(await acl(pinned), "");
  },
);

nodeTest("native inheritance forwards ACL entries only to children", { skip }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-edit-inherit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "source");
  const target = join(directory, "staging");
  const alias = join(directory, "alias");
  await mkdir(source);
  await mkdir(target);
  await symlink(target, alias);
  await execFile("/bin/chmod", ["+a", "user:_www allow read,file_inherit", source]);
  await transferMacosAcl(source, target);
  assert.match(await acl(target), /user:_www allow list,file_inherit,only_inherit/u);
  await assert.rejects(transferMacosAcl(source, alias), { code: "ENOTSUP" });
});

nodeTest(
  "native linkat links a dangling symlink itself and returns syscall errno",
  { skip },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-edit-linkat-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, "source");
    const target = join(directory, "target");
    await symlink("absent", source);
    const native = macosAddon();
    assert.equal(await native.linkEntry(source, target), 0);
    assert.equal(await readlink(target), "absent");
    const entry = await lstat(target, { bigint: true });
    assert.equal(entry.ino, (await lstat(source, { bigint: true })).ino);
    assert.equal(entry.nlink, 2n);
    assert.equal(await native.linkEntry(source, target), constants.errno.EEXIST);
    assert.equal(await native.linkEntry(join(directory, "absent"), target), constants.errno.ENOENT);
  },
);
