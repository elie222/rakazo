import type { BotAvatarSet } from "@rakazo/contracts";
import { BOT_COLORS, parseBotAvatarValue, parseWardrobe, wardrobeValue } from "@rakazo/contracts";
import {
  ORGANIC_AVATAR_HEART_FAMILY,
  ORGANIC_AVATAR_LOOKS,
  organicAvatarFamily,
  organicAvatarLook,
  organicAvatarSampleIdentity,
} from "../avatars/avatar-shape.js";
import { DEFAULT_BOT_AVATAR_COLOR, resolvePersonaColorDef } from "../avatars/bot-avatar-colors.js";
import { newClientId } from "../primitives/client-id.js";

/** One preview identity per organic look, so a new bot can show a body before it has an id. */
export const ORGANIC_PREVIEW_IDENTITIES = ORGANIC_AVATAR_LOOKS.map(organicAvatarSampleIdentity);

/** One of the options the existing values use least, at random among ties, preferring any not in `avoid`. */
export function pickLeastUsed<T>(
  options: readonly T[],
  used: readonly T[],
  random: () => number = Math.random,
  avoid: readonly T[] = [],
): T {
  const counts = options.map((option) => used.filter((value) => value === option).length);
  const fewest = Math.min(...counts);
  const least = options.filter((_, index) => counts[index] === fewest);
  const preferred = least.filter((option) => !avoid.includes(option));
  const candidates = preferred.length > 0 ? preferred : least;
  return candidates[Math.floor(random() * candidates.length)] ?? options[0]!;
}

/** An existing bot's look as new-bot selection reads it. */
export interface ExistingBotLook {
  id?: string;
  color?: string | null;
  avatarSet?: BotAvatarSet | null;
}

/** The look a bot being created starts with, before anyone picks. */
export interface NewBotLook {
  /** Reserved bot id; logo avatars draw from it, so creation keeps it. Never a heart body. */
  id: string;
  color: string;
  /** The organic body the preview draws. */
  identity: string;
}

export function newBotLook(
  existing: readonly ExistingBotLook[] = [],
  random: () => number = Math.random,
): NewBotLook {
  let id: string;
  do {
    id = `c${newClientId().replaceAll("-", "").slice(0, 24)}`;
  } while (organicAvatarFamily(id) === ORGANIC_AVATAR_HEART_FAMILY);
  const avatars = existing.map((bot) => {
    const avatar = bot.color ? parseBotAvatarValue(bot.color) : null;
    return {
      look:
        bot.id &&
        (!bot.avatarSet || bot.avatarSet === "organic") &&
        (!avatar || avatar.kind === "color" || avatar.kind === "other")
          ? organicAvatarLook(organicAvatarFamily(bot.id))
          : null,
      // A color saved as its earlier value is shown as, and so counts as, its palette color.
      color:
        avatar && (avatar.kind === "color" || avatar.kind === "shape")
          ? resolvePersonaColorDef(bot.id ?? "preview", avatar.color).hex.toUpperCase()
          : null,
    };
  });
  const usedLooks = avatars.flatMap((avatar) => (avatar.look === null ? [] : [avatar.look]));
  const usedColors = avatars.flatMap((avatar) => (avatar.color === null ? [] : [avatar.color]));
  const chosenLook = pickLeastUsed(ORGANIC_AVATAR_LOOKS, usedLooks, random);
  const avoidColors = avatars.flatMap((avatar) =>
    avatar.look === chosenLook && avatar.color !== null ? [avatar.color] : [],
  );
  return {
    id,
    color: pickLeastUsed(BOT_COLORS, usedColors, random, avoidColors),
    identity: organicAvatarSampleIdentity(chosenLook),
  };
}

/** Re-picks an untouched new-bot color and body while keeping its reserved id. */
export function reseedBotLook(
  current: NewBotLook,
  existing: readonly ExistingBotLook[],
  random: () => number = Math.random,
): NewBotLook {
  const next = newBotLook(existing, random);
  return { ...next, id: current.id };
}

/** Bots to balance a new bot's look against: live roster for that space first, then the space's list. */
export function existingBotsForSpace(
  spaceId: string | null | undefined,
  spaces: readonly { id: string; bots?: readonly ExistingBotLook[] }[],
  liveBots?: readonly ExistingBotLook[],
): readonly ExistingBotLook[] {
  const spaceBots = spaces.find((space) => space.id === spaceId)?.bots;
  if (liveBots && liveBots.length > 0) return liveBots;
  return spaceBots ?? liveBots ?? [];
}

/** The identity the creation preview draws for the account's avatar set. */
export function newBotPreviewIdentity(avatarSet: BotAvatarSet, look: NewBotLook): string {
  return avatarSet !== "organic" ? look.id : look.identity;
}

/** What `bots/create` needs so the new bot looks like its preview. */
export function newBotLookInput(
  avatarSet: BotAvatarSet,
  look: NewBotLook,
): { color: string; id?: string; avatarFamily?: number } {
  // Only Original supports studio shapes, so a shape picked before the set was known is dropped.
  if (avatarSet !== "organic")
    return {
      color: parseWardrobe(look.color) ? look.color : botLookState(look.color).color,
      id: look.id,
    };
  // A studio shape replaces the organic body, so the family would mean nothing.
  if (botLookState(look.color).shapeIndex !== null) return { color: look.color };
  return { color: look.color, avatarFamily: organicAvatarFamily(look.identity) };
}

/** What a look picker shows as chosen for a stored avatar value. */
export interface BotLookState {
  photo: boolean;
  shapeIndex: number | null;
  /** The palette color; a bot saved with a color's earlier, deeper value still selects it. */
  color: string;
  /** Neither a photo nor a studio shape: the bot's own body. */
  defaultLook: boolean;
}

export function botLookState(value: string): BotLookState {
  const parsed = parseBotAvatarValue(value);
  const photo = parsed.kind === "image";
  const shapeIndex = parsed.kind === "shape" ? parsed.shapeIndex : null;
  const stored =
    parsed.kind === "color" || parsed.kind === "shape" ? parsed.color : DEFAULT_BOT_AVATAR_COLOR;
  return {
    photo,
    shapeIndex,
    color: resolvePersonaColorDef("preview", stored).hex,
    defaultLook: !photo && shapeIndex === null,
  };
}

export function botLookWithShape(color: string, shapeIndex: number): string {
  return `${color}::shape_${shapeIndex}`;
}

/** Keeps a chosen shape when the color changes; a photo is replaced by the color. */
export function botLookWithColor(value: string, color: string): string {
  const dressed = parseWardrobe(value);
  if (dressed) return wardrobeValue(color, dressed.wardrobe);
  const { shapeIndex } = botLookState(value);
  return shapeIndex === null ? color : botLookWithShape(color, shapeIndex);
}
