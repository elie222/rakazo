import type { Bot } from "@rakazo/contracts";
import { useCallback, useRef } from "react";
import { computerChatPreference } from "../../../lib/preferences/computer-chat-pref";
import { useEventListener } from "../../../lib/use-event-listener";
import type { Panel } from "../right-panel-state";
import type { ComputerState } from "./use-computer";

/** The open chat beside the fullscreen computer, while `fits`: a wide window and no recording. */
export function useComputerChat(
  { computerOpen, computerBotId, setComputerOpen }: ComputerState,
  active: Bot | undefined,
  bots: Bot[],
  fits: boolean,
  setPanel: (panel: Panel) => void,
) {
  const shown = computerChatPreference.use() && fits;
  const chatBesideComputer =
    computerOpen && shown && Boolean(active || bots.some((bot) => bot.id === computerBotId));
  // A provider's screen page can focus itself when it connects, and Firefox lets it. With the mouse
  // elsewhere nobody pressed the screen, so the keyboard goes back to the chat.
  const mouseOffFrames = useRef(false);
  const besideDocument = chatBesideComputer ? document : null;
  useEventListener(besideDocument, "pointerover", ({ pointerType, target }) => {
    mouseOffFrames.current = pointerType === "mouse" && !(target instanceof HTMLIFrameElement);
  });
  useEventListener(besideDocument, "focusout", ({ target }) => {
    if (!(target instanceof HTMLElement) || !target.closest("[data-beside-computer]")) return;
    // The frame becomes the active element only after this event.
    requestAnimationFrame(() => {
      if (mouseOffFrames.current && document.activeElement instanceof HTMLIFrameElement) {
        target.focus();
      }
    });
  });
  // The side panel sits behind the fullscreen computer, so opening one from the chat leaves it.
  const openPanel = useCallback(
    (next: Panel) => {
      if (next) setComputerOpen(false);
      setPanel(next);
    },
    [setComputerOpen, setPanel],
  );
  return {
    chatBesideComputer,
    covered: computerOpen && !chatBesideComputer,
    openPanel,
    toggleProps: {
      chatShown: shown,
      onToggleChat: fits ? () => computerChatPreference.set(!shown) : undefined,
    },
  };
}
