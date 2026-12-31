import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile, link, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { writeFiles, replaceTextInFiles } from "../src/apply-edits.ts";
import { assertFailure, inTemporaryDirectory } from "./editing-support.ts";

function aliasesExistingPath(path: string, alias: string): boolean {
  return nodeFs.statSync(path).ino === nodeFs.statSync(alias, { throwIfNoEntry: false })?.ino;
}

async function aliasesMissingPath(path: string, alias: string): Promise<boolean> {
  await writeFile(path, "probe\n");
  try {
    return aliasesExistingPath(path, alias);
  } finally {
    await unlink(path);
  }
}

nodeTest("sibling creates reject alias-spelled missing roots before publication", async (t) => {
  await inTemporaryDirectory(async (directory) => {
    const probe = join(directory, "probe");
    await mkdir(probe);
    const caseInsensitive = aliasesExistingPath(probe, join(directory, "PROBE"));
    await rm(probe, { recursive: true });
    if (!caseInsensitive) {
      t.skip("Requires a case-insensitive filesystem");
      return;
    }

    const result = await writeFiles(
      {
        files: [
          { path: "Shared/a.txt", content: "A\n", mode: "create" },
          { path: "shared/b.txt", content: "B\n", mode: "create" },
          { path: "other/c.txt", content: "C\n", mode: "create" },
        ],
      },
      directory,
    );
    assert(result.details.error !== undefined);
    assert.match(result.details.error, /files\[0, 1\] use alias spellings/);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["failed", "failed", "unattempted"],
    );
    await assert.rejects(() => readFile(join(directory, "shared/a.txt"), "utf8"), /ENOENT/);
    await assert.rejects(() => readFile(join(directory, "Shared/b.txt"), "utf8"), /ENOENT/);
    await assert.rejects(() => readFile(join(directory, "other/c.txt"), "utf8"), /ENOENT/);
  });
});

nodeTest("multi-file batch rejects duplicate resolved paths", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "a.ts"), "x\n");
    await assertFailure(
      () =>
        replaceTextInFiles(
          {
            files: [
              { path: "a.ts", edits: [{ oldText: "x", newText: "y" }] },
              { path: "./a.ts", edits: [{ oldText: "y", newText: "z" }] },
            ],
          },
          directory,
        ),
      /same file/,
    );
  });
});

nodeTest("multi-file batch rejects symlink aliases of the same file", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "a.txt"), "x\n");
    await symlink(join(directory, "a.txt"), join(directory, "alias.txt"));
    await assertFailure(
      () =>
        replaceTextInFiles(
          {
            files: [
              { path: "a.txt", edits: [{ oldText: "x", newText: "y" }] },
              { path: "alias.txt", edits: [{ oldText: "x", newText: "z" }] },
            ],
          },
          directory,
        ),
      /same file/,
    );
    assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "x\n");
  });
});

nodeTest(
  "multi-file batch rejects case-alias paths of the same file on case-insensitive volumes",
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const lower = join(directory, "a.txt");
      await writeFile(lower, "x\n");
      const upper = join(directory, "A.TXT");
      if (!aliasesExistingPath(lower, upper)) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }

      await assertFailure(
        () =>
          replaceTextInFiles(
            {
              files: [
                { path: "a.txt", edits: [{ oldText: "x", newText: "y" }] },
                { path: "A.TXT", edits: [{ oldText: "x", newText: "z" }] },
              ],
            },
            directory,
          ),
        /same file/,
      );
      assert.equal(await readFile(lower, "utf8"), "x\n");
    });
  },
);

nodeTest(
  "multi-file batch refuses hard-linked targets during plan before any write",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const first = join(directory, "a.txt");
      const second = join(directory, "b.txt");
      const linked = join(directory, "b-link.txt");
      await writeFile(first, "one\n");
      await writeFile(second, "two\n");
      await link(second, linked);

      await assertFailure(
        () =>
          replaceTextInFiles(
            {
              files: [
                { path: "a.txt", edits: [{ oldText: "one", newText: "ONE" }] },
                { path: "b.txt", edits: [{ oldText: "two", newText: "TWO" }] },
              ],
            },
            directory,
          ),
        /hard-linked file/,
      );

      assert.equal(await readFile(first, "utf8"), "one\n");
      assert.equal(await readFile(second, "utf8"), "two\n");
    });
  },
);

nodeTest(
  "multi-file batch rejects create aliases through symlink parents before any write",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const real = join(directory, "real");
      const alias = join(directory, "alias");
      await mkdir(real);
      await symlink(real, alias);

      await assertFailure(
        () =>
          writeFiles(
            {
              files: [
                { path: join(real, "new.txt"), content: "first\n", mode: "create" },
                { path: join(alias, "new.txt"), content: "second\n", mode: "create" },
              ],
            },
            directory,
          ),
        /same file/,
      );

      await assert.rejects(() => readFile(join(real, "new.txt"), "utf8"), /ENOENT/);
    });
  },
);

nodeTest(
  "multi-file batch rejects Unicode case-fold aliases of the same missing path",
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const plain = join(directory, "s");
      const longS = join(directory, "ſ");
      if (!(await aliasesMissingPath(plain, longS))) {
        t.skip("Requires a filesystem that aliases these Unicode spellings");
        return;
      }

      await assertFailure(
        () =>
          writeFiles(
            {
              files: [
                { path: plain, content: "first\n", mode: "create" },
                { path: longS, content: "second\n", mode: "create" },
              ],
            },
            directory,
          ),
        /same file/,
      );
      await assert.rejects(() => readFile(plain, "utf8"), /ENOENT/);
    });
  },
);

nodeTest(
  "Linux keeps distinct NFC and NFD missing paths",
  { skip: process.platform !== "linux" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const nfc = "é.txt";
      const nfd = "é.txt";
      await writeFiles(
        {
          files: [
            { path: nfc, content: "NFC\n", mode: "create" },
            { path: nfd, content: "NFD\n", mode: "create" },
          ],
        },
        directory,
      );
      assert.equal(await readFile(join(directory, nfc), "utf8"), "NFC\n");
      assert.equal(await readFile(join(directory, nfd), "utf8"), "NFD\n");
    });
  },
);

nodeTest("multi-file batch rejects uppercase/lowercase sharp-S aliases", async (t) => {
  await inTemporaryDirectory(async (directory) => {
    const upper = join(directory, "ẞ.txt");
    const lower = join(directory, "ß.txt");
    if (!(await aliasesMissingPath(upper, lower))) {
      t.skip("Requires a filesystem that aliases these Unicode spellings");
      return;
    }

    await assertFailure(
      () =>
        writeFiles(
          {
            files: [
              { path: upper, content: "upper\n", mode: "create" },
              { path: lower, content: "lower\n", mode: "create" },
            ],
          },
          directory,
        ),
      /same file/,
    );
    await assert.rejects(() => readFile(upper, "utf8"), /ENOENT/);
  });
});

nodeTest(
  "Windows case aliases for a missing file are rejected before acquiring Pi's queue",
  { timeout: 5000 },
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      // Exercise Pi's Windows queue comparison with two missing paths on the local filesystem.
      const platform = t.mock.property(process, "platform", "win32");
      try {
        const result = await writeFiles(
          {
            files: [
              { path: "new.txt", content: "first\n", mode: "create" },
              { path: "NEW.TXT", content: "second\n", mode: "create" },
            ],
          },
          directory,
        );
        assert.match(result.details.error ?? "", /same file/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["unattempted", "unattempted"],
        );
        await assert.rejects(readFile(join(directory, "new.txt"), "utf8"), { code: "ENOENT" });
        await assert.rejects(readFile(join(directory, "NEW.TXT"), "utf8"), { code: "ENOENT" });
      } finally {
        platform.mock.restore();
      }
    });
  },
);

nodeTest("multi-file batch rejects case-alias creates of the same missing path", async (t) => {
  await inTemporaryDirectory(async (directory) => {
    // On case-sensitive volumes this creates two different paths; skip if both can coexist.
    const lower = join(directory, "new.txt");
    const upper = join(directory, "NEW.TXT");
    if (!(await aliasesMissingPath(lower, upper))) {
      t.skip("Requires a case-insensitive filesystem");
      return;
    }

    await assertFailure(
      () =>
        writeFiles(
          {
            files: [
              { path: "new.txt", content: "first\n", mode: "create" },
              { path: "NEW.TXT", content: "second\n", mode: "create" },
            ],
          },
          directory,
        ),
      /same file/,
    );
    await assert.rejects(() => readFile(lower, "utf8"), /ENOENT/);
  });
});

nodeTest("preview and apply reject alias-spelled staged traversal directories", async (t) => {
  await inTemporaryDirectory(async (directory) => {
    if (!(await aliasesMissingPath(join(directory, "probe"), join(directory, "PROBE")))) {
      t.skip("Requires a case-insensitive filesystem");
      return;
    }
    const files = [
      { path: "shared/Extra/deep/../../first", mode: "create", content: "first\n" },
      { path: "shared/extra/other/../../second", mode: "create", content: "second\n" },
    ] as const;
    for (const preview of [true, false]) {
      const result = await writeFiles({ files, preview }, directory);
      assert.match(result.details.error ?? "", /files\[0, 1\] use alias spellings/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["failed", "failed"],
      );
      assert.deepEqual(await readdir(directory), []);
    }
  });
});

nodeTest("preview and apply identify missing-root aliases beside a planning failure", async (t) => {
  await inTemporaryDirectory(async (directory) => {
    if (!(await aliasesMissingPath(join(directory, "probe"), join(directory, "PROBE")))) {
      t.skip("Requires a case-insensitive filesystem");
      return;
    }
    const files = [
      { path: "missing", mode: "replace", content: "not written\n" },
      { path: "Shared/first", mode: "create", content: "first\n" },
      { path: "shared/second", mode: "create", content: "second\n" },
    ] as const;
    for (const preview of [true, false]) {
      const result = await writeFiles({ files, preview }, directory);
      assert.match(result.details.error ?? "", /files\[1, 2\] use alias spellings/);
      assert.match(
        result.summary,
        /Earlier planning failures[\s\S]*files\[0\]: File does not exist/,
      );
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["failed", "failed", "failed"],
      );
      assert.deepEqual(await readdir(directory), []);
    }
  });
});
