import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative as relativePath } from "node:path";
import { test as nodeTest } from "node:test";
import { replaceTextInFiles, resolveInputPath, writeFiles } from "../src/apply-edits.ts";
import {
  assertFailure,
  filePath,
  inCanonicalTemporaryDirectory,
  singleDetails,
} from "./editing-support.ts";
import { withFsMocks } from "./file-system-support.ts";
import { useQueueAdapter } from "./queue-support.ts";

const POSIX_BUDGET_PLATFORM =
  process.platform === "darwin" || process.platform === "linux" || process.platform === "android";

// Budget tests need long paths, not hundreds of nested directory publications.
function paddedPath(base: string, bytes: number): string {
  let path = base;
  let remaining = bytes - Buffer.byteLength(base);
  while (remaining > 256) {
    path = join(path, "x".repeat(199));
    remaining -= 200;
  }
  path = join(path, "x".repeat(remaining - 1));
  assert.equal(Buffer.byteLength(path), bytes);
  return path;
}

nodeTest(
  "literal Unicode spaces, leading @ segments, and non-local file URLs are never rewritten",
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      const unicodePath = join(directory, "a\u00a0b.txt");
      const asciiPath = join(directory, "a b.txt");
      const atDirectory = join(directory, "@src");
      const atPath = join(atDirectory, "file.txt");
      const literalUrlDir = join(directory, "file:", "host");
      const literalUrlFile = join(literalUrlDir, "x.txt");
      await Promise.all([mkdir(atDirectory), mkdir(literalUrlDir, { recursive: true })]);
      await Promise.all([
        writeFile(unicodePath, "unicode\n"),
        writeFile(asciiPath, "ascii\n"),
        writeFile(atPath, "before\n"),
        writeFile(literalUrlFile, "literal\n"),
      ]);

      assert.equal(resolveInputPath("a\u00a0b.txt", directory), unicodePath);
      assert.equal(resolveInputPath("@src/file.txt", directory), atPath);
      assert.equal(
        resolveInputPath("file://host/x.txt", directory),
        `${directory}/file://host/x.txt`,
      );
      assert.equal(
        await readFile(resolveInputPath("file://host/x.txt", directory), "utf8"),
        "literal\n",
      );
      assert.equal(
        resolveInputPath("file://missing/y.txt", directory),
        `${directory}/file://missing/y.txt`,
      );

      await replaceTextInFiles(
        { files: [{ path: "a\u00a0b.txt", edits: [{ oldText: "unicode", newText: "changed" }] }] },
        directory,
      );
      await replaceTextInFiles(
        { files: [{ path: "@src/file.txt", edits: [{ oldText: "before", newText: "after" }] }] },
        directory,
      );
      assert.equal(await readFile(unicodePath, "utf8"), "changed\n");
      assert.equal(await readFile(asciiPath, "utf8"), "ascii\n");
      assert.equal(await readFile(atPath, "utf8"), "after\n");

      const literalTilde = join(directory, "~");
      await mkdir(literalTilde);
      assert.equal(resolveInputPath("~", directory), homedir());
      assert.equal(resolveInputPath("~/file.txt", directory), join(homedir(), "file.txt"));
      assert.equal(resolveInputPath("./~", directory), `${directory}/./~`);
      assert.equal(
        await realpath(resolveInputPath("./~", directory)),
        await realpath(literalTilde),
      );
    });
  },
);

nodeTest(
  "leading ~/ expands to home while literal cwd ~ paths stay prefixed with ./",
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const workspace = join(directory, "workspace");
      await Promise.all([mkdir(home), mkdir(workspace)]);
      const previousHome = process.env["HOME"];
      process.env["HOME"] = home;
      try {
        const homeCreated = await writeFiles(
          { files: [{ path: "~/settings.json", content: "{}\n", mode: "create" }] },
          workspace,
        );
        assert.equal(
          homeCreated.summary,
          `Created 1 file (+1/-0): ${join(home, "settings.json")}.`,
        );
        assert.equal(await readFile(join(home, "settings.json"), "utf8"), "{}\n");
        await assert.rejects(lstat(join(workspace, "~")), /ENOENT/);

        const created = await writeFiles(
          {
            files: [
              { path: join(workspace, "~", "settings.json"), content: "{}\n", mode: "create" },
            ],
          },
          workspace,
        );
        assert.equal(created.summary, "Created 1 file (+1/-0): ./~/settings.json.");
        assert.equal(await readFile(join(workspace, "~", "settings.json"), "utf8"), "{}\n");

        const missing = await replaceTextInFiles(
          { files: [{ path: "~/.zshrc", edits: [{ oldText: "a", newText: "b" }] }] },
          workspace,
        );
        assert.equal(
          missing.details.error,
          `files[0]: Cannot edit missing file ${join(home, ".zshrc")}. Use write_files with mode: "create" to create it.`,
        );
      } finally {
        if (previousHome === undefined) {
          delete process.env["HOME"];
        } else {
          process.env["HOME"] = previousHome;
        }
      }
    });
  },
);

nodeTest(
  "near-limit replacement is rejected during planning before staging",
  { skip: process.platform !== "darwin" },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (canonicalDirectory) => {
      const relative = join(
        relativePath(canonicalDirectory, paddedPath(canonicalDirectory, 898)),
        "f",
      );
      assert.equal(Buffer.byteLength(join(canonicalDirectory, relative)), 900);

      const result = await writeFiles(
        { files: [{ path: relative, content: "ok\n", mode: "create" }] },
        canonicalDirectory,
      );
      const warnings = singleDetails(result.details).warnings;
      assert.doesNotMatch(warnings.join("\n"), /cleanup was incomplete/);
      assert.equal((await stat(join(canonicalDirectory, relative))).nlink, 1);

      await assertFailure(
        writeFiles(
          { files: [{ path: relative, content: "next\n", mode: "replace" }] },
          canonicalDirectory,
        ),
        /planned staging and cleanup.*supported 991 bytes.*PATH_MAX 1024.*No changes were written/s,
      );
      assert.equal(await readFile(join(canonicalDirectory, relative), "utf8"), "ok\n");
      assert.deepEqual(
        (await readdir(canonicalDirectory)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "batch rejects a near-limit create before an earlier planned write",
  { skip: process.platform !== "darwin" },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (canonicalDirectory) => {
      const ancestor = paddedPath(canonicalDirectory, 953);
      await mkdir(ancestor, { recursive: true });

      const ordinary = join(canonicalDirectory, "ordinary");
      const deepTarget = join(ancestor, "a", "f");
      await writeFile(ordinary, "old\n");
      await assertFailure(
        writeFiles(
          {
            files: [
              { path: ordinary, content: "new\n", mode: "replace" },
              { path: deepTarget, content: "deep\n", mode: "create" },
            ],
          },
          canonicalDirectory,
        ),
        /planned staging and cleanup.*No changes were written/s,
      );
      assert.equal(await readFile(ordinary, "utf8"), "old\n");
      await assert.rejects(lstat(deepTarget), /ENOENT/);
      assert.deepEqual(
        (await readdir(ancestor)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "nested create whose rollback cleanup would exceed the budget is rejected during planning",
  { skip: !POSIX_BUDGET_PLATFORM },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (base) => {
      const limit = process.platform === "darwin" ? 1024 : 4096;
      // Long missing root keeps the staged copy of the tree well under the budget while the
      // target itself stays legal; only the rollback quarantine beside the target overflows.
      const root = "r".repeat(255);
      const desiredParent = limit - 33 - 10;
      let remaining = desiredParent - Buffer.byteLength(join(base, root));
      const segments: string[] = [root];
      while (remaining > 0) {
        const length = Math.min(200, remaining - 1 > 0 ? remaining - 1 : 1);
        segments.push("d".repeat(length));
        remaining -= length + 1;
      }
      const target = join(base, ...segments, "f");
      assert(Buffer.byteLength(target) <= limit - 33);
      assert(Buffer.byteLength(dirname(target)) + 67 > limit - 33);

      await assertFailure(
        writeFiles({ files: [{ path: target, content: "x\n", mode: "create" }] }, base),
        /planned staging and cleanup.*No changes were written/s,
      );
      await assert.rejects(lstat(join(base, root)), /ENOENT/);
      assert.deepEqual(
        (await readdir(base)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "near-limit direct create is rejected during planning on supported POSIX platforms",
  { skip: !POSIX_BUDGET_PLATFORM },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      const limit = process.platform === "darwin" ? 1024 : 4096;
      const ancestor = paddedPath(directory, limit - 75);
      await mkdir(ancestor, { recursive: true });
      const target = join(ancestor, "f");

      await assertFailure(
        writeFiles({ files: [{ path: target, content: "secret\n", mode: "create" }] }, directory),
        new RegExp(
          `planned staging and cleanup.*safety margin below PATH_MAX ${limit}.*No changes were written`,
          "s",
        ),
      );
      await assert.rejects(lstat(target), /ENOENT/);
      assert.deepEqual(
        (await readdir(ancestor)).filter((name) => name.startsWith(".pi-apply-edits-")),
        [],
      );
    });
  },
);

nodeTest(
  "replacement failure discloses an unverifiable recovery link",
  { skip: process.platform === "android" },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      const originalRename = nodeFs.promises.rename;
      const originalLstat = nodeFs.promises.lstat;
      let failed = false;
      await writeFile(join(directory, "file"), "before\n");
      t.mock.method(
        nodeFs.promises,
        "rename",
        async (...args: Readonly<Parameters<typeof originalRename>>) => {
          const [source, target] = args;
          if (
            basename(filePath(source)) === "replacement" &&
            basename(filePath(target)) === "file"
          ) {
            failed = true;
            throw Object.assign(new Error("forced commit failure"), { code: "EACCES" });
          }
          return originalRename(source, target);
        },
      );
      t.mock.method(
        nodeFs.promises,
        "lstat",
        async (...args: Readonly<Parameters<typeof originalLstat>>) => {
          if (failed && basename(filePath(args[0])).endsWith(".tmp")) {
            throw Object.assign(new Error("forced verification failure"), { code: "EACCES" });
          }
          return originalLstat(...args);
        },
      );
      await withFsMocks(t, async () => {
        await assertFailure(
          writeFiles({ files: [{ path: "file", content: "after\n", mode: "replace" }] }, directory),
          /the pre-edit recovery link's cleanup failed and its final state is unknown; it may remain at .* or elsewhere, possibly hard-linked to the target, or only leftover temporary directories may remain/s,
        );
      });
      assert(failed);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "before\n");
    });
  },
);

nodeTest(
  "successful create discloses an unverifiable temporary link",
  { skip: process.platform === "android" },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalMkdir = nodeFs.promises.mkdir;
      let published = false;
      t.mock.method(
        nodeFs.promises,
        "link",
        async (...args: Readonly<Parameters<typeof originalLink>>) => {
          const [source, target] = args;
          await originalLink(source, target);
          if (basename(filePath(source)) === "create" && basename(filePath(target)) === "file") {
            published = true;
          }
        },
      );
      t.mock.method(
        nodeFs.promises,
        "mkdir",
        async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
          if (published && basename(filePath(args[0])).endsWith(".tmpdir")) {
            throw Object.assign(new Error("forced quarantine failure"), { code: "EACCES" });
          }
          return originalMkdir(...args);
        },
      );
      await withFsMocks(t, async () => {
        const result = await writeFiles(
          { files: [{ path: "file", content: "secret\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /temporary link's cleanup failed and its final state is unknown; it may remain at .* or elsewhere, possibly hard-linked to the created file, or only leftover temporary directories may remain/s,
        );
      });
      assert(published);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "secret\n");
      assert.equal((await stat(join(directory, "file"))).nlink, 2);
    });
  },
);

nodeTest(
  "post-unlink quarantine failure reports unknown state, not a retained link",
  { skip: process.platform === "android" },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (directory) => {
      const originalLink = nodeFs.promises.link;
      const originalRmdir = nodeFs.promises.rmdir;
      let published = false;
      let forced = false;
      t.mock.method(
        nodeFs.promises,
        "link",
        async (...args: Readonly<Parameters<typeof originalLink>>) => {
          const [source, target] = args;
          await originalLink(source, target);
          if (basename(filePath(source)) === "create" && basename(filePath(target)) === "file") {
            published = true;
          }
        },
      );
      t.mock.method(
        nodeFs.promises,
        "rmdir",
        async (...args: Readonly<Parameters<typeof originalRmdir>>) => {
          // The entry is already verified, quarantined, and unlinked; only the empty
          // quarantine directory removal fails. The warning must not claim the link remains.
          if (published && !forced && basename(filePath(args[0])).endsWith(".tmpdir")) {
            forced = true;
            throw Object.assign(new Error("forced quarantine directory failure"), {
              code: "EACCES",
            });
          }
          return originalRmdir(...args);
        },
      );
      await withFsMocks(t, async () => {
        const result = await writeFiles(
          { files: [{ path: "file", content: "secret\n", mode: "create" }] },
          directory,
        );
        const warnings = singleDetails(result.details).warnings;
        assert.match(
          warnings.join("\n"),
          /temporary link's cleanup failed and its final state is unknown.*or only leftover temporary directories may remain/s,
        );
      });
      assert(forced);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "secret\n");
      // The temporary link really was removed; only directories linger. nlink must be 1.
      assert.equal((await stat(join(directory, "file"))).nlink, 1);
    });
  },
);
