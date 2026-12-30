import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  link,
  lstat,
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
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  applyPatchToFiles,
  writeFiles,
  applyTargetedEdits,
  replaceTextInFiles,
  type EditingExecution,
  type WriteFilesRequest,
  type ReplaceTextRequest,
  type TargetedEdit,
} from "../src/apply-edits.ts";
import {
  PublicationError,
  errorMessage,
  type MutationInput,
  type ReadonlyApplyEditsBatchDetails,
  type ReadonlyEditingExecution,
} from "../src/editing/contracts.ts";
import { executeFileBatch } from "../src/editing/batch.ts";
import {
  BatchPublicationError,
  BatchReceipts,
  failedExecution,
  joinWarnings,
  stripNoWritesSuffix,
  unreachedMutations,
  type ReceiptPlan,
} from "../src/editing/receipts.ts";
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
import { toolResult } from "../src/tool-results.ts";

import { withRacingFileSystem, withRacingEditing } from "./racing.ts";
import { filePath, singleDetails, assertFailure, inTemporaryDirectory } from "./editing-support.ts";

nodeTest("edited moves report both paths in the diff header", async () => {
  await inTemporaryDirectory(async (directory) => {
    const source = join(directory, "old.txt");
    const destination = join(directory, "new.txt");
    await writeFile(source, "before\n");

    const result = await applyPatchToFiles(
      "*** Begin Patch\n*** Update File: old.txt\n*** Move to: new.txt\n@@\n-before\n+after\n*** End Patch",
      directory,
    );
    assert.equal(result.details.error, undefined, result.summary);
    assert.equal(result.details.files[0]?.status, "applied");
    const receipt = singleDetails(result.details);
    assert.ok(receipt.diff.startsWith("--- old.txt\n+++ new.txt\n"), receipt.diff);
    await assert.rejects(lstat(source), /ENOENT/);
    assert.equal(await readFile(destination, "utf8"), "after\n");
  });
});

nodeTest("rewrite creation is explicit and creates parent directories", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "nested", "file.txt");
    await assertFailure(
      writeFiles({ files: [{ path, content: "hello\n", mode: "replace" }] }, directory),
      /mode: "create"/,
    );
    await assert.rejects(readFile(path), /ENOENT/);

    const result = await writeFiles(
      { files: [{ path, content: "hello\n", mode: "create" }] },
      directory,
    );
    assert.equal(await readFile(path, "utf8"), "hello\n");
    assert.equal(singleDetails(result.details).operation, "create");
    assert.match(result.summary, /^Created 1 file.*nested\/file\.txt/);
  });
});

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

nodeTest("create mode refuses a file that appeared", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "appeared.txt");
    await writeFile(path, "external\n");

    await assertFailure(
      writeFiles({ files: [{ path, content: "agent\n", mode: "create" }] }, directory),
      /File now exists.*No changes were written/s,
    );
    assert.equal(await readFile(path, "utf8"), "external\n");
  });
});

nodeTest("create mode commits valid files while leaving an existing target untouched", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "appeared.txt"), "external\n");

    const result = await writeFiles(
      {
        files: [
          { path: "still-missing.txt", content: "new\n", mode: "create" },
          { path: "appeared.txt", content: "agent\n", mode: "create" },
        ],
      },
      directory,
    );
    assert(result.details.error !== undefined);
    assert.match(result.details.error, /Applied 1\/2 files.*Retry only the failed file/s);
    assert.match(result.details.error, /files\[1\]: File now exists/);
    assert.deepEqual(result.details.modifiedFiles, [
      await realpath(join(directory, "still-missing.txt")),
    ]);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["applied", "failed"],
    );
    assert.equal(await readFile(join(directory, "still-missing.txt"), "utf8"), "new\n");
    assert.equal(await readFile(join(directory, "appeared.txt"), "utf8"), "external\n");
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

nodeTest("existing rewrites preserve UTF-8 BOM and CRLF line endings", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "windows.txt");
    await writeFile(
      path,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("one\r\ntwo\r\n")]),
    );

    await writeFiles({ files: [{ path, content: "alpha\nbeta\n", mode: "replace" }] }, directory);

    assert.deepEqual(
      await readFile(path),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("alpha\r\nbeta\r\n")]),
    );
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

nodeTest(
  "preview shares ordered range, normalization, insertion, and create planning without staging",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const original = "before\n  START\n  old\n  END\nafter\n";
      await writeFile(join(directory, "file"), original);
      const request: ReplaceTextRequest = {
        files: [
          {
            path: "file",
            edits: [
              { oldText: "START\nold\n", endText: "END\n", newText: "const v = “draft”;\n" },
              { oldText: 'const v = "draft";', newText: 'const v = "ready";' },
              { oldText: 'const v = "ready";', newText: "\n  done();", insert: "after" },
            ],
          },
        ],
      };
      const createRequest: WriteFilesRequest = {
        files: [
          {
            path: "missing/nested.txt",
            content: "\uFEFFexact\r\nmixed\n",
            mode: "create",
            preserveFormatting: false,
          },
        ],
      };
      let preview: EditingExecution | undefined;
      let createPreview: EditingExecution | undefined;
      await withRacingFileSystem(
        (mock) => {
          const noWrites = async () => {
            throw new Error("preview attempted publication preflight or staging");
          };
          for (const name of [
            "access",
            "mkdir",
            "mkdtemp",
            "link",
            "rename",
            "writeFile",
          ] as const) {
            mock.method(nodeFs.promises, name, noWrites);
          }
        },
        async () => {
          preview = await replaceTextInFiles({ ...request, preview: true }, directory);
          createPreview = await writeFiles({ ...createRequest, preview: true }, directory);
        },
      );
      assert(preview && "files" in preview.details);
      assert.equal(preview.details.preview, true);
      assert.equal(
        preview.details.files.every((file) => file.preview === true && file.editsApplied === 0),
        true,
      );
      assert.deepEqual(
        preview.details.files[0]?.matches.map((match) => match.strategy),
        ["indent-normalized", "indent-normalized", "exact"],
      );
      assert.match(preview.summary, /Would update 1 file.*No files written/);
      assert(createPreview && createPreview.details.error === undefined);
      assert.match(createPreview.summary, /Would create 1 file.*No files written/);
      assert.equal(createPreview.details.files[0]?.preview, true);
      assert.match(preview.summary, /edits\[0\] used indent-normalized matching \(start line 2\)/);
      assert.equal(await readFile(join(directory, "file"), "utf8"), original);
      assert.deepEqual(await readdir(directory), ["file"]);
      const applied = await replaceTextInFiles(request, directory);
      const created = await writeFiles(createRequest, directory);
      assert.equal(created.details.error, undefined);
      assert.deepEqual(
        created.details.files.map((file) => file.diff),
        createPreview.details.files.map((file) => file.diff),
      );
      assert.equal(
        await readFile(join(directory, "missing/nested.txt"), "utf8"),
        "\uFEFFexact\r\nmixed\n",
      );
      assert("files" in applied.details);
      assert.deepEqual(
        applied.details.files.map((file) => file.diff),
        preview.details.files.map((file) => file.diff),
      );
      assert.equal(
        await readFile(join(directory, "file"), "utf8"),
        'before\n  const v = "ready";\n  done();\nafter\n',
      );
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

nodeTest(
  "preview is advisory, allows read-only content, and never supplies a stale commit plan",
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(directory, "file");
      await writeFile(path, "before\n");
      await chmod(path, 0o444);
      const request = { files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] };
      try {
        const preview = await replaceTextInFiles({ ...request, preview: true }, directory);
        assert.equal(preview.details.preview, true);
        assert.equal(preview.details.error, undefined, preview.summary);
        assert.match(preview.details.files[0]?.diff ?? "", /-before\n\+after/);
        assert.equal(await readFile(path, "utf8"), "before\n");
        await t.test(
          "read-only commit refuses a non-root POSIX write",
          { skip: process.getuid?.() === 0 },
          async () => {
            await assertFailure(replaceTextInFiles(request, directory), /readable and writable/);
          },
        );
      } finally {
        await chmod(path, 0o644);
      }
      await writeFile(path, "external\n");
      await assertFailure(replaceTextInFiles(request, directory), /Could not find/);
      assert.equal(await readFile(path, "utf8"), "external\n");
    });
  },
);

nodeTest("targeted edits preserve CRLF and BOM", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "windows.txt");
    await writeFile(
      path,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("one\r\ntwo\r\n")]),
    );

    await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "one\ntwo", newText: "one\nthree" }] }] },
      directory,
    );

    assert.deepEqual(
      await readFile(path),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("one\r\nthree\r\n")]),
    );
  });
});

nodeTest("CRLF anchors preserve supplied newlines and literal deletion boundaries", async () => {
  await inTemporaryDirectory(async (directory) => {
    const path = join(directory, "windows.txt");
    async function verifyCrlfReplacement(
      edits: readonly Readonly<TargetedEdit>[],
      expected: string,
    ): Promise<void> {
      const original = "first\r\nsecond\r\n";
      await writeFile(path, original);
      await replaceTextInFiles({ files: [{ path, edits: [...edits] }] }, directory);
      assert.equal(await readFile(path, "utf8"), expected);
    }
    for (const [edits, expected] of [
      [[{ oldText: "\nsecond", newText: "\ninserted\nSECOND" }], "first\r\ninserted\r\nSECOND\r\n"],
      [
        [{ oldText: "\n", newText: "inserted\n", insert: "after", all: true }],
        "first\r\ninserted\r\nsecond\r\ninserted\r\n",
      ],
      [
        [{ oldText: "\nsecond", newText: "\ninserted", insert: "before" }],
        "first\r\ninserted\r\nsecond\r\n",
      ],
      [[{ oldText: "\r\nsecond", newText: "" }], "first\r\n"],
      [[{ oldText: "\r", newText: "", all: true }], "first\nsecond\n"],
      [[{ oldText: "second\r", newText: "second" }], "first\r\nsecond\n"],
      [[{ oldText: "\nsecond", newText: "" }], "first\r\r\n"],
      [[{ oldText: "second\r", newText: "SECOND\n" }], "first\r\nSECOND\r\n"],
      [
        [{ oldText: "second\r", newText: "inserted\n", insert: "after" }],
        "first\r\nsecond\r\ninserted\r\n",
      ],
    ] satisfies Array<[TargetedEdit[], string]>) {
      await verifyCrlfReplacement(edits, expected);
    }
    await writeFile(path, "first\r\nsecond\r\nEND\r\n");
    await replaceTextInFiles(
      {
        files: [{ path, edits: [{ oldText: "\nsecond", endText: "END\r", newText: "\nDONE\n" }] }],
      },
      directory,
    );
    assert.equal(await readFile(path, "utf8"), "first\r\nDONE\r\n");
    await writeFile(path, "a\r\nb\r\nc\r\nd\r\n");
    await replaceTextInFiles(
      { files: [{ path, edits: [{ oldText: "\nb", endText: "c\r", newText: "X" }] }] },
      directory,
    );
    assert.equal(await readFile(path, "utf8"), "a\rX\nd\r\n");
  });
});

nodeTest("multi-file batch plans then writes all files", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "a.ts"), "const a = 1;\n");
    await writeFile(join(directory, "b.ts"), "const b = 1;\n");

    const result = await replaceTextInFiles(
      {
        files: [
          { path: "a.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] },
          {
            path: "b.ts",
            edits: [{ oldText: "const b = 1;", newText: "\nexport {};", insert: "after" }],
          },
        ],
      },
      directory,
    );

    assert.match(result.summary, /Updated 2 files/);
    assert.doesNotMatch(result.summary, /Warning:/);
    assert.equal("files" in result.details, true);
    if (!("files" in result.details)) {
      throw new Error("expected batch details");
    }
    assert.equal(result.details.files.length, 2);
    assert.equal(await readFile(join(directory, "a.ts"), "utf8"), "const a = 2;\n");
    assert.equal(await readFile(join(directory, "b.ts"), "utf8"), "const b = 1;\nexport {};\n");
  });
});

nodeTest("multi-file batch publishes sibling creates under one missing root together", async () => {
  await inTemporaryDirectory(async (directory) => {
    const result = await writeFiles(
      {
        files: [
          { path: "shared/a.txt", content: "A\n", mode: "create" },
          { path: "shared/b.txt", content: "B\n", mode: "create" },
          { path: "shared/nested/c.txt", content: "C\n", mode: "create" },
        ],
      },
      directory,
    );

    assert.match(result.summary, /Created 3 files/);
    assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
    assert.equal(await readFile(join(directory, "shared/b.txt"), "utf8"), "B\n");
    assert.equal(await readFile(join(directory, "shared/nested/c.txt"), "utf8"), "C\n");
    await mkdir(join(directory, "native-parent"));
    assert.equal(
      (await stat(join(directory, "shared"))).mode & 0o777,
      (await stat(join(directory, "native-parent"))).mode & 0o777,
    );
    assert.equal((await stat(join(directory, "shared/a.txt"))).nlink, 1);
    assert.equal((await stat(join(directory, "shared/b.txt"))).nlink, 1);
    assert.equal((await stat(join(directory, "shared/nested/c.txt"))).nlink, 1);
    assert.equal(
      (await readdir(directory)).some((name) => name.startsWith(".pi-apply-edits-")),
      false,
    );
  });
});

nodeTest(
  "batch failure lists completed out-of-order nested creates, failed, and unattempted paths",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "failed.txt"), "old\n");
      await writeFile(join(directory, "last.txt"), "old\n");
      const originalRename = nodeFs.promises.rename;
      const updates: string[] = [];
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                basename(filePath(source)) === "replacement" &&
                basename(filePath(target)) === "failed.txt"
              ) {
                throw Object.assign(new Error("forced publication failure"), { code: "EIO" });
              }
              return originalRename(...args);
            },
          );
        },
        async () => {
          await assertFailure(
            writeFiles(
              {
                files: [
                  { path: "shared/a.txt", content: "A\n", mode: "create" },
                  { path: "failed.txt", content: "new\n", mode: "replace" },
                  { path: "shared/b.txt", content: "B\n", mode: "create" },
                  { path: "last.txt", content: "new\n", mode: "replace" },
                ],
              },
              directory,
              undefined,
              (update) => {
                updates.push(update);
              },
            ),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /after 2 verified path changes/);
              assert.match(error.message, /Completed: shared\/a\.txt, shared\/b\.txt\n/);
              assert.match(error.message, /Failed or uncertain: failed\.txt\n/);
              assert.match(error.message, /Unattempted: last\.txt\n/);
              return true;
            },
          );
        },
      );
      assert(
        updates.some((update) => /Completed 2\/4: shared\/a\.txt, shared\/b\.txt/.test(update)),
      );
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "A\n");
      assert.equal(await readFile(join(directory, "shared/b.txt"), "utf8"), "B\n");
      assert.equal(await readFile(join(directory, "failed.txt"), "utf8"), "old\n");
      assert.equal(await readFile(join(directory, "last.txt"), "utf8"), "old\n");
    });
  },
);

nodeTest(
  "combined planning and publication failures report only committed corrections once",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const edits = [{ oldText: "    old", newText: "    new" }];
      await writeFile(join(directory, "first"), "  old\n");
      await writeFile(join(directory, "last"), "  old\n");
      const controller = new AbortController();
      const result = await replaceTextInFiles(
        { files: ["first", "missing", "last"].map((path) => ({ path, edits })) },
        directory,
        controller.signal,
        (progress) => {
          if (progress.startsWith("Completed")) {
            controller.abort();
          }
        },
      );
      assert.equal(result.details.error, result.summary);
      assert.match(result.summary, /Earlier planning failures/);
      assert.match(result.summary, /Failed or uncertain: missing, last\n/);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "failed", "failed"],
      );
      assert.match(result.summary, /first: edits\[0\] used indent-normalized matching/);
      assert.equal(result.summary.match(/used indent-normalized matching/g)?.length, 1);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(join(directory, "first"))]);
      assert.equal(await readFile(join(directory, "first"), "utf8"), "  new\n");
      assert.equal(await readFile(join(directory, "last"), "utf8"), "  old\n");
    });
  },
);

nodeTest("progress cannot change a later file's requested edit list", async () => {
  await inTemporaryDirectory(async (directory) => {
    const edits = [{ oldText: "before", newText: "after" }];
    const files = ["first", "last"].map((path) => ({ path, edits }));
    for (const { path } of files) {
      await writeFile(join(directory, path), "before\n");
    }
    const result = await replaceTextInFiles({ files }, directory, undefined, (progress) => {
      if (progress.startsWith("Planned 1/")) {
        const noop = { oldText: "after", newText: "after" };
        edits.push(noop, noop);
      }
    });
    assert.equal(edits.length, 3);
    assert.equal(result.details.error, undefined);
    assert.deepEqual(
      result.details.files.map((file) => [
        file.editsRequested,
        file.editsApplied,
        file.matches.length,
      ]),
      [
        [1, 1, 1],
        [1, 1, 1],
      ],
    );
    assert.equal(await readFile(join(directory, "last"), "utf8"), "after\n");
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

nodeTest("progress callback failures do not abort edits or discard receipts", async () => {
  await inTemporaryDirectory(async (directory) => {
    const result = await writeFiles(
      {
        files: [
          { path: "first.txt", content: "first\n", mode: "create" },
          { path: "last.txt", content: "last\n", mode: "create" },
        ],
      },
      directory,
      undefined,
      (progress) => {
        if (progress.startsWith("Completed")) {
          throw new Error("progress consumer failed");
        }
      },
    );
    assert.equal(result.details.error, undefined, result.summary);
    const root = await realpath(directory);
    assert.deepEqual(result.details.modifiedFiles, [
      join(root, "first.txt"),
      join(root, "last.txt"),
    ]);
    assert.equal(await readFile(join(directory, "first.txt"), "utf8"), "first\n");
    assert.equal(await readFile(join(directory, "last.txt"), "utf8"), "last\n");
  });
});

nodeTest(
  "a claimed but unverified nested create is not reported as completed",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "first.txt"), "old\n");
      const originalLink = nodeFs.promises.link;
      await withRacingFileSystem(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "link",
            async (...args: Readonly<Parameters<typeof originalLink>>) => {
              const [source, target] = args;
              await originalLink(source, target);
              if (filePath(target).endsWith("shared/a.txt")) {
                await writeFile(target, "external\n");
              }
            },
          );
        },
        async () => {
          await assertFailure(
            writeFiles(
              {
                files: [
                  { path: "first.txt", content: "new\n", mode: "replace" },
                  { path: "shared/a.txt", content: "A\n", mode: "create" },
                  { path: "shared/b.txt", content: "B\n", mode: "create" },
                  { path: "last.txt", content: "last\n", mode: "create" },
                ],
              },
              directory,
            ),
            (error: unknown) => {
              assert(error instanceof Error);
              assert.match(error.message, /after 1 verified path change/);
              assert.match(error.message, /Partial create publication retained 1 file/);
              assert.match(error.message, /Completed: first\.txt\n/);
              assert.match(error.message, /Failed or uncertain: shared\/a\.txt, shared\/b\.txt\n/);
              assert.match(error.message, /Unattempted: last\.txt\n/);
              return true;
            },
          );
        },
      );
      assert.equal(await readFile(join(directory, "first.txt"), "utf8"), "new\n");
      assert.equal(await readFile(join(directory, "shared/a.txt"), "utf8"), "external\n");
      await assert.rejects(lstat(join(directory, "last.txt")), /ENOENT/);
    });
  },
);

for (const boundary of [
  { method: "stat", closes: 1, bytes: "" },
  { method: "close", closes: 2, bytes: "created\n" },
] as const) {
  nodeTest(
    `nested fallback closes its descriptor and retains uncertainty after first ${boundary.method} failure`,
    { skip: process.platform === "android" },
    async () => {
      await inTemporaryDirectory(async (directory) => {
        const target = join(await realpath(directory), "missing", "file");
        const originalLink = nodeFs.promises.link;
        const originalOpen = nodeFs.promises.open;
        let closes = 0;
        let closed = false;
        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "link",
              async (...args: Readonly<Parameters<typeof originalLink>>) => {
                if (filePath(args[1]) === target) {
                  throw Object.assign(new Error("forced link failure"), { code: "EPERM" });
                }
                return originalLink(...args);
              },
            );
            mock.method(
              nodeFs.promises,
              "open",
              async (...args: Readonly<Parameters<typeof originalOpen>>) => {
                const handle = await originalOpen(...args);
                if (filePath(args[0]) !== target || args[1] !== "wx") {
                  return handle;
                }
                if (boundary.method === "stat") {
                  mock.method(
                    handle,
                    "stat",
                    async () => {
                      throw new Error("forced first stat failure");
                    },
                    { times: 1 },
                  );
                }
                const close = handle.close.bind(handle);
                mock.method(handle, "close", async () => {
                  closes += 1;
                  if (boundary.method === "close" && closes === 1) {
                    throw new Error("forced first close failure");
                  }
                  await close();
                  closed = true;
                });
                return handle;
              },
            );
          },
          async (module) => {
            const result = await module.writeFiles(
              { files: [{ path: "missing/file", content: "created\n", mode: "create" }] },
              directory,
            );
            assert.match(
              result.details.error ?? "",
              new RegExp(`forced first ${boundary.method} failure`),
            );
            assert.deepEqual(result.details.modifiedFiles, []);
            assert.equal(
              result.details.error?.split("\n").find((line) => line.startsWith("Uncertain paths:")),
              `Uncertain paths: ${target}`,
            );
            assert.deepEqual(
              result.details.files.map(({ path, status }) => ({ path, status })),
              [{ path: join(directory, "missing", "file"), status: "uncertain" }],
            );
          },
        );
        assert.equal(closes, boundary.closes);
        assert.equal(closed, true);
        assert.equal(await readFile(target, "utf8"), boundary.bytes);
      });
    },
  );
}

nodeTest("nested create staging failures are detected before earlier batch writes", async () => {
  await inTemporaryDirectory(async (directory) => {
    const sentinel = join(directory, "sentinel.txt");
    await writeFile(sentinel, "old\n");

    const result = await writeFiles(
      {
        files: [
          { path: "sentinel.txt", content: "new\n", mode: "replace" },
          { path: "ready/child.txt", content: "ready\n", mode: "create" },
          {
            path: `missing/${"x".repeat(300)}.txt`,
            content: "content\n",
            mode: "create",
          },
        ],
      },
      directory,
    );
    assert.match(result.details.error ?? "", /could not be prepared|ENAMETOOLONG/);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["unattempted", "unattempted", "failed"],
    );
    assert.equal(await readFile(sentinel, "utf8"), "old\n");
    assert.deepEqual(await readdir(directory), ["sentinel.txt"]);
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

nodeTest(
  "multi-file batch commits valid files when another file fails content matching",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "a.ts"), "const a = 1;\n");
      await writeFile(join(directory, "b.ts"), "const b = 1;\n");

      const result = await replaceTextInFiles(
        {
          files: [
            { path: "a.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] },
            { path: "b.ts", edits: [{ oldText: "missing", newText: "x" }] },
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.details.error, /Applied 1\/2 files.*Retry only the failed file/s);
      assert.match(result.details.error, /Could not find edits\[0\]\.oldText/);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(join(directory, "a.ts"))]);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "failed"],
      );
      assert.equal(await readFile(join(directory, "a.ts"), "utf8"), "const a = 2;\n");
      assert.equal(await readFile(join(directory, "b.ts"), "utf8"), "const b = 1;\n");
    });
  },
);

nodeTest(
  "ambiguous batch anchors commit valid sibling files and identify the failing file and edit",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await writeFile(join(directory, "a.txt"), "first\n");
      await writeFile(join(directory, "b.txt"), "target\ntarget\n");

      const result = await replaceTextInFiles(
        {
          files: [
            { path: "a.txt", edits: [{ oldText: "first", newText: "FIRST" }] },
            { path: "b.txt", edits: [{ oldText: "target", newText: "changed" }] },
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.details.error, /Applied 1\/2 files.*Retry only the failed file/s);
      assert.match(result.details.error, /files\[1\].*matched 2 locations/s);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(join(directory, "a.txt"))]);
      assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "FIRST\n");
      assert.equal(await readFile(join(directory, "b.txt"), "utf8"), "target\ntarget\n");
    });
  },
);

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

nodeTest("insert does not guess that adjacent text makes the request idempotent", () => {
  const result = applyTargetedEdits(
    'import fs from "node:fs";\nimport path from "node:path";\n',
    [
      {
        oldText: 'import fs from "node:fs";',
        newText: '\nimport path from "node:path";',
        insert: "after",
      },
    ],
    "a.ts",
  );
  assert.equal(
    result.text,
    'import fs from "node:fs";\nimport path from "node:path";\nimport path from "node:path";\n',
  );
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

nodeTest("missing text with no close match shows the file head", () => {
  assert.throws(
    () =>
      applyTargetedEdits(
        "alpha\nbeta\ngamma\n",
        [{ oldText: "zzzz-not-present", newText: "nope" }],
        "file.txt",
      ),
    /File starts with:\nalpha\nbeta\ngamma/,
  );
});

nodeTest("insert all applies at anchors with adjacent short text", () => {
  const result = applyTargetedEdits(
    "x!\ny\nx\n",
    [{ oldText: "x", newText: "!", insert: "after", all: true }],
    "file.txt",
  );
  // short insert "!" is not treated as idempotent; both x get !
  assert.equal(result.text, "x!!\ny\nx!\n");
});

nodeTest("insert all applies even when identical text is already adjacent", () => {
  const result = applyTargetedEdits(
    "x<!--done-->\ny\nx\n",
    [{ oldText: "x", newText: "<!--done-->", insert: "after", all: true }],
    "file.txt",
  );
  assert.equal(result.text, "x<!--done--><!--done-->\ny\nx<!--done-->\n");
});

nodeTest("short insert after shared prefix is not false-already-applied", () => {
  const result = applyTargetedEdits(
    "test\n",
    [{ oldText: "tes", newText: "t", insert: "after" }],
    "file.txt",
  );
  assert.equal(result.text, "testt\n");
});

nodeTest("exact overlapping matches are ambiguous without all", () => {
  assert.throws(
    () => applyTargetedEdits("banana\n", [{ oldText: "ana", newText: "X" }], "overlap.txt"),
    /matched 2 locations/,
  );
});

nodeTest("all: true selects overlapping matches left to right, like replaceAll", () => {
  // Skipped windows must not count toward the expansion budget: 101 overlapping
  // windows would exceed it, but the 2 selected windows stay well within it.
  const large = "y".repeat(100_000);
  for (const [original, edit, text, replacements] of [
    ["banana\n", { oldText: "ana", newText: "X" }, "bXna\n", 1],
    ["a\n\n\n\nb\n", { oldText: "\n\n\n", newText: "\n\n" }, "a\n\n\nb\n", 1],
    ["def f():\n    return 1\n", { oldText: "  ", newText: "\t" }, "def f():\n\t\treturn 1\n", 2],
    ["a   \na   \na   \na   \n", { oldText: "a\na", newText: "b" }, "b\nb\n", 2],
    ["a \na \na \n", { oldText: "a\na", newText: "!", insert: "after" }, "a \na !\na \n", 1],
    [
      "x   \n".repeat(200),
      { oldText: Array.from({ length: 100 }, () => "x").join("\n"), newText: large },
      `${large}\n${large}\n`,
      2,
    ],
  ] as const) {
    const result = applyTargetedEdits(original, [{ ...edit, all: true }], "overlap.txt");
    assert.equal(result.text, text);
    assert.equal(result.matches[0]?.replacements, replacements);
  }
});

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

nodeTest("exact match wins in mixed-line-ending files", () => {
  const result = applyTargetedEdits(
    "A\nB\n---\r\nA\r\nB\r\n",
    [{ oldText: "A\nB\n", newText: "X\n" }],
    "mixed.txt",
  );
  assert.equal(result.text, "X\n---\r\nA\r\nB\r\n");
  assert.equal(result.matches[0]?.strategy, "exact");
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

nodeTest(
  "summary deduplicates repeated warnings so unique ones stay visible",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          writeFile(join(directory, `existing-${index}`), "a"),
        ),
      );
      const canonicalDirectory = await realpath(directory);
      const directorySyncFailure = "forced directory fsync failure";
      const originalOpen = nodeFs.promises.open;
      const originalRename = nodeFs.promises.rename;
      const escaped = join(directory, "escaped-temporary-link");
      let moved = false;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const [path] = args;
              const handle = await originalOpen(...args);
              if (filePath(path) === canonicalDirectory) {
                mock.method(handle, "sync", async () => {
                  throw Object.assign(new Error(directorySyncFailure), { code: "EIO" });
                });
              }
              return handle;
            },
          );
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [source, target] = args;
              if (
                !moved &&
                basename(filePath(source)) === "create" &&
                basename(filePath(target)) === "entry"
              ) {
                await originalRename(source, escaped);
                moved = true;
              }
              return originalRename(source, target);
            },
          );
        },
        async (module) => {
          const files: Array<WriteFilesRequest["files"][number]> = Array.from(
            { length: 4 },
            (_, index) => ({
              path: `existing-${index}`,
              content: "ab",
              mode: "replace",
            }),
          );
          files.push({ path: "created", content: "secret\n", mode: "create" });
          const result = await module.writeFiles({ files }, directory);
          assert("files" in result.details);
          const repeatedWarnings = result.details.files
            .flatMap((file) => file.warnings)
            .filter((warning) => warning.includes(directorySyncFailure));
          assert.equal(repeatedWarnings.length, files.length);
          assert.equal(new Set(repeatedWarnings).size, 1);
          assert.equal(result.summary.split(directorySyncFailure).length - 1, 1);
          assert.match(result.summary, /may remain hard-linked/);
          assert.doesNotMatch(result.summary, / more\b/);
        },
      );
      assert(moved);
    });
  },
);

nodeTest(
  "multi-file planning failures commit valid files and report every failing file together",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      await Promise.all([
        writeFile(join(directory, "ok.txt"), "before\n"),
        writeFile(join(directory, "bad-1.txt"), "actual one\n"),
        writeFile(join(directory, "bad-2.txt"), "actual two\n"),
      ]);
      const result = await replaceTextInFiles(
        {
          files: [
            { path: "ok.txt", edits: [{ oldText: "before", newText: "after" }] },
            { path: "bad-1.txt", edits: [{ oldText: "missing one", newText: "x" }] },
            { path: "bad-2.txt", edits: [{ oldText: "missing two", newText: "y" }] },
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.details.error, /Applied 1\/3 files \(ok\.txt\); 2 files failed/);
      assert.match(result.details.error, /files\[1\]: Could not find edits\[0\]\.oldText/);
      assert.match(result.details.error, /files\[2\]: Could not find edits\[0\]\.oldText/);
      assert.deepEqual(result.details.modifiedFiles, [await realpath(join(directory, "ok.txt"))]);
      assert.deepEqual(
        result.details.files.map((file) => file.status),
        ["applied", "failed", "failed"],
      );
      assert.equal(await readFile(join(directory, "ok.txt"), "utf8"), "after\n");
      assert.equal(await readFile(join(directory, "bad-1.txt"), "utf8"), "actual one\n");
      assert.equal(await readFile(join(directory, "bad-2.txt"), "utf8"), "actual two\n");
    });
  },
);

nodeTest(
  "partial planning failures beyond caps identify omitted indices and nested summary names attention indices",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const okFiles = Array.from({ length: 9 }, (_, index) => `ok-${index}.txt`);
      const badFiles = Array.from({ length: 6 }, (_, index) => `bad-${index}.txt`);
      await Promise.all([
        ...okFiles.map((name) => writeFile(join(directory, name), "before\n")),
        ...badFiles.map((name) => writeFile(join(directory, name), "actual\n")),
      ]);
      const result = await replaceTextInFiles(
        {
          files: [
            ...okFiles.map((path) => ({ path, edits: [{ oldText: "before", newText: "after" }] })),
            ...badFiles.map((path) => ({ path, edits: [{ oldText: "missing", newText: "x" }] })),
          ],
        },
        directory,
      );
      assert(result.details.error !== undefined);
      assert.match(result.summary, /^Applied 9\/15 files \(.*… 1 more\); 6 files failed/);
      assert.equal((result.summary.match(/Could not find edits\[0\]\.oldText/g) ?? []).length, 4);
      assert.match(
        result.summary,
        /\(2 additional failing files omitted: files\[13\], files\[14\]\.\)/,
      );
      assert.doesNotMatch(result.summary, /No changes were written/);
      assert.partialDeepStrictEqual(toolResult(result).structuredContent, {
        summary:
          "Editing partially failed (9 verified committed paths). files[9] failed; files[10] failed; files[11] failed; files[12] failed; files[13] failed; files[14] failed. Inspect error before retrying.",
        error: result.details.error,
      });
    });
  },
);

nodeTest("nested error summary retains uncertain status without implying no writes", () => {
  const receipt = toolResult({
    summary: "Multi-file batch failed",
    details: {
      error: "Commit status is uncertain",
      modifiedFiles: [],
      files: [
        {
          path: "/tmp/uncertain.txt",
          operation: "create",
          status: "uncertain",
          editsRequested: 1,
          editsApplied: 0,
          matches: [],
          diff: "",
          diffTruncated: false,
          warnings: [],
        },
        {
          path: "/tmp/unattempted.txt",
          operation: "create",
          status: "unattempted",
          editsRequested: 1,
          editsApplied: 0,
          matches: [],
          diff: "",
          diffTruncated: false,
          warnings: [],
        },
      ],
    },
  }).structuredContent;
  assert.partialDeepStrictEqual(receipt, {
    summary:
      "Editing failed (0 verified committed paths). files[0] uncertain; files[1] unattempted. Inspect error before retrying.",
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
  "a failed respelling discloses the whitespace correction committed at the source",
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const source = join(directory, "lower");
      const destination = join(directory, "LOWER");
      await writeFile(source, "  old\n");
      if (!aliasesExistingPath(source, destination)) {
        t.skip("Requires a case-insensitive filesystem");
        return;
      }
      const originalRename = nodeFs.promises.rename;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "rename",
            async (...args: Readonly<Parameters<typeof originalRename>>) => {
              const [from, to] = args;
              if (basename(filePath(from)) === "lower" && basename(filePath(to)) === "LOWER") {
                throw Object.assign(new Error("forced respelling failure"), { code: "EIO" });
              }
              return originalRename(...args);
            },
          );
        },
        async (module) => {
          const result = await module.applyPatchToFiles(
            "*** Begin Patch\n*** Update File: lower\n*** Move to: LOWER\n@@\n-old\n+new\n*** End Patch",
            directory,
          );
          assert.match(result.details.error ?? "", /forced respelling failure/);
          assert.match(
            result.summary,
            /Applied corrections: lower: matches\[0\] used whitespace matching/,
          );
          assert.equal(result.summary.split("Applied corrections:").length, 2);
          assert.deepEqual(result.details.modifiedFiles, [await realpath(source)]);
          assert.deepEqual(
            result.details.files.map((file) => file.status),
            ["failed"],
          );
          assert.equal(await readFile(source, "utf8"), "new\n");
          assert.deepEqual(await readdir(directory), ["lower"]);
        },
      );
    });
  },
);

nodeTest("aborting after replacement staging discards all private replacements", async () => {
  await inTemporaryDirectory(async (directory) => {
    await writeFile(join(directory, "first"), "old\n");
    await writeFile(join(directory, "second"), "old\n");
    const controller = new AbortController();
    const originalOpen = nodeFs.promises.open;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const [path, flags] = args;
            const handle = await originalOpen(...args);
            if (
              basename(filePath(path)) === "replacement" &&
              flags === (nodeFs.constants.O_RDWR | nodeFs.constants.O_NOFOLLOW)
            ) {
              const close = handle.close.bind(handle);
              mock.method(handle, "close", async () => {
                await close();
                controller.abort();
              });
            }
            return handle;
          },
        );
      },
      async (module) => {
        const result = await module.writeFiles(
          {
            files: [
              { path: "first", mode: "replace", content: "new\n" },
              { path: "second", mode: "replace", content: "old\n" },
            ],
          },
          directory,
          controller.signal,
        );
        assert.equal(controller.signal.aborted, true);
        assert.match(result.details.error ?? "", /Operation aborted/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["failed", "unattempted"],
        );
      },
    );
    assert.deepEqual((await readdir(directory)).sort(), ["first", "second"]);
    assert.equal(await readFile(join(directory, "first"), "utf8"), "old\n");
    assert.equal(await readFile(join(directory, "second"), "utf8"), "old\n");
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

nodeTest("nested publication warnings reach every file in the group once", async () => {
  await inTemporaryDirectory(async (directory) => {
    const parent = await realpath(directory);
    const warning = "forced nested parent sync failure";
    const originalOpen = nodeFs.promises.open;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const handle = await originalOpen(...args);
            if (filePath(args[0]) === parent) {
              mock.method(handle, "sync", async () => {
                throw new Error(warning);
              });
            }
            return handle;
          },
        );
      },
      async (module) => {
        const paths = ["shared/first", "shared/second"];
        const result = await module.writeFiles(
          { files: paths.map((path) => ({ path, mode: "create", content: `${path}\n` })) },
          directory,
        );
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["applied", "applied"],
        );
        assert.deepEqual(
          result.details.files.map(
            (file) => file.warnings.filter((text) => text.includes(warning)).length,
          ),
          [1, 1],
        );
        assert.equal(result.summary.split(warning).length, 2);
        assert.deepEqual(
          result.details.modifiedFiles,
          paths.map((path) => join(parent, path)),
        );
        for (const path of paths) {
          assert.equal(await readFile(join(directory, path), "utf8"), `${path}\n`);
        }
      },
    );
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

nodeTest(
  "an abort after observing the source size keeps that evidence in the failure receipt",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const path = join(await realpath(directory), "source");
      await writeFile(path, "original\n");
      const controller = new AbortController();
      const originalOpen = nodeFs.promises.open;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "open",
            async (...args: Readonly<Parameters<typeof originalOpen>>) => {
              const handle = await originalOpen(...args);
              if (filePath(args[0]) === path) {
                const close = handle.close.bind(handle);
                mock.method(handle, "close", async () => {
                  await close();
                  controller.abort();
                });
              }
              return handle;
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path, mode: "replace", content: "changed\n" }] },
            directory,
            controller.signal,
          );
          assert.equal(controller.signal.aborted, true);
          assert.match(result.details.error ?? "", /Operation aborted/);
          assert.deepEqual(result.details.modifiedFiles, []);
          assert.deepEqual(
            result.details.files.map((file) => [file.status, file.bytesBefore]),
            [["failed", 9]],
          );
        },
      );
      assert.equal(await readFile(path, "utf8"), "original\n");
    });
  },
);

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

nodeTest("stripNoWritesSuffix and joinWarnings handle CRLF, standalone, and blank entries", () => {
  assert.equal(stripNoWritesSuffix("No changes were written."), "");
  assert.equal(stripNoWritesSuffix("Failed.\r\nNo changes were written."), "Failed.");
  assert.equal(stripNoWritesSuffix("Failed.\nNo changes were written."), "Failed.");
  assert.equal(stripNoWritesSuffix("Failed. No changes were written."), "Failed.");

  assert.equal(joinWarnings(["", "   ", "\t\n"]), "");
  assert.equal(joinWarnings(["  ", "first", "", "second!"]), "first. second!");
});

nodeTest(
  "partially committed move warnings surface and deduplicate after punctuation normalization",
  () => {
    const cwd = "/work";
    const source = "/work/lower.txt";
    const destination = "/work/LOWER.txt";
    const inputs: readonly MutationInput[] = [
      {
        kind: "patch",
        path: "lower.txt",
        patch: { kind: "update", path: "lower.txt", moveTo: "LOWER.txt", chunks: [] },
      },
    ];
    const plan: ReceiptPlan = {
      inputPath: source,
      displayPath: "lower.txt",
      operation: "move",
      matches: [],
      bytesBefore: 4,
      bytesAfter: 4,
      committedPaths: [source, destination],
      moveTo: destination,
    };
    const receipts = new BatchReceipts(inputs, cwd, false, (path) => join(cwd, path));
    receipts.warnings(0, ["  parent sync failed  ", "   "]);
    const publishError = new PublicationError(
      "rename failed",
      [source],
      [destination, destination],
    );
    const failure = receipts.publicationFailure(publishError, 0, [0], new Map([[0, plan]]));

    assert.deepEqual(receipts.completedWarnings(), ["  parent sync failed  ", "   "]);
    assert.doesNotMatch(failure.message, /Earlier warnings from completed files/);
    assert.match(
      failure.message,
      /\nWarnings from partially committed files: parent sync failed\.$/,
    );
    assert.equal(
      failure.message.split("\n").find((line) => line.startsWith("Uncertain paths:")),
      `Uncertain paths: ${destination}`,
    );

    // failedExecution must not append a duplicate warning when message already includes it normalized.
    const executed = failedExecution(failure, false, [], cwd);
    assert.equal(executed.summary.split("parent sync failed.").length - 1, 1);
    assert.doesNotMatch(executed.summary, /\n\nWarnings:/);

    // When a BatchPublicationError message omits the warning, failedExecution surfaces it once.
    const bareFailure = new BatchPublicationError(
      "rename failed",
      failure.details,
      failure.partiallyCommittedMoves,
    );
    const bareExecuted = failedExecution(bareFailure, false, [], cwd);
    assert.match(bareExecuted.summary, /\n\nWarnings: parent sync failed\.$/);
  },
);

nodeTest("publicationFailure annotates unchanged completed files", () => {
  const cwd = "/work";
  const inputs: readonly MutationInput[] = [
    { kind: "write", path: "same.txt", content: "x\n", mode: "replace" },
    { kind: "write", path: "fail.txt", content: "y\n", mode: "replace" },
  ];
  const plans = new Map<number, ReceiptPlan>([
    [
      0,
      {
        inputPath: "/work/same.txt",
        displayPath: "same.txt",
        operation: "no_change",
        matches: [],
        bytesBefore: 2,
        bytesAfter: 2,
        committedPaths: ["/work/same.txt"],
      },
    ],
    [
      1,
      {
        inputPath: "/work/fail.txt",
        displayPath: "fail.txt",
        operation: "rewrite",
        matches: [],
        bytesBefore: 2,
        bytesAfter: 2,
        committedPaths: ["/work/fail.txt"],
      },
    ],
  ]);
  const receipts = new BatchReceipts(inputs, cwd, false, (path) => join(cwd, path));
  const unchangedPlan = plans.get(0);
  assert(unchangedPlan !== undefined);
  receipts.complete(0, unchangedPlan);
  const failure = receipts.publicationFailure(new Error("commit failed"), 1, [1], plans);
  assert.match(failure.message, /Completed: same\.txt \(unchanged\)\n/);
  assert.match(failure.message, /Failed or uncertain: fail\.txt\n/);
});

nodeTest(
  "single-file pre-commit replacement preparation failure does not claim publication started",
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const target = join(directory, "single.txt");
      await writeFile(target, "before\n");
      const originalMkdir = nodeFs.promises.mkdir;
      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              if (basename(filePath(args[0])).startsWith(".pi-apply-edits-")) {
                throw Object.assign(new Error("forced staging failure"), { code: "EACCES" });
              }
              return originalMkdir(...args);
            },
          );
        },
        async (module) => {
          const result = await module.writeFiles(
            { files: [{ path: "single.txt", content: "after\n", mode: "replace" }] },
            directory,
          );
          assert.match(result.details.error ?? "", /^files\[0\]: .*No changes were written\.$/);
          assert.doesNotMatch(result.details.error ?? "", /failed while publishing after 0/);
          assert.deepEqual(result.details.modifiedFiles, []);
          assert.deepEqual(
            result.details.files.map((file) => file.status),
            ["failed"],
          );
        },
      );
      assert.equal(await readFile(target, "utf8"), "before\n");
    });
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
  "fillReplacements continues past no_change and failed plans while respecting create barriers",
  { skip: process.platform === "android" },
  async () => {
    await inTemporaryDirectory(async (directory) => {
      const canonical = await realpath(directory);
      const dirA = join(canonical, "dir-a");
      const dirB = join(canonical, "dir-b");
      const dirC = join(canonical, "dir-c");
      await Promise.all([dirA, dirB, dirC].map((dir) => mkdir(dir)));
      await Promise.all([
        writeFile(join(dirA, "a.txt"), "old\n"),
        writeFile(join(dirB, "same.txt"), "same\n"),
        writeFile(join(dirC, "c.txt"), "old\n"),
      ]);

      const originalMkdir = nodeFs.promises.mkdir;
      let holdA: PromiseWithResolvers<void> | undefined;
      let stagedA: PromiseWithResolvers<void> | undefined;
      let stagedC: PromiseWithResolvers<void> | undefined;
      let dirCStaged = false;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              const target = filePath(args[0]);
              const parent = dirname(target);
              if (basename(target).startsWith(".pi-apply-edits-")) {
                if (parent === dirA && holdA !== undefined) {
                  stagedA?.resolve();
                  await holdA.promise;
                } else if (parent === dirC) {
                  dirCStaged = true;
                  stagedC?.resolve();
                }
              }
              return originalMkdir(...args);
            },
          );
        },
        async (module) => {
          const waitFor = async (promise: Promise<void>, label: string): Promise<void> => {
            const timeout = new AbortController();
            try {
              await Promise.race([
                promise,
                delay(3000, undefined, { signal: timeout.signal }).then(() => {
                  throw new Error(`timeout: ${label}`);
                }),
              ]);
            } finally {
              timeout.abort();
            }
          };

          // 1. no_change slot between two replacements: c.txt enters staging while a.txt is gated.
          holdA = Promise.withResolvers();
          stagedC = Promise.withResolvers();
          const withNoChange = module.writeFiles(
            {
              files: [
                { path: "dir-a/a.txt", content: "new-a\n", mode: "replace" },
                { path: "dir-b/same.txt", content: "same\n", mode: "replace" },
                { path: "dir-c/c.txt", content: "new-c\n", mode: "replace" },
              ],
            },
            canonical,
          );
          try {
            await waitFor(stagedC.promise, "c.txt must stage speculatively past no_change");
          } finally {
            holdA.resolve();
          }
          const noChangeResult = await withNoChange;
          assert.equal(noChangeResult.details.error, undefined, noChangeResult.summary);

          // 2. Failed plan slot (undefined in plans) between two replacements: c.txt still stages.
          holdA = Promise.withResolvers();
          stagedC = Promise.withResolvers();
          const withFailedPlan = module.writeFiles(
            {
              files: [
                { path: "dir-a/a.txt", content: "failed-plan-a\n", mode: "replace" },
                { path: "dir-b/missing.txt", content: "nope\n", mode: "replace" },
                { path: "dir-c/c.txt", content: "failed-plan-c\n", mode: "replace" },
              ],
            },
            canonical,
          );
          try {
            await waitFor(stagedC.promise, "c.txt must stage speculatively past failed plan");
          } finally {
            holdA.resolve();
          }
          const failedPlanResult = await withFailedPlan;
          assert.match(failedPlanResult.details.error ?? "", /Applied 2\/3 files/);

          // 3. Create barrier between two replacements: c.txt must NOT stage while a.txt is gated.
          holdA = Promise.withResolvers();
          stagedA = Promise.withResolvers();
          stagedC = undefined;
          dirCStaged = false;
          const withBarrier = module.writeFiles(
            {
              files: [
                { path: "dir-a/a.txt", content: "barrier-a\n", mode: "replace" },
                { path: "dir-b/created.txt", content: "created\n", mode: "create" },
                { path: "dir-c/c.txt", content: "barrier-c\n", mode: "replace" },
              ],
            },
            canonical,
          );
          try {
            await waitFor(stagedA.promise, "a.txt reaches staging");
            await delay(30);
            assert.equal(dirCStaged, false, "create barrier must block speculative staging");
          } finally {
            holdA.resolve();
          }
          const barrierResult = await withBarrier;
          assert.equal(barrierResult.details.error, undefined, barrierResult.summary);
          assert.equal(dirCStaged, true);
        },
      );
      assert.equal(await readFile(join(dirA, "a.txt"), "utf8"), "barrier-a\n");
      assert.equal(await readFile(join(dirC, "c.txt"), "utf8"), "barrier-c\n");
      assert.equal(await readFile(join(dirB, "created.txt"), "utf8"), "created\n");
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

nodeTest(
  "errorMessage formats AggregateError members while preserving empty Error messages",
  () => {
    assert.equal(
      errorMessage(new AggregateError([new Error("e1"), new Error("e2")])),
      "AggregateError: e1; e2",
    );
    assert.equal(
      errorMessage(new AggregateError([new Error("e1"), new Error("e2")], "outer")),
      "outer: e1; e2",
    );
    assert.equal(errorMessage(new AggregateError([], "outer")), "outer");
    assert.equal(errorMessage(new AggregateError([])), "");
    assert.equal(errorMessage(new Error("")), "");
    assert.equal(errorMessage(new TypeError()), "");

    const cyclic = new AggregateError([]);
    cyclic.errors.push(cyclic);
    assert.equal(errorMessage(cyclic), "AggregateError: AggregateError");
  },
);
