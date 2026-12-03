/**
 * What a renderer without React needs to draw a bot's avatar: shapes, colors, traits and the
 * Rakazo task cues. Nothing here reads a schema, so a small browser bundle can import it.
 */

export { parseBotAvatarValue } from "@rakazo/contracts/bot-avatar-parse";
export type { AvatarEyes } from "./avatar-shape.js";
export {
  avatarEyeRects,
  avatarIdentitySeed,
  ORGANIC_AVATAR_EYES,
  ORGANIC_AVATAR_VIEWBOX,
  organicAvatarEyeTilt,
  organicAvatarPath,
} from "./avatar-shape.js";
export { botEyeInk, resolvePersonaColorDef } from "./bot-avatar-colors.js";
export {
  SHIPPED_BOT_AVATAR_EYES,
  SHIPPED_BOT_AVATAR_VIEWBOX,
  shippedBotAvatarShapePath,
} from "./bot-avatar-shapes.js";
export type { GroupAvatarSlot } from "./group-avatar-layout.js";
export { groupAvatarLayout } from "./group-avatar-layout.js";
export type { LogoAvatarSvgNode } from "./logo-avatar-art.js";
export {
  LOGO_AVATAR_BODY_Y,
  LOGO_AVATAR_EYES,
  LOGO_AVATAR_LIGHTING,
  LOGO_AVATAR_VIEWBOX,
  LOGO_BODY_PATH,
  LOGO_LEFT_HAND_PATH,
  LOGO_RIGHT_HAND_PATH,
  logoAvatarEyeInk,
  logoAvatarPaint,
  logoAvatarTask,
} from "./logo-avatar-art.js";
export { logoAvatarTraits } from "./logo-avatar-traits.js";
