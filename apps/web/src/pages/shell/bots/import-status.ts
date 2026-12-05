import { i18n } from "@lingui/core";
import { useLingui } from "@lingui/react/macro";
import type { AgentImportNeed, AgentImportStatus } from "@rakazo/contracts";
import { englishImportNeed, importNeedMessage } from "@rakazo/i18n/import-need";

/** Short labels for what an imported item needs, shared by the preview and the chat checklist. */
export function useImportStatusText() {
  const { t } = useLingui();
  const need = (item: AgentImportNeed): string => {
    const message = importNeedMessage(item);
    return i18n.locale ? i18n._(message) : englishImportNeed(message);
  };
  const status = (value: AgentImportStatus): string => {
    switch (value.kind) {
      case "ready":
        return t`Ready`;
      case "needs_setup":
        return value.needs.map(need).join(", ");
      case "needs_review":
        return t`Contains code to run`;
      case "unsupported":
        return value.reason === "not_in_catalog"
          ? t`Not in Rakazo's catalog`
          : t`Not supported in Rakazo`;
    }
  };
  return { need, status };
}
