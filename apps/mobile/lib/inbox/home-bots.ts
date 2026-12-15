import {
  chatSnoozed,
  isRunWaitingOnUser,
  isRunWorking,
  logoAvatarTraits,
  previewSnippet,
} from "@rakazo/core";
import type { MobileSpaceNavigation } from "../api/mobile-types";
import { mobileBotAvatarPresentation } from "../bots/bot-avatar";

export function homeBots({ current, spaces }: MobileSpaceNavigation, now: number) {
  return [current, ...spaces.filter((space) => space.id !== current.id)]
    .flatMap((space) => space.bots.map((bot) => ({ bot, spaceId: space.id })))
    .filter(({ bot }) => !chatSnoozed(bot, now))
    .sort(
      ({ bot: a }, { bot: b }) =>
        Number(b.pinned) - Number(a.pinned) ||
        Number(b.unread) - Number(a.unread) ||
        b.updatedAt.localeCompare(a.updatedAt),
    )
    .slice(0, 200)
    .map(({ bot, spaceId }) => {
      const avatar = mobileBotAvatarPresentation(bot.color);
      return {
        id: bot.id,
        spaceId,
        name: bot.name,
        color:
          bot.avatarSet === "rakazo"
            ? logoAvatarTraits(bot.id, bot.color).color
            : avatar.kind === "shape" || avatar.kind === "color"
              ? avatar.color
              : undefined,
        unread: bot.unread,
        working: isRunWorking(bot.status),
        waiting: isRunWaitingOnUser(bot.status),
        preview: previewSnippet(bot.preview).slice(0, 120),
      };
    });
}
