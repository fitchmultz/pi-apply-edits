import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { chmod, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { applyPatchToFiles } from "../src/apply-edits.ts";
import { caseInsensitiveDirectory } from "./editing-support.ts";
import { editorDirectory, patch } from "./editor-support.ts";
import { withRacingEditing } from "./racing.ts";

async function caseInsensitiveFixture(t: TestContext): Promise<string | undefined> {
  const cwd = await editorDirectory(t);
  if (await caseInsensitiveDirectory(cwd)) {
    return cwd;
  }
  t.skip("requires a case-insensitive temporary directory");
  return undefined;
}

nodeTest(
  "case-only moves respell the entry in place, with or without content changes",
  async (t) => {
    const cwd = await caseInsensitiveFixture(t);
    if (cwd === undefined) {
      return;
    }
    await writeFile(join(cwd, "readme.md"), "# hi\n");
    await chmod(join(cwd, "readme.md"), 0o640);
    const before = await lstat(join(cwd, "readme.md"));
    const rename = patch("*** Update File: readme.md\n*** Move to: README.md");
    const preview = await applyPatchToFiles(rename, cwd, true);
    assert.equal(preview.details.error, undefined, preview.summary);
    assert.deepEqual(await readdir(cwd), ["readme.md"]);

    const moved = await applyPatchToFiles(rename, cwd);
    assert.equal(moved.summary, "Moved 1 file: readme.md \u2192 README.md.");
    assert.deepEqual(await readdir(cwd), ["README.md"]);
    const after = await lstat(join(cwd, "README.md"));
    assert.equal(after.ino, before.ino);
    assert.equal(after.mode & 0o777, 0o640);

    const edited = await applyPatchToFiles(
      patch("*** Update File: README.md\n*** Move to: Readme.md\n@@\n-# hi\n+# hello"),
      cwd,
    );
    assert.equal(edited.details.error, undefined, edited.summary);
    assert.deepEqual(await readdir(cwd), ["Readme.md"]);
    assert.equal(await readFile(join(cwd, "Readme.md"), "utf8"), "# hello\n");
  },
);

nodeTest(
  "Unicode case respelling supports pure moves and verifies replacement bytes",
  async (t) => {
    const cwd = await caseInsensitiveFixture(t);
    if (cwd === undefined) {
      return;
    }
    await writeFile(join(cwd, "café.md"), "old\n");
    const edited = await applyPatchToFiles(
      patch("*** Update File: café.md\n*** Move to: CAFÉ.md\n@@\n-old\n+requested"),
      cwd,
    );
    assert.equal(edited.details.error, undefined, edited.summary);
    assert.deepEqual(edited.details.modifiedFiles, [join(cwd, "café.md"), join(cwd, "CAFÉ.md")]);
    assert.equal(await readFile(join(cwd, "CAFÉ.md"), "utf8"), "requested\n");
    const before = await lstat(join(cwd, "CAFÉ.md"));
    const moved = await applyPatchToFiles(
      patch("*** Update File: CAFÉ.md\n*** Move to: Café.md"),
      cwd,
    );
    assert.equal(moved.details.error, undefined, moved.summary);
    assert.equal((await lstat(join(cwd, "Café.md"))).ino, before.ino);
    assert.deepEqual((await readdir(cwd)).map((name) => name.normalize("NFC")).sort(), ["Café.md"]);
    assert.equal(await readFile(join(cwd, "Café.md"), "utf8"), "requested\n");
  },
);

nodeTest(
  "content respelling reports interference after rename as uncertain, not success",
  async (t) => {
    const cwd = await caseInsensitiveFixture(t);
    if (cwd === undefined) {
      return;
    }
    const source = join(cwd, "readme.md");
    const target = join(cwd, "README.md");
    await writeFile(source, "old\n");
    const originalRename = nodeFs.promises.rename;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            await originalRename(...args);
            if (String(args[0]) === source && String(args[1]) === target) {
              await writeFile(target, "external\n");
            }
          },
        );
      },
      async (module) => {
        const result = await module.applyPatchToFiles(
          patch("*** Update File: readme.md\n*** Move to: README.md\n@@\n-old\n+requested"),
          cwd,
        );
        assert.match(result.details.error ?? "", /Move destination could not be verified/);
        assert.deepEqual(result.details.modifiedFiles, [source]);
        assert.equal(result.details.files[0]?.status, "uncertain");
        assert.ok(result.summary.includes(`Uncertain paths: ${target}`), result.summary);
      },
    );
    assert.deepEqual(await readdir(cwd), ["README.md"]);
    assert.equal(await readFile(target, "utf8"), "external\n");
  },
);

nodeTest(
  "pure respelling reports same-inode interference after rename as uncertain, not success",
  async (t) => {
    const cwd = await caseInsensitiveFixture(t);
    if (cwd === undefined) {
      return;
    }
    const source = join(cwd, "readme.md");
    const target = join(cwd, "README.md");
    await writeFile(source, "old\n", { mode: 0o644 });
    const originalRename = nodeFs.promises.rename;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            await originalRename(...args);
            if (String(args[0]) === source && String(args[1]) === target) {
              await chmod(target, 0o600);
            }
          },
        );
      },
      async (module) => {
        const result = await module.applyPatchToFiles(
          patch("*** Update File: readme.md\n*** Move to: README.md"),
          cwd,
        );
        assert.match(result.details.error ?? "", /Move destination could not be verified/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.equal(result.details.files[0]?.status, "uncertain");
        assert.ok(result.summary.includes(`Uncertain paths: ${source}, ${target}`), result.summary);
      },
    );
  },
);

nodeTest(
  "content respelling preserves replacement warnings when the subsequent rename fails",
  async (t) => {
    const cwd = await caseInsensitiveFixture(t);
    if (cwd === undefined) {
      return;
    }
    const source = join(cwd, "readme.md");
    const target = join(cwd, "README.md");
    await writeFile(source, "old\n");
    const originalRename = nodeFs.promises.rename;
    const originalUnlink = nodeFs.promises.unlink;
    let recoveryWarningForced = false;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "unlink",
          async (...args: Readonly<Parameters<typeof originalUnlink>>) => {
            if (!recoveryWarningForced && basename(String(args[0])) === "entry") {
              recoveryWarningForced = true;
              throw Object.assign(new Error("forced recovery cleanup error"), { code: "EIO" });
            }
            return originalUnlink(...args);
          },
        );
        mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            if (String(args[0]) === source && String(args[1]) === target) {
              throw Object.assign(new Error("forced respelling rename error"), { code: "EIO" });
            }
            return originalRename(...args);
          },
        );
      },
      async (module) => {
        const result = await module.applyPatchToFiles(
          patch("*** Update File: readme.md\n*** Move to: README.md\n@@\n-old\n+requested"),
          cwd,
        );
        assert.match(result.details.error ?? "", /forced respelling rename error/);
        assert.deepEqual(result.details.modifiedFiles, [source]);
        assert.match(
          result.details.files[0]?.warnings.join("\n") ?? "",
          /forced recovery cleanup error/,
        );
      },
    );
    assert.equal(await readFile(source, "utf8"), "requested\n");
  },
);

nodeTest(
  "a case-only move in an unreadable directory is refused before writing",
  { skip: process.getuid?.() === 0 && "root reads every directory" },
  async (t) => {
    const cwd = await caseInsensitiveFixture(t);
    if (cwd === undefined) {
      return;
    }
    const drop = join(cwd, "drop");
    await mkdir(drop);
    await writeFile(join(drop, "readme.md"), "# hi\n");
    await chmod(drop, 0o300);
    let result;
    try {
      result = await applyPatchToFiles(
        patch("*** Update File: drop/readme.md\n*** Move to: drop/README.md"),
        cwd,
      );
    } finally {
      await chmod(drop, 0o700);
    }
    assert.match(
      result.details.error ?? "",
      /requires a readable directory to verify the new name: .*\. No changes were written\.$/,
    );
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(await readdir(drop), ["readme.md"]);
  },
);

nodeTest(
  "a filesystem that keeps the old spelling fails the case-only move determinately",
  async (t) => {
    const cwd = await caseInsensitiveFixture(t);
    if (cwd === undefined) {
      return;
    }
    await writeFile(join(cwd, "readme.md"), "# hi\n");
    const originalRename = nodeFs.promises.rename;
    await withRacingEditing(
      (mock) => {
        // Linux vfat treats a respelling as a rename onto the same file and keeps the old name.
        mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Readonly<Parameters<typeof originalRename>>) => {
            const from = String(args[0]);
            const to = String(args[1]);
            if (
              from !== to &&
              dirname(from) === dirname(to) &&
              basename(from).toLowerCase() === basename(to).toLowerCase()
            ) {
              return;
            }
            await originalRename(...args);
          },
        );
      },
      async (module) => {
        // The patch may address the source by another spelling than the stored one.
        const pure = await module.applyPatchToFiles(
          patch("*** Update File: README.md\n*** Move to: Readme.md"),
          cwd,
        );
        assert.match(
          pure.details.error ?? "",
          /kept the name .*readme\.md; it cannot change only the spelling of a name\. No changes were written\./,
        );
        assert.deepEqual(pure.details.modifiedFiles, []);
        assert.doesNotMatch(pure.summary, /Uncertain paths: (?!none)/);

        const edited = await module.applyPatchToFiles(
          patch("*** Update File: readme.md\n*** Move to: README.md\n@@\n-# hi\n+# hello"),
          cwd,
        );
        assert.match(
          edited.details.error ?? "",
          /The content change was published under the original name\./,
        );
        assert.deepEqual(edited.details.modifiedFiles, [join(cwd, "readme.md")]);
        assert.doesNotMatch(edited.summary, /Uncertain paths: (?!none)/);
      },
    );
    assert.deepEqual(await readdir(cwd), ["readme.md"]);
    assert.equal(await readFile(join(cwd, "readme.md"), "utf8"), "# hello\n");
  },
);
