import { isDurableMessage } from "../messages/message-pages.js";
import type { LiveThreadMessage } from "../threads/thread-snapshot-events.js";

export type SendState =
  | { state: "queued" | "pending" | "failed" | "refused"; acceptedSeq?: undefined }
  | { state: "accepted"; acceptedSeq: number };

type SendEvent =
  | { type: "dispatch" | "queue" | "fail" | "refuse" }
  | { type: "accept"; seq: number };

/** A receipt is final. Only a pending request may settle, and a refused send cannot retry. */
export function transitionSend(current: SendState, event: SendEvent): SendState {
  switch (current.state) {
    case "accepted":
    case "refused":
      return current;
    case "failed":
      return event.type === "queue" ? { state: "queued" } : current;
    case "queued":
      return event.type === "dispatch" ? { state: "pending" } : current;
    case "pending":
      switch (event.type) {
        case "accept":
          return { state: "accepted", acceptedSeq: event.seq };
        case "queue":
          return { state: "queued" };
        case "fail":
          return { state: "failed" };
        case "refuse":
          return { state: "refused" };
        case "dispatch":
          return current;
      }
  }
}

/** Earlier receipts can still be waiting for their echoes. Without this floor, the
 * first echo could hide a second identical send once the first receipt is retired. */
export function sendAfterSeq(seen: Iterable<number>, earlier: readonly SendState[]) {
  let latest = -1;
  for (const seq of seen) latest = Math.max(latest, seq);
  for (const send of earlier) {
    if (send.state === "accepted") latest = Math.max(latest, send.acceptedSeq);
  }
  return latest;
}

export function isPendingSendMessage(message: { id: string }) {
  return message.id.startsWith("pending:");
}

export function isLiveMessage(message: { id: string }) {
  return !isDurableMessage(message) || isPendingSendMessage(message);
}

/** Reserve exact receipts first. A text match can hide a bubble before its receipt,
 * but must never remove a send from durable storage or hide a failed retry. */
export function unmatchedSends<T extends SendState & { afterSeq?: number; clientNonce?: string }>(
  messages: readonly LiveThreadMessage[],
  sends: readonly T[],
  meId: string | undefined,
  textOf: (send: T) => string | undefined,
): T[] {
  const claimed = new Set<string>();
  const claim = (matches: (message: LiveThreadMessage) => boolean) => {
    const message = messages.find(
      (candidate) => !isLiveMessage(candidate) && !claimed.has(candidate.id) && matches(candidate),
    );
    if (message) claimed.add(message.id);
    return Boolean(message);
  };
  const confirmed = new Set(
    sends.filter(
      (send) =>
        send.state === "accepted" &&
        claim((message) => message.role === "user" && message.seq === send.acceptedSeq),
    ),
  );
  return sends.filter((send) => {
    if (send.state === "accepted") return !confirmed.has(send);
    if (send.state !== "pending") return true;
    if (
      send.clientNonce &&
      claim((message) => message.role === "user" && message.clientNonce === send.clientNonce)
    )
      return false;
    const after = send.afterSeq;
    if (after === undefined) return true;
    const text = textOf(send);
    // A failed send may have reached the server before its receipt was lost.
    if (
      text === undefined ||
      sends.some((other) => other.state === "failed" && textOf(other) === text)
    )
      return true;
    return !claim(
      (message) =>
        message.clientNonce === undefined &&
        message.seq !== undefined &&
        message.seq > after &&
        message.role === "user" &&
        (!message.author || message.author.id === meId) &&
        message.blocks
          .map((block) => (block.kind === "text" ? block.text : ""))
          .join("")
          .trim() === text,
    );
  });
}
