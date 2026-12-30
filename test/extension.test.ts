import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { createEditingCallTracker, createEditingTools, EDITING_TOOL_NAMES } from "../src/tools.ts";
import { toolResult } from "../src/tool-results.ts";
import { firstStructuredFile, harness, patch, renderContext } from "./extension-harness.ts";

nodeTest(
  "registers exactly three focused tools with constrained sampling and no legacy alias",
  async (t) => {
    const { tools, session } = await harness(t);
    assert.deepEqual([...tools.keys()], EDITING_TOOL_NAMES);
    const catalog = session.getAllTools();
    for (const tool of tools.values()) {
      assert.ok(tool.outputSchema);
      assert.deepEqual(
        catalog.find(({ name }) => name === tool.name)?.outputSchema,
        tool.outputSchema,
      );
      assert.equal(tool.executionMode, "parallel");
      assert.partialDeepStrictEqual(tool.parameters, { additionalProperties: false });
      assert.equal("freeform" in tool, false);
      assert(!JSON.stringify(tool.parameters).includes('"retry"'));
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

nodeTest(
  "binding, preflight, execution and display share one parse of the same patch",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("parse", undefined);
    const [apply] = createEditingTools(() => ctx.cwd);
    assert(apply.prepareArguments && apply.renderCall && apply.renderResult);
    const path = join(ctx.cwd, "parsed");
    const input = `*** Begin Patch\n*** Add File: parsed\n+${"word ".repeat(15000)}\n*** End Patch`;
    const validations = t.mock.method(String.prototype, "isWellFormed");
    const prepared = apply.prepareArguments({ input, preview: true });
    assert.equal(prepared.input, input.replace("File: parsed", `File: ${path}`));
    assert.deepEqual(apply.getLocalEditTargets(prepared), { paths: [path], preview: true });
    const result = await apply.execute("parse", prepared, undefined, undefined, ctx);
    assert.equal(result.details?.error, undefined);
    assert.deepEqual(result.details?.modifiedFiles, []);
    assert.equal(result.details.files[0]?.status, "unattempted");
    assert.match(result.details.files[0].diff, /\+word /);
    await assert.rejects(readFile(path), { code: "ENOENT" });
    initTheme("dark", false);
    const { theme } = session.extensionRunner.getUIContext();
    const context = renderContext(ctx.cwd);
    const header = apply.renderCall({ input }, theme, context);
    assert.match(header.render(200).join(""), /parsed/);
    assert(!header.render(200).join("").includes(ctx.cwd));
    assert.equal(apply.renderCall(prepared, theme, { ...context, lastComponent: header }), header);
    assert.equal(
      validations.mock.calls.filter((call) => call.this === input || call.this === prepared.input)
        .length,
      1,
    );
    assert.deepEqual(
      apply.getLocalEditTargets({ input: prepared.input.replace(path, `${path}-other`) }).paths,
      [`${path}-other`],
    );
  },
);

nodeTest("details and structuredContent omit undefined fields at every level", () => {
  const result = toolResult({
    summary: "ok",
    details: {
      error: undefined,
      modifiedFiles: ["/work/file"],
      files: [
        {
          path: "/work/file",
          moveTo: undefined,
          operation: "edit",
          status: "applied",
          editsRequested: 1,
          editsApplied: 1,
          matches: [
            { index: 0, strategy: "exact", replacements: 1, lines: [1], linesTruncated: undefined },
          ],
          diff: "-before\n+after",
          diffTruncated: false,
          warnings: [],
        },
      ],
    },
  });
  for (const value of [result.details, result.structuredContent]) {
    assert.deepEqual(value, JSON.parse(JSON.stringify(value)));
  }
});

nodeTest(
  "preflight and execution agree on a redirected move after the directory changes",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("move", undefined);
    const source = join(ctx.cwd, "source");
    const destination = join(ctx.cwd, "approved", "destination");
    await writeFile(source, "original\n");
    let cwd = ctx.cwd;
    const [apply] = createEditingTools(() => cwd);
    assert(apply.prepareArguments);
    const prepared = apply.prepareArguments({
      input: "*** Begin Patch\n*** Update File: source\n*** Move to: proposed\n*** End Patch",
    });
    const elsewhere = join(ctx.cwd, "elsewhere");
    await mkdir(elsewhere);
    cwd = elsewhere;
    const args = { input: prepared.input.replace(join(ctx.cwd, "proposed"), destination) };
    assert.deepEqual(apply.getLocalEditTargets(args), {
      paths: [source, destination],
      preview: false,
    });
    const result = await apply.execute("move", args, undefined, undefined, ctx);
    assert.equal(result.isError, false);
    assert.equal(result.details?.error, undefined);
    assert.deepEqual(result.details?.modifiedFiles, [source, destination]);
    assert.equal(await readFile(destination, "utf8"), "original\n");
    await assert.rejects(readFile(source), /ENOENT/);
  },
);

nodeTest(
  "failed receipts keep requested counts and distinguish empty from unmeasured files",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext(
      "failed",
      session.extensionRunner.createContext().signal,
    );
    const [, replace, write] = createEditingTools();
    const source = "\uFEFFfirst\n雪\n雪\n";
    const path = "source.txt";
    await writeFile(join(ctx.cwd, path), source);
    await writeFile(join(ctx.cwd, "empty"), "");
    const result = await replace.execute(
      "failed",
      {
        files: [
          {
            path,
            edits: [
              { oldText: "first", newText: "longer" },
              { oldText: "雪", newText: "changed" },
            ],
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.match(result.details?.error ?? "", /edits\[1\].oldText matched 2 locations/);
    const expected = {
      status: "failed",
      editsRequested: 2,
      editsApplied: 0,
      bytesBefore: Buffer.byteLength(source),
    };
    assert.partialDeepStrictEqual(result.details?.files[0], expected);
    assert.partialDeepStrictEqual(firstStructuredFile(result.structuredContent), expected);
    assert.equal(Object.hasOwn(result.details?.files[0] ?? {}, "bytesAfter"), false);
    assert.equal(Object.hasOwn(firstStructuredFile(result.structuredContent), "bytesAfter"), false);
    const refused = await write.execute(
      "refused",
      {
        files: [
          { path: "empty", mode: "create", content: "not written" },
          { path: "absent", mode: "replace", content: "not written" },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.partialDeepStrictEqual(refused.details?.files[0], {
      status: "failed",
      editsRequested: 1,
      editsApplied: 0,
      bytesBefore: 0,
    });
    assert.equal(refused.details?.files[1]?.status, "failed");
    assert.equal(Object.hasOwn(refused.details.files[1], "bytesBefore"), false);
    assert.equal(Object.hasOwn(refused.details.files[1], "bytesAfter"), false);
    assert.equal(await readFile(join(ctx.cwd, path), "utf8"), source);
    assert.equal(await readFile(join(ctx.cwd, "empty"), "utf8"), "");
  },
);

nodeTest(
  "tracker.start evicts duplicate toolCallId entries and fallback queue recovers cwd across structuredClone",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("tracker", undefined);
    const other = join(ctx.cwd, "other");
    await mkdir(other);
    for (const dir of [ctx.cwd, other]) {
      await writeFile(join(dir, "a.txt"), "before\n");
      await writeFile(join(dir, "target.txt"), "before\n");
    }
    let cwd = ctx.cwd;
    const getCwd = t.mock.fn(() => cwd);
    const tracker = createEditingCallTracker();
    const [apply, , write] = createEditingTools(getCwd, tracker);
    assert(apply.prepareArguments && write.prepareArguments);

    // L11-HE-06: duplicate toolCallId registration evicts the stale queue entry.
    const rawA = patch("a.txt");
    const rawB = patch("b.txt");
    tracker.start("dup", rawA);
    tracker.start("dup", rawB);
    tracker.start("real-a", rawA);
    apply.prepareArguments(rawA);
    cwd = other;
    const dupResult = await apply.execute("real-a", { input: rawA }, undefined, undefined, ctx);
    tracker.end("real-a");
    tracker.end("dup");
    assert.equal(dupResult.details?.error, undefined);
    assert.deepEqual(dupResult.details?.modifiedFiles, [join(ctx.cwd, "a.txt")]);
    assert.equal(await readFile(join(ctx.cwd, "a.txt"), "utf8"), "after\n");
    assert.equal(await readFile(join(other, "a.txt"), "utf8"), "before\n");

    // L11-HE-07: fallback queue recovers pinned cwd across structuredClone when an earlier identical
    // call aborts before preparation, including when Pi drops optional nulls during validation.
    cwd = ctx.cwd;
    const callsBeforeFallback = getCwd.mock.callCount();
    const sameInput = patch("target.txt");
    tracker.start("aborted-early", sameInput);
    tracker.start("survivor", sameInput);
    const prepared = apply.prepareArguments(sameInput);
    tracker.end("aborted-early");
    cwd = other;
    const cloned = structuredClone(prepared);
    const survivorResult = await apply.execute("survivor", cloned, undefined, undefined, ctx);
    tracker.end("survivor");
    assert.equal(getCwd.mock.callCount(), callsBeforeFallback + 1);
    assert.equal(survivorResult.details?.error, undefined);
    assert.deepEqual(survivorResult.details?.modifiedFiles, [join(ctx.cwd, "target.txt")]);
    assert.equal(await readFile(join(ctx.cwd, "target.txt"), "utf8"), "after\n");
    assert.equal(await readFile(join(other, "target.txt"), "utf8"), "before\n");

    await writeFile(join(ctx.cwd, "null-target.txt"), "before\n");
    await writeFile(join(other, "null-target.txt"), "before\n");
    cwd = ctx.cwd;
    const callsBeforeNullFallback = getCwd.mock.callCount();
    const rawWithNull = { input: patch("null-target.txt"), preview: null };
    tracker.start("aborted-null", rawWithNull);
    tracker.start("survivor-null", rawWithNull);
    const preparedWithNull = apply.prepareArguments(rawWithNull);
    assert.equal(Reflect.get(preparedWithNull, "preview"), null);
    tracker.end("aborted-null");
    cwd = other;
    // Pi drops optional null fields during validation, passing a cloned object without `preview`.
    const validatedWithoutNull = { input: preparedWithNull.input };
    const nullSurvivorResult = await apply.execute(
      "survivor-null",
      validatedWithoutNull,
      undefined,
      undefined,
      ctx,
    );
    tracker.end("survivor-null");
    assert.equal(getCwd.mock.callCount(), callsBeforeNullFallback + 1);
    assert.equal(nullSurvivorResult.details?.error, undefined);
    assert.deepEqual(nullSurvivorResult.details?.modifiedFiles, [join(ctx.cwd, "null-target.txt")]);
    assert.equal(await readFile(join(ctx.cwd, "null-target.txt"), "utf8"), "after\n");
    assert.equal(await readFile(join(other, "null-target.txt"), "utf8"), "before\n");

    // Normal callCwds hit discards its fallback entry so a later unrelated call does not consume it.
    await writeFile(join(ctx.cwd, "clean.txt"), "before\n");
    await writeFile(join(other, "clean.txt"), "before\n");
    cwd = ctx.cwd;
    const cleanInput = patch("clean.txt");
    tracker.start("normal-1", cleanInput);
    tracker.start("normal-2", cleanInput);
    const preparedNormal = apply.prepareArguments(cleanInput);
    const normalRes = await apply.execute(
      "normal-1",
      structuredClone(preparedNormal),
      undefined,
      undefined,
      ctx,
    );
    tracker.end("normal-1");
    tracker.end("normal-2");
    assert.equal(normalRes.details?.error, undefined);
    assert.deepEqual(normalRes.details?.modifiedFiles, [join(ctx.cwd, "clean.txt")]);

    // Ending all siblings in an ambiguous group evicts the fallback entry so a later call in a new
    // cwd never inherits the ended group's stale cwd; unrelated in-flight calls cannot steal it either.
    await writeFile(join(ctx.cwd, "ended.txt"), "before\n");
    await writeFile(join(other, "ended.txt"), "before\n");
    cwd = ctx.cwd;
    const endedInput = patch("ended.txt");
    tracker.start("ended-1", endedInput);
    tracker.start("ended-2", endedInput);
    const endedPrepared = apply.prepareArguments(endedInput);
    tracker.end("ended-1");
    cwd = other;
    // Unrelated call cannot steal ended-2's live fallback entry.
    const callsBeforeOutsider = getCwd.mock.callCount();
    const outsiderRes = await apply.execute(
      "outsider",
      { input: endedInput },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(outsiderRes.details?.error, undefined);
    assert.equal(getCwd.mock.callCount(), callsBeforeOutsider + 1);
    assert.deepEqual(outsiderRes.details?.modifiedFiles, [join(other, "ended.txt")]);
    // Now end the remaining sibling without executing it, then run a later call with identical args.
    tracker.end("ended-2");
    await writeFile(join(other, "ended.txt"), "before\n");
    const callsBeforeLater = getCwd.mock.callCount();
    const laterRes = await apply.execute(
      "later-call",
      structuredClone(endedPrepared),
      undefined,
      undefined,
      ctx,
    );
    assert.equal(laterRes.details?.error, undefined);
    assert.equal(getCwd.mock.callCount(), callsBeforeLater + 1);
    assert.equal(await readFile(join(ctx.cwd, "ended.txt"), "utf8"), "after\n");

    // Bounded eviction keeps fallback queue capped at 64 entries.
    cwd = ctx.cwd;
    const firstAmbiguous = {
      files: [{ path: "evict-0.txt", mode: "create" as const, content: "x\n" }],
    };
    tracker.start("ev-0-a", firstAmbiguous);
    tracker.start("ev-0-b", firstAmbiguous);
    const firstPrepared = write.prepareArguments(firstAmbiguous);
    tracker.end("ev-0-a");
    for (let i = 1; i <= 65; i++) {
      const raw = { files: [{ path: `evict-${i}.txt`, mode: "create" as const, content: "x\n" }] };
      tracker.start(`ev-${i}-a`, raw);
      tracker.start(`ev-${i}-b`, raw);
      write.prepareArguments(raw);
      tracker.end(`ev-${i}-a`);
    }
    cwd = other;
    const callsBeforeEvicted = getCwd.mock.callCount();
    const evictedRes = await write.execute(
      "ev-0-b",
      {
        files: [{ path: firstPrepared.files[0]?.path ?? "", mode: "create", content: "x\n" }],
      },
      undefined,
      undefined,
      ctx,
    );
    tracker.clear();
    assert.equal(evictedRes.details?.error, undefined);
    assert.equal(getCwd.mock.callCount(), callsBeforeEvicted + 1);
  },
);
