import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { ThreadMessage } from "@rakazo/contracts";
import {
  isDurableMessage,
  isPeerReceiptBlocks,
  selectableMessageText,
  truncatedPlainText,
} from "@rakazo/core";
import { useEffect, useRef, useState } from "react";

const ANNOUNCED_CHARS = 200;
const REPEAT_GAP_MS = 100;

/**
 * What a screen reader hears when a bot's reply lands at the end of the chat: the sender and the
 * start of the text. Only finished messages count (live progress and helper rows are
 * never announced), and only ones newer than everything already shown, so the first load, earlier
 * history and your own messages stay quiet. The transcript is keyed by thread and mounts once the
 * thread has loaded, so its first render is the first load, even when the thread is empty.
 */
export function useReplyAnnouncement(
  messages: readonly ThreadMessage[],
  senderName: (message: ThreadMessage) => string,
): string {
  const shown = useRef<{ ids: ReadonlySet<string>; lastSeq: number } | null>(null);
  const [announcement, setAnnouncement] = useState<{ text: string; repeat: boolean } | null>(null);
  const nameOf = useRef(senderName);
  nameOf.current = senderName;
  useEffect(() => {
    const previous = shown.current;
    // Fast path during streaming: when only trailing non-durable progress deltas change, skip
    // scanning and rebuilding the durable ID set.
    let durableCount = 0;
    let maxSeq = previous?.lastSeq ?? -1;
    let lastDurableId: string | null = null;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]!;
      if (!isDurableMessage(message)) continue;
      durableCount += 1;
      if (lastDurableId === null) lastDurableId = message.id;
      if (message.seq > maxSeq) maxSeq = message.seq;
    }
    if (
      previous &&
      durableCount === previous.ids.size &&
      maxSeq === previous.lastSeq &&
      (lastDurableId === null || previous.ids.has(lastDurableId))
    ) {
      return;
    }
    const ids = new Set<string>();
    let reply: ThreadMessage | undefined;
    for (const message of messages) {
      if (!isDurableMessage(message)) continue;
      ids.add(message.id);
      if (
        previous &&
        message.role === "bot" &&
        message.seq > previous.lastSeq &&
        !previous.ids.has(message.id) &&
        !isPeerReceiptBlocks(message.blocks)
      ) {
        reply = message;
      }
    }
    shown.current = { ids, lastSeq: maxSeq };
    if (!previous || !reply) return;
    const text = truncatedPlainText(selectableMessageText(reply), ANNOUNCED_CHARS);
    if (text) {
      const next = `${nameOf.current(reply)}: ${text}`;
      setAnnouncement((current) => ({ text: next, repeat: current?.text === next }));
    }
  }, [messages]);

  // Leave the mounted status empty for a separate DOM update before publishing identical text.
  useTimeout(
    () => setAnnouncement((current) => (current?.repeat ? { ...current, repeat: false } : current)),
    announcement?.repeat ? REPEAT_GAP_MS : null,
    announcement,
  );
  return announcement && !announcement.repeat ? announcement.text : "";
}
