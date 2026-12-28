import { EDITING_TOOL_NAMES, isRecord } from "../../src/editing/contracts.ts";
import { previewRequested } from "../../src/editing/schemas.ts";

export const pinnedTools: readonly string[] = [
  "read",
  "bash",
  "grep",
  "find",
  "ls",
  ...EDITING_TOOL_NAMES,
];

// A model can still attempt a disabled built-in and receive an error.
const editTools = new Set(["edit", "write", ...EDITING_TOOL_NAMES]);
export function isMutationAttempt(toolName: string, args: unknown): boolean {
  return editTools.has(toolName) && !(isRecord(args) && previewRequested(args.preview));
}

const gitRepositoryOverrides = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
]);

export function withoutGitRepositoryOverrides(env: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !gitRepositoryOverrides.has(name.toUpperCase())),
  );
}
