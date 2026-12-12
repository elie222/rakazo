import type { DesktopSetup } from "@rakazo/contracts";
import { dialog } from "electron";
import { desktop } from "../desktop-state.js";
import { handleIpc } from "../ipc/ipc.js";
import { destroySetupWindow, showSetupWindow, switchToSavedServer } from "../setup/setup-window.js";

/** Switches to a saved server, then rebuilds the menu and reports a failure against that server. */
export async function switchServer(
  server: DesktopSetup,
  rebuildMenu: () => void,
  alongside = false,
) {
  const setupWasOpen = desktop.setupWindow !== null && !desktop.setupWindow.isDestroyed();
  const result = await switchToSavedServer(server, alongside);
  rebuildMenu();
  if (result.ok) return;
  // Setup would show the server still in use; the failure belongs to the one picked.
  if (!setupWasOpen) destroySetupWindow();
  void dialog.showMessageBox({
    type: "warning",
    message: new URL(server.serverUrl).host,
    detail: result.error ?? "",
  });
}

/**
 * The app page's switch: only a server already in the saved list, matched exactly, so a page
 * can never point the app at an address of its own.
 */
export function switchToListedServer(
  serverUrl: unknown,
  rebuildMenu: () => void,
  alongside = false,
): Promise<void> {
  const server = desktop.savedServers.find((saved) => saved.serverUrl === serverUrl);
  if (server === undefined) return Promise.reject(new Error("That server is not saved."));
  return switchServer(server, rebuildMenu, alongside);
}

/** The app page's server channels: open setup, read the saved servers, switch to one of them. */
export function registerServerIpc(rebuildMenu: () => void) {
  handleIpc("desktop.server.change", () => {
    showSetupWindow();
  });
  handleIpc("desktop.server.saved", () => desktop.savedServers.map((server) => server.serverUrl));
  handleIpc("desktop.server.openWindow", (_event, serverUrl) =>
    switchToListedServer(serverUrl, rebuildMenu, true),
  );
  handleIpc("desktop.server.switch", (_event, serverUrl) =>
    switchToListedServer(serverUrl, rebuildMenu),
  );
}
