import type { ThingValue } from "@earendil-works/pi-roam/v1";
import { switchesValue, toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { applyEditsPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** The editing tools provided by Apply Edits, in Settings display order. */
export const APPLY_EDITS_TOOLS = ["apply_patch", "replace_text", "write_files"] as const;

/** An Apply Edits tool name. */
export type ApplyEditsTool = (typeof APPLY_EDITS_TOOLS)[number];

type ApplyEditsToolsDeclaration = ReturnType<typeof toolSwitches<ApplyEditsTool>>;
type ApplyEditsEmptyEvents = NonNullable<
  ApplyEditsToolsDeclaration["implements"]["contract"]["~shape"]
>["history"][number]["members"]["events"];

/** The type of the Apply Edits tools kind (`fitchmultz.apply-edits.tools`). */
export type ApplyEditsToolsKindType = ReturnType<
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
>;

/** The Apply Edits tool switches kind (`fitchmultz.apply-edits.tools`). */
export const ApplyEditsToolsKind: ApplyEditsToolsKindType = applyEditsPlugin.thing(
  "tools",
  toolSwitches(APPLY_EDITS_TOOLS, "Apply Edits"),
);

/** The type of the persisted disabled-switches value per Apply Edits tools thing. */
export type ApplyEditsSwitchesType = ThingValue<ApplyEditsToolsKindType, string[]>;

/** The persisted disabled-switches value per Apply Edits tools thing. */
export const ApplyEditsSwitches: ApplyEditsSwitchesType = applyEditsPlugin.thingValue(
  ApplyEditsToolsKind,
  "switches",
  switchesValue(APPLY_EDITS_TOOLS),
);
