import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { fingerprint, matchesExtension, resolveTurnShell } from "../scripts/eval/observe.ts";
import { EDITING_TOOL_NAMES, isRecord } from "../src/editing/contracts.ts";
import { execFile as exec } from "./editing-support.ts";

nodeTest(
  "observe helpers handle duration fallback, synthetic tool paths, and vanished entries",
  async () => {
    await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-obs-"));
    const root = temporary.path;
    // resolveTurnShell: legacy host without durationMs falls back to unattributed; host with durationMs distinguishes executed vs unexecuted.
    assert.equal(resolveTurnShell([new Set(["e1"])], new Set(), new Set(), true), "bypass");
    assert.equal(
      resolveTurnShell([new Set(["e1"])], new Set(["e1"]), new Set(), true),
      "unattributed",
    );
    assert.equal(resolveTurnShell([new Set(["e1"])], new Set(), new Set(), false), "unattributed");

    // matchesExtension: synthetic <sdk:...> and empty paths return false without throwing ENOENT.
    const extensionFile = join(root, "ext.ts");
    await writeFile(extensionFile, "export default function () {}\n");
    const makeTools = (sourcePath: string): ToolInfo[] =>
      EDITING_TOOL_NAMES.map((name) => ({
        name,
        description: "",
        parameters: Type.Object({}),
        exposure: "direct",
        sourceInfo: {
          path: sourcePath,
          source: "sdk",
          scope: "temporary",
          origin: "top-level",
        },
      }));
    assert.equal(
      matchesExtension({ getAllTools: () => makeTools("<sdk:apply_patch>") }, extensionFile),
      false,
    );
    assert.equal(matchesExtension({ getAllTools: () => makeTools("") }, extensionFile), false);
    assert.equal(
      matchesExtension({ getAllTools: () => makeTools(extensionFile) }, extensionFile),
      true,
    );

    // fingerprint: branches on lstatSync (handles dangling symlinks) and skips missing paths cleanly.
    await mkdir(join(root, "sub"));
    await writeFile(join(root, "sub/file.txt"), "hello");
    await symlink(join(root, "does-not-exist"), join(root, "dangling"));
    const before = fingerprint(root);
    assert.equal(before.length, 64);
    await writeFile(join(root, "sub/file.txt"), "changed");
    assert.notEqual(fingerprint(root), before);
    assert.equal(fingerprint(join(root, "vanished-dir")).length, 64);
  },
);

nodeTest("fingerprints frame symlinks and distinguish invalid UTF-8 target bytes", async () => {
  await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-link-"));
  const root = temporary.path;
  const symlinkPath = join(root, "a");
  const directory = join(root, "b");
  await mkdir(directory);
  const entry = JSON.stringify([directory, (await lstat(directory)).mode]);
  await rm(directory, { recursive: true });
  await symlink(`target${entry}`, symlinkPath);
  const embeddedEntry = fingerprint(root);
  await rm(symlinkPath);
  await symlink("target", symlinkPath);
  await mkdir(directory);
  assert.notEqual(fingerprint(root), embeddedEntry);

  await rm(symlinkPath);
  symlinkSync(Buffer.from([0xff]), symlinkPath);
  const invalidUtf8 = fingerprint(root);
  await rm(symlinkPath);
  symlinkSync(Buffer.from([0xfe]), symlinkPath);
  assert.notEqual(fingerprint(root), invalidUtf8);
});

nodeTest("fingerprints notice root permissions and nested .git mutations only", async () => {
  await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-root-"));
  const root = temporary.path;
  const original = fingerprint(root);
  await chmod(root, 0o750);
  assert.notEqual(fingerprint(root), original);
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "nested/.git"), { recursive: true });
  const before = fingerprint(root);
  await writeFile(join(root, ".git/config"), "ignored");
  assert.equal(fingerprint(root), before);
  await writeFile(join(root, "nested/.git/config"), "tracked");
  assert.notEqual(fingerprint(root), before);
});

nodeTest("fingerprints survive file and directory access refusals", async (context) => {
  if (process.getuid?.() === 0) {
    context.skip("chmod 000 does not deny access to root");
    return;
  }
  await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-unreadable-"));
  const root = temporary.path;
  const file = join(root, "file");
  const dir = join(root, "directory");
  await writeFile(file, "content");
  await mkdir(dir);
  const before = fingerprint(root);
  try {
    await chmod(file, 0o000);
    await assert.rejects(readFile(file), { code: "EACCES" });
    const unreadableFile = fingerprint(root);
    assert.notEqual(unreadableFile, before);
    await chmod(dir, 0o000);
    await assert.rejects(readdir(dir), { code: "EACCES" });
    const unreadableDirectory = fingerprint(root);
    assert.notEqual(unreadableDirectory, unreadableFile);
    assert.equal(fingerprint(root), unreadableDirectory);
  } finally {
    await chmod(dir, 0o700);
  }
});

nodeTest(
  "fingerprints include every visible name in a non-searchable directory",
  async (context) => {
    if (process.getuid?.() === 0) {
      context.skip("directory search permissions do not deny root access");
      return;
    }
    await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-visible-names-"));
    const root = temporary.path;
    const sub = join(root, "sub");
    const first = join(sub, "a.txt");
    const second = join(sub, "b.txt");
    await mkdir(sub);
    await writeFile(first, "same");
    try {
      await chmod(sub, 0o600);
      assert.deepEqual(await readdir(sub), ["a.txt"]);
      await assert.rejects(lstat(first), { code: "EACCES" });
      const before = fingerprint(root);

      await chmod(sub, 0o700);
      await writeFile(second, "same");
      await chmod(sub, 0o600);
      assert.deepEqual((await readdir(sub)).toSorted(), ["a.txt", "b.txt"]);
      await assert.rejects(lstat(second), { code: "EACCES" });
      assert.notEqual(fingerprint(root), before);

      await chmod(sub, 0o700);
      await rm(second);
      await chmod(sub, 0o600);
      assert.equal(fingerprint(root), before);
    } finally {
      await chmod(sub, 0o700);
    }
  },
);

nodeTest("turn observations replace their JSON file instead of truncating it", async () => {
  await using temporary = await mkdtempDisposable(join(tmpdir(), "pi-eval-observe-atomic-"));
  const out = temporary.path;
  const observation = join(out, "observation.json");
  const original = join(out, "prior-inode");
  await writeFile(observation, '{"previous":true}');
  await link(observation, original);
  await exec(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
import observe from "./scripts/eval/observe.ts";
const handlers = new Map();
observe({
  on: (event, callback) => handlers.set(event, callback),
  getActiveTools: () => [],
  getAllTools: () => [],
  getThinkingLevel: () => "off",
});
handlers.get("turn_start")();
handlers.get("turn_end")({}, {});
`,
    ],
    { env: { ...process.env, PAE_EVAL_OBSERVATION: out, PAE_EVAL_EXTENSION: out } },
  );
  assert.deepEqual(JSON.parse(await readFile(original, "utf8")), { previous: true });
  const current: unknown = JSON.parse(await readFile(observation, "utf8"));
  assert.ok(isRecord(current));
  assert.equal(current["thinking"], "off");
  assert.deepEqual((await readdir(out)).toSorted(), ["observation.json", "prior-inode"]);
});
