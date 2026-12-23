import { desktop } from "../desktop-state.js";
import type { IpcCaller } from "../ipc/ipc.js";
import { handleIpc } from "../ipc/ipc.js";
import { managedLocalOpenUrl } from "../setup/setup-config.js";
import { quitAndStopBots, stackStopAvailable } from "../this-computer/stop-local-stack.js";
import { stopBotsActions } from "./app-menu.js";
import { registerServerIpc } from "./server-switch.js";

/**
 * The page's own way to menu actions. On Windows and Linux the menu bar stays hidden, so Quit
 * and Stop Bots is offered in the page there; macOS keeps it in the app menu only.
 */
export function registerMenuIpc(rebuildMenu: () => void) {
  registerServerIpc(rebuildMenu);
  // Only a page served by the local stack itself: a remote server's page, even the one a switch to
  // this computer is still replacing, must never stop this computer's bots.
  const offered = (event: IpcCaller) =>
    process.platform !== "darwin" &&
    servedByLocalStack(event) &&
    stackStopAvailable(desktop.currentSetup?.mode, desktop.localStack.managedStackRunning());
  handleIpc("desktop.bots.quitAndStopAvailable", offered);
  handleIpc("desktop.bots.quitAndStop", (event) => {
    if (offered(event)) quitAndStopBots(stopBotsActions(rebuildMenu));
  });
}

function servedByLocalStack(event: IpcCaller): boolean {
  const url = event.senderFrame?.url;
  if (!url) return false;
  try {
    return managedLocalOpenUrl(new URL(url).origin, desktop.localStack.webUrl()) !== null;
  } catch {
    return false;
  }
}
