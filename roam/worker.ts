import {
  type Context,
  defineFacet,
  forbidden,
  type IdOf,
  type JsonObject,
  until,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import { MANAGE } from "@earendil-works/pi-roam/v1/harness";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import {
  againWhen,
  defineTool,
  type DirectTool,
  type HarnessPart,
  type HeldThing,
  managedPart,
  switchesTools,
  thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
  buildEditingSubject,
  patchSchema,
  preparePatchArguments,
  prepareReplaceTextArguments,
  prepareWriteFilesArguments,
  receiptSchema,
  replaceTextSchema,
  writeFilesSchema,
} from "../src/editing/schemas.ts";
import {
  APPLY_PATCH_CONSTRAINED_SAMPLING,
  EDITING_TOOL_DESCRIPTIONS,
  JSON_SCHEMA_CONSTRAINED_SAMPLING,
  getHostFileMutationQueues,
  renderEditingPromptSection,
  runEnvToolExecution,
} from "../src/env/tool-runner.ts";
import { APPLY_EDITS_TOOLS, type ApplyEditsTool, ApplyEditsToolsKind } from "./contract.ts";

type ApplyEditsToolsId = IdOf<typeof ApplyEditsToolsKind>;
type HeldApplyEdits = HeldThing<typeof ApplyEditsToolsKind>;
type PromptSection = NonNullable<HarnessPart["prompt"]>[number];
type PromptAgent = Parameters<PromptSection["render"]>[0]["agent"];
type EditingTool = DirectTool<object, JsonObject>;

interface OwnedEditingTool {
  readonly tool: EditingTool;
  readonly subject: NonNullable<EditingTool["subject"]>;
}

const ALL_SWITCHES = [...APPLY_EDITS_TOOLS, MANAGE] as const;

const hostFileMutationQueues = getHostFileMutationQueues(roamWorker);

const TOOL_SPECS: Readonly<
  Record<
    ApplyEditsTool,
    {
      readonly parameters: object;
      readonly constrainedSampling:
        | typeof APPLY_PATCH_CONSTRAINED_SAMPLING
        | typeof JSON_SCHEMA_CONSTRAINED_SAMPLING;
      readonly prepareArguments: (raw: unknown) => Record<string, unknown>;
    }
  >
> = {
  apply_patch: {
    parameters: patchSchema,
    constrainedSampling: APPLY_PATCH_CONSTRAINED_SAMPLING,
    prepareArguments: preparePatchArguments,
  },
  replace_text: {
    parameters: replaceTextSchema,
    constrainedSampling: JSON_SCHEMA_CONSTRAINED_SAMPLING,
    prepareArguments: prepareReplaceTextArguments,
  },
  write_files: {
    parameters: writeFilesSchema,
    constrainedSampling: JSON_SCHEMA_CONSTRAINED_SAMPLING,
    prepareArguments: prepareWriteFilesArguments,
  },
};

async function settled(state: HeldApplyEdits["ref"]["state"], context: Context): Promise<void> {
  try {
    await until(state, (now) => now.kind !== "loading", context);
  } catch {
    context.abortSignal?.throwIfAborted();
  }
}

function createDirectEditingTool(
  name: ApplyEditsTool,
  held: HeldApplyEdits,
  inEffect: (thing: ApplyEditsToolsId) => boolean,
): OwnedEditingTool {
  const spec = TOOL_SPECS[name];
  const subject: NonNullable<EditingTool["subject"]> = (args) => buildEditingSubject(name, args);
  const tool = defineTool({
    name,
    direct: true,
    description: EDITING_TOOL_DESCRIPTIONS[name],
    parameters: spec.parameters,
    structuredOutputSchema: receiptSchema,
    constrainedSampling: spec.constrainedSampling,
    prepareArguments: spec.prepareArguments,
    replay: "unsafe",
    executionMode: "parallel",
    subject,
    execute: async (args, api, context) => {
      if (held.ref.state.value.kind === "loading") {
        await settled(held.ref.state, context);
      }
      if (!inEffect(held.thing)) {
        throw forbidden(`apply-edits: ${name} is no longer available here`);
      }
      const liveUse = held.ref.state.value.kind === "live" ? withTicks(held.ref, "use") : undefined;
      if (liveUse === undefined) {
        throw forbidden(`apply-edits: ${name} is no longer available here`);
      }
      if (liveUse.disabled.value.some((entry) => entry === name)) {
        throw forbidden(`apply-edits: ${name} is switched off here`);
      }
      const result = await runEnvToolExecution(
        name,
        args,
        { env: api.env, output: (text) => api.output(text), hostFileMutationQueues },
        context,
      );
      return {
        output: result.output,
        details: result.details,
        structuredOutput: result.structuredOutput,
        isError: result.isError,
        ...(result.diagnostics === undefined ? {} : { diagnostics: result.diagnostics }),
      };
    },
  });
  return { tool, subject };
}

function ownsEditingTool(
  agent: PromptAgent,
  name: string,
  ownTools: ReadonlyMap<string, OwnedEditingTool>,
): boolean {
  const own = ownTools.get(name);
  if (own === undefined) {
    return false;
  }
  let lastProvider: NonNullable<PromptAgent["extensions"][number]["tools"]>[number] | undefined;
  for (const extension of agent.extensions) {
    for (const tool of extension.tools ?? []) {
      if (tool.name === name) {
        lastProvider = tool;
      }
    }
  }
  return (
    lastProvider !== undefined &&
    (lastProvider === own.tool || lastProvider.subject === own.subject)
  );
}

function createEditingPromptSection(
  ownTools: ReadonlyMap<string, OwnedEditingTool>,
): PromptSection {
  return {
    key: "fitchmultz.apply-edits",
    tag: false,
    render: ({ agent }) => {
      const offered = agent.tools.map((tool) => tool.name);
      const visible = offered.includes(roamWorker.CODEMODE_TOOL_NAME)
        ? [...offered, ...agent.callable.map((tool) => tool.name)]
        : offered;
      return renderEditingPromptSection(visible, agent.model?.modelId ?? "", (toolName) =>
        ownsEditingTool(agent, toolName, ownTools),
      );
    },
  };
}

export default defineFacet((_host, self) => {
  switchesTools(self, ApplyEditsToolsKind, {
    description:
      "Switch Apply Edits tools (`apply_patch`, `replace_text`, `write_files`) on or off.",
    names: APPLY_EDITS_TOOLS,
    seed: "Apply Edits",
  });

  let nearestNow: ApplyEditsToolsId | undefined;
  const inEffect = (thing: ApplyEditsToolsId): boolean => thing === nearestNow;

  thingHarness(self, ApplyEditsToolsKind, (things) => {
    const nearest = things.at(-1);
    nearestNow = nearest?.thing;
    const use = nearest === undefined ? undefined : withTicks(nearest.ref, "use");
    if (nearest === undefined || use === undefined) {
      return {};
    }
    const disabled = use.disabled.value;
    const enabledNames = APPLY_EDITS_TOOLS.filter(
      (name) => !disabled.some((entry) => entry === name),
    );
    const created = enabledNames.map((name) => createDirectEditingTool(name, nearest, inEffect));
    const ownTools = new Map<string, OwnedEditingTool>(
      created.map((entry) => [entry.tool.name, entry]),
    );
    return {
      tools: created.map((entry) => entry.tool),
      prompt: [createEditingPromptSection(ownTools)],
      ...managedPart(disabled),
      again: againWhen([use.disabled], (off) =>
        ALL_SWITCHES.filter((name) => off.some((entry) => entry === name)).join(","),
      ),
    };
  });
});
