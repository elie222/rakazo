import type { ListedBot } from "@rakazo/contracts";
import { parseBotAvatarValue } from "@rakazo/contracts";
import {
  chatSnoozed,
  displayName,
  isOpaqueName,
  notificationAvatarSource,
  truncatedPlainText,
} from "@rakazo/core";
import { desktopBot } from "../desktop-bot.js";
import { avatarSource } from "./photos.js";
import { miniBotLimit, miniSnippetLength } from "./protocol.js";

export type MenuBot = Pick<
  ListedBot,
  "id" | "name" | "threadId" | "unread" | "color" | "avatarSet" | "notifyOnFinish" | "updatedAt"
> & { version?: string; photo?: string; preview?: string };

// Reserve room for 200 escaped names, thread IDs, snippets and labels in a 4 MiB packet.
const iconBudget = 4 * 1024 * 1024 - 640 * 1024;

function snippet(bot: ListedBot) {
  if (!bot.preview) return;
  const text = truncatedPlainText(bot.preview, miniSnippetLength)
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
    .trim();
  if (
    text &&
    !isOpaqueName(text) &&
    text !== bot.id &&
    text !== bot.threadId &&
    text !== bot.spaceId
  )
    return text;
}

function artwork({ id, color, avatarSet }: MenuBot) {
  const data = notificationAvatarSource({ id, color, avatarSet });
  const prefix = "data:image/svg+xml,";
  if (!data.startsWith(prefix)) return;
  const svg = Buffer.from(decodeURIComponent(data.slice(prefix.length)));
  if (svg.length <= 48000) return `data:image/svg+xml;base64,${svg.toString("base64")}`;
}

/** Preserve the strip order as new replies move chats in the main window. */
export function rosterForSpace(
  bots: ListedBot[],
  spaceId: string,
  previous: Map<string, MenuBot>,
  now: number,
) {
  const available = new Map<string, MenuBot>();
  for (const bot of bots) {
    if (
      bot.spaceId !== spaceId ||
      bot.archivedAt ||
      chatSnoozed(bot, now) ||
      typeof bot.threadId !== "string" ||
      !bot.threadId ||
      bot.threadId.length > 256
    )
      continue;
    const item = desktopBot({ id: bot.id, name: displayName(bot.name, "Bot") });
    if (!item) continue;
    const { color, version, photo } = avatarSource(bot.color, spaceId, item.id);
    const old = previous.get(item.id);
    available.set(item.id, {
      ...item,
      threadId: bot.threadId,
      updatedAt: bot.updatedAt,
      unread: bot.unread,
      preview: snippet(bot),
      color,
      avatarSet: bot.avatarSet,
      notifyOnFinish: bot.notifyOnFinish,
      version,
      photo: version && old?.version === version ? old.photo : photo,
    });
  }
  const result = new Map<string, MenuBot>();
  let budget = iconBudget;
  for (const id of new Set([...previous.keys(), ...available.keys()])) {
    const row = available.get(id);
    if (!row) continue;
    if (row.photo && row.photo.length > budget) row.photo = undefined;
    budget -= row.photo?.length ?? 0;
    result.set(id, row);
    if (result.size === miniBotLimit) break;
  }
  return result;
}

export function cachePhoto(bots: Map<string, MenuBot>, id: string, version: string, photo: string) {
  const row = bots.get(id);
  if (row?.version !== version) return;
  let budget = iconBudget;
  for (const bot of bots.values()) budget -= bot.photo?.length ?? 0;
  if (photo.length <= budget) bots.set(id, { ...row, photo });
}

export function panelBots(bots: readonly MenuBot[], previous?: readonly MenuBot[]) {
  // The icon byte budget depends on every preceding slot. Reuse artwork only
  // when the entire ordered list of artwork inputs is unchanged.
  const reuse =
    previous?.length === bots.length &&
    bots.every((bot, index) => {
      const prior = previous[index]!;
      return (
        bot.id === prior.id &&
        bot.threadId === prior.threadId &&
        bot.avatarSet === prior.avatarSet &&
        bot.color === prior.color &&
        bot.version === prior.version &&
        bot.photo === prior.photo
      );
    });
  let budget = iconBudget;
  return bots.map((bot) => {
    const row = {
      id: bot.id,
      name: bot.name,
      threadId: bot.threadId,
      updatedAt: bot.updatedAt?.length <= 64 ? bot.updatedAt : undefined,
      unread: bot.unread,
      preview: bot.preview,
    };
    if (reuse) return { ...row, reuseIcon: true as const };
    if (bot.photo && bot.photo.length <= budget) {
      budget -= bot.photo.length;
      return { ...row, icon: bot.photo, photo: true as const };
    }
    const icon = artwork(bot);
    if (!icon || icon.length > budget) return row;
    budget -= icon.length;
    const logo = bot.avatarSet === "rakazo" && parseBotAvatarValue(bot.color).kind !== "shape";
    return { ...row, icon, logo };
  });
}
