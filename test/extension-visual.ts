import assert from "node:assert/strict";
import {
  initTheme,
  type AgentSession,
  type AgentToolResult,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import { renderContext } from "./extension-harness.ts";

export const EXPAND_HINT = "(app.tools.expand to expand)";

export function fixtureTheme(session: AgentSession): Theme {
  initTheme("dark", false);
  return session.extensionRunner.getUIContext().theme;
}

/** The result part of a tool card, drawn the way Pi calls the registered renderer. */
export function resultCard(
  tool: ToolDefinition<TSchema, unknown, unknown>,
  result: Readonly<{
    content: readonly AgentToolResult<unknown>["content"][number][];
    details: unknown;
    isError?: boolean | undefined;
  }>,
  view: Readonly<{ expanded: boolean; theme: Theme; cwd: string }>,
): string {
  const render = tool.renderResult;
  assert(render);
  return render(
    { content: [...result.content], details: result.details },
    { expanded: view.expanded, isPartial: false },
    view.theme,
    renderContext(view.cwd, result.isError === true, view.expanded),
  )
    .render(200)
    .map((line) => stripTerminalSequences(line).trimEnd())
    .join("\n");
}
