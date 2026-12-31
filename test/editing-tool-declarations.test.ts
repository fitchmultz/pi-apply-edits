import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { receiptSchema } from "../src/editing/schemas.ts";
import { PATCH_GRAMMAR } from "../src/patch/parser.ts";
import { createEditingTools } from "../src/tools.ts";

nodeTest("tool declarations publish strict arguments, receipts, and patch grammar", () => {
  const tools = createEditingTools();
  for (const tool of tools) {
    assert.equal(tool.outputSchema, receiptSchema);
    assert.partialDeepStrictEqual(tool.parameters, { additionalProperties: false });
    assert.deepEqual(tool.parameters.required, [tool.name === "apply_patch" ? "input" : "files"]);
  }
  const [patch, replace, write] = tools;
  assert.deepEqual(patch.constrainedSampling, {
    type: "grammar",
    variants: { openai_lark: PATCH_GRAMMAR },
  });
  assert.match(patch.description, /EACH @@ unique/);
  assert.match(patch.description, /BEFORE the next unique context line/);
  assert.match(patch.description, /bare @@ then \+lines only/);
  assert.deepEqual(Object.keys(patch.parameters.properties), ["input", "preview"]);
  assert.deepEqual(replace.parameters.properties.files.items.properties.edits.items.required, [
    "oldText",
    "newText",
  ]);
  assert.deepEqual(write.parameters.properties.files.items.required, ["path", "content", "mode"]);
});
