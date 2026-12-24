import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import type { ContextMessage } from "./context-selection.js";

export interface OriginalMetadata {
  rakazoHistory?: boolean;
  rakazoMessageId?: string;
  rakazoCreatedAt?: string;
}

/**
 * Where kept history may start: about one stored person's message in four, picked by its id, so
 * every request picks the same ones and the start moves only every few exchanges.
 */
export function historyAnchor(message: ContextMessage): boolean {
  const id = (message as ContextMessage & OriginalMetadata).rakazoMessageId;
  return (
    message.role === "user" &&
    typeof id === "string" &&
    createHash("sha256").update(id).digest()[0]! % 4 === 0
  );
}

/**
 * Where the last `count` stored messages start. A reply replayed with its tool calls is several
 * messages sharing one id, and a window that starts inside it would orphan a tool result.
 */
export function storedMessagesStart(messages: Message[], count: number): number {
  const id = (message: Message | undefined) =>
    (message as (Message & OriginalMetadata) | undefined)?.rakazoMessageId;
  let seen = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const current = id(messages[index]);
    if (current && current === id(messages[index - 1])) continue;
    seen += 1;
    if (seen === count) return index;
  }
  return 0;
}
