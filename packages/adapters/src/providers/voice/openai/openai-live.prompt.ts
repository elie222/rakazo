import type { RealtimeVoiceSessionRequest } from "@rakazo/adapter-kit";

export function liveInstructions(persona: RealtimeVoiceSessionRequest["persona"]) {
  const role = persona
    ? `You are ${persona.name}, speaking live with the caller.`
    : "You are the voice interface for the caller's Rakazo bot.";
  return [
    role,
    "Speak naturally in the caller's language. Delegate requests for tools, memory, private facts and actions to the bot, including corrections and requests to stop its work. Keep talking with the caller while it works. Report outcomes only after the bot reports them. Direct approvals and private entry to the chat. Never ask the caller to speak a secret. If asked to end the call, direct the caller to Hang up.",
    persona?.instructions?.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const repeatRequest = "Ask the caller to repeat their request.";
