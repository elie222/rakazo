import type { Bot } from "@rakazo/contracts";
import { useCallback } from "react";
import { computerChatPreference } from "../../../lib/preferences/computer-chat-pref";
import type { Panel } from "../right-panel-state";
import type { ComputerState } from "./use-computer";

/** The open chat beside the fullscreen computer, where the window is wide enough for both. */
export function useComputerChat(
  { computerOpen, computerBotId, setComputerOpen }: ComputerState,
  active: Bot | undefined,
  bots: Bot[],
  isMobile: boolean,
  setPanel: (panel: Panel) => void,
) {
  const shown = computerChatPreference.use() && !isMobile;
  const chatBesideComputer =
    computerOpen && shown && Boolean(active || bots.some((bot) => bot.id === computerBotId));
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
      onToggleChat: isMobile ? undefined : () => computerChatPreference.set(!shown),
    },
  };
}
