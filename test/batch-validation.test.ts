import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  writeFile,
  readlink,
  symlink,
  truncate,
} from "node:fs/promises";
import { join, relative } from "node:path";
import { test as nodeTest } from "node:test";
import { writeFiles, applyPatchToFiles } from "../src/apply-edits.ts";
import { withRacingEditing } from "./racing.ts";
import { filePath, assertFailure, inTemporaryDirectory } from "./editing-support.ts";
import { pathToFileURL } from "node:url";
import { planFile } from "../src/editing/planning.ts";
import { parsePatch } from "../src/patch/parser.ts";

nodeTest("missing rewrite failures identify the file before any write", async () => {
  await inTemporaryDirectory(async (directory) => {
    await assertFailure(
      writeFiles(
        {
          files: [
            { path: "a.txt", content: "A\n", mode: "replace" },
            { path: "b.txt", content: "B\n", mode: "replace" },
          ],
        },
        directory,
      ),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /files\[0\].*mode: "create"/s);
        return true;
      },
    );
    await assert.rejects(readFile(join(directory, "a.txt")), /ENOENT/);
    await assert.rejects(readFile(join(directory, "b.txt")), /ENOENT/);
  });
});

nodeTest("create reports a file-valued parent without raw filesystem errors", async () => {
  await inTemporaryDirectory(async (directory) => {
    const parent = join(directory, "parent");
    await writeFile(parent, "not a directory\n");

    await assertFailure(
      writeFiles(
        { files: [{ path: join(parent, "child.txt"), content: "content\n", mode: "create" }] },
        directory,
      ),
      /a parent path is not a directory\. No changes were written/,
    );
    assert.equal(await readFile(parent, "utf8"), "not a directory\n");
  });
});

nodeTest(
  "multi-file batch rejects create under an existing file parent before any write",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const first = join(directory, "first.txt");
      const blocker = join(directory, "blocker");
      await writeFile(first, "old\n");
      await writeFile(blocker, "file\n");

      await assertFailure(
        () =>
          writeFiles(
            {
              files: [
                { path: "first.txt", content: "new\n", mode: "replace" },
                { path: "blocker/child.txt", content: "child\n", mode: "create" },
              ],
            },
            directory,
          ),
        /not a directory/,
      );

      assert.equal(await readFile(first, "utf8"), "old\n");
    });
  },
);

nodeTest(
  "multi-file batch rejects a path nested under another batch target before any write",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const first = join(directory, "first.txt");
      await writeFile(first, "old\n");

      await assertFailure(
        () =>
          writeFiles(
            {
              files: [
                { path: "first.txt", content: "new\n", mode: "replace" },
                { path: "parent", content: "file\n", mode: "create" },
                { path: "parent/child.txt", content: "child\n", mode: "create" },
              ],
            },
            directory,
          ),
        /nested under/,
      );

      assert.equal(await readFile(first, "utf8"), "old\n");
      await assert.rejects(() => readFile(join(directory, "parent"), "utf8"), /ENOENT/);
    });
  },
);

nodeTest("ancestor conflict detection cannot be bypassed by a locale-sort interloper", async () => {
  await inTemporaryDirectory(async (directory) => {
    await assertFailure(
      () =>
        writeFiles(
          {
            files: [
              { path: "a", content: "file\n", mode: "create" },
              { path: "a-", content: "other\n", mode: "create" },
              { path: "a/x", content: "child\n", mode: "create" },
            ],
          },
          directory,
        ),
      /nested under/,
    );
    await Promise.all(
      ["a", "a-", "a/x"].map((path) =>
        assert.rejects(() => readFile(join(directory, path), "utf8"), /ENOENT/),
      ),
    );
  });
});

nodeTest("multi-file batch rejects dangling parent symlinks during plan", async () => {
  await inTemporaryDirectory(async (directory) => {
    await symlink(join(directory, "missing-dir"), join(directory, "dangling"));
    await assertFailure(
      () =>
        writeFiles(
          {
            files: [
              { path: "first.txt", content: "written\n", mode: "create" },
              { path: "dangling/child.txt", content: "child\n", mode: "create" },
            ],
          },
          directory,
        ),
      /dangling symbolic link/,
    );
    await assert.rejects(() => readFile(join(directory, "first.txt"), "utf8"), /ENOENT/);
  });
});

nodeTest(
  "a removed-link conflict retains an earlier missing match and writes nothing",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await mkdir(join(directory, "real"));
      await symlink("real", join(directory, "alias"));
      await writeFile(join(directory, "unmatched"), "actual\n");
      const patch = [
        "*** Begin Patch",
        "*** Update File: unmatched\n@@\n-missing\n+new",
        "*** Delete File: alias",
        "*** Add File: alias/child\n+new",
        "*** End Patch",
      ].join("\n");
      const result = await applyPatchToFiles(patch, directory);
      assert.match(result.details.error ?? "", /files\[2\].*traverses symbolic link/);
      assert.match(result.summary, /Earlier planning failures[\s\S]*files\[0\]: Could not find/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["failed", "unattempted", "failed"],
      );
      assert.equal(await readlink(join(directory, "alias")), "real");
      assert.equal(await readFile(join(directory, "unmatched"), "utf8"), "actual\n");
      assert.deepEqual(await readdir(join(directory, "real")), []);
    });
  },
);

nodeTest(
  "create isolates existing targets without opening unreadable, read-only, or large files",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const parent = await realpath(directory);
      const targets = [
        { path: "read-only", mode: 0o444, size: 4 },
        { path: "unreadable", mode: 0o000, size: 4 },
        { path: "large", mode: 0o644, size: 20 * 1024 * 1024 },
      ];
      for (const { path, mode, size } of targets) {
        const fullPath = join(parent, path);
        await writeFile(fullPath, "old\n");
        await truncate(fullPath, size);
        await chmod(fullPath, mode);
      }
      const names = new Set(targets.map(({ path }) => join(parent, path)));
      const originalOpen = nodeFs.promises.open;
      const opened: string[] = [];
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "open",
            (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const path = filePath(args[0]);
              if (names.has(path)) {
                opened.push(path);
              }
              return originalOpen(...args);
            },
          );
        },
        async (module) => {
          const files = [...targets.map(({ path }) => path), "created"].map((path) => ({
            path,
            mode: "create" as const,
            content: "new\n",
          }));
          const result = await module.writeFiles({ files }, directory);
          for (const [index, { path }] of targets.entries()) {
            assert.match(
              result.details.error ?? "",
              new RegExp(`files\\[${index}\\]: File now exists: ${path}`),
            );
          }
          assert.deepEqual(result.details.modifiedFiles, [join(parent, "created")]);
          assert.deepEqual(
            result.details.files.map((file) => [file.status, file.bytesBefore]),
            [...targets.map(({ size }) => ["failed", size]), ["applied", 0]],
          );
        },
      );
      assert.deepEqual(opened, []);
      assert.equal(await readFile(join(parent, "created"), "utf8"), "new\n");
      for (const { path, mode, size } of targets) {
        const fullPath = join(parent, path);
        const info = await stat(fullPath);
        assert.equal(info.mode & 0o777, mode);
        assert.equal(info.size, size);
        await chmod(fullPath, 0o600);
        assert.equal((await readFile(fullPath)).subarray(0, 4).toString("utf8"), "old\n");
      }
    });
  },
);

nodeTest(
  "metadata-only create checks still reject directories, dangling links, and link loops",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await mkdir(join(directory, "folder"));
      await symlink("absent", join(directory, "dangling"));
      await symlink("loop", join(directory, "loop"));
      for (const [path, diagnostic] of [
        ["folder", /Target is not a regular file/],
        ["dangling", /dangling symbolic link/],
        ["loop", /a symbolic-link loop was detected/],
      ] as const) {
        const result = await writeFiles(
          { files: [{ path, mode: "create", content: "new\n" }] },
          directory,
        );
        assert.match(result.details.error ?? "", diagnostic);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["failed"],
        );
      }
      assert.deepEqual(await readdir(join(directory, "folder")), []);
      assert.equal(await readlink(join(directory, "dangling")), "absent");
      assert.equal(await readlink(join(directory, "loop")), "loop");
    });
  },
);

nodeTest("path resolution blames the blocked move destination rather than its source", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "source"), "old\n");
    await writeFile(join(directory, "blocked"), "not a directory\n");
    for (const [source, destination] of [
      ["source", "blocked/child"],
      ["blocked/child", "free"],
    ] as const) {
      const result = await applyPatchToFiles(
        `*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${destination}\n*** End Patch`,
        directory,
      );
      assert.match(
        result.details.error ?? "",
        /files\[0\]: A parent path is not a directory: blocked\/child\./,
      );
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["failed"],
      );
    }
    assert.equal(await readFile(join(directory, "source"), "utf8"), "old\n");
    assert.equal(await readFile(join(directory, "blocked"), "utf8"), "not a directory\n");
    assert.deepEqual((await readdir(directory)).sort(), ["blocked", "source"]);
  });
});

nodeTest("decoded file URL paths reject NUL before reaching the filesystem", async () => {
  await inTemporaryDirectory(async (directory) => {
    const bad = `${pathToFileURL(join(directory, "bad")).href}%00name`;
    await writeFile(join(directory, "source"), "old\n");
    const create = await writeFiles(
      { files: [{ path: bad, mode: "create", content: "new\n" }] },
      directory,
    );
    const move = await applyPatchToFiles(
      `*** Begin Patch\n*** Update File: source\n*** Move to: ${bad}\n*** End Patch`,
      directory,
    );
    for (const result of [create, move]) {
      assert.equal(
        result.details.error,
        "files[0]: path cannot contain NUL bytes. No changes were written.",
      );
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => [
          file.status,
          file.path.includes("\0"),
          file.moveTo?.includes("\0") ?? false,
        ]),
        [["failed", false, false]],
      );
    }
    assert.equal(await readFile(join(directory, "source"), "utf8"), "old\n");
    assert.deepEqual(await readdir(directory), ["source"]);
  });
});

nodeTest(
  "deep symlink destinations are budgeted before canonical existence checks",
  {
    skip: !["darwin", "linux", "android"].includes(process.platform),
  },
  async () => {
    const limit = process.platform === "darwin" ? 1024 : 4096;
    await inTemporaryDirectory(async (directory) => {
      const cwd = await realpath(directory);
      let deep = cwd;
      while (deep.length < limit - 124) {
        deep = join(deep, "d".repeat(Math.min(160, limit - 125 - deep.length)));
        await mkdir(deep);
      }
      await symlink(relative(cwd, deep), join(cwd, "alias"));
      const path = `alias/${"f".repeat(150)}`;
      const patchText = `*** Begin Patch\n*** Update File: missing\n*** Move to: ${path}\n*** End Patch`;
      const patch = parsePatch(patchText).operations[0];
      assert(patch?.kind === "update");
      await assert.rejects(
        planFile(
          { kind: "patch", path: "missing", patch },
          join(cwd, "missing"),
          { cwd, preview: true },
          () => {},
        ),
        /planned staging and cleanup require.*PATH_MAX/,
      );
      await assert.rejects(
        planFile(
          { kind: "write", mode: "create", path, content: "new" },
          join(cwd, path),
          { cwd, preview: true },
          () => {},
        ),
        /planned staging and cleanup require.*PATH_MAX/,
      );
      assert.deepEqual(await readdir(deep), []);
    });
  },
);
