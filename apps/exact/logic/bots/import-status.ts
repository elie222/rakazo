import type { AgentImportNeed } from "@rakazo/contracts";
import { englishImportNeed, importNeedMessage } from "@rakazo/i18n/import-need";

export function need(item: AgentImportNeed): string {
  return englishImportNeed(importNeedMessage(item));
}
