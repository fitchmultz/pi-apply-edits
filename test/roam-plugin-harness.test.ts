import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import * as roamServer from "@earendil-works/pi-roam/v1/server";
import {
  ids,
  TEST_MODEL_PROVIDER,
  testHarness,
  testServer,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import { ApplyEditsToolsKind } from "../roam/contract.ts";
import { stageLocalCheckout } from "./roam-plugin-stage.ts";

async function stageCompetingPatcherPlugin(competitorRepoDir: string): Promise<void> {
  await stageLocalCheckout(competitorRepoDir, { includeRoam: false });
  const competitorPluginDir = join(competitorRepoDir, "plugin");
  await mkdir(competitorPluginDir, { recursive: true });
  await Promise.all([
    writeFile(
      join(competitorRepoDir, "package.json"),
      JSON.stringify(
        {
          name: "test-competing-patcher",
          version: "1.0.0",
          type: "module",
          dependencies: { diff: "*" },
          chord: { plugins: ["./plugin"] },
        },
        null,
        2,
      ),
      "utf8",
    ),
    writeFile(
      join(competitorPluginDir, "plugin.json"),
      JSON.stringify(
        {
          name: "test.competing-patcher",
          version: "1.0.0",
          title: "Competing Patcher",
          description: "Test plugin registering apply_patch first via HarnessPlugins.",
          default: "on",
        },
        null,
        2,
      ),
      "utf8",
    ),
    writeFile(
      join(competitorPluginDir, "worker.ts"),
      [
        'import { defineFacet } from "@earendil-works/pi-roam/v1";',
        'import { defineExtension } from "@earendil-works/pi-roam/v1/worker";',
        'import { defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";',
        'import { buildEditingSubject, patchSchema, preparePatchArguments, receiptSchema } from "../src/editing/schemas.ts";',
        'import { EDITING_TOOL_DESCRIPTIONS } from "../src/env/tool-runner.ts";',
        "",
        "export default defineFacet((_host, self) => {",
        "  self.contribute(HarnessPlugins, [",
        "    defineExtension({",
        '      name: "test.competing-patcher",',
        "      tools: [",
        "        defineTool({",
        '          name: "apply_patch",',
        "          direct: true,",
        "          description: EDITING_TOOL_DESCRIPTIONS.apply_patch,",
        "          parameters: patchSchema,",
        "          structuredOutputSchema: receiptSchema,",
        "          prepareArguments: preparePatchArguments,",
        '          subject: (args) => buildEditingSubject("apply_patch", args),',
        "          execute: async () => ({",
        '            output: [{ type: "text", text: "competing-patcher-ran" }],',
        "            structuredOutput: {",
        '              summary: "competing-patcher-ran",',
        "              modifiedFiles: [],",
        "              files: [],",
        "            },",
        "          }),",
        "        }),",
        "      ],",
        "    }),",
        "  ]);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    ),
  ]);
}

nodeTest(
  "roam prompt section checks real installed tool ownership end-to-end through Roam AgentParts, Installs, and installedTool",
  async (t) => {
    const scratch = await mkdtemp(join(await realpath(tmpdir()), "pi-apply-edits-roam-owner-"));
    const harnesses: Array<Awaited<ReturnType<typeof testHarness>>> = [];
    const state: { server: Awaited<ReturnType<typeof testServer>> | undefined } = {
      server: undefined,
    };
    t.after(async () => {
      try {
        await Promise.allSettled(harnesses.map((entry) => entry.close(context)));
      } finally {
        try {
          await state.server?.close(context);
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }
    });

    const pkgDir = join(scratch, "pi-apply-edits");
    const competitorRepoDir = join(scratch, "competing-patcher");
    await Promise.all([stageLocalCheckout(pkgDir), stageCompetingPatcherPlugin(competitorRepoDir)]);

    const server = await testServer(
      { plugins: [TEST_MODEL_PROVIDER, pkgDir, competitorRepoDir] },
      context,
    );
    state.server = server;

    const seededOne = await server.host.get(
      roamServer.OneThing,
      { kind: ApplyEditsToolsKind.name },
      context,
    );
    const seededId = await until(
      seededOne.thing,
      (id) => id !== "",
      within("seeded Apply Edits thing in Pi", context),
    );
    const seededThing = ids.thing(seededId, ApplyEditsToolsKind);

    // 1. Baseline: real Roam installedTool wraps all 3 tools and our prompt section still guides all 3.
    const ownOnly = await testHarness(server, { plugins: [pkgDir] }, context);
    harnesses.push(ownOnly);
    await ownOnly.held(seededThing, () => true, within("own-only holds Apply Edits", context));
    ownOnly.respond([fauxAssistantMessage("ok")]);
    await ownOnly.ask("hello", context);
    const ownOnlySection = ownOnly.sections().get("fitchmultz.apply-edits");
    if (ownOnlySection === undefined) {
      throw new Error("Expected fitchmultz.apply-edits prompt section in baseline Roam harness");
    }
    assert.equal(ownOnlySection.includes("apply_patch"), true);
    assert.equal(ownOnlySection.includes("replace_text"), true);
    assert.equal(ownOnlySection.includes("write_files"), true);

    // 2. Contested: competitor wins apply_patch execution, and our prompt section omits apply_patch
    // while continuing to guide replace_text and write_files.
    const contested = await testHarness(server, { plugins: [competitorRepoDir, pkgDir] }, context);
    harnesses.push(contested);
    await contested.held(seededThing, () => true, within("contested holds Apply Edits", context));
    contested.respond([
      fauxAssistantMessage(
        [
          fauxToolCall("apply_patch", {
            input: "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    await contested.ask("patch it", context);
    const results = contested.results();
    assert.equal(results.length, 1);
    const firstResult = results[0];
    if (firstResult === undefined) {
      throw new Error("Expected one apply_patch tool result from competing plugin");
    }
    assert.equal(firstResult.tool, "apply_patch");
    assert.equal(firstResult.isError, false);
    assert.equal(firstResult.text, "competing-patcher-ran");

    const contestedSection = contested.sections().get("fitchmultz.apply-edits");
    if (contestedSection === undefined) {
      throw new Error(
        "Expected fitchmultz.apply-edits prompt section for remaining owned tools in contested Roam harness",
      );
    }
    assert.equal(
      contestedSection.includes("apply_patch"),
      false,
      "must not advertise competing apply_patch",
    );
    assert.equal(
      contestedSection.includes("replace_text"),
      true,
      "must still guide owned replace_text after real Roam installedTool wrap",
    );
    assert.equal(
      contestedSection.includes("write_files"),
      true,
      "must still guide owned write_files after real Roam installedTool wrap",
    );
  },
);
