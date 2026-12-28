import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, EditIcon } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { APPLY_EDITS_CARDS } from "./cards.tsx";
import { APPLY_EDITS_TOOLS, ApplyEditsToolsKind } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
  switchesPage(self, ApplyEditsToolsKind, {
    makeRow: CheckRow,
    title: messages.message("kindTitle"),
    icon: EditIcon,
    note: messages.message("toolsNote"),
    hiddenLine: messages.message("hiddenLine"),
    switches: APPLY_EDITS_TOOLS,
    labels: {
      apply_patch: {
        label: messages.message("toolApplyPatch"),
        line: messages.message("toolApplyPatchLine"),
      },
      replace_text: {
        label: messages.message("toolReplaceText"),
        line: messages.message("toolReplaceTextLine"),
      },
      write_files: {
        label: messages.message("toolWriteFiles"),
        line: messages.message("toolWriteFilesLine"),
      },
    },
  });
  for (const { tool, card } of APPLY_EDITS_CARDS) {
    toolCard(self, tool, card);
  }
  self.contribute(Translations, messages.translations);
});
