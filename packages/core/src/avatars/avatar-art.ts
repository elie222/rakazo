/**
 * What a client needs to draw a bot's still avatar and colour its chat, without loading the
 * rest of core. Motion and activity stay in the main entry.
 */
export { parseBotAvatarValue } from "@rakazo/contracts";
export { newBotLook } from "../bots/bot-look.js";
export { avatarIdentitySeed, organicAvatarEyeTilt, organicAvatarPath } from "./avatar-shape.js";
export {
  botEyeTone,
  chatUserBubbleColors,
  INVITE_AVATAR_COLORS,
  resolvePersonaColorDef,
} from "./bot-avatar-colors.js";
export type { GroupAvatarSlot } from "./group-avatar-layout.js";
export { groupAvatarLayout } from "./group-avatar-layout.js";
