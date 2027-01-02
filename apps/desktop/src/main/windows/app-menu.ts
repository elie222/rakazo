import type { DesktopMenuCommand, DesktopSetup, DesktopUpdateState } from "@rakazo/contracts";
import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import { bestEffort } from "@rakazo/logging";
import { app, BrowserWindow, dialog, Menu } from "electron";
import { desktop } from "../desktop-state.js";
import { desktopLocale, t } from "../i18n.js";
import {
  isSetupSaveInProgress,
  leftBehindStopSettled,
  showSetupWindow,
} from "../setup/setup-window.js";
import type { createLocalComputerChoice } from "../this-computer/local-settings.js";
import { quitAndStopBotsItem } from "../this-computer/stop-local-stack.js";
import { updaterSupport } from "../updates/auto-update.js";
import { waitForMountedAppDocument } from "./app-document-state.js";
import { revealSecondInstanceWindow, secondInstanceWindow } from "./second-instance.js";
import { switchServer } from "./server-switch.js";
import { syncMacosTrafficLights } from "./window-options.js";

let menuUpdateCheck: Promise<void> | null = null;
/** Works before sign-in, unlike the settings section, and answers with native alerts. */
function checkForUpdatesFromMenu() {
  // One request at a time, so repeated clicks cannot stack alerts.
  menuUpdateCheck ??= runMenuUpdateCheck().finally(() => {
    menuUpdateCheck = null;
  });
  return menuUpdateCheck;
}
/** Only attach a sheet to a window the user can see; a hidden or minimized parent hides the alert. */
function alertParent() {
  const win = secondInstanceWindow(desktop.setupWindow, desktop.mainWindow);
  return win?.isVisible() && !win.isMinimized() ? win : null;
}
async function runMenuUpdateCheck() {
  const alert = (options: Electron.MessageBoxOptions) => {
    const parent = alertParent();
    return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
  };
  let state = await desktop.desktopUpdater.check(true);
  // A found update starts downloading on its own; wait for it so the answer can be "restart".
  if (state.phase === "available" || state.phase === "downloading") {
    // Say so now: the download can take minutes, and the menu click has no other answer.
    const downloading = alert({
      message: t("Downloading Rakazo {version}…", { version: state.availableVersion ?? "" }),
    });
    state = await desktop.desktopUpdater.download();
    // The result waits for that alert, so the two never show at once.
    await downloading;
  }
  if (state.phase === "ready") {
    const { response } = await alert({
      message: t("Rakazo {version} is ready to install.", {
        version: state.availableVersion ?? "",
      }),
      buttons: [t("Restart"), t("Later")],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response !== 0) return;
    const result = await installUpdate();
    if (result.message) {
      await alert({
        type: "warning",
        message: t("Could not install the update."),
        detail: result.message,
      });
    }
  } else if (state.message) {
    // Offline and other failed checks settle back to idle with a message.
    await alert({
      type: "warning",
      message: t("Could not check for updates."),
      detail: state.message,
    });
  } else if (state.phase === "idle") {
    await alert({
      message: t("Rakazo is up to date."),
      detail: t("Version {version}", { version: state.currentVersion }),
    });
  }
}
export async function installUpdate() {
  if (desktop.desktopUpdater.state().phase !== "ready") return desktop.desktopUpdater.state();
  desktop.quitting = true;
  desktop.installingUpdate = true;
  await leftBehindStopSettled();
  // Another install already replaced the app on disk: open that one instead of this download.
  if (desktop.desktopUpdater.installedElsewhere()) {
    app.relaunch();
    app.quit();
    return desktop.desktopUpdater.state();
  }
  const state = await desktop.desktopUpdater.install();
  // A failed install returns to ready for retry and reports a message. Restore normal
  // window behavior while the user keeps working after that failure.
  if (state.phase !== "installing" || state.message !== null) {
    desktop.quitting = false;
    desktop.installingUpdate = false;
  }
  return state;
}
/** Keeps the menu item's label and the Dock or taskbar progress bar in step with the updater. */
export function followUpdateState(rebuildMenu: () => void) {
  let phase = desktop.desktopUpdater.state().phase;
  let progressWindow: BrowserWindow | null = null;
  return desktop.desktopUpdater.subscribe((state) => {
    const window = desktop.mainWindow;
    // On Windows and Linux each window shows its own bar; one left behind would stay stuck.
    if (progressWindow !== window && progressWindow && !progressWindow.isDestroyed())
      progressWindow.setProgressBar(-1);
    progressWindow = window;
    if (window && !window.isDestroyed()) {
      window.setProgressBar(
        state.phase === "downloading"
          ? (state.percent ?? 0) / 100
          : state.phase === "installing"
            ? 2
            : -1,
      );
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send("desktop.update.changed");
    }
    if (state.phase !== phase) {
      phase = state.phase;
      rebuildMenu();
    }
  });
}
function updateMenuLabel(phase: DesktopUpdateState["phase"] | undefined) {
  if (phase === "checking") return t("Checking for Updates…");
  if (phase === "available" || phase === "downloading") return t("Downloading Update…");
  if (phase === "ready") return t("Restart to Update…");
  if (phase === "installing") return t("Installing Update…");
  return t("Check for Updates…");
}
const setupOpen = () => secondInstanceWindow(desktop.setupWindow, null) !== null;
/**
 * Asks the app window to open one of its screens or run a menu command. On macOS closing it only
 * hides it, and later destroys it, so this first brings it back or opens it again. While setup is
 * open the window stays where it is.
 */
function sendToAppWindow(
  { reopen, isOpening }: Pick<MenuActions, "reopen" | "isOpening">,
  channel: "desktop.settings.open" | "desktop.computer.configure" | "desktop.menu.command",
  ...payload: DesktopMenuCommand[]
) {
  // A menu command that arrives before the page listens for it is lost.
  const sendOnceMounted = (win: BrowserWindow) =>
    void bestEffort(
      "send to the app window",
      waitForMountedAppDocument(win.webContents).then(() => {
        if (win === desktop.mainWindow) win.webContents.send(channel, ...payload);
      }),
    );
  const win = desktop.mainWindow;
  const exists = win !== null && !win.isDestroyed();
  if (exists && !setupOpen()) {
    // The timer would destroy a window left hidden.
    clearTimeout(desktop.warmWindowTimer);
    revealSecondInstanceWindow(win);
  }
  if (exists && !isOpening()) sendOnceMounted(win);
  // Joins an open that is already running.
  else if (!setupOpen()) reopen(false, sendOnceMounted);
}
type MenuActions = {
  activatePointAsk: () => void;
  isOpening: () => boolean;
  reopen: (focusComposer: boolean, afterOpen?: (win: BrowserWindow) => void) => void;
  revokeLocalComputerAccess: ReturnType<typeof createLocalComputerChoice>["revoke"];
  updaterEnvironment: Parameters<typeof updaterSupport>[0];
};

/**
 * Change Server opens setup. With servers used before, it becomes a list to switch between them
 * at once, each signed in to its own session; setup stays one item below.
 */
function changeServerMenuItem(
  current: DesktopSetup | null,
  saved: readonly DesktopSetup[],
  rebuildMenu: () => void,
): Electron.MenuItemConstructorOptions {
  // A switch in flight closes setup when it ends, so setup waits for it instead of losing input.
  const openSetup = {
    accelerator: "CmdOrCtrl+Shift+K",
    click: () => {
      if (!isSetupSaveInProgress()) showSetupWindow();
    },
  };
  if (saved.length === 0) {
    return { id: "change-rakazo-server", label: t("Change Rakazo Server…"), ...openSetup };
  }
  return {
    id: "change-rakazo-server",
    label: t("Switch Server"),
    submenu: [
      ...(current === null ? [] : [current]).map((server) => ({
        label: server.mode === "new" ? t("This computer") : new URL(server.serverUrl).host,
        type: "radio" as const,
        checked: true,
      })),
      ...saved.map((server) => ({
        label: new URL(server.serverUrl).host,
        type: "radio" as const,
        checked: false,
        // A radio item checks itself when clicked; the rebuilt menu shows where the app is.
        click: () => void switchServer(server, rebuildMenu),
      })),
      { type: "separator" },
      {
        label: t("Open Server in New Window"),
        submenu: saved.map((server) => ({
          label: new URL(server.serverUrl).host,
          click: () => void switchServer(server, rebuildMenu, true),
        })),
      },
      { label: t("Add Server…"), ...openSetup },
    ],
  };
}

/** What Quit and Stop Bots does, from the menu or the page. */
export function stopBotsActions(rebuildMenu: () => void) {
  return {
    stop: () => {
      desktop.hostComputer?.activate(false);
      return desktop.localStack.stop().then((state) => {
        if (state.phase === "failed") showSetupWindow(state.message);
        return state;
      });
    },
    quit: () => app.quit(),
    rebuildMenu,
  };
}

/** Electron's zoom roles send no event, so the macOS window buttons follow each of these items. */
function moveWindowButtonsOnZoom(menu: Menu) {
  for (const item of menu.items.flatMap(({ submenu }) => submenu?.items ?? [])) {
    if (!["resetzoom", "zoomin", "zoomout"].includes(item.role?.toLowerCase() ?? "")) continue;
    const zoom = item.click;
    item.click = (...args: unknown[]) => {
      zoom(...args);
      if (desktop.mainWindow) syncMacosTrafficLights(desktop.mainWindow);
    };
  }
}

/** The app menu's installer. It runs again whenever what the menu shows changes. */
export function applicationMenuInstaller({
  activatePointAsk,
  isOpening,
  reopen,
  revokeLocalComputerAccess,
  updaterEnvironment,
}: MenuActions) {
  return function installApplicationMenu() {
    const pointAsk: Electron.MenuItemConstructorOptions = {
      label: t("Point and Ask"),
      enabled: Boolean(desktop.currentTargetUrl && !desktop.setupWindow),
      click: activatePointAsk,
    };
    const computerAccess: Electron.MenuItemConstructorOptions = {
      label: t("Computer Access…"),
      visible: desktop.currentSetup?.mode === "new",
      click: () => sendToAppWindow({ reopen, isOpening }, "desktop.computer.configure"),
    };
    const revokeComputerAccess: Electron.MenuItemConstructorOptions = {
      label: t("Revoke Local Computer Access"),
      visible: desktop.currentSetup?.mode === "new" && desktop.hostComputer?.isEnabled() === true,
      click: () => void revokeLocalComputerAccess().catch(() => undefined),
    };
    const serverOrigin = secureHttpOrigin(desktop.currentTargetUrl ?? undefined);
    const revokeMacAppAccess: Electron.MenuItemConstructorOptions = {
      label: t("Revoke Mac App Access"),
      visible: serverOrigin !== null && desktop.macAppConsent?.hasAny(serverOrigin) === true,
      click: () => {
        if (serverOrigin)
          void bestEffort("revoke Mac app access", desktop.macAppConsent?.revoke(serverOrigin));
      },
    };
    // Cmd+, is the macOS Settings chord, and no page keydown can see it: the OS takes
    // it first, so the menu item is the only place it can be registered.
    const openSettings: Electron.MenuItemConstructorOptions = {
      label: t("Settings…"),
      accelerator: "CmdOrCtrl+,",
      click: () => sendToAppWindow({ reopen, isOpening }, "desktop.settings.open"),
    };
    const updatePhase = desktop.desktopUpdater?.state().phase;
    const checkForUpdates: Electron.MenuItemConstructorOptions = {
      label: updateMenuLabel(updatePhase),
      enabled:
        updatePhase !== "checking" &&
        updatePhase !== "available" &&
        updatePhase !== "downloading" &&
        updatePhase !== "installing",
      visible: updaterSupport(updaterEnvironment).supported,
      click: () => void checkForUpdatesFromMenu(),
    };
    const changeServer = changeServerMenuItem(desktop.currentSetup, desktop.savedServers, () =>
      installApplicationMenu(),
    );
    const quitAndStopBots = quitAndStopBotsItem({
      mode: desktop.currentSetup?.mode,
      stackRunning: desktop.localStack.managedStackRunning(),
      ...stopBotsActions(() => installApplicationMenu()),
    });
    const isMac = process.platform === "darwin";
    // The page handles these chords itself and stops them, so a key press runs them once; the menu
    // shows them and runs them on click. The page decides whether each one applies right now.
    const command = (
      label: string,
      accelerator: string,
      name: DesktopMenuCommand,
    ): Electron.MenuItemConstructorOptions => ({
      label,
      accelerator,
      click: (_item, window) => {
        if (window && window === desktop.mainWindow)
          desktop.mainWindow.webContents.send("desktop.menu.command", name);
        // On macOS nothing has focus once the window is closed.
        else if (!window && !setupOpen())
          sendToAppWindow({ reopen, isOpening }, "desktop.menu.command", name);
      },
    });
    const newItem = command(t("New…"), "CmdOrCtrl+N", "new");
    const newGroupItem = command(t("New Group Chat"), "CmdOrCtrl+Shift+N", "new-group");
    const connectAppsItem = command(t("Connect Apps…"), "CmdOrCtrl+Shift+A", "integrations");
    const helpMenu: Electron.MenuItemConstructorOptions = {
      label: t("Help"),
      role: "help",
      submenu: [command(t("Keyboard Shortcuts"), "CmdOrCtrl+/", "shortcuts")],
    };
    // Electron's own Edit menu, plus Search. Electron names role items in English, so each one
    // gets its label to translate it.
    const macEdit: Electron.MenuItemConstructorOptions[] = [
      { type: "separator" },
      {
        label: t("Speech"),
        submenu: [
          { role: "startSpeaking", label: t("Start Speaking") },
          { role: "stopSpeaking", label: t("Stop Speaking") },
        ],
      },
    ];
    const editMenu: Electron.MenuItemConstructorOptions = {
      label: t("Edit"),
      submenu: [
        { role: "undo", label: t("Undo") },
        { role: "redo", label: t("Redo") },
        { type: "separator" },
        { role: "cut", label: t("Cut") },
        { role: "copy", label: t("Copy") },
        { role: "paste", label: t("Paste") },
        ...(isMac
          ? [{ role: "pasteAndMatchStyle", label: t("Paste and Match Style") } as const]
          : []),
        { role: "delete", label: t("Delete") },
        { role: "selectAll", label: t("Select All") },
        { type: "separator" },
        // A server page older than this menu handles Cmd/Ctrl+F itself (as bot search) but ignores
        // a click on this item, which it has no command for.
        command(t("Find…"), "CmdOrCtrl+F", "find"),
        command(t("Search Bots…"), "CmdOrCtrl+Shift+F", "search"),
        ...(isMac ? macEdit : []),
      ],
    };
    const goMenu: Electron.MenuItemConstructorOptions = {
      label: t("Go"),
      submenu: [
        command(t("Back"), isMac ? "Cmd+[" : "Alt+Left", "back"),
        command(t("Forward"), isMac ? "Cmd+]" : "Alt+Right", "forward"),
        { type: "separator" },
        command(t("Next Bot"), "Ctrl+Tab", "next-bot"),
        command(t("Previous Bot"), "Ctrl+Shift+Tab", "previous-bot"),
        { type: "separator" },
        command(t("Command Menu…"), "CmdOrCtrl+K", "command-menu"),
      ],
    };
    const viewMenu: Electron.MenuItemConstructorOptions = {
      label: t("View"),
      submenu: [
        command(t("Toggle Sidebar"), "CmdOrCtrl+B", "toggle-sidebar"),
        command(t("Chat Details"), "CmdOrCtrl+Shift+,", "chat-panel"),
        { type: "separator" },
        { role: "resetZoom", label: t("Actual Size") },
        { role: "zoomIn", label: t("Zoom In") },
        // zoomIn's default accelerator is Cmd/Ctrl+Plus, which needs Shift on US layouts.
        { role: "zoomIn", accelerator: "CommandOrControl+=", visible: false },
        { role: "zoomOut", label: t("Zoom Out") },
        // macOS adds its own Enter Full Screen item to a menu named "View"; a translated title
        // may not be recognized, so it gets the item explicitly.
        ...(process.platform === "darwin" && desktopLocale() === "en"
          ? []
          : ([
              { type: "separator" },
              { role: "togglefullscreen", label: t("Toggle Full Screen") },
            ] as const)),
      ],
    };
    const template: Electron.MenuItemConstructorOptions[] =
      process.platform === "darwin"
        ? [
            {
              label: app.name,
              submenu: [
                { role: "about", label: t("About {name}", { name: app.name }) },
                openSettings,
                checkForUpdates,
                { type: "separator" },
                pointAsk,
                computerAccess,
                revokeComputerAccess,
                revokeMacAppAccess,
                changeServer,
                { type: "separator" },
                { role: "hide", label: t("Hide {name}", { name: app.name }) },
                { role: "hideOthers", label: t("Hide Others") },
                { role: "unhide", label: t("Show All") },
                { type: "separator" },
                { role: "quit", label: t("Quit {name}", { name: app.name }) },
                quitAndStopBots,
              ],
            },
            {
              label: t("File"),
              submenu: [newItem, newGroupItem, { type: "separator" }, connectAppsItem],
            },
            editMenu,
            viewMenu,
            goMenu,
            {
              label: t("Window"),
              role: "window",
              submenu: [
                { role: "minimize", label: t("Minimize") },
                { role: "zoom", label: t("Zoom") },
                { role: "close", label: t("Close Window") },
                { type: "separator" },
                { role: "front", label: t("Bring All to Front") },
              ],
            },
            helpMenu,
          ]
        : [
            {
              label: t("File"),
              submenu: [
                newItem,
                newGroupItem,
                { type: "separator" },
                pointAsk,
                connectAppsItem,
                { type: "separator" },
                // This menu bar stays hidden, so the page offers computer access (Settings) and
                // Quit and Stop Bots (account menu). Revoke and Quit and Stop Bots stay here too
                // for when the page cannot: signed out, or in setup after a failed start.
                openSettings,
                revokeComputerAccess,
                changeServer,
                { type: "separator" },
                checkForUpdates,
                { type: "separator" },
                { role: "quit", label: process.platform === "win32" ? t("Exit") : t("Quit") },
                quitAndStopBots,
              ],
            },
            editMenu,
            viewMenu,
            goMenu,
            // The Window menu Electron builds for this role, with its items translated.
            {
              label: t("Window"),
              submenu: [
                { role: "minimize", label: t("Minimize") },
                { role: "zoom", label: t("Zoom") },
                { role: "close", label: t("Close") },
              ],
            },
            helpMenu,
          ];
    const menu = Menu.buildFromTemplate(template);
    if (process.platform === "darwin") moveWindowButtonsOnZoom(menu);
    Menu.setApplicationMenu(menu);
  };
}
