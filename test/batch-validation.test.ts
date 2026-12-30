import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  link,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";
import {
  applyPatchToFiles,
  writeFiles,
  replaceTextInFiles,
  type WriteFilesRequest,
  type ReplaceTextRequest,
  type TargetedEdit,
} from "../src/apply-edits.ts";
import type {
  MutationInput,
  ReadonlyApplyEditsBatchDetails,
  ReadonlyEditingExecution,
} from "../src/editing/contracts.ts";
import { executeFileBatch } from "../src/editing/batch.ts";
import { unreachedMutations } from "../src/editing/receipts.ts";
import {
  editingGuideline,
  formatEditingReceipt,
  normalizeStructuredArray,
  prepareReplaceTextArguments,
  prepareWriteFilesArguments,
} from "../src/editing/schemas.ts";
import { validateBatch } from "../src/editing/validation.ts";
import { MAX_CHUNKS } from "../src/patch/source.ts";
import { createEditingTools } from "../src/tools.ts";
import { withRacingEditing } from "./racing.ts";
import { filePath, assertFailure, inTemporaryDirectory } from "./editing-support.ts";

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
  "exact rewrite controls BOM and line endings per file while default and create behavior stay intact",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const original = "\uFEFFbefore\r\n";
      await writeFile(join(directory, "default.txt"), original);
      await writeFile(join(directory, "exact.txt"), original);
      const created = "\uFEFFcreated\r\nmixed\nend\r";
      await writeFiles(
        {
          files: [
            { path: "default.txt", content: "after\n", mode: "replace" },
            { path: "exact.txt", content: "after\n", mode: "replace", preserveFormatting: false },
            { path: "created.txt", content: created, mode: "create", preserveFormatting: true },
          ],
        },
        directory,
      );
      assert.deepEqual(
        await readFile(join(directory, "default.txt")),
        Buffer.from("\uFEFFafter\r\n"),
      );
      assert.deepEqual(await readFile(join(directory, "exact.txt")), Buffer.from("after\n"));
      assert.deepEqual(await readFile(join(directory, "created.txt")), Buffer.from(created));
      await writeFiles(
        {
          files: [
            { path: "exact.txt", content: created, mode: "replace", preserveFormatting: false },
          ],
        },
        directory,
      );
      assert.deepEqual(await readFile(join(directory, "exact.txt")), Buffer.from(created));
    });
  },
);

async function assertMalformedWriteRequestsReceiveReceipts(directory: string): Promise<void> {
  // Shape-invalid requests still resolve to a receipt instead of rejecting from writeFiles.
  for (const request of [
    {},
    { files: "x" },
    { files: [null] },
    { files: [{ path: "", content: "x", mode: "invalid" }] },
  ]) {
    const result: unknown = await Reflect.apply(writeFiles, undefined, [request, directory]);
    assert(typeof result === "object" && result !== null && "details" in result);
    const receipt = result.details;
    assert(typeof receipt === "object" && receipt !== null && "error" in receipt);
    assert.equal(typeof receipt.error, "string");
    assert.deepEqual("files" in receipt ? receipt.files : undefined, []);
  }
}

nodeTest(
  "write controls leave preserveFormatting to host validation and coerce preview",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "file"), "before\n");
      const tool = createEditingTools().find((candidate) => candidate.name === "write_files");
      assert(tool?.prepareArguments);
      const prepareArguments = tool.prepareArguments;
      for (const value of ["false", 0]) {
        const prepared = prepareArguments({
          files: [{ path: "file", content: "after\n", mode: "replace", preserveFormatting: value }],
        });
        assert.partialDeepStrictEqual(prepared, { files: [{ preserveFormatting: value }] });
      }
      for (const value of ["false", "0", 0]) {
        const prepared = prepareArguments({
          files: [{ path: "file", content: "after\n", mode: "replace" }],
          preview: value,
        });
        assert.partialDeepStrictEqual(prepared, { preview: false });
      }
      for (const value of ["true", "1", 1]) {
        const prepared = prepareArguments({
          files: [{ path: "file", content: "after\n", mode: "replace" }],
          preview: value,
        });
        assert.partialDeepStrictEqual(prepared, { preview: true });
      }
      assert.throws(
        () =>
          prepareArguments({
            files: [{ path: "file", content: "after\n", mode: "replace" }],
            preview: "maybe",
          }),
        /preview must be a boolean/,
      );
      await Promise.all(
        ["\0", "\ud800"].map((content) =>
          assertFailure(
            writeFiles(
              { files: [{ path: "file", content, mode: "replace", preserveFormatting: false }] },
              directory,
            ),
            /NUL|valid Unicode/,
          ),
        ),
      );
      const invalidMode: unknown = await Reflect.apply(writeFiles, undefined, [
        {
          files: [
            { path: "file", content: "after", mode: "create" },
            { path: "second", content: "after", mode: "invalid" },
          ],
        },
        directory,
      ]);
      assert(typeof invalidMode === "object" && invalidMode !== null && "details" in invalidMode);
      const details = invalidMode.details;
      assert(typeof details === "object" && details !== null && "error" in details);
      assert(typeof details.error === "string");
      assert.match(details.error, /mode must be/);
      // An invalid request still names every resolvable input instead of dropping the evidence.
      const files = "files" in details ? details.files : undefined;
      assert(Array.isArray(files));
      const rows = files.map((file: unknown) => {
        assert(typeof file === "object" && file !== null);
        const path = "path" in file ? file.path : undefined;
        const status = "status" in file ? file.status : undefined;
        const operation = "operation" in file ? file.operation : undefined;
        assert(
          typeof path === "string" && typeof status === "string" && typeof operation === "string",
        );
        return [basename(path), status, operation];
      });
      assert.deepEqual(rows, [
        ["file", "unattempted", "create"],
        ["second", "unattempted", "rewrite"],
      ]);
      await assertMalformedWriteRequestsReceiveReceipts(directory);
      assert.equal(await readFile(join(directory, "file"), "utf8"), "before\n");
      assert.deepEqual(await readdir(directory), ["file"]);
    });
  },
);

nodeTest("callers may assemble and revise request objects between editing calls", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "note.txt");
    await writeFile(path, "alpha\nbeta\n");
    const committed = [await realpath(path)];
    const outcome = (details: ReadonlyApplyEditsBatchDetails) => ({
      modifiedFiles: details.modifiedFiles,
      files: details.files.map((file) => [file.path, file.status]),
    });
    const edit: TargetedEdit = { oldText: "alpha", newText: "draft" };
    const replace: ReplaceTextRequest = { files: [], preview: true };
    const replacementFile = { path, edits: [edit] };
    replace.files.push(replacementFile);
    const preview = await replaceTextInFiles(replace, directory);
    assert.equal(preview.details.error, undefined, preview.summary);
    assert.deepEqual(outcome(preview.details), {
      modifiedFiles: [],
      files: [[path, "unattempted"]],
    });
    assert.match(preview.details.files[0]?.diff ?? "", /^\+draft$/m);
    edit.newText = "final";
    replacementFile.edits.push({ oldText: "beta", newText: "gamma" });
    replace.preview = false;
    const applied = await replaceTextInFiles(replace, directory);
    assert.equal(applied.details.error, undefined, applied.summary);
    assert.deepEqual(outcome(applied.details), {
      modifiedFiles: committed,
      files: [[path, "applied"]],
    });
    assert.equal(await readFile(path, "utf8"), "final\ngamma\n");

    const write: WriteFilesRequest = { files: [] };
    const writeFileRequest: WriteFilesRequest["files"][number] = {
      path,
      content: "exact\r\nbytes\r\n",
      mode: "create",
    };
    write.files.push(writeFileRequest);
    const refused = await writeFiles(write, directory);
    assert.match(refused.details.error ?? "", /Create mode refuses to overwrite/);
    assert.deepEqual(outcome(refused.details), {
      modifiedFiles: [],
      files: [[path, "failed"]],
    });
    assert.equal(await readFile(path, "utf8"), "final\ngamma\n");
    writeFileRequest.mode = "replace";
    writeFileRequest.preserveFormatting = false;
    const written = await writeFiles(write, directory);
    assert.equal(written.details.error, undefined, written.summary);
    assert.deepEqual(outcome(written.details), {
      modifiedFiles: committed,
      files: [[path, "applied"]],
    });
    assert.equal(await readFile(path, "utf8"), "exact\r\nbytes\r\n");
  });
});

nodeTest("malformed batch recovery does not read a throwing edits accessor twice", async () => {
  await inTemporaryDirectory(async (directory) => {
    let reads = 0;
    const inaccessible = {
      path: "broken",
      get edits(): TargetedEdit[] {
        reads++;
        throw new Error("inaccessible edits");
      },
    };
    const result = await replaceTextInFiles(
      { files: [{ path: "other", edits: [{ oldText: "a", newText: "b" }] }, inaccessible] },
      directory,
    );
    assert.match(result.details.error ?? "", /inaccessible edits/);
    assert.equal(reads, 1);
    assert.deepEqual(
      result.details.files.map((file) => [file.status, file.editsRequested]),
      [
        ["unattempted", 1],
        ["unattempted", 0],
      ],
    );
    assert.deepEqual(result.details.modifiedFiles, []);
  });
});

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

function withRawPreview<T extends ReplaceTextRequest | WriteFilesRequest>(
  request: T,
  value: unknown,
): T {
  return Object.defineProperty(request, "preview", { value });
}

nodeTest("structured edits coerce boolean previews without applying invalid requests", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "file");
    const files = [{ path, edits: [{ oldText: "old", newText: "new" }] }];
    for (const [preview, expected] of [
      [true, true],
      ["true", true],
      ["TRUE", true],
      ["1", true],
      [1, true],
      [false, false],
      ["false", false],
      ["0", false],
      [0, false],
      [undefined, false],
      [null, false],
    ] as const) {
      await writeFile(path, "old\n");
      const result = await replaceTextInFiles(withRawPreview({ files }, preview), directory);
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(result.details.preview ?? false, expected);
      assert.equal(await readFile(path, "utf8"), expected ? "old\n" : "new\n");
    }
    await writeFile(path, "old\n");
    for (const preview of ["yes", "", 2, []]) {
      const result = await replaceTextInFiles(withRawPreview({ files }, preview), directory);
      assert.match(result.details.error ?? "", /preview must be a boolean/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["unattempted"],
      );
      assert.equal(await readFile(path, "utf8"), "old\n");
    }
  });
});

nodeTest("throwing batch and file getters return no-write receipts", async () => {
  await inTemporaryDirectory(async (directory) => {
    const valid = { path: "valid", mode: "create", content: "new\n" } as const;
    const unavailable = (field: string): never => {
      throw new Error(`unavailable ${field}`);
    };
    const requests = [
      {
        field: "preview",
        request: {
          files: [valid],
          get preview() {
            return unavailable("preview");
          },
        },
        paths: ["valid"],
        preview: undefined,
      },
      {
        field: "files",
        request: {
          preview: true,
          get files() {
            return unavailable("files");
          },
        },
        paths: [],
        preview: true,
      },
      {
        field: "path",
        request: {
          files: [
            {
              ...valid,
              get path() {
                return unavailable("path");
              },
            },
            valid,
          ],
        },
        paths: ["valid"],
        preview: undefined,
      },
      {
        field: "mode",
        request: {
          files: [
            {
              ...valid,
              path: "inaccessible",
              get mode() {
                return unavailable("mode");
              },
            },
            valid,
          ],
        },
        paths: ["inaccessible", "valid"],
        preview: undefined,
      },
    ];
    for (const { field, request, paths, preview } of requests) {
      const result = await writeFiles(request, directory);
      assert.match(result.details.error ?? "", new RegExp(`unavailable ${field}`));
      assert.equal(result.details.preview, preview);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => [file.path, file.status]),
        paths.map((path) => [join(directory, path), "unattempted"]),
      );
      assert.deepEqual(await readdir(directory), []);
    }
  });
});

nodeTest("a revoked files array still returns a no-write receipt", async () => {
  await inTemporaryDirectory(async (directory) => {
    const files = Proxy.revocable<WriteFilesRequest["files"]>([], {});
    files.revoke();
    const result = await writeFiles({ files: files.proxy, preview: true }, directory);
    assert.match(result.details.error ?? "", /revoked/);
    assert.equal(result.details.preview, true);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(result.details.files, []);
    assert.deepEqual(await readdir(directory), []);
  });
});

nodeTest(
  "a sparse batch reports the missing file input and retains its valid sibling",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const files: WriteFilesRequest["files"] = [];
      files[1] = { path: "valid", mode: "create", content: "new\n" };
      const result = await writeFiles({ files }, directory);
      assert.match(result.details.error ?? "", /files\[0\]: File mutation input must be an object/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((file) => [file.path, file.status]),
        [[join(directory, "valid"), "unattempted"]],
      );
      assert.deepEqual(await readdir(directory), []);
    });
  },
);

nodeTest(
  "both input recovery and batch validation exclude invalid paths from receipts",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const files = ["bad\0name", "bad\uD800name", "", "valid"].map((path) => ({
        path,
        mode: "create" as const,
        content: "new\n",
      }));
      for (const [preview, diagnostic] of [
        ["invalid", /preview must be a boolean/],
        [false, /files\[0\]: path cannot contain NUL bytes/],
      ] as const) {
        const result = await writeFiles(withRawPreview({ files }, preview), directory);
        assert.match(result.details.error ?? "", diagnostic);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => [file.path, file.status]),
          [[join(directory, "valid"), "unattempted"]],
        );
        assert.deepEqual(await readdir(directory), []);
      }
    });
  },
);

nodeTest("recovery retains move sources without leaking invalid destinations", () => {
  const details = unreachedMutations(
    ["bad\0name", "bad\uD800name", "", "valid"].map((moveTo, index) => ({
      kind: "patch",
      path: `source-${index}`,
      patch: { kind: "update", path: `source-${index}`, moveTo, chunks: [] },
    })),
  );
  assert.deepEqual(
    details.map((file) => [file.path, file.operation, file.moveTo]),
    [
      ["source-0", "move", undefined],
      ["source-1", "move", undefined],
      ["source-2", "move", undefined],
      ["source-3", "move", "valid"],
    ],
  );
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
      assert.match(result.details.error ?? "", /files\[0\]: path cannot contain NUL bytes/);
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

nodeTest("unreachedMutations and executeFileBatch guard malformed runtime inputs", async () => {
  await inTemporaryDirectory(async (directory) => {
    const parseReceipt = (raw: unknown): { error: string; files: unknown[] } => {
      assert(typeof raw === "object" && raw !== null && "details" in raw);
      const { details } = raw;
      assert(typeof details === "object" && details !== null && "error" in details);
      assert(typeof details.error === "string");
      assert("files" in details && Array.isArray(details.files));
      return { error: details.error, files: details.files };
    };

    for (const nonArray of [null, undefined, "files", 42, { length: 1 }]) {
      const recovered: unknown = Reflect.apply(unreachedMutations, undefined, [nonArray]);
      assert.deepEqual(recovered, []);
      const rawReceipt: unknown = await Reflect.apply(executeFileBatch, undefined, [
        nonArray,
        { cwd: directory, preview: false },
      ]);
      const receipt = parseReceipt(rawReceipt);
      assert.match(receipt.error, /files must be an array/);
      assert.deepEqual(receipt.files, []);
    }

    const malformed = [
      { kind: "unknown", path: "skip.txt" },
      { path: "missing-kind.txt" },
      { kind: "patch", path: "null-patch.txt", patch: null },
      { kind: "patch", path: "bad-chunks.txt", patch: { path: "bad-chunks.txt", chunks: "nope" } },
      { kind: "write", path: "invalid-mode.txt", mode: "invalid", content: "x" },
      { kind: "write", path: "create-mode.txt", mode: "create", content: "x" },
    ];
    const recovered: unknown = Reflect.apply(unreachedMutations, undefined, [malformed]);
    assert.deepEqual(recovered, [
      { path: "null-patch.txt", operation: "patch", editsRequested: 1 },
      { path: "bad-chunks.txt", operation: "patch", editsRequested: 1 },
      { path: "invalid-mode.txt", operation: "rewrite", editsRequested: 1 },
      { path: "create-mode.txt", operation: "create", editsRequested: 1 },
    ]);

    const rawBatch: unknown = await Reflect.apply(executeFileBatch, undefined, [
      malformed,
      { cwd: directory, preview: false },
    ]);
    const batchResult = parseReceipt(rawBatch);
    assert.match(batchResult.error, /kind must be/);
    const rows = batchResult.files.map((file: unknown) => {
      assert(typeof file === "object" && file !== null);
      const path = "path" in file ? file.path : undefined;
      const operation = "operation" in file ? file.operation : undefined;
      const status = "status" in file ? file.status : undefined;
      assert(
        typeof path === "string" && typeof operation === "string" && typeof status === "string",
      );
      return [basename(path), operation, status];
    });
    assert.deepEqual(rows, [
      ["null-patch.txt", "patch", "unattempted"],
      ["bad-chunks.txt", "patch", "unattempted"],
      ["invalid-mode.txt", "rewrite", "unattempted"],
      ["create-mode.txt", "create", "unattempted"],
    ]);
  });
});

nodeTest(
  "validateBatch rejects non-arrays, array edits, unknown kinds, and malformed patches",
  () => {
    for (const nonArray of [null, undefined, "abc", { length: 1 }]) {
      assert.throws(
        () => Reflect.apply(validateBatch, undefined, [nonArray]),
        /files must be an array/,
      );
    }

    assert.throws(
      () =>
        Reflect.apply(validateBatch, undefined, [[{ kind: "edit", path: "a.txt", edits: [[]] }]]),
      /edits\[0\] must be an object/,
    );

    assert.throws(
      () => Reflect.apply(validateBatch, undefined, [[{ kind: "bogus", path: "a.txt" }]]),
      /files\[0\]: kind must be "edit", "write", "patch", or "delete"/,
    );

    const invalidPatches: readonly [unknown, RegExp][] = [
      [null, /patch must be an object/],
      [[], /patch must be an object/],
      [{ path: "", chunks: [] }, /path must be a non-empty string/],
      [{ path: "a\0b", chunks: [] }, /NUL bytes/],
      [{ path: "a.txt", chunks: "not-array" }, /patch\.chunks must be an array/],
      [
        {
          path: "a.txt",
          chunks: Array.from({ length: MAX_CHUNKS + 1 }, () => ({
            anchors: [],
            lines: [],
            endOfFile: false,
          })),
        },
        new RegExp(`cannot contain more than ${MAX_CHUNKS}`),
      ],
      [{ path: "a.txt", chunks: [], moveTo: "" }, /path must be a non-empty string/],
      [{ path: "a.txt", chunks: [], moveTo: "dest\0x" }, /NUL bytes/],
    ];
    for (const [patch, expected] of invalidPatches) {
      assert.throws(
        () => Reflect.apply(validateBatch, undefined, [[{ kind: "patch", path: "a.txt", patch }]]),
        expected,
      );
    }

    const validMove: MutationInput = {
      kind: "patch",
      path: "a.txt",
      patch: { kind: "update", path: "a.txt", moveTo: "b.txt", chunks: [] },
    };
    validateBatch([validMove]);
  },
);

nodeTest(
  "resolutionFailure punctuates unpunctuated reasons without duplicating the no-writes suffix",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const badUrl = `${pathToFileURL(join(directory, "bad")).href}%00name`;
      const nulResult = await writeFiles(
        { files: [{ path: badUrl, mode: "create", content: "x\n" }] },
        directory,
      );
      assert.equal(
        nulResult.details.error,
        "files[0]: path cannot contain NUL bytes. No changes were written.",
      );

      await writeFile(join(directory, "plain.txt"), "old\n");
      const originalRealpath = nodeFs.promises.realpath;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "realpath",
            async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
              if (basename(filePath(args[0])) === "plain.txt") {
                throw new Error("No changes were written.");
              }
              return originalRealpath(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "plain.txt", mode: "replace", content: "new\n" }] },
            directory,
          );
          assert.equal(result.details.error, "files[0]: No changes were written.");
        },
      );
    });
  },
);

nodeTest(
  "schemas preserve surrogate pairs, clamp negative preview budgets, report empty truncated previews, materialize sparse arrays, and handle empty writers",
  () => {
    // Surrogate pair clipping in previewPrefix.
    let seenByCustom = "";
    const emojiPreview: ReadonlyEditingExecution = {
      summary: "Previewed 1 file",
      details: {
        preview: true,
        modifiedFiles: [],
        files: [
          {
            path: "a",
            operation: "edit",
            status: "unattempted",
            preview: true,
            editsRequested: 1,
            editsApplied: 0,
            matches: [],
            diff: "😀rest",
            diffTruncated: false,
            warnings: [],
          },
        ],
      },
    };
    // "a\n" is 2 UTF-16 units; maxPreviewBytes: 2 => remaining = 3 => clips at index 1 of "😀rest" (mid-surrogate).
    const clipped = formatEditingReceipt(emojiPreview, {
      maxPreviewBytes: 2,
      truncatePreview: (text) => {
        seenByCustom = text;
        return { content: text, truncated: false };
      },
    });
    assert.equal(seenByCustom.isWellFormed(), true);
    assert.equal((clipped.previewDiff ?? "").isWellFormed(), true);
    assert.equal(clipped.previewDiffTruncated, true);

    // Negative maxPreviewBytes clamps to 0 and still returns a truncated footer instead of slicing from end.
    const negativeBudget = formatEditingReceipt(emojiPreview, { maxPreviewBytes: -10 });
    assert.equal(negativeBudget.previewDiffTruncated, true);
    assert.match(negativeBudget.previewDiff ?? "", /Preview truncated/);
    assert.doesNotMatch(negativeBudget.previewDiff ?? "", /rest/);

    // Empty diff with diffTruncated: true retains previewDiffTruncated and footer.
    const omittedOnly: ReadonlyEditingExecution = {
      summary: "Previewed 1 file",
      details: {
        preview: true,
        modifiedFiles: [],
        files: [
          {
            path: "huge.txt",
            operation: "edit",
            status: "unattempted",
            preview: true,
            editsRequested: 1,
            editsApplied: 0,
            matches: [],
            diff: "",
            diffTruncated: true,
            warnings: [],
          },
        ],
      },
    };
    const formattedOmitted = formatEditingReceipt(omittedOnly);
    assert.equal(formattedOmitted.previewDiffTruncated, true);
    assert.equal(formattedOmitted.structuredReceipt.previewDiffTruncated, true);
    assert.match(formattedOmitted.previewDiff ?? "", /^\[Preview truncated\./);

    // Sparse arrays materialize holes as explicit undefined and fail indexed validation.
    const sparseFiles: unknown[] = [];
    sparseFiles[1] = { path: "b.txt", content: "x", mode: "create" };
    const normalized = normalizeStructuredArray(sparseFiles, () => true);
    assert(normalized !== undefined);
    assert.equal(0 in normalized, true);
    assert.equal(normalized[0], undefined);
    assert.throws(
      () => prepareWriteFilesArguments({ files: sparseFiles }),
      /files\[0\]: Each file needs a string path/,
    );

    const sparseEdits: unknown[] = [];
    sparseEdits[1] = { oldText: "a", newText: "b" };
    assert.throws(
      () => prepareReplaceTextArguments({ files: [{ path: "a.txt", edits: sparseEdits }] }),
      /files\[0\]: edits\[0\]: Each edit needs string oldText and newText fields/,
    );

    // editingGuideline returns "" when no recognized editing writers are active.
    assert.equal(editingGuideline([], "claude-sonnet", false), "");
    assert.equal(editingGuideline(["read", "grep"], "gemini-4-neon", true), "");
  },
);
