import type { Bot } from "@rakazo/contracts";
import { useCallback, useState } from "react";
import type { Panel } from "../right-panel-state";
import type { RightPanel } from "../use-right-panel";
import type { ComputerState } from "./use-computer";

/** The side panel sits behind the fullscreen computer, so opening one from the chat leaves it. */
export function usePanelBehindComputer(
  { panel, setPanel }: Pick<RightPanel, "panel" | "setPanel">,
  { computerOpen, setComputerOpen }: Pick<ComputerState, "computerOpen" | "setComputerOpen">,
) {
  const openPanel = useCallback(
    (next: Panel) => {
      // One that opens late must not turn typing meant for the screen into a chat message.
      const inChat =
        document.querySelector("[data-beside-computer]") &&
        document.activeElement?.tagName !== "IFRAME";
      if (next && inChat) setComputerOpen(false);
      setPanel(next);
    },
    [setComputerOpen, setPanel],
  );
  return { topPanel: computerOpen ? null : panel, setPanel: openPanel };
}

/** Whether the open direct chat shows beside the fullscreen computer of its bot. */
export function useComputerChat(
  openComputerBot: Bot | undefined,
  chatBot: Bot | undefined,
  roomForBoth: boolean,
) {
  const [wanted, setWanted] = useState(false);
  const available = roomForBoth && openComputerBot && openComputerBot.id === chatBot?.id;
  const beside = Boolean(available && wanted);
  return {
    beside,
    /** Behind the computer. */
    covered: Boolean(openComputerBot) && !beside,
    overlayProps: {
      chatShown: beside,
      onToggleChat: available ? () => setWanted(!wanted) : undefined,
    },
  };
}
