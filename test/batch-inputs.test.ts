import assert from "node:assert/strict";
import { readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  writeFiles,
  replaceTextInFiles,
  type WriteFilesRequest,
  type ReplaceTextRequest,
  type TargetedEdit,
} from "../src/apply-edits.ts";
import { type ReadonlyApplyEditsBatchDetails, MAX_BATCH_FILES } from "../src/editing/contracts.ts";
import { inTemporaryDirectory } from "./editing-support.ts";
import { createEditingTools } from "../src/tools.ts";

nodeTest("malformed raw write requests return no-write receipts", async () => {
  await inTemporaryDirectory(async (directory) => {
    const file = { path: "file", content: "after\n", mode: "replace" } as const;
    await writeFile(join(directory, file.path), "before\n");
    for (const [rawFiles, error, expectedFiles] of [
      ["not-an-array", /files must be an array/, []],
      [[null], /File mutation input must be an object/, []],
      [
        [
          { ...file, mode: "invalid" },
          { ...file, path: "second", mode: "create" },
        ],
        /mode must be/,
        ["file", "second"],
      ],
    ] as const) {
      const request: WriteFilesRequest = { files: [] };
      Object.defineProperty(request, "files", { value: rawFiles });
      const result = await writeFiles(request, directory);
      assert.match(result.details.error ?? "", error);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(
        result.details.files.map((entry) => [basename(entry.path), entry.status]),
        expectedFiles.map((path) => [path, "unattempted"]),
      );
    }
    for (const [content, error] of [
      ["\0", /NUL/],
      ["\ud800", /valid Unicode/],
    ] as const) {
      const result = await writeFiles(
        { files: [{ ...file, content, preserveFormatting: false }] },
        directory,
      );
      assert.match(result.details.error ?? "", error);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.equal(result.details.files[0]?.status, "unattempted");
    }
    assert.equal(await readFile(join(directory, file.path), "utf8"), "before\n");
    assert.deepEqual(await readdir(directory), [file.path]);
  });
});

nodeTest(
  "write argument preparation coerces preview but leaves rewrite formatting validation to execution",
  async () => {
    const tool = createEditingTools().find((candidate) => candidate.name === "write_files");
    assert(tool?.prepareArguments);
    const prepared = tool.prepareArguments({
      files: [{ path: "file", content: "after", mode: "create", preserveFormatting: "false" }],
      preview: "0",
    });
    assert.partialDeepStrictEqual(prepared, {
      files: [{ preserveFormatting: "false" }],
      preview: false,
    });

    await inTemporaryDirectory(async (directory) => {
      const file = { path: "file", content: "after", mode: "create" as const };
      Object.defineProperty(file, "preserveFormatting", { value: "false" });
      const result = await writeFiles({ files: [file] }, directory);
      assert.match(result.details.error ?? "", /preserveFormatting must be a boolean/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.equal(result.details.files[0]?.status, "unattempted");
      assert.deepEqual(await readdir(directory), []);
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
      ["TRUE", true],
      [1, true],
      ["false", false],
      [0, false],
      [null, false],
    ] as const) {
      await writeFile(path, "old\n");
      const result = await replaceTextInFiles(withRawPreview({ files }, preview), directory);
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(result.details.preview ?? false, expected);
      assert.equal(await readFile(path, "utf8"), expected ? "old\n" : "new\n");
    }
    await writeFile(path, "old\n");
    for (const preview of ["yes", 2, []]) {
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

nodeTest("batch parsing uses the same getter values for validation and mutation", async () => {
  await inTemporaryDirectory(async (cwd) => {
    const path = join(cwd, "file");
    const other = join(cwd, "other");
    await writeFile(path, "before");
    await writeFile(other, "before");
    let reads = 0;
    const first = (value: string, next: string) => (++reads <= 1 ? value : next);
    let oldReads = 0;
    let newReads = 0;
    const edited = await replaceTextInFiles(
      {
        files: [
          {
            get path() {
              return first(path, other);
            },
            get edits() {
              return [
                {
                  get oldText() {
                    return ++oldReads === 1 ? "before" : "wrong";
                  },
                  get newText() {
                    return ++newReads === 1 ? "after" : "wrong";
                  },
                },
              ];
            },
          },
        ],
      },
      cwd,
    );
    assert.equal(edited.details.error, undefined);
    assert.equal(edited.details.files[0]?.status, "applied");
    assert.equal(await readFile(path, "utf8"), "after");
    assert.equal(await readFile(other, "utf8"), "before");
    let contentReads = 0;
    const written = await writeFiles(
      {
        files: [
          {
            path,
            mode: "replace",
            get content() {
              return ++contentReads === 1 ? "fresh" : "wrong";
            },
          },
        ],
      },
      cwd,
    );
    assert.equal(written.details.error, undefined);
    assert.equal(written.details.files[0]?.status, "applied");
    assert.equal(await readFile(path, "utf8"), "fresh");
    assert.equal(contentReads, 1);
  });
});

nodeTest(
  "oversized batches retain all unreached evidence without reading edit getters",
  async () => {
    let reads = 0;
    const files = Array.from({ length: MAX_BATCH_FILES + 1 }, (_, index) => ({
      path: `file-${index}`,
      get edits(): TargetedEdit[] {
        reads++;
        throw new Error("batch capacity must be checked before this getter");
      },
    }));
    await inTemporaryDirectory(async (cwd) => {
      const result = await replaceTextInFiles({ files, preview: true }, cwd);
      assert.match(result.details.error ?? "", /files must contain 1–64 entries/);
      assert.equal(result.details.preview, true);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.equal(result.details.files.length, files.length);
      assert(
        result.details.files.every(
          (file) => file.status === "unattempted" && file.editsRequested === 0,
        ),
      );
      assert.equal(reads, 0);
    });
  },
);
