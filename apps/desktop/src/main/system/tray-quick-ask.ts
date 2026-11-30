import path from "node:path";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { BrowserWindow, MenuItemConstructorOptions, WebContents } from "electron";
import { app, globalShortcut, Menu, nativeImage, Tray } from "electron";
import { desktop } from "../desktop-state.js";
import { onDesktopLocaleChange, t } from "../i18n.js";
import { handleIpc } from "../ipc/ipc.js";
import { revealSecondInstanceWindow, secondInstanceWindow } from "../windows/second-instance.js";
import { createBadgeHandler } from "./badge.js";

const QUICK_ASK_SHORTCUT = "CommandOrControl+Shift+Space";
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

export function registerDesktopTrayQuickAsk(reopen: (focusComposer: boolean) => void) {
  const isMac = process.platform === "darwin";
  let unreadCount = 0;
  let tray: Tray | undefined;
  let shortcutRegistered = false;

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
      {
        label: t("Quick Ask"),
        accelerator: shortcutRegistered ? QUICK_ASK_SHORTCUT : undefined,
        registerAccelerator: false,
        click: () => reveal(true),
      },
      { label: t("Open Rakazo"), click: () => reveal(false) },
      { type: "separator" },
      { role: "quit", label: t("Quit {name}", { name: app.name }) },
    ];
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
        try {
          if (isMac) updateUnreadTitle();
          else refreshMenu();
        } catch (error) {
          getLogger().warn("could not update desktop tray", { error });
        }
      }
      return app.setBadgeCount(count);
    }),
  );

  return function startTray() {
    if (desktop.quitting) return;
    const detachLocale = onDesktopLocaleChange(() => {
      if (!tray) return;
      try {
        refreshMenu();
      } catch (error) {
        getLogger().warn("could not update desktop tray", { error });
      }
    });
    try {
      shortcutRegistered = globalShortcut.register(QUICK_ASK_SHORTCUT, () => reveal(true));
    } catch (error) {
      getLogger().warn("could not register desktop quick ask", { error });
    }
    try {
      const icons = app.isPackaged
        ? path.join(process.resourcesPath, "app-icons")
        : path.join(app.getAppPath(), "assets", "app-icons");
      const image = nativeImage.createFromPath(
        path.join(icons, isMac ? "QuickAskTemplate.png" : "default.png"),
      );
      if (!image.isEmpty()) {
        tray = new Tray(isMac ? image : image.resize({ width: 18, height: 18 }));
        tray.setToolTip("Rakazo");
        if (!isMac) tray.on("click", () => reveal(true));
        if (isMac) updateUnreadTitle();
        refreshMenu();
      }
    } catch (error) {
      getLogger().warn("could not create desktop tray", { error });
    }
    app.once("will-quit", () => {
      detachLocale();
      if (shortcutRegistered) globalShortcut.unregister(QUICK_ASK_SHORTCUT);
      tray?.destroy();
      tray = undefined;
    });
  };
}
