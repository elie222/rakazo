/**
 * What a client needs to draw a bot's still avatar and colour its chat, without loading the
 * rest of core. Motion and activity stay in the main entry.
 */
export { BOT_COLOR_LIST, parseBotAvatarValue } from "@rakazo/contracts";
export { botLookWithColor, botLookWithShape, newBotLook } from "../bots/bot-look.js";
export {
  avatarEyeRects,
  avatarIdentitySeed,
  ORGANIC_AVATAR_EYES,
  ORGANIC_AVATAR_VIEWBOX,
  organicAvatarEyeTilt,
  organicAvatarPath,
} from "./avatar-shape.js";
export {
  botEyeTone,
  chatUserBubbleColors,
  INVITE_AVATAR_COLORS,
  resolvePersonaColorDef,
} from "./bot-avatar-colors.js";
export {
  SHIPPED_BOT_AVATAR_EYES,
  SHIPPED_BOT_AVATAR_SHAPE_KEYS,
  SHIPPED_BOT_AVATAR_SHAPE_NAMES,
  SHIPPED_BOT_AVATAR_VIEWBOX,
  shippedBotAvatarShapePath,
} from "./bot-avatar-shapes.js";
export type { GroupAvatarSlot } from "./group-avatar-layout.js";
export { groupAvatarLayout } from "./group-avatar-layout.js";
export { avatarPackSamples, illustratedAvatar, wardrobeChoices } from "./illustrated-avatar.js";
export {
  LOGO_AVATAR_BODY_Y,
  LOGO_AVATAR_EYES,
  LOGO_AVATAR_VIEWBOX,
  LOGO_BODY_PATH,
  logoAvatarEyeInk,
} from "./logo-avatar-art.js";
export { seededLogoAvatarColor } from "./logo-avatar-traits.js";
