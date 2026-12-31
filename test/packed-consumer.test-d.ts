import type { Extension } from "@earendil-works/pi-durable";
import type { ThingKind, ThingValue } from "@earendil-works/pi-roam/v1";
import { applyPatchToFiles } from "@fitchmultz/pi-apply-edits";
import {
  createApplyEditsExtension,
  withEnvMutationQueue,
  type EnvExecutionEnv,
} from "@fitchmultz/pi-apply-edits/durable";
import {
  APPLY_EDITS_TOOLS,
  ApplyEditsSwitches,
  ApplyEditsToolsKind,
  messages,
  type ApplyEditsTool,
} from "@fitchmultz/pi-apply-edits/roam/contract";

const tools: readonly ApplyEditsTool[] = APPLY_EDITS_TOOLS;
const kind: ThingKind = ApplyEditsToolsKind;
const switches: ThingValue<typeof ApplyEditsToolsKind, string[]> = ApplyEditsSwitches;
export const extension: Extension = createApplyEditsExtension();
export type Environment = EnvExecutionEnv;
// @ts-expect-error: The public tool union rejects unregistered names.
export const wrongTool: ApplyEditsTool = "not_a_tool";

console.log(
  JSON.stringify({
    root: typeof applyPatchToFiles,
    durable: typeof createApplyEditsExtension,
    queue: typeof withEnvMutationQueue,
    tools,
    kind: kind.name,
    kindContract: kind.contract.name,
    switches: switches.name,
    messages: messages.namespace,
  }),
);
