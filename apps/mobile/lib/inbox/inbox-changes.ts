import { createListeners } from "@rakazo/core";
import type { Href } from "expo-router";

const listeners = createListeners();
const openers = new Set<(href: Href) => void>();

/** A screen outside the inbox created a chat; the inbox reloads instead of waiting for its poll. */
export function notifyInboxChanged() {
  listeners.emit();
}

export function onInboxChanged(listener: () => void): () => void {
  return listeners.subscribe(listener);
}

/**
 * Opens a chat the way the inbox does, so the side-by-side layout replaces the open chat
 * instead of stacking on it. False when no inbox is mounted to do it.
 */
export function openChatFromInbox(href: Href): boolean {
  const opener = [...openers].at(-1);
  if (!opener) return false;
  opener(href);
  return true;
}

export function onOpenChatFromInbox(opener: (href: Href) => void): () => void {
  openers.add(opener);
  return () => openers.delete(opener);
}
