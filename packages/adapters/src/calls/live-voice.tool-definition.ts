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

export const LIVE_SCREEN_TOOL: RealtimeVoiceTool = {
  name: "screen",
  description:
    "Observe the selected app or act on one numbered element in the latest view. Always include its revision. Click and set require treeComplete=true and a unique, nonempty label. If the target is ambiguous, ask which one. Search incomplete views with a short observe query for guidance only. Observe without a query to restore the full view. Actions also need an element. To show where to click, use highlight with revision and exact label, then explain aloud. Set replaces a field's entire value. Scroll requires direction. Omit unrelated fields.",
  parameters: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["observe", "highlight", "click", "set", "scroll"] },
      revision: { type: "integer" },
      query: { type: "string" },
      label: { type: "string" },
      element: { type: "integer" },
      value: { type: "string" },
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
    },
    required: ["kind", "revision"],
  },
};
