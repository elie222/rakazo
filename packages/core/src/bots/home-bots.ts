import type { SpaceNavigation } from "@rakazo/contracts";
import { parseBotAvatarValue } from "@rakazo/contracts";
import { resolvePersonaColorDef } from "../avatars/bot-avatar-colors.js";
import { logoAvatarTraits } from "../avatars/logo-avatar-traits.js";
import { isRunWaitingOnUser, isRunWorking } from "../runs/run-state.js";
import { chatWakeTime } from "../threads/chat-snooze.js";

export function homeBots({ current, spaces }: SpaceNavigation) {
  return [current, ...spaces.filter((space) => space.id !== current.id)]
    .flatMap((space) => space.bots.map((bot) => ({ bot, spaceId: space.id })))
    .sort(
      ({ bot: a }, { bot: b }) =>
        Number(b.pinned) - Number(a.pinned) ||
        Number(b.unread) - Number(a.unread) ||
        b.updatedAt.localeCompare(a.updatedAt),
    )
    .map(({ bot, spaceId }) => {
      const avatar = parseBotAvatarValue(bot.color);
      return {
        id: bot.id,
        spaceId,
        name: bot.name,
        color:
          bot.avatarSet === "rakazo"
            ? logoAvatarTraits(bot.id, bot.color).color
            : avatar.kind === "shape" || avatar.kind === "color"
              ? resolvePersonaColorDef("preview", avatar.color).hex
              : undefined,
        unread: bot.unread,
        working: isRunWorking(bot.status),
        waiting: isRunWaitingOnUser(bot.status),
        snoozedUntilMs: chatWakeTime(bot),
      };
    });
}
