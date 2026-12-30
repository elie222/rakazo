import type { DesktopSetup } from "@rakazo/contracts";
import { app, dialog } from "electron";
import { desktop } from "../desktop-state.js";
import { t } from "../i18n.js";
import { handleIpc } from "../ipc/ipc.js";
import { sessionPartitionForServerUrl } from "../setup/setup-config.js";
import { readSetup } from "../setup/setup-store.js";
import { pendingServerOpen, showSetupWindow, switchToSavedServer } from "../setup/setup-window.js";
import type { ParsedDeepLink } from "./deep-link.js";
import { navigateWindowToDeepLink } from "./deep-link.js";
import { revealSecondInstanceWindow } from "./second-instance.js";
import { windowForServer } from "./server-windows.js";

/** External links may only reopen a known destination after confirmation. */
export async function openClosedPageServer(link: ParsedDeepLink, rebuildMenu: () => void) {
  const matches = (server: DesktopSetup | null) =>
    server && sessionPartitionForServerUrl(server.serverUrl) === link.pageServer;
  const saved = async () => {
    const known = [desktop.currentSetup, ...desktop.savedServers].find(matches);
    if (known) return known;
    // A temporary remote window leaves managed startup on disk, outside the switch list.
    const startup = await readSetup(app.getPath("userData"));
    return startup?.mode === "new" && matches(startup) ? startup : null;
  };
  const server = await saved();
  if (!server) {
    await dialog.showMessageBox({
      type: "warning",
      message: t("Could not open that server. The previous instance was left unchanged."),
    });
    return;
  }
  const { response } = await dialog.showMessageBox({
    type: "question",
    message: t("Open Server in New Window"),
    detail: server.serverUrl,
    buttons: [t("Cancel"), t("Continue")],
    defaultId: 0,
    cancelId: 0,
  });
  if (response !== 1) return;
  // A different window may have started a switch while the prompt was open.
  let target: DesktopSetup | null;
  do {
    for (let pending = pendingServerOpen(); pending; pending = pendingServerOpen()) await pending;
    if (desktop.quitting) return;
    target = await saved();
  } while (pendingServerOpen());
  if (!target || desktop.quitting) return;
  if (!windowForServer(target.serverUrl)) await switchServer(target, rebuildMenu, true);
  const win = windowForServer(target.serverUrl);
  if (win && navigateWindowToDeepLink(win, link, target.serverUrl)) revealSecondInstanceWindow(win);
}

/** Switches to a saved server, then rebuilds the menu and reports a failure against that server. */
export async function switchServer(
  server: DesktopSetup,
  rebuildMenu: () => void,
  alongside = false,
) {
  const result = await switchToSavedServer(server, alongside);
  rebuildMenu();
  if (result.ok) return;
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
