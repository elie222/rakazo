import type { Bot, Group } from "@rakazo/contracts";
import { useCallback, useState } from "react";
import type { Panel } from "../right-panel-state";
import type { RightPanel } from "../use-right-panel";
import type { ComputerState } from "./use-computer";

/** The side panel sits behind the fullscreen computer, so opening one leaves the computer. */
export function usePanelBehindComputer(
  { panel, setPanel }: Pick<RightPanel, "panel" | "setPanel">,
  { computerOpen, setComputerOpen }: Pick<ComputerState, "computerOpen" | "setComputerOpen">,
) {
  const openPanel = useCallback(
    (next: Panel) => {
      if (next) setComputerOpen(false);
      setPanel(next);
    },
    [setComputerOpen, setPanel],
  );
  return { topPanel: computerOpen ? null : panel, setPanel: openPanel };
}

/** Whether the open chat shows beside the fullscreen computer of a bot in it. */
export function useComputerChat(
  computerOpen: boolean,
  computerBot: Bot | undefined,
  chat: Bot | Group | undefined,
  roomForBoth: boolean,
) {
  const [wanted, setWanted] = useState(false);
  const hasBot =
    chat && "members" in chat
      ? chat.members.some((member) => member.botId === computerBot?.id)
      : chat?.id === computerBot?.id;
  const available = computerOpen && roomForBoth && hasBot;
  const beside = available && wanted;
  return {
    beside,
    /** Behind the computer. */
    covered: computerOpen && !beside,
    /** It was wanted beside the computer but lost its place, maybe with its message box focused. */
    displaced: computerOpen && !beside && wanted,
    overlayProps: {
      chatShown: beside,
      onToggleChat: available ? () => setWanted(!wanted) : undefined,
    },
  };
}
