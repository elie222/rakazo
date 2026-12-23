import { useState } from "react";
import { useEventListener } from "../../../lib/use-event-listener";
import { hidesSidebarForPortraitComposer, isComposerField } from "./portrait-composer-sidebar";

/** On a portrait tablet the bot list leaves while the composer has focus, and returns on blur. */
export function usePortraitComposerSidebar(
  persistentSidebar: boolean,
  collapsed: boolean,
  setCollapsed: (collapsed: boolean) => void,
) {
  const [orientation] = useState(() =>
    window.matchMedia ? window.matchMedia("(orientation: portrait)") : null,
  );
  const [composerFocused, setComposerFocused] = useState(false);
  const [portrait, setPortrait] = useState(() => orientation?.matches ?? false);
  const [revealed, setRevealed] = useState(false);

  useEventListener(orientation, "change", () => {
    setPortrait(orientation?.matches ?? false);
  });
  useEventListener(document, "focusin", (event) => {
    if (!isComposerField(event.target)) return;
    setComposerFocused(true);
  });
  useEventListener(document, "focusout", (event) => {
    if (!isComposerField(event.target)) return;
    setComposerFocused(false);
    setRevealed(false);
  });

  const hidden = hidesSidebarForPortraitComposer({
    persistentSidebar,
    portrait,
    composerFocused: composerFocused && !revealed,
  });

  return {
    hidden,
    collapsed: collapsed || hidden,
    setCollapsed: (next: boolean) => {
      if (hidden) {
        if (!next) setRevealed(true);
        return;
      }
      setCollapsed(next);
    },
    reveal: () => setRevealed(true),
  };
}
