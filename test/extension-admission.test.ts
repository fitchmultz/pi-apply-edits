import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { contentText } from "@earendil-works/pi-ai";
import { createEditingCallTracker, createEditingTools } from "../src/tools.ts";
import { harness, patch } from "./extension-harness.ts";

nodeTest("raw-string apply_patch keeps its admission cwd across change_dir", async (t) => {
  const { session } = await harness(t);
  const ctx = session.extensionRunner.createToolContext("raw", undefined);
  const other = join(ctx.cwd, "other");
  await mkdir(other);
  for (const dir of [ctx.cwd, other]) {
    await writeFile(join(dir, "target"), "before\n");
  }
  let cwd = ctx.cwd;
  const tracker = createEditingCallTracker();
  const [apply] = createEditingTools(() => cwd, tracker);
  assert(apply.prepareArguments);
  const input = patch("target");
  // A call that ends before preparation must not claim the next identical patch.
  tracker.start("cancelled", input);
  tracker.end("cancelled");
  tracker.start("raw", input);
  const prepared = apply.prepareArguments(input);
  assert.equal(prepared.input, patch(join(ctx.cwd, "target")));
  cwd = other;
  // Pi validates a clone, and approval hooks can redirect a target to a relative path.
  const result = await apply.execute("raw", { input }, undefined, undefined, ctx);
  tracker.end("raw");
  assert.equal(result.details?.error, undefined);
  assert.deepEqual(result.details?.modifiedFiles, [join(ctx.cwd, "target")]);
  assert.equal(await readFile(join(ctx.cwd, "target"), "utf8"), "after\n");
  assert.equal(await readFile(join(other, "target"), "utf8"), "before\n");
});

for (const lifecycle of ["end", "clear"] as const) {
  nodeTest(`object-keyed calls do not keep abandoned admissions after ${lifecycle}`, async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("current", undefined);
    const other = join(ctx.cwd, "other");
    await mkdir(other);
    let cwd = ctx.cwd;
    const tracker = createEditingCallTracker();
    const [, , write] = createEditingTools(() => cwd, tracker);
    assert(write.prepareArguments);
    const raw = {
      files: [{ path: "target", mode: "create" as const, content: "before switch\n" }],
    };
    tracker.start("abandoned", raw);
    if (lifecycle === "end") {
      tracker.end("abandoned");
    } else {
      tracker.clear();
    }
    tracker.start("current", raw);
    const prepared = write.prepareArguments(raw);
    assert.equal(prepared.files[0]?.path, join(ctx.cwd, "target"));
    cwd = other;
    // Validation may clone arguments, and an approval hook may redirect the path.
    const redirected = { files: raw.files };
    const result = await write.execute("current", redirected, undefined, undefined, ctx);
    assert.equal(result.details?.error, undefined);
    assert.deepEqual(result.details?.modifiedFiles, [join(ctx.cwd, "target")]);
    assert.equal(await readFile(join(ctx.cwd, "target"), "utf8"), "before switch\n");
    await assert.rejects(readFile(join(other, "target")), { code: "ENOENT" });
  });
}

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

nodeTest("a duplicate tool ID cannot steal the next patch's admission", async (t) => {
  const { session } = await harness(t);
  const ctx = session.extensionRunner.createToolContext("edit", undefined);
  const other = join(ctx.cwd, "other");
  await mkdir(other);
  await writeFile(join(ctx.cwd, "target"), "before\n");
  await writeFile(join(other, "target"), "before\n");
  let cwd = ctx.cwd;
  const tracker = createEditingCallTracker();
  const [apply] = createEditingTools(() => cwd, tracker);
  assert(apply.prepareArguments);
  const input = patch("target");
  tracker.start("duplicate", input);
  tracker.start("duplicate", patch("other-target"));
  tracker.start("edit", input);
  apply.prepareArguments(input);
  cwd = other;
  const result = await apply.execute("edit", { input }, undefined, undefined, ctx);
  assert(result.details);
  assert.equal(result.details.error, undefined);
  assert.deepEqual(result.details.modifiedFiles, [join(ctx.cwd, "target")]);
  assert.equal(await readFile(join(ctx.cwd, "target"), "utf8"), "after\n");
  assert.equal(await readFile(join(other, "target"), "utf8"), "before\n");
});

nodeTest(
  "only a surviving sibling recovers an abandoned admission after host validation",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("survivor", undefined);
    const other = join(ctx.cwd, "other");
    await mkdir(other);
    let cwd = ctx.cwd;
    const tracker = createEditingCallTracker();
    const [apply] = createEditingTools(() => cwd, tracker);
    assert(apply.prepareArguments);

    for (const validatedNull of [false, true]) {
      const filename = validatedNull ? "validated-null" : "cloned";
      const path = join(ctx.cwd, filename);
      await writeFile(path, "before\n");
      cwd = ctx.cwd;
      const input = patch(filename);
      const raw = validatedNull ? { input, preview: null } : input;
      tracker.start("abandoned", raw);
      tracker.start("survivor", raw);
      const prepared = apply.prepareArguments(raw);
      tracker.end("abandoned");
      cwd = other;
      // An unrelated call cannot consume a fallback reserved for the surviving tool ID.
      await writeFile(join(other, filename), "before\n");
      const outsider = await apply.execute("outsider", { input }, undefined, undefined, ctx);
      assert(outsider.details);
      assert.equal(outsider.details.error, undefined);
      assert.deepEqual(outsider.details.modifiedFiles, [join(other, filename)]);
      const args = validatedNull ? { input: prepared.input } : structuredClone(prepared);
      const result = await apply.execute("survivor", args, undefined, undefined, ctx);
      tracker.end("survivor");
      assert(result.details);
      assert.equal(result.details.error, undefined);
      assert.deepEqual(result.details.modifiedFiles, [path]);
      // The post-validation input is absolute; its summary still uses the admission directory.
      assert(contentText(result.content).endsWith(`: ${filename}.`));
      assert.equal(await readFile(path, "utf8"), "after\n");
    }
  },
);

nodeTest("executed owners and fully ended groups release reserved admissions", async (t) => {
  const { session } = await harness(t);
  const ctx = session.extensionRunner.createToolContext("owner", undefined);
  const other = join(ctx.cwd, "other");
  await mkdir(other);
  let cwd = ctx.cwd;
  const tracker = createEditingCallTracker();
  const [, , write] = createEditingTools(() => cwd, tracker);
  assert(write.prepareArguments);

  for (const ownerExecuted of [true, false]) {
    const filename = ownerExecuted ? "owner-executed" : "group-ended";
    const path = join(ctx.cwd, filename);
    const raw = { files: [{ path: filename, mode: "create" as const, content: "written\n" }] };
    cwd = ctx.cwd;
    tracker.start("owner", raw);
    tracker.start("sibling", raw);
    const prepared = write.prepareArguments(raw);
    if (ownerExecuted) {
      const result = await write.execute(
        "owner",
        { ...structuredClone(prepared), preview: true },
        undefined,
        undefined,
        ctx,
      );
      assert(result.details);
      assert.equal(result.details.error, undefined);
      assert.equal(result.details.preview, true);
    }
    tracker.end("owner");
    if (!ownerExecuted) {
      tracker.end("sibling");
      tracker.start("sibling", raw);
    }
    cwd = other;
    const result = await write.execute(
      "sibling",
      structuredClone(prepared),
      undefined,
      undefined,
      ctx,
    );
    tracker.end("sibling");
    assert(result.details);
    assert.equal(result.details.error, undefined);
    assert.deepEqual(result.details.modifiedFiles, [path]);
    assert(contentText(result.content).endsWith(`: ${path}.`));
    assert.equal(await readFile(path, "utf8"), "written\n");
  }
});

nodeTest(
  "the bounded admission queue drops old groups without losing recent siblings",
  async (t) => {
    const { session } = await harness(t);
    const ctx = session.extensionRunner.createToolContext("eviction", undefined);
    const other = join(ctx.cwd, "other");
    await mkdir(other);
    let cwd = ctx.cwd;
    const tracker = createEditingCallTracker();
    const [, , write] = createEditingTools(() => cwd, tracker);
    const prepare = write.prepareArguments;
    assert(prepare);
    const groups = Array.from({ length: 65 }, (_, i) => {
      const filename = `queued-${i}`;
      const raw = { files: [{ path: filename, mode: "create" as const, content: "written\n" }] };
      const owner = `owner-${i}`;
      const sibling = `sibling-${i}`;
      tracker.start(owner, raw);
      tracker.start(sibling, raw);
      const prepared = prepare(raw);
      tracker.end(owner);
      return { filename, sibling, prepared };
    });
    cwd = other;
    const [oldest] = groups;
    const newest = groups.at(-1);
    assert(oldest && newest);
    for (const { filename, sibling, prepared } of [oldest, newest]) {
      const path = join(ctx.cwd, filename);
      const result = await write.execute(
        sibling,
        structuredClone(prepared),
        undefined,
        undefined,
        ctx,
      );
      assert(result.details);
      assert.equal(result.details.error, undefined);
      assert.deepEqual(result.details.modifiedFiles, [path]);
      assert(
        contentText(result.content).endsWith(`: ${sibling === oldest.sibling ? path : filename}.`),
      );
      assert.equal(await readFile(path, "utf8"), "written\n");
    }
  },
);
