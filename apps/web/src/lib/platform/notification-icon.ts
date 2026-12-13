import { isBotAvatarFileUrl, isBotAvatarValue } from "@rakazo/contracts";

type AvatarBot = { id: string; color: string; avatarSet?: string | null };

const icons = new Map<string, { key: string; icon?: string }>();

const avatarKey = (bot: AvatarBot) => `${bot.avatarSet ?? ""}\n${bot.color}`;

/** Renders these bots' icons ahead of their notifications and forgets every other bot. */
export function prepareNotificationIcons(bots: readonly AvatarBot[]) {
  const ids = new Set(bots.map((bot) => bot.id));
  for (const id of icons.keys()) if (!ids.has(id)) icons.delete(id);
  for (const bot of bots) {
    const key = avatarKey(bot);
    if (icons.get(bot.id)?.key === key) continue;
    const entry: { key: string; icon?: string } = { key };
    icons.set(bot.id, entry);
    if (
      isBotAvatarFileUrl(bot.color) ||
      (bot.color.startsWith("data:image/") && isBotAvatarValue(bot.color))
    ) {
      entry.icon = bot.color;
      continue;
    }
    void import("./render-notification-icon.js")
      .then(({ notificationAvatarSource, rasterizeAvatar }) =>
        rasterizeAvatar(notificationAvatarSource(bot)),
      )
      .then((icon) => {
        entry.icon = icon;
      })
      .catch(() => {
        if (icons.get(bot.id) === entry) icons.delete(bot.id);
      });
  }
}

/** The bot's prepared avatar, or undefined to keep the browser default. */
export function notificationIcon(bot: AvatarBot): string | undefined {
  const entry = icons.get(bot.id);
  return entry?.key === avatarKey(bot) ? entry.icon : undefined;
}
