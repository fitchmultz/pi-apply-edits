import {
  defineExtension,
  defineTool,
  section,
  wrapTool,
  type Agent,
  type Extension,
  type JsonObject,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import * as durableTools from "@earendil-works/pi-durable/tools";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { resolveEnvAbsolutePath } from "../env/paths.ts";
import {
  EDITING_TOOL_NAMES,
  isRecord,
  type ApplyEditsBatchDetails,
  type EditingExecution,
  type ReadonlyReplaceTextRequest,
  type ReadonlyWriteFilesRequest,
} from "../editing/contracts.ts";
import {
  buildEditingSubject,
  editingGuideline,
  formatEditingReceipt,
  patchSchema,
  preparePatchArguments,
  prepareReplaceTextArguments,
  prepareWriteFilesArguments,
  receiptSchema,
  replaceTextSchema,
  writeFilesSchema,
  type EditingDiagnostic,
  type StructuredReceipt,
} from "../editing/schemas.ts";
import {
  applyPatchInEnv,
  replaceTextInEnv,
  writeFilesInEnv,
  type EnvExecutionOptions,
} from "../env/apply-edits.ts";
import { withEnvMutationQueue } from "../env/queue.ts";
import {
  APPLY_PATCH_CONSTRAINED_SAMPLING,
  EDITING_TOOL_DESCRIPTIONS,
  JSON_SCHEMA_CONSTRAINED_SAMPLING,
  getHostFileMutationQueues,
  ownsToolInExtensions,
  renderEditingPromptSection,
  runEnvToolExecution,
  type EditingToolName,
} from "../env/tool-runner.ts";
import type { EnvContext, EnvExecutionEnv, HostFileMutationQueues } from "../env/types.ts";

export {
  applyPatchInEnv,
  buildEditingSubject,
  editingGuideline,
  formatEditingReceipt,
  patchSchema,
  receiptSchema,
  replaceTextInEnv,
  replaceTextSchema,
  withEnvMutationQueue,
  writeFilesInEnv,
  writeFilesSchema,
};
export type {
  ApplyEditsBatchDetails,
  EditingDiagnostic,
  EditingExecution,
  EnvContext,
  EnvExecutionEnv,
  EnvExecutionOptions,
  HostFileMutationQueues,
  ReadonlyReplaceTextRequest,
  ReadonlyWriteFilesRequest,
  StructuredReceipt,
};

export interface ApplyEditsExtensionOptions {
  readonly name?: string | undefined;
}

type EditingTool = ToolRegistration<object, JsonObject>;

const hostFileMutationQueues = getHostFileMutationQueues(durableTools);

async function executeDurableEditingTool(
  toolName: EditingToolName,
  args: unknown,
  api: { readonly env: EnvExecutionEnv | undefined; readonly output: (chunk: string) => void },
  context: EnvContext,
): Promise<ToolExecutionResult<JsonObject>> {
  return runEnvToolExecution(
    toolName,
    args,
    {
      env: api.env,
      output: (chunk) => api.output(chunk.endsWith("\n") ? chunk : `${chunk}\n`),
      hostFileMutationQueues,
    },
    context,
  );
}

function ownsEditingTool(
  agent: Agent,
  name: string,
  ownTools: ReadonlyMap<string, EditingTool>,
): boolean {
  const own = ownTools.get(name);
  return own !== undefined && ownsToolInExtensions(agent.extensions, name, (tool) => tool === own);
}

const EDITING_TOOL_NAME_SET: ReadonlySet<string> = new Set(EDITING_TOOL_NAMES);

function usableSectionTools(agent: Agent, ownTools: ReadonlyMap<string, EditingTool>): string[] {
  const names = new Set(agent.tools.map((tool) => tool.name));
  if (!names.has("codemode")) {
    return [...names];
  }
  for (const tool of agent.callable) {
    if (
      tool.name === "grep" ||
      (EDITING_TOOL_NAME_SET.has(tool.name) && ownsEditingTool(agent, tool.name, ownTools))
    ) {
      names.add(tool.name);
    }
  }
  return [...names];
}

export function createApplyPatchTool(): EditingTool {
  return defineTool({
    name: "apply_patch",
    description: EDITING_TOOL_DESCRIPTIONS.apply_patch,
    parameters: patchSchema,
    structuredOutputSchema: receiptSchema,
    constrainedSampling: APPLY_PATCH_CONSTRAINED_SAMPLING,
    prepareArguments: preparePatchArguments,
    replay: "unsafe",
    executionMode: "parallel",
    subject: (args) => buildEditingSubject("apply_patch", args),
    execute: (args, api, context) =>
      executeDurableEditingTool(
        "apply_patch",
        args,
        { env: api.env, output: (text) => api.output(text) },
        context,
      ),
  });
}

export function createReplaceTextTool(): EditingTool {
  return defineTool({
    name: "replace_text",
    description: EDITING_TOOL_DESCRIPTIONS.replace_text,
    parameters: replaceTextSchema,
    structuredOutputSchema: receiptSchema,
    constrainedSampling: JSON_SCHEMA_CONSTRAINED_SAMPLING,
    prepareArguments: prepareReplaceTextArguments,
    replay: "unsafe",
    executionMode: "parallel",
    subject: (args) => buildEditingSubject("replace_text", args),
    execute: (args, api, context) =>
      executeDurableEditingTool(
        "replace_text",
        args,
        { env: api.env, output: (text) => api.output(text) },
        context,
      ),
  });
}

export function createWriteFilesTool(): EditingTool {
  return defineTool({
    name: "write_files",
    description: EDITING_TOOL_DESCRIPTIONS.write_files,
    parameters: writeFilesSchema,
    structuredOutputSchema: receiptSchema,
    constrainedSampling: JSON_SCHEMA_CONSTRAINED_SAMPLING,
    prepareArguments: prepareWriteFilesArguments,
    replay: "unsafe",
    executionMode: "parallel",
    subject: (args) => buildEditingSubject("write_files", args),
    execute: (args, api, context) =>
      executeDurableEditingTool(
        "write_files",
        args,
        { env: api.env, output: (text) => api.output(text) },
        context,
      ),
  });
}

export function createApplyEditsTools(): [EditingTool, EditingTool, EditingTool] {
  return [createApplyPatchTool(), createReplaceTextTool(), createWriteFilesTool()];
}

// Durable's private tools/path-utils resolves variations of only the submitted spelling,
// before placing it under cwd or home. Preserve URL component boundaries while varying names.
function readSpellings(path: string): string[] {
  const variants = (name: string) => {
    const decomposed = name.normalize("NFD");
    return [
      name,
      name.replace(/ (AM|PM)\./giu, "\u202F$1."),
      decomposed,
      name.replaceAll("'", "’"),
      decomposed.replaceAll("'", "’"),
    ];
  };
  const forms = (name: string) => [
    ...variants(name),
    ...variants(name.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu, " ")),
  ];
  if (path.startsWith("file://")) {
    try {
      const url = new URL(path);
      const names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
      const changed = forms("").flatMap((_, index) => {
        if (names.every((name) => name[index] === name[0])) {
          return [];
        }
        const candidate = new URL(url);
        candidate.pathname = names
          .map((name) => encodeURIComponent(name[index] ?? "").replace(/%3A/giu, ":"))
          .join("/");
        return [candidate.href];
      });
      return [...new Set([path, ...changed])];
    } catch {
      // Durable treats malformed file URLs as ordinary paths.
    }
  }
  return [...new Set(forms(path))];
}

async function editPaths(
  env: ExecutionEnv,
  path: string,
  spellings: readonly string[],
  context: EnvContext,
): Promise<string[]> {
  if (spellings.length > 1) {
    const tried = new Set<string>();
    for (const spelling of spellings) {
      const absolute = await resolveEnvAbsolutePath(env, spelling, context);
      if (tried.has(absolute)) {
        continue;
      }
      tried.add(absolute);
      const exists = await env.exists(absolute, context);
      if (!exists.ok) {
        throw exists.error;
      }
      if (exists.value) {
        return spelling === path ? [path] : [path, spelling];
      }
    }
  }
  return [path];
}

function queueBuiltin(base: ToolRegistration): ToolRegistration {
  return {
    ...base,
    async execute(args, api, context) {
      const { env } = api;
      if (env === undefined || !isRecord(args) || typeof args["path"] !== "string") {
        return base.execute(args, api, context);
      }
      const { path } = args;
      const execute = (scopedContext: EnvContext) => base.execute(args, api, scopedContext);
      const spellings = base.name === "edit" ? readSpellings(path) : undefined;
      if (spellings === undefined || spellings.length <= 1) {
        return withEnvMutationQueue(env, [path], execute, context);
      }

      let paths = await editPaths(env, path, spellings, context);
      for (let attempt = 0; attempt < 3; attempt++) {
        const outcome = await withEnvMutationQueue(
          env,
          paths,
          async (scopedContext) => {
            const current = await editPaths(env, path, spellings, scopedContext);
            if (current.some((spelling) => !paths.includes(spelling))) {
              return { retry: true as const, paths: current };
            }
            return { retry: false as const, result: await execute(scopedContext) };
          },
          context,
        );
        if (!outcome.retry) {
          return outcome.result;
        }
        paths = outcome.paths;
      }
      throw new Error(
        "File spellings changed repeatedly during lock acquisition. No changes were written.",
      );
    },
  };
}

export function createApplyEditsExtension(options?: ApplyEditsExtensionOptions): Extension {
  const tools = createApplyEditsTools();
  const ownTools = new Map<string, EditingTool>(tools.map((tool) => [tool.name, tool]));
  return defineExtension({
    name: options?.name ?? "apply-edits",
    tools,
    wraps: [
      wrapTool<ToolRegistration>(durableTools.createEditTool(), queueBuiltin),
      wrapTool<ToolRegistration>(durableTools.createWriteTool(), queueBuiltin),
    ],
    sections: [
      section("apply-edits", ({ agent }) =>
        renderEditingPromptSection(
          usableSectionTools(agent, ownTools),
          agent.model?.modelId ?? "",
          (name) => ownsEditingTool(agent, name, ownTools),
        ),
      ),
    ],
  });
}

export const applyEditsExtension: Extension = createApplyEditsExtension();
