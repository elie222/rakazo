import {
  avatarIdentitySeed,
  botEyeTone,
  organicAvatarEyeTilt,
  organicAvatarPath,
  parseBotAvatarValue,
  resolvePersonaColorDef,
} from "@rakazo/core/avatar-art";
import type { Result } from "../../app.contract.d.ts";

type BotAvatar = Result<"newBotLook">["avatar"];

/** A bot's still avatar: its organic body, its colour, and which ink its eyes take. */
export function botAvatar(id: string, value: string): BotAvatar {
  const parsed = parseBotAvatarValue(value);
  const color = resolvePersonaColorDef(
    id,
    parsed.kind === "color" || parsed.kind === "shape" ? parsed.color : undefined,
  ).hex;
  const seed = avatarIdentitySeed(id);
  return {
    path: organicAvatarPath(seed),
    color,
    eye: botEyeTone(color),
    tilt: organicAvatarEyeTilt(seed),
  };
}

export const NO_AVATAR: BotAvatar = { path: "", color: "", eye: "page", tilt: 0 };
