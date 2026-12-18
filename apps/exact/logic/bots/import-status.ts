import type { AgentImportNeed, AgentImportStatus } from "@rakazo/contracts";
import { englishImportNeed, importNeedMessage } from "@rakazo/i18n/import-need";

export function need(item: AgentImportNeed): string {
  return englishImportNeed(importNeedMessage(item));
}

export function importStatusText(status: AgentImportStatus): string {
  switch (status.kind) {
    case "ready":
      return "Ready";
    case "needs_setup":
      return status.needs.map(need).join(", ");
    case "needs_review":
      return "Contains code to run";
    case "unsupported":
      return status.reason === "not_in_catalog"
        ? "Not in Rakazo's catalog"
        : "Not supported in Rakazo";
  }
}
