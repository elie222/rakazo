import { t } from "@lingui/core/macro";
import type { SearchHit, SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { dedupeSearchHits, searchHitListKey, searchHitRowPreview } from "@rakazo/core";
import { searchKindLabel } from "@rakazo/i18n/search";
import type { MobileBot, MobileGroup } from "../api/mobile-types";
import { filterBots } from "../inbox/inbox";
import type { InboxSpace } from "../inbox/inbox-spaces";
import { previewSnippet } from "../messages/preview";
import { mobileSearchDestination } from "./search-destination";

export type SearchFilter = "all" | "bot" | "group" | "message" | "file" | "routine";

export type SearchSheetRow = {
  key: string;
  title: string;
  preview: string;
  label: string;
  bot?: SpaceBot | MobileBot;
  group?: SpaceGroup | MobileGroup;
  kind: SearchHit["kind"];
  spaceId?: string;
  destination: ReturnType<typeof mobileSearchDestination>;
};

export function searchSheetRows(
  spaces: readonly InboxSpace[],
  query: string,
  hits: readonly SearchHit[],
  filter: SearchFilter = "all",
): SearchSheetRow[] {
  // An archived bot is in the roster only while its read-only chat opens; search skips it.
  const bots = spaces
    .flatMap((space) => space.bots)
    .filter((bot) => !("archivedAt" in bot && bot.archivedAt));
  const groups = spaces.flatMap((space) => space.groups);
  const rows: SearchSheetRow[] = [
    ...(filter === "all" || filter === "bot"
      ? filterBots(bots, query).map(
          (bot): SearchSheetRow => ({
            key: `bot-${bot.id}`,
            title: bot.name,
            preview: previewSnippet(bot.preview, 40) || t`No messages yet`,
            label: t`Bot`,
            bot,
            kind: "conversation",
            spaceId: bot.spaceId,
            destination: { pathname: "/thread", params: { botId: bot.id, name: bot.name } },
          }),
        )
      : []),
    ...(filter === "all" || filter === "group"
      ? filterBots(groups, query).map(
          (group): SearchSheetRow => ({
            key: `group-${group.id}`,
            title: group.name,
            preview:
              previewSnippet(group.preview, 40) ||
              group.members.map((member) => member.name).join(", "),
            label: t`Group`,
            group,
            kind: "conversation",
            spaceId: group.spaceId,
            destination: {
              pathname: "/group-thread",
              params: { groupId: group.id, name: group.name },
            },
          }),
        )
      : []),
  ];
  if (!query.trim()) return rows;
  const chats = new Set(rows.map((row) => row.key));
  for (const hit of dedupeSearchHits(hits)) {
    if (filter === "bot" && (hit.kind !== "conversation" || !hit.botId)) continue;
    if (filter === "group" && (hit.kind !== "conversation" || !hit.groupId)) continue;
    if (filter !== "all" && filter !== "bot" && filter !== "group" && hit.kind !== filter) continue;
    if (
      hit.kind === "conversation" &&
      chats.has(hit.groupId ? `group-${hit.groupId}` : `bot-${hit.botId}`)
    )
      continue;
    const bot = hit.botId ? bots.find((bot) => bot.id === hit.botId) : undefined;
    const group = hit.groupId ? groups.find((group) => group.id === hit.groupId) : undefined;
    rows.push({
      key: searchHitListKey(hit),
      title: hit.title,
      preview: searchHitRowPreview(hit),
      label: searchKindLabel(hit),
      bot,
      group,
      kind: hit.kind,
      spaceId: group?.spaceId ?? bot?.spaceId,
      destination: mobileSearchDestination(hit),
    });
  }
  return rows;
}
