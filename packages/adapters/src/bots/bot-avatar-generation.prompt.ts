/** What the image model is asked for when someone generates a bot's avatar from a description. */
export function botAvatarImagePrompt(bot: { name: string; description: string }, look: string) {
  const role = bot.description.trim() ? ` who helps with: ${bot.description.trim()}` : "";
  return [
    `A square profile picture for an AI teammate named "${bot.name}"${role}.`,
    `Look: ${look}`,
    "One character, head and shoulders, centered and filling the frame, facing the viewer.",
    "Plain background. No text, letters, logos, borders or watermarks.",
  ].join("\n");
}
