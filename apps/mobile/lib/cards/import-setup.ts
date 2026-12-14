import type { AgentImportNeed, AgentImportSetupItem, MessageBlock } from "@autobots/contracts";
import { englishImportNeed, importNeedMessage } from "@autobots/i18n/import-need";
import { i18n } from "@lingui/core";

export type ImportSetupBlock = Extract<MessageBlock, { kind: "import_setup" }>;

/** A short label for what an item needs, matching the web checklist. */
export function importNeedText(need: AgentImportNeed): string {
  const message = importNeedMessage(need);
  return i18n.locale ? i18n._(message) : englishImportNeed(message);
}

/** The row's second line: what it still needs. */
export function importSetupDetail(item: AgentImportSetupItem): string {
  if (item.kind === "model")
    return importNeedText({ kind: "api_key", provider: item.providerName ?? item.provider });
  if (item.kind === "routine") return importNeedText({ kind: "turn_on" });
  return item.needs.map(importNeedText).join(", ");
}
