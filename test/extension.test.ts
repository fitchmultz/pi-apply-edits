import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { createEditingTools } from "../src/tools.ts";
import { harness, patch } from "./extension-harness.ts";

nodeTest(
  "registers the editing tools with parallel execution, output schemas, and constrained sampling",
  async (t) => {
    const { tools, session } = await harness(t);
    assert.deepEqual([...tools.keys()].sort(), ["apply_patch", "replace_text", "write_files"]);
    const catalog = session.getAllTools();
    for (const tool of tools.values()) {
      assert.ok(tool.outputSchema);
      assert.deepEqual(
        catalog.find(({ name }) => name === tool.name)?.outputSchema,
        tool.outputSchema,
      );
      assert.equal(tool.executionMode, "parallel");
      assert.partialDeepStrictEqual(tool.parameters, { additionalProperties: false });
    }
    const patchTool = tools.get("apply_patch");
    assert(patchTool);
    assert.equal(
      patchTool.constrainedSampling === false ? false : patchTool.constrainedSampling?.type,
      "grammar",
    );
    assert.partialDeepStrictEqual(patchTool.parameters, { required: ["input"] });
    for (const name of ["replace_text", "write_files"]) {
      assert.deepEqual(tools.get(name)?.constrainedSampling, {
        type: "json_schema",
        strict: "prefer",
      });
    }
  },
);

nodeTest(
  "preparation expands leading ~, binds literal paths, and leaves optional-null validation to the host",
  () => {
    const [apply, , write] = createEditingTools(() => "/root");
    const prepareApply = apply.prepareArguments;
    const prepareWrite = write.prepareArguments;
    assert(prepareApply);
    assert(prepareWrite);
    const input = patch("@ literal file", "*** Update File: body", "*** Move to: body");
    assert.deepEqual(prepareApply({ input }), {
      input: input.replace("File: @ literal file", "File: /root/@ literal file"),
    });
    const raw = {
      files: [
        { path: "~", content: String.raw`C:\new\file\n`, mode: "create", preserveFormatting: null },
        { path: "./~", content: "literal\n", mode: "create", preserveFormatting: null },
      ],
      preview: null,
    };
    assert.deepEqual(prepareWrite(raw), {
      ...raw,
      files: [
        { ...raw.files[0], path: homedir() },
        { ...raw.files[1], path: "/root/./~" },
      ],
    });
    assert.equal(raw.files[0]?.path, "~");
    assert.throws(() => prepareWrite({ path: "x", content: "y" }), /files must be an array/);
  },
);

nodeTest(
  "structured preparation repairs JSON strings and single objects with indexed errors",
  () => {
    const [, replace, write] = createEditingTools(() => "/work");
    const prepareReplace = replace.prepareArguments;
    const prepareWrite = write.prepareArguments;
    assert(prepareReplace && prepareWrite);
    const preparedReplace = prepareReplace({
      files: JSON.stringify([
        { path: "one", edits: JSON.stringify({ oldText: "a", newText: "b", all: "true" }) },
      ]),
    });
    assert.partialDeepStrictEqual(preparedReplace, {
      files: [
        {
          path: "/work/one",
          edits: [{ oldText: "a", newText: "b", all: "true" }],
        },
      ],
    });
    const preparedWrite = prepareWrite({
      files: { path: "new", content: "x", mode: "create", preserveFormatting: "false" },
      preview: "true",
    });
    assert.partialDeepStrictEqual(preparedWrite, {
      files: [
        {
          path: "/work/new",
          content: "x",
          mode: "create",
          preserveFormatting: "false",
        },
      ],
      preview: true,
    });
    assert.throws(
      () =>
        prepareReplace({
          files: [
            { path: "ok", edits: [{ oldText: "a", newText: "b" }] },
            { path: "bad", edits: [{ oldText: 1, newText: "b" }] },
          ],
        }),
      /files\[1\]: edits\[0\]: Each edit needs string oldText and newText fields/,
    );
    assert.throws(
      () =>
        prepareReplace({
          files: [{ path: "bad", edits: [{ oldText: "a", newText: "b", insert: 1 }] }],
        }),
      /files\[0\]: edits\[0\]: insert must be a string/,
    );
    assert.throws(
      () =>
        prepareWrite({
          files: [
            { path: "ok", content: "a", mode: "create" },
            { path: "bad", content: "b", mode: "invalid" },
          ],
        }),
      /files\[1\]: mode must be "create" or "replace"/,
    );
    assert.throws(() => prepareReplace({ files: "not json" }), /files must be an array/);
    assert.throws(
      () => prepareReplace({ files: [{ path: "bad", edits: "not json" }] }),
      /files\[0\]: edits must be an array/,
    );
    assert.throws(
      () =>
        prepareReplace({
          files: ["ok", ""].map((path) => ({ path, edits: [{ oldText: "a", newText: "b" }] })),
        }),
      /files\[1\]: path must be a non-empty string/,
    );
    assert.throws(
      () =>
        prepareWrite({
          files: ["ok", ""].map((path) => ({ path, content: "text", mode: "create" })),
        }),
      /files\[1\]: path must be a non-empty string/,
    );
  },
);

nodeTest("nested patch forms bind once and reject ambiguous or mistyped input", () => {
  const [apply] = createEditingTools(() => "/work");
  const prepare = apply.prepareArguments;
  assert(prepare);
  const input = patch("old", "before", "after");
  const canonical = prepare({ input });
  assert.deepEqual(prepare(input), canonical);
  assert.deepEqual(prepare({ patch: input, preview: null }), { ...canonical, preview: null });
  for (const invalid of [false, 1, [input], { patch: 1 }, { input: [input] }, { patch: null }]) {
    assert.throws(() => prepare(invalid), /input must be a patch string/);
  }
  assert.throws(() => prepare({ patch: input, input }), /both input and patch/);
  assert.throws(() => prepare({ patch: input, input: null }), /both input and patch/);
  for (const preview of [false, "false", "FALSE", "0", 0]) {
    assert.deepEqual(prepare({ patch: input, preview }), { ...canonical, preview: false });
  }
  assert.deepEqual(prepare({ patch: input, preview: undefined }), canonical);
});

nodeTest(
  "malformed patch content reaches execution and returns a structured receipt",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("invalid-patch", undefined);
    const input = "*** Begin Patch\n*** Add File: untouched\n+new\n";
    const [apply] = createEditingTools(() => ctx.cwd);
    assert(apply.prepareArguments);
    const prepared = apply.prepareArguments({ input, preview: true });
    assert.deepEqual(prepared, { input, preview: true });
    assert.deepEqual(apply.getLocalEditTargets(prepared), { paths: [], preview: true });
    const result = await apply.execute("invalid-patch", prepared, undefined, undefined, ctx);
    assert.equal(result.isError, true);
    assert.match(result.details?.error ?? "", /End Patch/);
    assert.partialDeepStrictEqual(result.details, { files: [], modifiedFiles: [], preview: true });
    assert.partialDeepStrictEqual(result.structuredContent, {
      error: result.details?.error,
      files: [],
      modifiedFiles: [],
      preview: true,
    });
    await assert.rejects(readFile(join(ctx.cwd, "untouched")), { code: "ENOENT" });

    const [noCwd] = createEditingTools(() => {
      throw new Error("cwd unavailable");
    });
    assert(noCwd.prepareArguments);
    assert.throws(() => noCwd.prepareArguments?.({ input }), /cwd unavailable/);
    const [relativeCwd] = createEditingTools(() => "invalid-cwd");
    assert(relativeCwd.prepareArguments);
    assert.throws(
      () => relativeCwd.prepareArguments?.({ input: patch("untouched") }),
      /cwd must be absolute/,
    );
  },
);

nodeTest("preview coercion protects writes even without host validation", async (t) => {
  const { session } = await harness(t);
  const ctx = session.extensionRunner.createToolContext("preview", undefined);
  const [, , write] = createEditingTools(() => ctx.cwd);
  assert(write.prepareArguments);
  const files = [{ path: "preview.txt", content: "preview", mode: "create" }];
  for (const preview of [true, "true", "TRUE", "1", 1]) {
    const args = write.prepareArguments({ files, preview });
    const result = await write.execute("preview", args, undefined, undefined, ctx);
    assert.equal(result.details?.error, undefined);
    assert.partialDeepStrictEqual(result.details, {
      preview: true,
      modifiedFiles: [],
      files: [{ status: "unattempted" }],
    });
    await assert.rejects(readFile(join(ctx.cwd, "preview.txt")), { code: "ENOENT" });
  }
});

nodeTest("local edit targets follow prepared paths and preview flags after approval hooks", () => {
  let cwd = "/work";
  const [apply, replace, write] = createEditingTools(() => cwd);
  assert(apply.prepareArguments && replace.prepareArguments && write.prepareArguments);
  const move = apply.prepareArguments({
    input: [
      "*** Begin Patch",
      "*** Add File: new/file",
      "+*** Delete File: body",
      "*** Update File: link/../from",
      "*** Move to: destination/to",
      "*** Delete File: /outside/old",
      "*** End Patch",
    ].join("\r\n"),
    preview: true,
  });
  const edits = replace.prepareArguments({
    files: ["one", "two"].map((path) => ({ path, edits: [{ oldText: "a", newText: "b" }] })),
  });
  const writes = write.prepareArguments({
    files: [
      { path: "~/note", mode: "create", content: "" },
      { path: "literal name ", mode: "replace", content: "" },
    ],
    preview: true,
  });
  cwd = "/elsewhere";
  const redirected = structuredClone(edits);
  assert(redirected.files[1]);
  redirected.files[1].path = "/approved/two";
  assert.deepEqual(apply.getLocalEditTargets(move), {
    paths: ["/work/new/file", "/work/link/../from", "/work/destination/to", "/outside/old"],
    preview: true,
  });
  assert.deepEqual(replace.getLocalEditTargets(redirected), {
    paths: ["/work/one", "/approved/two"],
    preview: false,
  });
  assert.deepEqual(write.getLocalEditTargets(writes), {
    paths: [join(homedir(), "note"), "/work/literal name "],
    preview: true,
  });
  assert.deepEqual(apply.getLocalEditTargets({ input: "malformed" }), {
    paths: [],
    preview: false,
  });
});
