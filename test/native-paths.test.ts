import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import * as pi from "@earendil-works/pi-coding-agent";
import { applyPatchToFiles, replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import { setDefaultMutationQueueAdapter } from "../src/editing/queue.ts";
import { planNewFile, publishNewFile } from "../src/file-system.ts";
import {
  assertFileAddress,
  discoverProspectiveDirectory,
  operationPath,
  prospectiveTarget,
} from "../src/native-path.ts";
import { createEditingTools } from "../src/tools.ts";

setDefaultMutationQueueAdapter(pi);

async function fixture(t: nodeTest.TestContext) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-native-paths-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "actual", "inner"), { recursive: true });
  await symlink("actual/inner", join(cwd, "link"));
  await writeFile(join(cwd, "actual", "target"), "native\n");
  await writeFile(join(cwd, "target"), "lexical\n");
  return cwd;
}

nodeTest("write_files follows native symlink/.. traversal", async (t) => {
  const cwd = await fixture(t);
  const result = await writeFiles(
    { files: [{ path: "link/../target", content: "changed\n", mode: "replace" }] },
    cwd,
  );
  assert.equal(result.details.error, undefined, result.summary);
  assert.equal(await readFile(`${cwd}/link/../target`, "utf8"), "changed\n");
  assert.equal(await readFile(join(cwd, "target"), "utf8"), "lexical\n");
  assert.deepEqual(result.details.modifiedFiles, [join(cwd, "actual", "target")]);
});

nodeTest(
  "patch admission preserves native header addresses through preview and execution",
  async (t) => {
    const cwd = await fixture(t);
    const tools = createEditingTools(() => cwd);
    const input =
      "*** Begin Patch\n*** Update File: link/../target\n@@\n-native\n+changed\n*** End Patch";
    async function verifyPatchAdmission(preview: boolean): Promise<void> {
      const tool = tools.find((candidate) => candidate.name === "apply_patch");
      assert(tool?.prepareArguments);
      const prepared = tool.prepareArguments({ input, preview });
      assert("input" in prepared && typeof prepared.input === "string");
      assert(prepared.input.includes(`${cwd}/link/../target`));
      const result = await applyPatchToFiles(prepared.input, cwd, prepared.preview === true);
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(
        await readFile(join(cwd, "actual", "target"), "utf8"),
        preview ? "native\n" : "changed\n",
      );
      assert.equal(await readFile(join(cwd, "target"), "utf8"), "lexical\n");
    }
    for (const preview of [true, false]) {
      await verifyPatchAdmission(preview);
    }
  },
);

for (const kind of ["replace", "patch"] as const) {
  nodeTest(
    `${kind} previews and edits native paths without changing Unicode or formatting`,
    async (t) => {
      const cwd = await fixture(t);
      const name = "a\u00a0b";
      await writeFile(join(cwd, "actual", name), "\uFEFFbefore\r\nuntouched\n");
      await writeFile(join(cwd, "actual", "a b"), "neighbor");
      const path = `link/../${name}`;
      const edit = (preview: boolean) =>
        kind === "replace"
          ? replaceTextInFiles(
              { preview, files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
              cwd,
            )
          : applyPatchToFiles(
              `*** Begin Patch\n*** Update File: ${path}\n@@\n-before\n+after\n*** End Patch`,
              cwd,
              preview,
            );
      const preview = await edit(true);
      assert.equal(preview.details.error, undefined, preview.summary);
      assert(preview.summary.includes(path));
      assert.deepEqual(preview.details.modifiedFiles, []);
      assert.equal(
        await readFile(join(cwd, "actual", name), "utf8"),
        "\uFEFFbefore\r\nuntouched\n",
      );
      const result = await edit(false);
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(await readFile(join(cwd, "actual", name), "utf8"), "\uFEFFafter\r\nuntouched\n");
      assert.equal(await readFile(join(cwd, "actual", "a b"), "utf8"), "neighbor");
    },
  );
}

nodeTest(
  "invalid traversal and missing/.. replacements never write a lexical neighbor",
  async (t) => {
    const cwd = await fixture(t);
    await symlink("target/", join(cwd, "slash-link"));
    await symlink("target/../target", join(cwd, "dotdot-link"));
    async function verifyInvalidTraversal(path: string): Promise<void> {
      const result = await writeFiles(
        { files: [{ path, content: "wrong", mode: "replace" }] },
        cwd,
      );
      assert(result.details.error !== undefined && result.details.error.length > 0, path);
      assert.deepEqual(result.details.modifiedFiles, [], path);
      assert.equal(await readFile(join(cwd, "target"), "utf8"), "lexical\n");
    }
    for (const path of [
      "target/../target",
      "target/",
      "missing/../target",
      "slash-link",
      "dotdot-link",
    ]) {
      await verifyInvalidTraversal(path);
    }
    await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
  },
);

for (const operation of ["delete", "move"] as const) {
  nodeTest(
    `${operation} traverses parents natively but preserves final symlink entry semantics`,
    async (t) => {
      const cwd = await fixture(t);
      await symlink("target", join(cwd, "actual", "entry"));
      await symlink("target", join(cwd, "entry"));
      const source = "link/../entry";
      const patch =
        operation === "delete"
          ? `*** Delete File: ${source}`
          : `*** Update File: ${source}\n*** Move to: link/../moved`;
      const result = await applyPatchToFiles(`*** Begin Patch\n${patch}\n*** End Patch`, cwd);
      assert.equal(result.details.error, undefined, result.summary);
      await assert.rejects(lstat(join(cwd, "actual", "entry")), /ENOENT/);
      assert.equal(await readlink(join(cwd, "entry")), "target");
      assert.equal(await readFile(join(cwd, "actual", "target"), "utf8"), "native\n");
      if (operation === "move") {
        // Exhaustive native entry variants preserve the moved symlink or forbid a delete-only destination.
        // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
        assert.equal(await readlink(join(cwd, "actual", "moved")), "target");
      } else {
        // Exhaustive native entry variants must not create a destination during deletion.
        // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
        await assert.rejects(lstat(join(cwd, "actual", "moved")), /ENOENT/);
      }
    },
  );
}

nodeTest(
  "public physical lock holds a native-addressed batch through callback completion",
  { timeout: 5000 },
  async (t) => {
    const cwd = await fixture(t);
    const physical = join(cwd, "actual", "target");
    const lexical = join(cwd, "target");
    const pending = await pi.withFileMutationQueue(physical, async () => {
      // Discovery looks up link/../target. Only Pi's queue gets the resolved physical path.
      const requested: PromiseWithResolvers<void> = Promise.withResolvers();
      const original = nodeFs.promises.realpath;
      const lookup = t.mock.method(
        nodeFs.promises,
        "realpath",
        async (...args: Readonly<Parameters<typeof original>>) => {
          const result = await original(...args);
          if (args[0] === physical) {
            requested.resolve();
          }
          return result;
        },
      );
      syncBuiltinESMExports();
      try {
        const batch = writeFiles(
          {
            files: [
              { path: "link/../target", content: "changed", mode: "replace" },
              { path: "target", content: "second", mode: "replace" },
            ],
          },
          cwd,
        );
        await Promise.race([
          requested.promise,
          batch.then((result) => {
            throw new Error(
              `Batch finished before requesting its physical lock: ${result.summary}`,
            );
          }),
        ]);
        assert.equal(await readFile(physical, "utf8"), "native\n");
        assert.equal(await readFile(lexical, "utf8"), "lexical\n");
        // A later reader on this very key must see both writes when it acquires the lock.
        const observed = pi.withFileMutationQueue(physical, () =>
          Promise.all([readFile(physical, "utf8"), readFile(lexical, "utf8")]),
        );
        return { batch, observed };
      } finally {
        lookup.mock.restore();
        syncBuiltinESMExports();
      }
    });
    const result = await pending.batch;
    assert.equal(result.details.error, undefined, result.summary);
    assert.deepEqual(await pending.observed, ["changed", "second"]);
  },
);

nodeTest(
  "prospective native aliases deduplicate before nested queue acquisition",
  { timeout: 3000 },
  async (t) => {
    const cwd = await fixture(t);
    async function verifyProspectiveAlias(path: string): Promise<void> {
      const result = await writeFiles(
        {
          files: [
            { path, content: "first", mode: "create" },
            { path: "actual/new", content: "second", mode: "create" },
          ],
        },
        cwd,
      );
      assert.match(result.summary, /same file/);
      assert.deepEqual(result.details.modifiedFiles, []);
      await assert.rejects(lstat(join(cwd, "actual", "new")), /ENOENT/);
      await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
    }
    for (const path of ["link/../new", "missing/../link/../new"]) {
      await verifyProspectiveAlias(path);
    }
  },
);

for (const destination of ["created", "new/created"]) {
  nodeTest(
    `create preserves missing/.. traversal before an existing symlink: ${destination}`,
    async (t) => {
      const cwd = await fixture(t);
      const path = `missing/deeper/../../link/../${destination}`;
      const request = { files: [{ path, content: "created", mode: "create" as const }] };
      const preview = await writeFiles({ ...request, preview: true }, cwd);
      assert.equal(preview.details.error, undefined, preview.summary);
      await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
      const result = await writeFiles(request, cwd);
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(await readFile(`${cwd}/${path}`, "utf8"), "created");
      assert.equal(await readFile(join(cwd, "actual", destination), "utf8"), "created");
      assert((await lstat(join(cwd, "missing", "deeper"))).isDirectory());
    },
  );
}

nodeTest(
  "prospective creates refuse existing referents without publishing traversal directories",
  async (t) => {
    const cwd = await fixture(t);
    const result = await writeFiles(
      { files: [{ path: "missing/../link/../target", content: "wrong", mode: "create" }] },
      cwd,
    );
    assert(result.details.error !== undefined && result.details.error.length > 0);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.equal(await readFile(join(cwd, "actual", "target"), "utf8"), "native\n");
    await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
  },
);

nodeTest(
  "batch planning failure and cancellation leave prospective traversal directories untouched",
  async (t) => {
    const cwd = await fixture(t);
    const first = { path: "missing/../link/../created", content: "new", mode: "create" as const };
    // A filesystem-level parent failure (creating beneath a regular file) stays batch-fatal.
    const failed = await writeFiles(
      { files: [first, { path: "actual/target/child", content: "bad", mode: "create" }] },
      cwd,
    );
    assert(failed.details.error !== undefined && failed.details.error.length > 0);
    const controller = new AbortController();
    const cancelled = await writeFiles({ files: [first] }, cwd, controller.signal, (summary) => {
      if (summary.startsWith("Publishing")) {
        controller.abort();
      }
    });
    assert.match(cancelled.summary, /aborted/);
    for (const result of [failed, cancelled]) {
      assert.deepEqual(result.details.modifiedFiles, []);
    }
    await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
    await assert.rejects(lstat(join(cwd, "actual", "created")), /ENOENT/);
  },
);

nodeTest(
  "overlapping auxiliary traversal and staged roots fail before any batch write",
  async (t) => {
    const cwd = await fixture(t);
    async function verifyRootOverlap(first: string): Promise<void> {
      const result = await writeFiles(
        {
          files: [
            { path: "missing/deeper/../../link/../created", content: "first", mode: "create" },
            { path: first, content: "second", mode: "create" },
          ],
        },
        cwd,
      );
      assert.match(result.summary, /traversal directory.*Split.*calls/s);
      assert.deepEqual(result.details.modifiedFiles, []);
      await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
      await assert.rejects(lstat(join(cwd, "actual", "created")), /ENOENT/);
    }
    for (const first of ["missing/file", "missing"]) {
      await verifyRootOverlap(first);
    }
  },
);

nodeTest(
  "independent traversal directories and ordinary shared-root batches stay supported",
  async (t) => {
    const cwd = await fixture(t);
    const files = [
      "missing/../link/../new/a",
      "missing/../link/../new/b",
      "other/traverse/../child",
    ].map((path) => ({ path, content: path, mode: "create" as const }));
    const result = await writeFiles({ files }, cwd);
    assert.equal(result.details.error, undefined, result.summary);
    await Promise.all(
      files.map(async (file) => {
        assert.equal(await readFile(`${cwd}/${file.path}`, "utf8"), file.content);
      }),
    );
  },
);

nodeTest("a replaced auxiliary directory parent fails before publication", async (t) => {
  const cwd = await fixture(t);
  const path = `${cwd}/link/missing/../../created`;
  const plan = await planNewFile(path);
  await assert.rejects(
    publishNewFile(path, Buffer.from("created"), undefined, plan, {
      beforeFilePublish: async () => {
        await rename(join(cwd, "actual", "inner"), join(cwd, "actual", "saved"));
        await mkdir(join(cwd, "actual", "inner"));
      },
    }),
    /changed identity/,
  );
  await assert.rejects(lstat(join(cwd, "actual", "inner", "missing")), /ENOENT/);
  await assert.rejects(lstat(join(cwd, "actual", "created")), /ENOENT/);
});

nodeTest(
  "auxiliary directory permissions fail during batch planning",
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const cwd = await fixture(t);
    const readonly = join(cwd, "readonly");
    await mkdir(readonly, { mode: 0o555 });
    try {
      await assert.rejects(mkdir(join(readonly, "missing")), { code: "EACCES" });
      const preview = await writeFiles(
        {
          preview: true,
          files: [{ path: "readonly/missing/../../out", content: "preview", mode: "create" }],
        },
        cwd,
      );
      assert.equal(preview.details.error, undefined, preview.summary);
      assert.deepEqual(preview.details.modifiedFiles, []);
      const result = await writeFiles(
        {
          files: [
            { path: "target", content: "must not change", mode: "replace" },
            { path: "readonly/missing/../../out", content: "must not appear", mode: "create" },
          ],
        },
        cwd,
      );
      assert(result.details.error !== undefined && result.details.error.length > 0, result.summary);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.equal(await readFile(join(cwd, "target"), "utf8"), "lexical\n");
      await assert.rejects(lstat(join(cwd, "out")), /ENOENT/);
    } finally {
      await chmod(readonly, 0o755);
    }
  },
);

nodeTest(
  "late traversal permission failure cannot enter the hard-link fallback",
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const cwd = await fixture(t);
    const readonly = join(cwd, "readonly");
    await mkdir(readonly);
    const path = `${cwd}/readonly/missing/../../out`;
    const plan = await planNewFile(path);
    try {
      await assert.rejects(
        publishNewFile(path, Buffer.from("must not appear"), undefined, plan, {
          beforeFilePublish: () => chmod(readonly, 0o555),
        }),
        /EACCES|writable/,
      );
      await assert.rejects(lstat(join(cwd, "out")), /ENOENT/);
      await assert.rejects(lstat(join(readonly, "missing")), /ENOENT/);
    } finally {
      await chmod(readonly, 0o755);
    }
  },
);

nodeTest("failed publication cleans only owned prospective traversal directories", async (t) => {
  const cwd = await fixture(t);
  const path = `${cwd}/missing/../link/../created`;
  const plan = await planNewFile(path);
  const controller = new AbortController();
  const originalMkdir = nodeFs.promises.mkdir;
  const mock = t.mock.method(
    nodeFs.promises,
    "mkdir",
    async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
      const result = await originalMkdir(...args);
      if (String(args[0]) === join(cwd, "missing")) {
        controller.abort();
      }
      return result;
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      publishNewFile(path, Buffer.from("created"), controller.signal, plan),
      /aborted/,
    );
    assert(
      controller.signal.aborted,
      "cancellation followed actual traversal directory publication",
    );
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
  await assert.rejects(lstat(join(cwd, "actual", "created")), /ENOENT/);
});

nodeTest(
  "leading ~ and ~/ expand to the home directory across apply_patch, replace_text, and write_files",
  async (t) => {
    const cwd = await fixture(t);
    const home = await realpath(await mkdtemp(join(tmpdir(), "pi-tilde-home-")));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    t.after(async () => {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      await rm(home, { recursive: true, force: true });
    });

    await mkdir(join(home, "actual", "inner"), { recursive: true });
    await symlink("actual/inner", join(home, "link"));

    const [patchTool, replaceTool, writeTool] = createEditingTools(() => cwd);
    assert(
      patchTool.prepareArguments && replaceTool.prepareArguments && writeTool.prepareArguments,
    );

    const preparedWrite = writeTool.prepareArguments({
      files: [{ path: "~/link/../probe.txt", content: "v1\n", mode: "create" }],
    });
    const created = await writeFiles(preparedWrite, cwd);
    assert.equal(created.details.error, undefined, created.summary);
    assert.equal(await readFile(join(home, "actual", "probe.txt"), "utf8"), "v1\n");

    const preparedReplace = replaceTool.prepareArguments({
      files: [{ path: "~/actual/probe.txt", edits: [{ oldText: "v1", newText: "v2" }] }],
    });
    const replaced = await replaceTextInFiles(preparedReplace, cwd);
    assert.equal(replaced.details.error, undefined, replaced.summary);
    assert.equal(await readFile(join(home, "actual", "probe.txt"), "utf8"), "v2\n");

    const preparedPatch = patchTool.prepareArguments({
      input:
        "*** Begin Patch\n" +
        "*** Update File: ~/actual/probe.txt\n" +
        "*** Move to: ~/moved.txt\n" +
        "@@\n" +
        "-v2\n" +
        "+v3\n" +
        "*** Add File: ~/added.txt\n" +
        "+added\n" +
        "*** End Patch",
    });
    const patched = await applyPatchToFiles(preparedPatch.input, cwd);
    assert.equal(patched.details.error, undefined, patched.summary);
    assert.equal(await readFile(join(home, "moved.txt"), "utf8"), "v3\n");
    assert.equal(await readFile(join(home, "added.txt"), "utf8"), "added\n");

    const deleted = await applyPatchToFiles(
      "*** Begin Patch\n*** Delete File: ~/added.txt\n*** End Patch",
      cwd,
    );
    assert.equal(deleted.details.error, undefined, deleted.summary);
    await assert.rejects(lstat(join(home, "added.txt")), /ENOENT/);

    const bareHome = await writeFiles(
      { files: [{ path: "~", content: "directory", mode: "create" }] },
      cwd,
    );
    assert(bareHome.details.error !== undefined && bareHome.details.error.length > 0);
    await assert.rejects(lstat(join(cwd, "~")), /ENOENT/);

    const literalLocal = await writeFiles(
      { files: [{ path: "./~/local.txt", content: "local\n", mode: "create" }] },
      cwd,
    );
    assert.equal(literalLocal.details.error, undefined, literalLocal.summary);
    assert.equal(await readFile(join(cwd, "~", "local.txt"), "utf8"), "local\n");

    await symlink("~/local.txt", join(cwd, "tilde-target-link"));
    const linkBatch = await writeFiles(
      {
        files: [
          { path: "tilde-target-link", content: "via-link\n", mode: "replace" },
          { path: "./~/other.txt", content: "other\n", mode: "create" },
        ],
      },
      cwd,
    );
    assert.equal(linkBatch.details.error, undefined, linkBatch.summary);
    assert.equal(await readFile(join(cwd, "~", "local.txt"), "utf8"), "via-link\n");
  },
);

nodeTest(
  "file:// URLs decode segment-wise without collapsing .. and strip raw query/fragment",
  async (t) => {
    const cwd = await fixture(t);
    assert.equal(operationPath(`file://${cwd}/link/../target`, cwd), `${cwd}/link/../target`);
    assert.equal(operationPath(`file://${cwd}/link/%2e%2e/target`, cwd), `${cwd}/link/../target`);
    assert.equal(
      operationPath(`file://localhost${cwd}/link/%2e%2e/target`, cwd),
      `${cwd}/link/../target`,
    );
    // Raw URL queries and fragments are stripped before path parsing/decoding
    assert.equal(operationPath(`file://${cwd}/a%20b?query=1`, cwd), `${cwd}/a b`);
    assert.equal(operationPath(`file://${cwd}/a#section`, cwd), `${cwd}/a`);
    assert.equal(operationPath(`file://${cwd}/a#/../b`, cwd), `${cwd}/a`);
    assert.equal(
      operationPath(`file://${cwd}/link/%2e%2e/target?q=1#L2`, cwd),
      `${cwd}/link/../target`,
    );
    // Percent-encoded # and ? decode to literal filename characters
    assert.equal(operationPath(`file://${cwd}/a%23section`, cwd), `${cwd}/a#section`);
    assert.equal(operationPath(`file://${cwd}/a%3Fq=1`, cwd), `${cwd}/a?q=1`);
    assert.equal(operationPath("file://localhost", cwd), "/");
    assert.equal(operationPath("file://LOCALHOST", cwd), "/");
    assert.equal(operationPath("file://localhost?q=1#frag", cwd), "/");
    assert.throws(
      () => assertFileAddress(operationPath("file://localhost", cwd)),
      /Target is a directory path, not a regular file/,
    );
    // Decoded %00 propagates NUL so text validation rejects it instead of creating a literal relative path
    assert.equal(operationPath(`file://${cwd}/a%00b`, cwd), `${cwd}/a\0b`);
    const nulResult = await writeFiles(
      { files: [{ path: `file://${cwd}/a%00b`, content: "bad", mode: "create" }] },
      cwd,
    );
    assert.match(nulResult.details.error ?? "", /path cannot contain NUL bytes/);
    // Encoded slash and non-local hosts remain literal relative paths
    assert.equal(operationPath(`file://${cwd}/a%2Fb`, cwd), `${cwd}/file://${cwd}/a%2Fb`);
    assert.equal(operationPath(`file://remote${cwd}/a`, cwd), `${cwd}/file://remote${cwd}/a`);

    // Windows drive forms (file://C:/..., file:///C|/...) match Node fileURLToPath without collapsing ..
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    assert(originalPlatform);
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      assert.equal(operationPath("file://C:/dir/file", "C:\\work"), "C:\\dir\\file");
      assert.equal(operationPath("file:///C:/dir/file", "C:\\work"), "C:\\dir\\file");
      assert.equal(operationPath("file:///C|/dir/file", "C:\\work"), "C:\\dir\\file");
      assert.equal(operationPath("file://localhost/C|/dir/file", "C:\\work"), "C:\\dir\\file");
      assert.equal(
        operationPath("file://C:/dir/link/%2e%2e/file", "C:\\work"),
        "C:\\dir\\link\\..\\file",
      );
    } finally {
      Object.defineProperty(process, "platform", originalPlatform);
    }

    // End-to-end write via file:// URL with %2e%2e follows native symlink/.. traversal
    const result = await writeFiles(
      {
        files: [
          { path: `file://${cwd}/link/%2e%2e/target`, content: "via-url\n", mode: "replace" },
        ],
      },
      cwd,
    );
    assert.equal(result.details.error, undefined, result.summary);
    assert.equal(await readFile(join(cwd, "actual", "target"), "utf8"), "via-url\n");
    assert.equal(await readFile(join(cwd, "target"), "utf8"), "lexical\n");
  },
);

nodeTest(
  "prospectiveTarget rejects traversal beneath an existing regular file with ENOTDIR",
  async (t) => {
    const cwd = await fixture(t);
    const existingFile = join(cwd, "target");
    await assert.rejects(prospectiveTarget(`${existingFile}/../other`), { code: "ENOTDIR" });
    await assert.rejects(prospectiveTarget(`${existingFile}/a/b`), { code: "ENOTDIR" });
  },
);

nodeTest(
  "assertFileAddress rejects empty, root, drive, extended-drive, and UNC share roots",
  () => {
    for (const invalid of [
      "",
      "/",
      "C:",
      "\\\\?\\C:",
      "\\\\?\\C:\\",
      "\\\\server\\share",
      "\\\\?\\UNC\\server\\share",
      "/tmp/dir/",
      "/tmp/.",
      "/tmp/..",
    ]) {
      assert.throws(
        () => assertFileAddress(invalid),
        /Target is a directory path, not a regular file/,
      );
    }
    for (const valid of [
      "/tmp/file.txt",
      "/tmp/dir/C:",
      "C:\\work\\file.txt",
      "\\\\?\\C:\\file.txt",
      "\\\\server\\share\\file.txt",
      "\\\\?\\UNC\\server\\share\\file.txt",
    ]) {
      assert.doesNotThrow(() => assertFileAddress(valid));
    }
  },
);

nodeTest(
  "discoverProspectiveDirectory rejects a directory swapped between stat and realpath/lstat",
  async (t) => {
    const cwd = await fixture(t);
    const dirA = join(cwd, "dir-a");
    const dirB = join(cwd, "dir-b");
    await mkdir(dirA);
    await mkdir(dirB);

    const originalRealpath = nodeFs.promises.realpath;
    let swapped = false;
    const mock = t.mock.method(
      nodeFs.promises,
      "realpath",
      async (...args: Readonly<Parameters<typeof originalRealpath>>) => {
        if (args[0] === dirA && !swapped) {
          swapped = true;
          return originalRealpath(dirB);
        }
        return originalRealpath(...args);
      },
    );
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        discoverProspectiveDirectory(dirA),
        /Parent directory changed during path resolution/,
      );
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);
