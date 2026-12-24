import { useCallback, useRef } from "react";
import { useEventListener } from "../use-event-listener";

function inChat(target: EventTarget | null) {
  return target instanceof Element && target.closest("[data-beside-computer]") !== null;
}

/**
 * Tells whether a key press belongs to the chat beside the fullscreen computer. Plain text, a
 * disabled field and a button that goes away once pressed all leave the focus on the page, so a
 * key pressed there belongs to whichever side the person last pressed or focused.
 */
export function useChatKey() {
  const lastInChat = useRef(false);
  const note = (event: Event) => {
    lastInChat.current = inChat(event.target);
  };
  useEventListener(window, "pointerdown", note, true);
  useEventListener(window, "focusin", note, true);
  return useCallback(
    ({ target }: KeyboardEvent) => (target === document.body ? lastInChat.current : inChat(target)),
    [],
  );
}
