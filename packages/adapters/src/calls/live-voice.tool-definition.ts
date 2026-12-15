import type { RealtimeVoiceTool } from "@rakazo/adapter-kit";

/** Tools exposed to the live speech-to-speech model during an in-app voice chat. */
export const LIVE_VOICE_TOOLS: RealtimeVoiceTool[] = [
  {
    name: "ask_bot",
    description:
      "Delegate a request to the bot's full model and tools (web search, calendar, email, files, integrations, memory, or actions) and return the bot's answer to speak aloud.",
    parameters: {
      type: "object",
      properties: {
        request: {
          type: "string",
          description: "Clear summary of what the user wants the bot to look up or do.",
        },
      },
      required: ["request"],
    },
  },
  {
    name: "end_call",
    description: "End the live voice call after saying goodbye.",
    parameters: {
      type: "object",
      properties: {
        farewell: {
          type: "string",
          description: "Short farewell line if one was spoken.",
        },
      },
    },
  },
];
