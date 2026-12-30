import { createHash, hash } from "node:crypto";
import {
  cpSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { getPackageDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EDITING_TOOL_NAMES, isRecord } from "../../src/editing/contracts.ts";
import { isCode, isMissingPathError } from "../../src/fs/errors.ts";
import { isMutationAttempt, pinnedTools } from "./environment.ts";
import type { Observation } from "./types.ts";

// A shell command can mutate the fixture without looking like a conventional shell edit.
export function fingerprint(root: string): string {
  const digest = createHash("sha256");
  function visit(path: string): void {
    let mode: number | undefined;
    let entries: string[] | undefined;
    try {
      const stat = lstatSync(path);
      mode = stat.mode;
      if (stat.isDirectory()) {
        entries = readdirSync(path).sort((a, b) => a.localeCompare(b));
        digest.update(JSON.stringify([path, mode]));
      } else if (stat.isFile()) {
        digest.update(JSON.stringify([path, mode, "file", hash("sha256", readFileSync(path))]));
      } else if (stat.isSymbolicLink()) {
        const target = readlinkSync(path, { encoding: "buffer" });
        digest.update(JSON.stringify([path, mode, "symlink", target.toString("base64")]));
      } else {
        digest.update(JSON.stringify([path, mode]));
      }
    } catch (error: unknown) {
      if (isMissingPathError(error)) {
        return;
      }
      if (isCode(error, "EACCES") || isCode(error, "EPERM")) {
        digest.update(
          JSON.stringify([
            path,
            mode ?? null,
            "unreadable",
            isCode(error, "EACCES") ? "EACCES" : "EPERM",
          ]),
        );
        return;
      }
      throw error;
    }
    if (entries !== undefined) {
      for (const name of entries) {
        if (path !== root || name !== ".git") {
          visit(join(path, name));
        }
      }
    }
  }
  visit(root);
  return digest.digest("hex");
}

function matchesTools(active: readonly string[]): boolean {
  return active.length === pinnedTools.length && pinnedTools.every((name) => active.includes(name));
}

function canonicalPath(path: unknown): string | undefined {
  if (typeof path !== "string" || path.length === 0) {
    return undefined;
  }
  try {
    return realpathSync(path);
  } catch (error: unknown) {
    if (isMissingPathError(error) || isCode(error, "EINVAL")) {
      return undefined;
    }
    throw error;
  }
}

export function matchesExtension(
  pi: Pick<ExtensionAPI, "getAllTools">,
  extension: string,
): boolean {
  const selected = canonicalPath(extension);
  if (selected === undefined) {
    return false;
  }
  const tools = pi.getAllTools();
  return EDITING_TOOL_NAMES.every((name) => {
    const tool = tools.find((item) => item.name === name);
    if (tool === undefined) {
      return false;
    }
    const sourceInfo: unknown = tool.sourceInfo;
    const source = isRecord(sourceInfo) ? canonicalPath(sourceInfo["path"]) : undefined;
    return source !== undefined && (source === selected || source.startsWith(selected + sep));
  });
}

export function resolveTurnShell(
  changedShells: readonly ReadonlySet<string>[],
  executedEditors: ReadonlySet<string>,
  pendingEditors: ReadonlySet<string>,
  hostReportsDuration: boolean,
): Observation["firstMutationShell"] {
  let shell: Observation["firstMutationShell"] = "none";
  for (const overlaps of changedShells) {
    // Pi preflights parallel calls together. A changed tree alone cannot
    // distinguish a concurrent editor publication from the shell's work,
    // unless the overlapping editor call never executed.
    const overlappedExecuted = hostReportsDuration
      ? [...overlaps].some((id) => executedEditors.has(id) || pendingEditors.has(id))
      : overlaps.size > 0;
    if (!overlappedExecuted) {
      return "bypass";
    }
    shell = "unattributed";
  }
  return shell;
}

// Pi awaits turn_end before the next request. Reading streamed stdout in the parent
// instead can race a subsequent edit. Run the independent oracle after Pi exits.
export default function observe(pi: ExtensionAPI): void {
  const out = process.env["PAE_EVAL_OBSERVATION"];
  const extension = process.env["PAE_EVAL_EXTENSION"];
  if (out === undefined || extension === undefined) {
    return;
  }
  const root = process.cwd();
  let turn = 0;
  let mutationTurns = 0;
  let bypassTurns = 0;
  let unattributedTurns = 0;
  let firstMutationShell: Observation["firstMutationShell"] = "none";
  let firstMutationTurn: number | null = null;
  let hostReportsDuration = false;
  let edit = false;
  const editors = new Set<string>();
  const executedEditors = new Set<string>();
  const shells = new Map<string, { before: string; overlaps: Set<string> }>();
  const changedShells: ReadonlySet<string>[] = [];
  let toolsMatch = true;
  let extensionMatch = true;
  pi.on("turn_start", () => {
    turn++;
    edit = false;
    editors.clear();
    executedEditors.clear();
    shells.clear();
    changedShells.length = 0;
  });
  pi.on("tool_execution_start", ({ toolCallId, toolName, args }) => {
    if (toolName === "bash") {
      shells.set(toolCallId, { before: fingerprint(root), overlaps: new Set(editors) });
    }
    if (isMutationAttempt(toolName, args)) {
      edit = true;
      editors.add(toolCallId);
      for (const pending of shells.values()) {
        pending.overlaps.add(toolCallId);
      }
    }
  });
  pi.on("tool_execution_end", ({ toolCallId, durationMs }) => {
    if (typeof durationMs === "number") {
      hostReportsDuration = true;
    }
    if (editors.delete(toolCallId) && typeof durationMs === "number") {
      executedEditors.add(toolCallId);
    }
    const pending = shells.get(toolCallId);
    if (pending !== undefined) {
      shells.delete(toolCallId);
      if (pending.before !== fingerprint(root)) {
        changedShells.push(pending.overlaps);
      }
    }
  });
  pi.on("turn_end", (_event, ctx) => {
    toolsMatch &&= matchesTools(pi.getActiveTools());
    extensionMatch &&= matchesExtension(pi, extension);
    const shell = resolveTurnShell(changedShells, executedEditors, editors, hostReportsDuration);
    if (shell === "bypass") {
      bypassTurns++;
    } else if (shell === "unattributed") {
      unattributedTurns++;
    }
    if (edit || shell !== "none") {
      mutationTurns++;
      if (firstMutationTurn === null) {
        firstMutationTurn = turn;
        firstMutationShell = shell;
        cpSync(root, join(out, "first"), { recursive: true, verbatimSymlinks: true });
      }
    }
    const observation: Observation = {
      host: `${VERSION}:${hash("sha256", getPackageDir()).slice(0, 12)}`,
      model: ctx.model === undefined ? "" : `${ctx.model.provider}/${ctx.model.id}`,
      thinking: pi.getThinkingLevel(),
      toolsMatch,
      extensionMatch,
      mutationTurns,
      bypassTurns,
      unattributedTurns,
      firstMutationShell,
      firstMutationTurn,
    };
    const temporary = join(out, "observation.json.tmp");
    writeFileSync(temporary, JSON.stringify(observation));
    renameSync(temporary, join(out, "observation.json"));
  });
}
