/**
 * What a client needs to draw a bot's still avatar and colour its chat, without loading the
 * rest of core. Motion and activity stay in the main entry.
 */
export { parseBotAvatarValue } from "@rakazo/contracts";
export { newBotLook } from "../bots/bot-look.js";
export {
  avatarEyeRects,
  avatarIdentitySeed,
  ORGANIC_AVATAR_EYES,
  ORGANIC_AVATAR_VIEWBOX,
  organicAvatarEyeTilt,
  organicAvatarPath,
} from "./avatar-shape.js";
export { botEyeTone, chatUserBubbleColors, resolvePersonaColorDef } from "./bot-avatar-colors.js";
