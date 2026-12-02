/** What the image model is asked for when someone generates a bot's avatar from a description. */
const ROLE_MAX_LENGTH = 300;

export function botAvatarImagePrompt(bot: { name: string; description: string }, look: string) {
  const description = bot.description.trim().slice(0, ROLE_MAX_LENGTH);
  const role = description ? ` who helps with: ${description}` : "";
  return [
    `A square profile picture for an AI teammate named "${bot.name}"${role}.`,
    `Look: ${look}`,
    "One character, head and shoulders, centered and filling the frame, facing the viewer.",
    "Plain background. No text, letters, logos, borders or watermarks.",
  ].join("\n");
}
