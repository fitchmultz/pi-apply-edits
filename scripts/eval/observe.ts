import { createHash, hash } from "node:crypto";
import {
  cpSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { getPackageDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EDITING_TOOL_NAMES } from "../../src/editing/contracts.ts";
import { isMutationAttempt, pinnedTools } from "./environment.ts";
import type { Observation } from "./types.ts";

// A shell command can mutate the fixture without looking like a conventional shell edit.
function fingerprint(root: string): string {
  const digest = createHash("sha256");
  function visit(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name === ".git") {
        continue;
      }
      const path = join(dir, entry.name);
      digest.update(JSON.stringify([path, lstatSync(path).mode]));
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile()) {
        digest.update(hash("sha256", readFileSync(path)));
      } else if (entry.isSymbolicLink()) {
        digest.update(readlinkSync(path));
      }
    }
  }
  visit(root);
  return digest.digest("hex");
}

function matchesTools(active: readonly string[]): boolean {
  return active.length === pinnedTools.length && pinnedTools.every((name) => active.includes(name));
}

function matchesExtension(pi: ExtensionAPI, extension: string): boolean {
  const tools = pi.getAllTools();
  const selected = realpathSync(extension);
  return EDITING_TOOL_NAMES.every((name) => {
    const tool = tools.find((item) => item.name === name);
    if (tool === undefined) {
      return false;
    }
    const source = realpathSync(tool.sourceInfo.path);
    return source === selected || source.startsWith(selected + sep);
  });
}

// Pi awaits turn_end before the next request. Reading streamed stdout in the parent
// instead can race a subsequent edit. Run the independent oracle after Pi exits.
export default function observe(pi: ExtensionAPI): void {
  const out = process.env.PAE_EVAL_OBSERVATION;
  const extension = process.env.PAE_EVAL_EXTENSION;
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
  let edit = false;
  let shell: Observation["firstMutationShell"] = "none";
  const editors = new Set<string>();
  const shells = new Map<string, { before: string; overlaps: boolean }>();
  let toolsMatch = true;
  let extensionMatch = true;
  pi.on("turn_start", () => {
    turn++;
    edit = false;
    shell = "none";
    editors.clear();
    shells.clear();
  });
  pi.on("tool_execution_start", ({ toolCallId, toolName, args }) => {
    if (toolName === "bash") {
      shells.set(toolCallId, { before: fingerprint(root), overlaps: editors.size > 0 });
    }
    if (isMutationAttempt(toolName, args)) {
      edit = true;
      editors.add(toolCallId);
      for (const pending of shells.values()) {
        pending.overlaps = true;
      }
    }
  });
  pi.on("tool_execution_end", ({ toolCallId }) => {
    editors.delete(toolCallId);
    const pending = shells.get(toolCallId);
    if (pending !== undefined) {
      shells.delete(toolCallId);
      if (pending.before !== fingerprint(root) && shell !== "bypass") {
        // Pi preflights parallel calls together. A changed tree alone cannot
        // distinguish a concurrent editor publication from the shell's work.
        shell = pending.overlaps ? "unattributed" : "bypass";
      }
    }
  });
  pi.on("turn_end", (_event, ctx) => {
    toolsMatch &&= matchesTools(pi.getActiveTools());
    extensionMatch &&= matchesExtension(pi, extension);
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
    writeFileSync(join(out, "observation.json"), JSON.stringify(observation));
  });
}
