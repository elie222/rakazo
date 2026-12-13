import { INBOUND_PAYLOAD_TAG, unescapePromptData } from "@rakazo/core";

/** Levels of a payload read for text; deeper values are left out of the query. */
const PAYLOAD_MAX_DEPTH = 32;
/** Identifier fields name a record, not what the event is about. */
const ID_KEY = /^id$|_id$|[a-z]Id$/;

/**
 * What a run's automatic recall searches with. A webhook or teammate wake wraps its event in a
 * routine header and delivery instructions that barely change between wakes, so recall reads the
 * event itself: the teammate's message, or the text fields of the delivered payload.
 */
export function runRecallQuery(input: {
  trigger: string;
  taskPrompt: string;
  peerMessageText?: string;
}): string {
  const event =
    input.trigger === "bot_message"
      ? input.peerMessageText?.trim()
      : input.trigger === "webhook"
        ? inboundPayloadText(input.taskPrompt)
        : undefined;
  return event || input.taskPrompt;
}

/** The text fields of the payload an inbound task prompt fences, one `field: value` per line. */
function inboundPayloadText(taskPrompt: string): string | undefined {
  const open = `<${INBOUND_PAYLOAD_TAG}>`;
  // The payload comes last and is escaped, so its fence is the last opening tag.
  const start = taskPrompt.lastIndexOf(open);
  if (start < 0) return undefined;
  const end = taskPrompt.indexOf(`</${INBOUND_PAYLOAD_TAG}>`, start);
  if (end < 0) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(unescapePromptData(taskPrompt.slice(start + open.length, end)));
  } catch {
    return undefined;
  }
  return textFields(payload, undefined, 0).join("\n");
}

function textFields(value: unknown, key: string | undefined, depth: number): string[] {
  if (typeof value === "string") {
    const text = value.trim();
    if (!text || (key && ID_KEY.test(key))) return [];
    return [key ? `${key}: ${text}` : text];
  }
  if (depth >= PAYLOAD_MAX_DEPTH || !value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((item) => textFields(item, key, depth + 1));
  return Object.entries(value).flatMap(([field, item]) => textFields(item, field, depth + 1));
}
