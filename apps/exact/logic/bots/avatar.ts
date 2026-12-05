import {
  avatarEyeRects,
  avatarIdentitySeed,
  BOT_COLOR_LIST,
  botEyeTone,
  botLookWithShape,
  ORGANIC_AVATAR_EYES,
  ORGANIC_AVATAR_VIEWBOX,
  organicAvatarEyeTilt,
  organicAvatarPath,
  parseBotAvatarValue,
  resolvePersonaColorDef,
  SHIPPED_BOT_AVATAR_EYES,
  SHIPPED_BOT_AVATAR_SHAPE_KEYS,
  SHIPPED_BOT_AVATAR_VIEWBOX,
  shippedBotAvatarShapePath,
} from "@rakazo/core/avatar-art";
import type { Result, Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

type BotAvatar = Result<"newBotLook">["avatar"];

/** The same still avatar in a bot's profile, chats and groups. */
export function botAvatar(id: string, value: string): BotAvatar {
  const parsed = parseBotAvatarValue(value);
  const color = resolvePersonaColorDef(
    id,
    parsed.kind === "color" || parsed.kind === "shape" ? parsed.color : undefined,
  ).hex;
  const eye = botEyeTone(color);
  if (parsed.kind === "shape") {
    return {
      path: shippedBotAvatarShapePath(parsed.shapeIndex),
      frame: SHIPPED_BOT_AVATAR_VIEWBOX,
      eyes: avatarEyeRects(SHIPPED_BOT_AVATAR_EYES),
      color,
      eye,
      tilt: 0,
    };
  }
  const seed = avatarIdentitySeed(id);
  return {
    path: organicAvatarPath(seed),
    frame: ORGANIC_AVATAR_VIEWBOX,
    eyes: avatarEyeRects(ORGANIC_AVATAR_EYES),
    color,
    eye,
    tilt: organicAvatarEyeTilt(seed),
  };
}

export const NO_AVATAR: BotAvatar = {
  frame: "",
  eyes: [],
  path: "",
  color: "",
  eye: "page",
  tilt: 0,
};

function avatarValue(color: string, shape: number): string {
  return shape < 0 ? color : botLookWithShape(color, shape);
}

const shapeNames = {
  hex: "Hexagon",
  wedge: "Wedge",
  squircle: "Rounded square",
  tablet: "Capsule",
  pebble: "Pebble",
  blob: "Round",
  teardrop: "Teardrop",
  cloud: "Cloud",
} as const;

export const avatarSources: Pick<
  Sources,
  "botAppearanceChoices" | "botAppearancePreview" | "saveBotAppearance"
> = {
  botAppearanceChoices: ([id, value]) => {
    const selected = botAvatar(id, value);
    const parsed = parseBotAvatarValue(value);
    const colors = BOT_COLOR_LIST.map(({ id, name, hex }) => ({ id, title: name, value: hex }));
    if (!colors.some(({ value }) => value === selected.color)) {
      colors.unshift({ id: "custom", title: "Current color", value: selected.color });
    }
    return {
      color: selected.color,
      shape: parsed.kind === "shape" ? parsed.shapeIndex : -1,
      colors,
      shapes: [
        { index: -1, title: "Automatic shape", avatar: botAvatar(id, selected.color) },
        ...SHIPPED_BOT_AVATAR_SHAPE_KEYS.map((key, index) => ({
          index,
          title: shapeNames[key],
          avatar: botAvatar(id, avatarValue(selected.color, index)),
        })),
      ],
    };
  },
  botAppearancePreview: ([id, color, shape]) => botAvatar(id, avatarValue(color, shape)),
  saveBotAppearance: ([id, spaceId, color, shape], store) =>
    reply(async () => {
      await rpc(
        store,
        "bots/update",
        { botId: id, color: avatarValue(color, shape) },
        { space: spaceId || undefined },
      );
    }),
};
