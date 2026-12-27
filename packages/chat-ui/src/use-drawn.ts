import { useEffect, useState } from "react";

const DRAWING_MS = 700;
const NEW_MS = 60_000;
const drawnMessages = new Set<string>();

/** A message that just arrived may carry no date yet. */
export type DrawnMessage = { id: string; createdAt?: string | undefined };

/**
 * How much of a spending card's ring and total shows, from 0 to 1. A new message's card draws
 * itself once, not when it scrolls back into view or loads again. Any new month draws itself.
 */
export function useDrawn(month: number, still: boolean, message?: DrawnMessage): number {
  const messageId = message?.id;
  const [drawn, setDrawn] = useState(() => ({
    month,
    part:
      message &&
      !drawnMessages.has(message.id) &&
      (!message.createdAt || Date.now() - Date.parse(message.createdAt) < NEW_MS)
        ? 0
        : 1,
  }));
  const part = still ? 1 : drawn.month === month ? drawn.part : 0;
  const drawing = part < 1;
  useEffect(() => {
    if (!drawing) return;
    let start: number | undefined;
    const step = (now: number) => {
      start ??= now;
      const left = Math.max(0, 1 - (now - start) / DRAWING_MS);
      setDrawn({ month, part: 1 - left ** 3 });
      if (left > 0) frame = requestAnimationFrame(step);
      else if (messageId) drawnMessages.add(messageId);
    };
    let frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [drawing, month, messageId]);
  return part;
}
