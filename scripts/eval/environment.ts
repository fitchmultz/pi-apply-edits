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

const previewableEditTools = new Set<string>(EDITING_TOOL_NAMES);
// A model can still attempt a disabled built-in and receive an error.
const editTools = new Set(["edit", "write", ...EDITING_TOOL_NAMES]);
export function isMutationAttempt(toolName: string, args: unknown): boolean {
  return (
    editTools.has(toolName) &&
    !(previewableEditTools.has(toolName) && isRecord(args) && previewRequested(args["preview"]))
  );
}

const gitRepositoryOverrides = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_CONFIG",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_ICASE_PATHSPECS",
  "GIT_LITERAL_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_ATTR_NOSYSTEM",
  "GIT_OPTIONAL_LOCKS",
  "GIT_NAMESPACE",
]);
const gitConfigEntryPattern = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u;

export function withoutGitRepositoryOverrides(env: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => {
      const upper = name.toUpperCase();
      return !gitRepositoryOverrides.has(upper) && !gitConfigEntryPattern.test(upper);
    }),
  );
}
