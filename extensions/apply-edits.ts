import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import * as host from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
  SourceInfo,
  ToolDefinition,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import {
  maySupportExistingFileReplacement,
  runWithUnsupportedFilesystemHandler,
} from "../src/fs/support.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { setDefaultMutationQueueAdapter } from "../src/editing/queue.ts";
import { editingGuideline } from "../src/editing/schemas.ts";
import {
  createEditingCallTracker,
  createEditingTools,
  EDITING_TOOL_NAMES,
  type EditingCallTracker,
} from "../src/tools.ts";

export default function editingExtension(pi: ExtensionAPI): void {
  setDefaultMutationQueueAdapter(host);
  let nativeContext: ExtensionContext | undefined;
  let writerReplacement: ReturnType<typeof builtinWriterReplacement> | undefined;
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
  function register<T extends TSchema, D, S>(tool: ToolDefinition<T, D, S>): void {
    pi.registerTool({
      ...tool,
      execute(...args) {
        const session = writerReplacement;
        return runWithUnsupportedFilesystemHandler(
          () => {
            if (session === writerReplacement) {
              session?.restore();
            }
          },
          () => tool.execute(...args),
        );
      },
    });
  }
  const [apply, replace, write] = tools;
  register(apply);
  register(replace);
  register(write);
  const ownsTool = (name: string, catalog?: readonly ToolInfo[]) =>
    tools.some(
      (tool) =>
        tool.name === name &&
        (catalog ?? pi.getAllTools()).find((registered) => registered.name === name)?.parameters ===
          tool.parameters,
    );
  registerCallTracking(pi, ownsTool, tracker);

  const start = (ctx: ExtensionContext) => {
    nativeContext = ctx;
    writerReplacement ??= builtinWriterReplacement(pi, ownsTool);
    writerReplacement.suppress();
  };
  pi.on("session_start", (_event, ctx) => {
    start(ctx);
  });
  pi.on("session_shutdown", () => {
    writerReplacement = undefined;
  });
  pi.on("before_agent_start", (event, ctx) => {
    // Bare SDK prompts omit session_start, and later tool changes can re-activate built-in writers.
    // Editing the prompt's selectedTools would override even a later peer's setActiveTools.
    start(ctx);
    const active = pi.getActiveTools();
    const { hiddenTools, toolGuidelines } = event.systemPromptOptions;
    const visible = (name: string) => active.includes(name) && !hiddenTools.includes(name);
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
  ownsTool: (name: string, catalog: readonly ToolInfo[]) => boolean,
) {
  let suppression: WriterSuppression = { kind: "none" };
  const restore = () => {
    if (suppression.kind === "suppressed") {
      const { names } = suppression;
      const active = pi.getActiveTools();
      const eligible = replaceableWriterNames(pi.getAllTools());
      const restored = names.filter((name) => !active.includes(name) && eligible.has(name));
      if (restored.length > 0) {
        pi.setActiveTools([...active, ...restored]);
      }
    }
    // Remember the refusal even when no built-ins needed restoring; a rejected restore stays retryable.
    suppression = { kind: "restored" };
  };
  const suppress = () => {
    if (suppression.kind === "restored") {
      return;
    }
    const active = pi.getActiveTools();
    const catalog = pi.getAllTools();
    const replaceable = replaceableWriterNames(catalog);
    const editing = active.some((name) => ownsTool(name, catalog));
    const previous = suppression.kind === "suppressed" ? suppression.names : [];
    // A late registration inherits the inactive slot of the writer we suppressed.
    // Forget that slot even if a peer has since switched to a read-only selection.
    const custom = previous.filter(
      (name) =>
        editing &&
        !replaceable.has(name) &&
        !active.includes(name) &&
        catalog.some((tool) => tool.name === name),
    );
    const suppressBuiltins = editing && !keepBuiltins(pi) && maySupportExistingFileReplacement();
    const removed = suppressBuiltins ? active.filter((name) => replaceable.has(name)) : [];
    if (removed.length > 0 || custom.length > 0) {
      pi.setActiveTools([...active.filter((name) => !removed.includes(name)), ...custom]);
    }
    const names = [...replaceable].filter(
      (name) => previous.includes(name) || removed.includes(name),
    );
    suppression = names.length === 0 ? { kind: "none" } : { kind: "suppressed", names };
  };
  return { suppress, restore };
}

function replaceableWriterNames(catalog: readonly ToolInfo[]): ReadonlySet<string> {
  return new Set(catalog.filter(isReplaceableWriter).map((tool) => tool.name));
}

function isReplaceableWriter(tool: Readonly<ToolInfo>): boolean {
  return (
    (tool.name === "edit" || tool.name === "write") &&
    (tool.sourceInfo.source === "builtin" || isDirectoryOwner(tool.sourceInfo))
  );
}

function resolveExecutionCwd(pi: ExtensionAPI, ctx: ExtensionContext): string {
  const request: {
    cwd: string;
    sessionManager: ExtensionContext["sessionManager"];
    result?: unknown;
  } = {
    cwd: ctx.cwd,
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
