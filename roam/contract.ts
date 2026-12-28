import type { ThingValue } from "@earendil-works/pi-roam/v1";
import { switchesValue, toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { applyEditsPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** The editing tools provided by Apply Edits, in Settings display order. */
export const APPLY_EDITS_TOOLS = ["apply_patch", "replace_text", "write_files"] as const;

/** An Apply Edits tool name. */
export type ApplyEditsTool = (typeof APPLY_EDITS_TOOLS)[number];

type ApplyEditsToolsDeclaration = ReturnType<typeof toolSwitches<ApplyEditsTool>>;
// Matches plugin.thing's documented empty events generic default without naming its internal shape.
type ApplyEditsEmptyEvents = { readonly [K in never]: never };

/** The Apply Edits tool switches kind (`fitchmultz.apply-edits.tools`). */
export const ApplyEditsToolsKind: ReturnType<
  typeof applyEditsPlugin.thing<
    "tools",
    ApplyEditsToolsDeclaration["version"],
    ApplyEditsToolsDeclaration["ticks"],
    ApplyEditsToolsDeclaration["state"],
    ApplyEditsToolsDeclaration["methods"],
    ApplyEditsEmptyEvents,
    ApplyEditsToolsDeclaration["input"],
    ApplyEditsToolsDeclaration["implements"]
  >
> = applyEditsPlugin.thing("tools", toolSwitches(APPLY_EDITS_TOOLS, "Apply Edits"));

/** The persisted disabled-switches value per Apply Edits tools thing. */
export const ApplyEditsSwitches: ThingValue<typeof ApplyEditsToolsKind, string[]> =
  applyEditsPlugin.thingValue(ApplyEditsToolsKind, "switches", switchesValue(APPLY_EDITS_TOOLS));
