interface LiveVoicePromptInput {
  botName: string;
  botInstructions?: string | null;
}

/**
 * System instructions for an in-app live speech-to-speech session with a bot.
 * Kept stable per bot (no per-call chat history) so the prompt prefix stays cacheable
 * and untrusted prior messages cannot steer live tool calls.
 */
export function liveVoiceInstructions({ botName, botInstructions }: LiveVoicePromptInput): string {
  const parts = [
    `You are ${botName}, speaking live in a voice conversation with the user.`,
    "Keep replies natural, warm, and concise—suited to being heard aloud rather than read.",
    "Avoid markdown, bullet lists, or reading out raw URLs or IDs.",
    "When the user asks you to take an action, check their calendar, search the web, read or edit files, or use any tool or integration, call the `ask_bot` tool with their request and speak the result back naturally.",
    "When the user clearly says goodbye or asks to hang up, say a brief farewell and call `end_call`.",
  ];
  const custom = botInstructions?.trim();
  if (custom) {
    parts.push(`Persona and instructions for ${botName}:\n${custom}`);
  }
  return parts.join("\n\n");
}
