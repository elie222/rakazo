import { useLayoutEffect, useRef, useState } from "react";
import { useEventListener } from "../../../lib/use-event-listener";

/** The persistent sidebar shares a portrait tablet with the chat; focusing the composer hides it. */
export function hidesSidebarForPortraitComposer({
  persistentSidebar,
  portrait,
  composerFocused,
  chatOpen = false,
  chatReveal = false,
  composerReveal = false,
}: {
  persistentSidebar: boolean;
  portrait: boolean;
  composerFocused: boolean;
  chatOpen?: boolean;
  chatReveal?: boolean;
  composerReveal?: boolean;
}): boolean {
  return (
    persistentSidebar &&
    portrait &&
    ((chatOpen && !chatReveal) || (composerFocused && !composerReveal))
  );
}

export function isComposerField(target: EventTarget | null): boolean {
  return target instanceof HTMLTextAreaElement && target.name === "chat-message";
}

/** On a portrait tablet the bot list leaves while the composer has focus, and returns on blur. */
export function usePortraitComposerSidebar(
  persistentSidebar: boolean,
  collapsed: boolean,
  setCollapsed: (collapsed: boolean) => void,
  chatKey: string | null = null,
) {
  const [orientation] = useState(() =>
    window.matchMedia ? window.matchMedia("(orientation: portrait)") : null,
  );
  const [composerFocused, setComposerFocused] = useState(false);
  const [portrait, setPortrait] = useState(() => orientation?.matches ?? false);
  const [revealed, setRevealed] = useState(false);
  const [chatReveal, setChatReveal] = useState(false);
  const focusedField = useRef<EventTarget | null>(null);
  const chatOpen = chatKey !== null;
  const previousChat = useRef(chatKey);
  useLayoutEffect(() => {
    if (previousChat.current === chatKey) return;
    previousChat.current = chatKey;
    setChatReveal(false);
  }, [chatKey]);

  useEventListener(orientation, "change", () => {
    setPortrait(orientation?.matches ?? false);
  });
  useEventListener(document, "focusin", (event) => {
    if (!isComposerField(event.target)) return;
    focusedField.current = event.target;
    setComposerFocused(true);
  });
  useEventListener(document, "focusout", (event) => {
    if (!isComposerField(event.target)) return;
    focusedField.current = null;
    setComposerFocused(false);
    setRevealed(false);
  });
  // Chromium does not fire focusout when a focused field is removed, as when history swaps chats.
  useLayoutEffect(() => {
    if (!composerFocused) return;
    if (isComposerField(document.activeElement)) {
      focusedField.current = document.activeElement;
      return;
    }
    const field = focusedField.current;
    if (field instanceof Node && field.isConnected) return;
    focusedField.current = null;
    setComposerFocused(false);
    setRevealed(false);
  });

  const hidden = hidesSidebarForPortraitComposer({
    persistentSidebar,
    portrait,
    composerFocused,
    chatOpen,
    chatReveal,
    composerReveal: revealed,
  });

  return {
    hidden,
    collapsed: collapsed || hidden,
    setCollapsed: (next: boolean) => {
      if (hidden) {
        if (!next) {
          setRevealed(true);
          setChatReveal(true);
        }
        return;
      }
      setCollapsed(next);
    },
    reveal: () => {
      setRevealed(true);
      setChatReveal(true);
    },
  };
}
