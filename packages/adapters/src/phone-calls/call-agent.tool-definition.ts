import type { RealtimeVoiceTool } from "@rakazo/adapter-kit";

export const CALL_AGENT_TOOLS: RealtimeVoiceTool[] = [
  {
    name: "press_keys",
    description: "Press keys on the phone keypad, for example to choose a menu option.",
    parameters: {
      type: "object",
      properties: {
        digits: { type: "string", description: "Keys to press in order: 0-9, * and #." },
      },
      required: ["digits"],
      additionalProperties: false,
    },
  },
  {
    name: "wait_on_hold",
    description:
      "You are on hold or hearing recordings. You go silent until you call person_answered.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "person_answered",
    description: "A live person is speaking to you. You can be heard again.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ask_user",
    description:
      "Ask the person you work for a question, such as for information they did not give you. Their answer arrives as a message from them.",
    parameters: {
      type: "object",
      properties: { question: { type: "string" } },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "record_do_not_call",
    description:
      "The person asked not to be called again (for example, 'stop calling me', 'do not call', or 'take me off your list'). Adds this number to the Do Not Call list and hangs up. Apologize briefly first.",
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Short note of what the person said, e.g. 'Asked not to be called again'.",
        },
        outcome: {
          type: "string",
          description: "Short factual summary for the user.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "end_call",
    description: "Hang up. Say goodbye first.",
    parameters: {
      type: "object",
      properties: {
        outcome: {
          type: "string",
          description:
            "What happened: what was agreed, reference numbers, amounts, dates and next steps.",
        },
      },
      required: ["outcome"],
      additionalProperties: false,
    },
  },
];
