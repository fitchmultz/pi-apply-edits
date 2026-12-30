import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
import { PublicationError, errorMessage, type MutationInput } from "../src/editing/contracts.ts";
import {
  BatchPublicationError,
  BatchReceipts,
  failedExecution,
  joinWarnings,
  stripNoWritesSuffix,
  type ReceiptPlan,
} from "../src/editing/receipts.ts";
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

nodeTest(
  "a failed respelling discloses the whitespace correction committed at the source",
  async (t) => {
    await inTemporaryDirectory(async (directory) => {
      const source = join(directory, "lower");
      const destination = join(directory, "LOWER");
      await writeFile(source, "  old\n");
      const caseInsensitive =
        nodeFs.statSync(source).ino ===
        nodeFs.statSync(destination, { throwIfNoEntry: false })?.ino;
      if (!caseInsensitive) {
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
