import { desktop } from "../desktop-state.js";
import { handleIpc } from "../ipc/ipc.js";
import { quitAndStopBots, stackStopAvailable } from "../this-computer/stop-local-stack.js";
import { stopBotsActions } from "./app-menu.js";
import { registerServerIpc } from "./server-switch.js";

/**
 * The page's own way to menu actions. On Windows and Linux the menu bar stays hidden, so Quit
 * and Stop Bots is offered in the page there; macOS keeps it in the app menu only.
 */
export function registerMenuIpc(rebuildMenu: () => void) {
  registerServerIpc(rebuildMenu);
  const offered = () =>
    process.platform !== "darwin" &&
    stackStopAvailable(desktop.currentSetup?.mode, desktop.localStack.managedStackRunning());
  handleIpc("desktop.bots.quitAndStopAvailable", offered);
  handleIpc("desktop.bots.quitAndStop", () => {
    if (offered()) quitAndStopBots(stopBotsActions(rebuildMenu));
  });
}
