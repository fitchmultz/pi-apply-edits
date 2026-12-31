import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { chmod, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  writeFiles,
  replaceTextInFiles,
  type EditingExecution,
  type WriteFilesRequest,
  type ReplaceTextRequest,
} from "../src/apply-edits.ts";
import { withRacingFileSystem } from "./racing.ts";
import { assertFailure, inTemporaryDirectory } from "./editing-support.ts";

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
          { skip: process.getuid === undefined || process.getuid() === 0 },
          async () => {
            const result = await replaceTextInFiles(request, directory);
            assert.match(result.details.error ?? "", /readable and writable/);
            assert.deepEqual(result.details.modifiedFiles, []);
            assert.equal(result.details.files[0]?.status, "failed");
            assert.equal(await readFile(path, "utf8"), "before\n");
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
