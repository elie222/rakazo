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
          description:
            "Keep questions as questions and include the bot's own information when relevant (calendar, messages, files, recent chat, time, or date), even if the caller thinks you cannot access it. Ask for any missing detail you need instead of guessing. For capability checks request read-only verification, never the action itself. Do not tell the caller to open the chat for details you can speak aloud.",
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

export function liveScreenTool(standalone: boolean): RealtimeVoiceTool {
  return {
    name: "screen",
    description:
      "Always include the latest revision. Click, set and scroll take an element number. Click or set only when treeComplete is true and the element has a unique, nonempty name. Set replaces the entire value. Scroll requires direction. Observe with a short query to find controls for guidance only. Observe without a query to recheck the unfiltered view. If still incomplete, guide the caller. To show a control, highlight by exact label, then explain aloud. Omit unrelated fields.",
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: [
            "observe",
            "highlight",
            "click",
            "set",
            "scroll",
            ...(standalone ? ["switch", "inspect"] : []),
          ],
        },
        revision: { type: "integer" },
        ...(standalone
          ? {
              intent: {
                type: "string",
                enum: ["navigate", "draft", "confirm"],
                description:
                  "For switch, click, inspect or set, use navigate only for reversible navigation to read information, draft only to fill an empty field without submitting, and confirm for everything else. Always use confirm for external effects, permissions, purchases, sending, deleting, running commands, or uncertainty.",
              },
              app: { type: "string" },
              elements: { type: "array", items: { type: "integer" }, minItems: 2, maxItems: 8 },
            }
          : {}),
        query: { type: "string" },
        label: { type: "string" },
        element: { type: "integer" },
        value: { type: "string" },
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
      },
      required: ["kind", "revision"],
    },
  };
}
