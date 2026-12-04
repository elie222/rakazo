import path from "node:path";
import { bestEffort } from "@rakazo/logging";
import type { BrowserWindow, MenuItemConstructorOptions, WebContents } from "electron";
import { app, Menu, nativeImage, Tray } from "electron";
import { desktop } from "../desktop-state.js";
import { onDesktopLocaleChange, t } from "../i18n.js";
import { handleIpc } from "../ipc/ipc.js";
import { writeCloseToTray } from "../setup/setup-store.js";
import { revealSecondInstanceWindow, secondInstanceWindow } from "../windows/second-instance.js";
import { createBadgeHandler } from "./badge.js";

const FOCUS_COMPOSER = `(() => {
  const focus = () => {
    const composer = document.querySelector('textarea[name="chat-message"]:not(:disabled)');
    if (!composer) return false;
    composer.focus();
    return document.activeElement === composer;
  };
  if (focus()) return;
  return new Promise((resolve) => {
    const finish = () => {
      observer.disconnect();
      clearTimeout(timer);
      resolve();
    };
    const observer = new MutationObserver(() => {
      if (focus()) finish();
    });
    const timer = setTimeout(finish, 2500);
    observer.observe(document.documentElement, {
      childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"],
    });
  });
})()`;

const pendingFocus = new WeakSet<WebContents>();

export function focusDesktopComposer(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return;
  const contents = win.webContents;
  if (contents.isDestroyed() || pendingFocus.has(contents)) return;
  pendingFocus.add(contents);
  // Electron waits for the page to load. The script waits for the web app to mount its composer.
  void bestEffort(
    "focus desktop composer",
    (async () => contents.executeJavaScript(FOCUS_COMPOSER))(),
  ).finally(() => pendingFocus.delete(contents));
}

let savingTrayPreference: Promise<void> | null = null;

/** The quit path waits for pending preference writes before the updater can exit. */
export function trayPreferenceSaveSettled(): Promise<void> | null {
  return savingTrayPreference;
}

export function registerDesktopTrayQuickAsk(reopen: (focusComposer: boolean) => void) {
  const isMac = process.platform === "darwin";
  let unreadCount = 0;
  let tray: Tray | undefined;
  let detachLocale: (() => void) | undefined;
  let savedCloseToTray = desktop.closeToTray;
  let selection = 0;

  function saveCloseToTray(enabled: boolean) {
    desktop.closeToTray = enabled;
    const currentSelection = ++selection;
    const attempt = (savingTrayPreference ?? Promise.resolve()).then(async () => {
      try {
        await writeCloseToTray(app.getPath("userData"), enabled);
        savedCloseToTray = enabled;
      } catch (error) {
        if (selection === currentSelection) {
          desktop.closeToTray = savedCloseToTray;
          refreshMenu();
        }
        throw error;
      }
    });
    const saving: Promise<void> = bestEffort("save desktop close-to-tray preference", attempt).then(
      () => {
        if (savingTrayPreference === saving) savingTrayPreference = null;
      },
    );
    savingTrayPreference = saving;
  }

  function cleanupTray() {
    desktop.trayAvailable = false;
    detachLocale?.();
    detachLocale = undefined;
    const currentTray = tray;
    tray = undefined;
    currentTray?.destroy();
  }

  function reveal(focusComposer: boolean) {
    if (desktop.quitting) return;
    const win = secondInstanceWindow(desktop.setupWindow, desktop.mainWindow);
    if (win) {
      if (win === desktop.mainWindow) clearTimeout(desktop.warmWindowTimer);
      revealSecondInstanceWindow(win);
    } else {
      reopen(focusComposer);
    }
    if (isMac) app.focus({ steal: true });
    if (focusComposer && win === desktop.mainWindow) focusDesktopComposer(win);
  }

  function updateUnreadTitle() {
    tray?.setTitle(unreadCount > 99 ? "99+" : unreadCount ? String(unreadCount) : "");
  }

  function refreshMenu() {
    if (!tray) return;
    const menu: MenuItemConstructorOptions[] = [
      { label: t("Quick Ask"), click: () => reveal(true) },
      { label: t("Open Rakazo"), click: () => reveal(false) },
      { type: "separator" },
    ];
    if (process.platform === "win32") {
      menu.push(
        {
          type: "checkbox",
          label: t("Close to tray"),
          checked: desktop.closeToTray,
          click: (item) => {
            if (desktop.quitting) {
              item.checked = desktop.closeToTray;
              return;
            }
            saveCloseToTray(item.checked);
          },
        },
        { type: "separator" },
      );
    }
    menu.push({ role: "quit", label: t("Quit {name}", { name: app.name }) });
    if (!isMac && unreadCount > 0) {
      menu.unshift(
        {
          label:
            unreadCount === 1
              ? t("1 unread chat")
              : t("{count} unread chats", { count: unreadCount }),
          enabled: false,
        },
        { type: "separator" },
      );
    }
    tray.setContextMenu(Menu.buildFromTemplate(menu));
  }

  handleIpc(
    "desktop.badge.set",
    createBadgeHandler((count) => {
      if (count !== unreadCount) {
        unreadCount = count;
        void bestEffort(
          "update desktop tray unread count",
          (async () => {
            if (isMac) updateUnreadTitle();
            else refreshMenu();
          })(),
        );
      }
      return app.setBadgeCount(count);
    }),
  );

  return function startTray() {
    if (desktop.quitting) return;
    void bestEffort(
      "create desktop tray",
      (async () => {
        const icons = app.isPackaged
          ? path.join(process.resourcesPath, "app-icons")
          : path.join(app.getAppPath(), "assets", "app-icons");
        const image = nativeImage.createFromPath(
          path.join(icons, isMac ? "QuickAskTemplate.png" : "default.png"),
        );
        if (image.isEmpty()) throw new Error("Desktop tray icon could not be loaded");
        try {
          tray = new Tray(isMac ? image : image.resize({ width: 18, height: 18 }));
          if (process.platform === "win32") tray.on("click", () => reveal(false));
          tray.setToolTip("Rakazo");
          if (isMac) updateUnreadTitle();
          refreshMenu();
          detachLocale = onDesktopLocaleChange(() => {
            void bestEffort("translate desktop tray menu", (async () => refreshMenu())());
          });
          app.once("will-quit", cleanupTray);
          desktop.trayAvailable = true;
        } catch (error) {
          await bestEffort("clean up desktop tray", (async () => cleanupTray())());
          throw error;
        }
      })(),
    );
  };
}
