import { t } from "@lingui/core/macro";
import type { BotAvatarSet } from "@rakazo/contracts";
import { BotAvatarSetSchema } from "@rakazo/contracts";

export function avatarPackOptions(
  value: BotAvatarSet | undefined,
  onChange: (set: BotAvatarSet) => void,
) {
  const choices = BotAvatarSetSchema.options.map((key) => ({ key, label: avatarLabel(key) }));
  return {
    choices,
    value: value ?? "",
    label: avatarLabel(value ?? "organic"),
    select(key: string) {
      const next = choices.find((choice) => choice.key === key);
      if (next && next.key !== value) onChange(next.key);
    },
  };
}

export function avatarLabel(key: string) {
  switch (key) {
    case "organic":
      return t`Original`;
    case "rakazo":
      return t`Rakazo`;
    case "graphic":
      return t`Graphic`;
    case "matte":
      return t`Matte`;
    case "birds":
      return t`Birds`;
    case "hat":
      return t`Headwear`;
    case "prop":
      return t`Accessory`;
    case "outfit":
      return t`Outfit`;
    case "mail":
      return t`Envelope`;
    case "search":
      return t`Magnifying glass`;
    case "code":
      return t`Laptop`;
    case "coffee":
      return t`Coffee`;
    case "camera":
      return t`Camera`;
    case "calendar":
      return t`Calendar`;
    case "book":
      return t`Book`;
    case "rocket":
      return t`Rocket`;
    case "record":
      return t`Record`;
    case "chart":
      return t`Chart`;
    case "gift":
      return t`Gift`;
    case "globe":
      return t`Globe`;
    case "none":
      return t`None`;
    case "headphones":
      return t`Headphones`;
    case "sprout":
      return t`Sprout`;
    case "wizard":
      return t`Wizard hat`;
    case "flower":
      return t`Flower`;
    case "rain":
      return t`Rain hat`;
    case "beanie":
      return t`Beanie`;
    case "pilot":
      return t`Pilot`;
    case "gardener":
      return t`Gardener`;
    case "dj":
      return t`DJ`;
    case "artist":
      return t`Artist`;
    case "sailor":
      return t`Sailor`;
    case "ranger":
      return t`Ranger`;
    default:
      return t`Avatar`;
  }
}
