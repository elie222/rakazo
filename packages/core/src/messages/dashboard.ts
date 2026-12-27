import type { DashboardCardItem, ThreadMessage } from "@rakazo/contracts";
import { plainTextFromMarkdown } from "./markdown-plain.js";

export function formatDashboardCardAge(iso: string, nowMs = Date.now()): string {
  const diffMs = Math.max(0, nowMs - Date.parse(iso));
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function dashboardMessagePlainText(message: ThreadMessage): string {
  return message.blocks
    .flatMap((block) => {
      if (block.kind === "text") return [plainTextFromMarkdown(block.text)];
      if (block.kind === "routine_event") return [block.name];
      return [];
    })
    .join("\n")
    .trim();
}

export function nextDashboardCardId(
  items: readonly Pick<DashboardCardItem, "id">[],
  answeredId: string,
): string | null {
  const idx = items.findIndex((item) => item.id === answeredId);
  if (idx < 0) return null;
  return (items[idx + 1] ?? items[idx - 1])?.id ?? null;
}

export function dashboardThreadTarget(
  item: Pick<DashboardCardItem, "botId" | "groupId">,
): { botId: string } | { groupId: string } {
  return item.groupId ? { groupId: item.groupId } : { botId: item.botId };
}
