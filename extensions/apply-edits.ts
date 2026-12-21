import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SourceInfo,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { maySupportExistingFileReplacement, onUnsupportedFilesystem } from "../src/fs/support.ts";
import { isRecord } from "../src/editing/contracts.ts";
import {
  createEditingCallTracker,
  createEditingTools,
  EDITING_TOOL_NAMES,
  type EditingCallTracker,
} from "../src/tools.ts";

export default function editingExtension(pi: ExtensionAPI): void {
  let nativeContext: ExtensionContext | undefined;
  const tracker = createEditingCallTracker();
  pi.registerFlag("apply-edits-with-builtins", {
    type: "boolean",
    default: false,
    description: "Keep Pi's built-in edit and write tools active alongside the editing tools",
  });
  const tools = createEditingTools((ctx) => {
    const current = ctx ?? nativeContext;
    if (current === undefined) {
      throw new Error(
        "Editing session context is not initialized. Start a session or prompt first.",
      );
    }
    return resolveExecutionCwd(pi, current);
  }, tracker);
  const [apply, replace, write] = tools;
  pi.registerTool(apply);
  pi.registerTool(replace);
  pi.registerTool(write);
  const ownsTool = (name: string, catalog?: readonly ToolInfo[]) =>
    tools.some(
      (tool) =>
        tool.name === name &&
        (catalog ?? pi.getAllTools()).find((registered) => registered.name === name)?.parameters ===
          tool.parameters,
    );
  registerCallTracking(pi, ownsTool, tracker);

  const replaceBuiltins = builtinWriterReplacement(pi, ownsTool);
  const start = (
    ctx: ExtensionContext,
    selectedTools?: readonly string[],
  ): string[] | undefined => {
    nativeContext = ctx;
    return replaceBuiltins(selectedTools);
  };
  pi.on("session_start", (_event, ctx) => {
    start(ctx);
  });
  pi.on("before_agent_start", (event, ctx) => {
    const { systemPromptOptions } = event;
    // Bare SDK prompts omit session_start, and later tool changes can re-activate built-in writers.
    const nextSelected = start(ctx, systemPromptOptions.selectedTools);
    if (nextSelected !== undefined) {
      systemPromptOptions.selectedTools = nextSelected;
    }
    const { selectedTools, hiddenTools, toolGuidelines } = systemPromptOptions;
    const visible = (name: string) => selectedTools.includes(name) && !hiddenTools.includes(name);
    const catalog = pi.getAllTools();
    const writers = EDITING_TOOL_NAMES.filter((name) => visible(name) && ownsTool(name, catalog));
    const [first] = writers;
    if (first !== undefined) {
      toolGuidelines[first] = [
        editingGuideline(writers, ctx.model?.id ?? "", visible("grep")),
        ...(toolGuidelines[first] ?? []),
      ];
    }
  });
  pi.on("session_before_compact", (event) => {
    for (const message of [
      ...event.preparation.messagesToSummarize,
      ...event.preparation.turnPrefixMessages,
    ]) {
      if (message.role !== "toolResult" || !tools.some((tool) => tool.name === message.toolName)) {
        continue;
      }
      const details = message.details;
      if (!isRecord(details) || details.preview === true || !Array.isArray(details.modifiedFiles)) {
        continue;
      }
      // Partial-error receipts still contain completed mutations.
      for (const path of details.modifiedFiles) {
        if (typeof path === "string" && isAbsolute(path)) {
          event.preparation.fileOps.edited.add(path);
        }
      }
    }
  });
}

function editingGuideline(writers: readonly string[], model: string, grep: boolean): string {
  const replace = writers.includes("replace_text");
  const gemini = replace && /(?:^|\/)gemini(?:(?:-live)?-4(?:$|[.-])|-helium$)/i.test(model);
  const choices = [];
  if (writers.includes("apply_patch")) {
    choices.push(
      gemini
        ? "apply_patch for moves/deletes"
        : "apply_patch for focused edits and moves (keep a move and its edits in one section)",
    );
  }
  if (gemini) {
    choices.unshift("replace_text for targeted edits");
  } else if (replace) {
    choices.push("replace_text for repeats or ranges");
  }
  if (writers.includes("write_files")) {
    choices.push("write_files for whole files");
  }
  const locate = grep ? "Locate edits with grep context before full reads. " : "";
  const lead = gemini
    ? `${locate}When sites are specified, leave related code alone even for consistency. Include distinctive text for repeats. Prefer`
    : "Use";
  return `${lead} ${choices.join(", ")}. Preview only when needed.`;
}

function registerCallTracking(
  pi: ExtensionAPI,
  ownsTool: (name: string) => boolean,
  tracker: EditingCallTracker,
): void {
  pi.on("tool_execution_start", (event) => {
    if (ownsTool(event.toolName)) {
      tracker.start(event.toolCallId, event.args);
    }
  });
  pi.on("tool_execution_end", (event) => {
    tracker.end(event.toolCallId);
  });
  pi.on("session_shutdown", () => {
    tracker.clear();
  });
}

/**
 * Replace Pi's built-in writers while the editing tools are active. They return when a filesystem
 * cannot support verified publication, because they write files in place.
 */
type WriterSuppression =
  | { readonly kind: "none" }
  | { readonly kind: "suppressed"; readonly names: readonly string[] }
  | { readonly kind: "restored" };

function builtinWriterReplacement(
  pi: ExtensionAPI,
  ownsTool: (name: string) => boolean,
): (selectedTools?: readonly string[]) => string[] | undefined {
  let suppression: WriterSuppression = { kind: "none" };
  let stopWatching: (() => void) | undefined;
  const restore = () => {
    if (suppression.kind === "suppressed") {
      const { names } = suppression;
      const active = pi.getActiveTools();
      const eligible = replaceableWriterNames(pi);
      const restored = names.filter((name) => !active.includes(name) && eligible.has(name));
      if (restored.length > 0) {
        pi.setActiveTools([...active, ...restored]);
      }
    }
    // Remember the refusal even when no built-ins needed restoring; a rejected restore stays retryable.
    suppression = { kind: "restored" };
  };
  pi.on("session_shutdown", () => {
    stopWatching?.();
    stopWatching = undefined;
    suppression = { kind: "none" };
  });
  return (selectedTools) => {
    stopWatching ??= onUnsupportedFilesystem(restore);
    if (suppression.kind === "restored") {
      return;
    }
    const plan = planWriterSuppression(pi, ownsTool, selectedTools);
    if (plan === undefined) {
      return;
    }
    if (plan.activeKept !== undefined) {
      pi.setActiveTools(plan.activeKept);
    }
    if (plan.activeRemoved.length > 0) {
      const retained = suppression.kind === "suppressed" ? suppression.names : [];
      suppression = {
        kind: "suppressed",
        names: [...new Set([...retained, ...plan.activeRemoved])],
      };
    }
    return plan.selectedKept;
  };
}

interface WriterUpdate {
  readonly kept?: string[];
  readonly removed: readonly string[];
}

interface SuppressionPlan {
  readonly activeKept: string[] | undefined;
  readonly selectedKept: string[] | undefined;
  readonly activeRemoved: readonly string[];
}

function planWriterSuppression(
  pi: ExtensionAPI,
  ownsTool: (name: string) => boolean,
  selectedTools: readonly string[] | undefined,
): SuppressionPlan | undefined {
  if (keepBuiltins(pi) || !maySupportExistingFileReplacement()) {
    return;
  }
  const activeCandidate = candidateTools(pi.getActiveTools(), ownsTool);
  const selectedCandidate = candidateTools(selectedTools, ownsTool);
  if (activeCandidate === undefined && selectedCandidate === undefined) {
    return;
  }
  const replaceable = replaceableWriterNames(pi);
  const activeUpdate = stripReplaceableWriters(activeCandidate, replaceable);
  const selectedUpdate = stripReplaceableWriters(selectedCandidate, replaceable);
  if (activeUpdate.removed.length === 0 && selectedUpdate.removed.length === 0) {
    return;
  }
  return {
    activeKept: activeUpdate.kept,
    selectedKept: selectedUpdate.kept,
    activeRemoved: activeUpdate.removed,
  };
}

function candidateTools(
  tools: readonly string[] | undefined,
  ownsTool: (name: string) => boolean,
): readonly string[] | undefined {
  return tools !== undefined &&
    tools.some((name) => name === "edit" || name === "write") &&
    tools.some((name) => ownsTool(name))
    ? tools
    : undefined;
}

function replaceableWriterNames(pi: ExtensionAPI): ReadonlySet<string> {
  return new Set(
    pi
      .getAllTools()
      .filter(isReplaceableWriter)
      .map((tool) => tool.name),
  );
}

function stripReplaceableWriters(
  tools: readonly string[] | undefined,
  replaceable: ReadonlySet<string>,
): WriterUpdate {
  if (tools === undefined) {
    return { removed: [] };
  }
  const removed = tools.filter((name) => replaceable.has(name));
  if (removed.length === 0) {
    return { removed };
  }
  return { kept: tools.filter((name) => !replaceable.has(name)), removed };
}

function isReplaceableWriter(tool: Readonly<ToolInfo>): boolean {
  return (
    (tool.name === "edit" || tool.name === "write") &&
    (tool.sourceInfo.source === "builtin" || isDirectoryOwner(tool.sourceInfo))
  );
}

function resolveExecutionCwd(pi: ExtensionAPI, ctx: ExtensionContext): string {
  const request: { sessionManager: ExtensionContext["sessionManager"]; result?: unknown } = {
    sessionManager: ctx.sessionManager,
  };
  pi.events.emit("pi-change-working-dir:resolve-execution-cwd", request);
  const result = request.result;
  if (result !== undefined) {
    return directoryReply(result);
  }
  if (
    pi
      .getAllTools()
      .some((tool) => tool.name === "change_dir" && isDirectoryOwner(tool.sourceInfo)) ||
    pi
      .getCommands()
      .some(
        (command) => /^cwd(?::\d+)?$/.test(command.name) && isDirectoryOwner(command.sourceInfo),
      )
  ) {
    throw new Error(
      "Update pi-change-working-dir and restart Pi before using editing tools; the loaded owner cannot resolve its execution directory.",
    );
  }
  return ctx.cwd;
}

function directoryReply(result: unknown): string {
  const invalid =
    "pi-change-working-dir returned an invalid execution directory. Update the extension and restart Pi.";
  if (!isRecord(result)) {
    throw new Error(invalid);
  }
  if (result.error !== undefined) {
    throw new Error(
      typeof result.error === "string" && result.error.length > 0 ? result.error : invalid,
    );
  }
  if (typeof result.cwd !== "string" || !isAbsolute(result.cwd) || result.cwd.includes("\0")) {
    throw new Error(invalid);
  }
  return result.cwd;
}

const DIRECTORY_OWNER_PACKAGE_NAMES = new Set([
  "pi-change-working-dir",
  "@fitchmultz/pi-change-working-dir",
]);

function isDirectoryOwner(source: Readonly<SourceInfo>): boolean {
  if (
    /^(?:npm:(?:@fitchmultz\/)?pi-change-working-dir|git:github\.com\/fitchmultz\/pi-change-working-dir(?:\.git)?)(?:@.+)?$/.test(
      source.source,
    )
  ) {
    return true;
  }
  const directories = [source.baseDir, isAbsolute(source.path) ? dirname(source.path) : undefined];
  return directories.some((directory) => {
    if (directory === undefined || !isAbsolute(directory)) {
      return false;
    }
    try {
      const manifest: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      return (
        isRecord(manifest) &&
        typeof manifest.name === "string" &&
        DIRECTORY_OWNER_PACKAGE_NAMES.has(manifest.name)
      );
    } catch {
      return false;
    }
  });
}

function keepBuiltins(pi: ExtensionAPI): boolean {
  return (
    pi.getFlag("apply-edits-with-builtins") === true ||
    new Set(["1", "true", "yes", "on"]).has(
      (process.env.PI_APPLY_EDITS_KEEP_BUILTINS ?? "").trim().toLowerCase(),
    )
  );
}
