/** The bot a matching set of pictures is made in, named for what it does. */
export const AVATAR_DESIGNER_NAME = "Avatar designer";

/** The person's first message to the new bot that makes a picture for every bot in the space. */
export const AVATAR_SET_REQUEST = [
  "Make a matching set of profile pictures for every other bot in this space.",
  "Ask me what style I'd like first.",
  "Then make one picture per bot, all at once, and show me the set.",
  "Once I'm happy, set each one as that bot's picture.",
  "Keep them here so I can swap one later.",
].join(" ");

/** The person's message asking a bot for picture options of itself. */
export const AVATAR_OPTIONS_REQUEST = [
  "Make four options for your profile picture, all at once, and show them to me.",
  "Base them on what you do.",
  "When I pick one, set it as your picture.",
].join(" ");
