import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { APPLY_EDITS_TOOLS, ApplyEditsSwitches, ApplyEditsToolsKind } from "./contract.ts";

export default defineFacet((host) => {
  serveToolSwitches(host, ApplyEditsToolsKind, APPLY_EDITS_TOOLS, ApplyEditsSwitches);
});
