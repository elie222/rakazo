import type { SpaceNavigation } from "@rakazo/contracts";
import { parseBotAvatarValue } from "@rakazo/contracts";
import { expandHex, resolvePersonaColorDef } from "../avatars/bot-avatar-colors.js";
import { logoAvatarTraits } from "../avatars/logo-avatar-traits.js";
import { notificationAvatarSource } from "../avatars/notification-avatar.js";
import { isRunWaitingOnUser, isRunWorking } from "../runs/run-state.js";
import { chatWakeTime } from "../threads/chat-snooze.js";

export function homeBots({ current, spaces }: SpaceNavigation) {
  // Older servers also list paused spaces but cannot identify them.
  const available = new Set(
    spaces.filter((space) => space.paused === false).map((space) => space.id),
  );
  return [current, ...spaces.filter((space) => space.id !== current.id)]
    .filter((space) => available.has(space.id))
    .flatMap((space) => space.bots.map((bot) => ({ bot, space })))
    .sort(
      ({ bot: a }, { bot: b }) =>
        Number(b.pinned) - Number(a.pinned) ||
        Number(b.unread) - Number(a.unread) ||
        b.updatedAt.localeCompare(a.updatedAt),
    )
    .map(({ bot, space }) => {
      const avatar = parseBotAvatarValue(bot.color);
      const status = bot.threadStatus ?? bot.status;
      const color =
        bot.avatarSet === "rakazo"
          ? logoAvatarTraits(bot.id, bot.color).color
          : avatar.kind === "shape" || avatar.kind === "color"
            ? resolvePersonaColorDef("preview", avatar.color).hex
            : undefined;
      const source = notificationAvatarSource({
        id: bot.id,
        color: bot.color,
        avatarSet: bot.avatarSet,
      });
      return {
        id: bot.id,
        spaceId: space.id,
        spaceName: space.name,
        name: bot.name,
        color: color ? `#${expandHex(color)}` : undefined,
        avatar: source.startsWith("data:image/") ? source : undefined,
        unread: bot.unread,
        working: isRunWorking(status),
        waiting: isRunWaitingOnUser(status),
        snoozedUntilMs: chatWakeTime(bot),
      };
    });
}
