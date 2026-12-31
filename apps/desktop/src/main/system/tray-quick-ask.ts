import { release } from "node:os";
import path from "node:path";
import type { DesktopRecentBot } from "@rakazo/contracts";
import { DESKTOP_RECENT_BOTS_LIMIT } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import type { BrowserWindow, MenuItemConstructorOptions, WebContents } from "electron";
import { app, Menu, nativeImage, Tray } from "electron";
import { desktopBot } from "../desktop-bot.js";
import { desktop } from "../desktop-state.js";
import { onDesktopLocaleChange, t } from "../i18n.js";
import { handleIpc } from "../ipc/ipc.js";
import { installMiniChat } from "../mini-chat/install.js";
import { navigateWindowToDeepLink } from "../windows/deep-link.js";
import { revealApp, secondInstanceWindow } from "../windows/second-instance.js";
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

export function registerDesktopTrayQuickAsk(
  reopen: (focusComposer: boolean, afterOpen?: (win: BrowserWindow) => void) => void,
  {
    platform = process.platform,
    systemRelease = release(),
    pointAsk,
  }: {
    platform?: NodeJS.Platform;
    systemRelease?: string;
    pointAsk?: {
      activate: () => void;
      startLive?: () => void;
      liveShortcut: () => boolean;
      accelerator: () => string | undefined;
      inTray: () => boolean;
      onChange: (refresh: () => void) => void;
    };
  } = {},
) {
  const isMac = platform === "darwin";
  // NSMenuItem badges began with macOS 14 (Darwin 23).
  const hasMenuBadges = isMac && Number.parseInt(systemRelease, 10) >= 23;
  let unreadCount = 0;
  let tray: Tray | undefined;
  let trayIcon: Electron.NativeImage | undefined;
  let iconSlotWidth: number | undefined;
  let covered = false;
  let manualMenu: Menu | undefined;
  const recentByWindow = new WeakMap<WebContents, DesktopRecentBot[]>();
  const mini = installMiniChat({
    anchor() {
      const bounds = tray?.getBounds();
      return bounds?.width && bounds.height && !desktop.setupWindow
        ? { ...bounds, iconSlotWidth }
        : undefined;
    },
    refreshMenu,
    openBot(botId, origin) {
      if (desktop.quitting || desktop.setupWindow) return;
      const open = (win: BrowserWindow) => {
        if (
          win !== desktop.mainWindow ||
          win.isDestroyed() ||
          URL.parse(desktop.currentTargetUrl ?? "")?.origin !== origin
        )
          return;
        const page = win.webContents;
        if (recentByWindow.get(page)?.some((bot) => bot.id === botId))
          page.send("desktop.tray.openBot", botId);
        else navigateWindowToDeepLink(win, { botId, search: "", hash: "" }, origin);
      };
      if (!desktop.mainWindow) return reopen(false, open);
      const win = reveal(false);
      if (win) open(win);
    },
    coverTray(next) {
      if (!tray || !trayIcon || covered === next) return;
      // Keep the status item's hit area and unread title in place while AppKit
      // animates the icon across the menu bar boundary.
      const size = trayIcon.getSize();
      tray.setImage(
        next
          ? nativeImage.createFromBitmap(Buffer.alloc(size.width * size.height * 4), size)
          : trayIcon,
      );
      covered = next;
      if (!covered) updateUnreadTitle();
    },
  });

  function reveal(
    focusComposer: boolean,
    win = secondInstanceWindow(desktop.setupWindow, desktop.mainWindow),
  ) {
    if (desktop.quitting) return null;
    desktop.launchHidden = false;
    if (win) {
      revealApp(win);
    } else {
      reopen(focusComposer);
    }
    if (isMac) app.focus({ steal: true });
    if (focusComposer && win === desktop.mainWindow) focusDesktopComposer(win);
    return win;
  }

  const openingSettings = new WeakSet<WebContents>();

  function settingsAvailable() {
    return (
      !desktop.quitting &&
      !secondInstanceWindow(desktop.setupWindow, null) &&
      (desktop.currentTargetUrl !== null || secondInstanceWindow(null, desktop.mainWindow) !== null)
    );
  }

  function sendSettingsWhenLoaded(win: BrowserWindow) {
    const contents = win.webContents;
    if (openingSettings.has(contents)) return;
    const deliver = () => {
      if (win === desktop.mainWindow && !contents.isDestroyed() && settingsAvailable())
        contents.send("desktop.settings.open");
    };

    // The preload buffers settings until the Shell subscribes, but must exist before sending.
    if (contents.isLoadingMainFrame()) {
      openingSettings.add(contents);
      const cleanup = () => {
        openingSettings.delete(contents);
        contents.removeListener("did-finish-load", onLoad);
        contents.removeListener("did-fail-load", onFail);
        contents.removeListener("render-process-gone", cleanup);
        contents.removeListener("destroyed", cleanup);
      };
      const onFail = (
        _event: Electron.Event,
        _errorCode: number,
        _errorDescription: string,
        _validatedURL: string,
        isMainFrame: boolean,
      ) => {
        if (isMainFrame) cleanup();
      };
      const onLoad = () => {
        cleanup();
        deliver();
      };
      contents.once("did-finish-load", onLoad);
      contents.on("did-fail-load", onFail);
      contents.once("render-process-gone", cleanup);
      contents.once("destroyed", cleanup);
    } else {
      deliver();
    }
  }

  function openSettings() {
    if (!settingsAvailable()) return;
    const win = secondInstanceWindow(null, desktop.mainWindow);
    if (win) {
      reveal(false);
      sendSettingsWhenLoaded(win);
    } else {
      reopen(false, sendSettingsWhenLoaded);
    }
  }

  function updateUnreadTitle() {
    if (covered) return;
    tray?.setTitle(unreadCount > 99 ? "99+" : unreadCount ? String(unreadCount) : "");
  }

  function currentContents() {
    const win = desktop.mainWindow;
    return win && !win.isDestroyed() ? win.webContents : undefined;
  }

  function chatMenuItems(): MenuItemConstructorOptions[] {
    const preferences = mini?.sync();
    if (!mini || !preferences) return [];
    const checkbox = (
      key: keyof typeof preferences,
      label: string,
    ): MenuItemConstructorOptions => ({
      label,
      type: "checkbox",
      checked: preferences[key],
      click: (item) => mini.choose(key, item.checked),
    });
    const items = [checkbox("enabled", t("Menu bar chat"))];
    if (preferences.enabled)
      items.push(checkbox("previews", t("Show message previews in menu bar")));
    return items;
  }

  function refreshMenu() {
    const chatItems = chatMenuItems();
    if (!tray) return;
    const menu: MenuItemConstructorOptions[] = [
      { label: t("Quick Ask"), click: () => reveal(true) },
      ...chatItems,
      ...(pointAsk?.inTray()
        ? [
            {
              label: t("Point and Ask"),
              accelerator: pointAsk.liveShortcut() ? undefined : pointAsk.accelerator(),
              registerAccelerator: false,
              click: () => pointAsk.activate(),
            },
            ...(pointAsk.startLive
              ? [
                  {
                    label: t("Live control"),
                    accelerator: pointAsk.liveShortcut() ? pointAsk.accelerator() : undefined,
                    registerAccelerator: false,
                    click: pointAsk.startLive,
                  },
                ]
              : []),
          ]
        : []),
      { label: t("Open Rakazo"), click: () => reveal(false) },
      ...(isMac
        ? [
            {
              id: "tray-settings",
              label: t("Settings…"),
              accelerator: "Command+,",
              click: openSettings,
              enabled: settingsAvailable(),
            },
          ]
        : []),
      { type: "separator" },
      { role: "quit", label: t("Quit {name}", { name: app.name }) },
    ];
    const menuOwner = currentContents();
    const recentBots = menuOwner && recentByWindow.get(menuOwner);
    if (isMac && menuOwner && recentBots?.length) {
      menu.unshift(
        { label: t("Recent Bots"), enabled: false },
        ...recentBots.map<MenuItemConstructorOptions>((bot) => ({
          label: bot.unread && !hasMenuBadges ? `● ${bot.name}` : bot.name,
          accessibilityLabel: bot.unread ? t("{name}, unread", { name: bot.name }) : bot.name,
          badge: bot.unread && hasMenuBadges ? { content: "●" } : undefined,
          icon: menuAvatar(bot.icon),
          click: () => {
            const win = secondInstanceWindow(null, desktop.mainWindow);
            if (
              !win ||
              win.webContents !== menuOwner ||
              !recentByWindow.get(menuOwner)?.some((current) => current.id === bot.id)
            )
              return;
            if (reveal(false, win)) win.webContents.send("desktop.tray.openBot", bot.id);
          },
        })),
        { type: "separator" },
      );
    }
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
    const contextMenu = Menu.buildFromTemplate(menu);
    const settings = contextMenu.getMenuItemById("tray-settings");
    if (settings) {
      contextMenu.on("menu-will-show", () => {
        settings.enabled = settingsAvailable();
      });
    }
    manualMenu = mini?.ready ? contextMenu : undefined;
    tray.setContextMenu(manualMenu ? null : contextMenu);
  }

  pointAsk?.onChange(refreshMenu);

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

  handleIpc("desktop.tray.setRecentBots", ({ sender }, value) => {
    if (!isMac || desktop.quitting) return;
    const bots = parseRecentBots(value);
    if (!bots) return;
    if (!recentByWindow.has(sender)) {
      const clear = () => {
        recentByWindow.set(sender, []);
        if (!desktop.quitting) refreshMenu();
      };
      sender.on("did-navigate", clear);
      sender.on("render-process-gone", clear);
      sender.once("destroyed", clear);
    }
    recentByWindow.set(sender, bots);
    if (currentContents() === sender) refreshMenu();
  });

  function startTray() {
    if (desktop.quitting || tray) return;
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
        tray = new Tray(isMac ? image : image.resize({ width: 18, height: 18 }));
        if (mini) {
          trayIcon = image;
          iconSlotWidth = tray.getBounds().width || undefined;
          const showMenu = () => {
            if (manualMenu) tray?.popUpContextMenu(manualMenu);
          };
          // Electron otherwise drops the second of two quick clicks, so the chat would not close.
          tray.setIgnoreDoubleClickEvents(true);
          tray.on("right-click", showMenu);
          tray.on("click", (event) => {
            if (!manualMenu) return;
            if (event.ctrlKey || !mini.toggle()) showMenu();
          });
        }
        if (platform === "win32") tray.on("click", () => reveal(false));
        const detachLocale = onDesktopLocaleChange(() => {
          void bestEffort("translate desktop tray menu", (async () => refreshMenu())());
        });
        app.once("will-quit", () => {
          mini?.dispose();
          detachLocale();
          tray?.destroy();
          tray = undefined;
          desktop.trayReady = false;
        });
        tray.setToolTip("Rakazo");
        if (isMac) updateUnreadTitle();
        refreshMenu();
        desktop.trayReady = true;
      })(),
    );
  }
  return { startTray, refreshMenu };
}

function parseRecentBots(value: unknown): DesktopRecentBot[] | undefined {
  if (!Array.isArray(value) || value.length > DESKTOP_RECENT_BOTS_LIMIT) return;
  const bots: DesktopRecentBot[] = [];
  for (const bot of value) {
    const identity = desktopBot(bot);
    if (identity && typeof bot.unread === "boolean")
      bots.push({ ...identity, unread: bot.unread, icon: validMenuPng(bot.icon) });
  }
  return bots;
}

const PNG_PREFIX = "data:image/png;base64,";
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
function validMenuPng(icon: unknown): string | undefined {
  if (typeof icon !== "string" || icon.length > 6500 || !icon.startsWith(PNG_PREFIX)) return;
  const header = Buffer.from(icon.slice(PNG_PREFIX.length, PNG_PREFIX.length + 32), "base64");
  if (
    header.length === 24 &&
    header.subarray(0, 8).equals(PNG_SIGNATURE) &&
    header.toString("ascii", 12, 16) === "IHDR" &&
    header.readUInt32BE(16) === 32 &&
    header.readUInt32BE(20) === 32
  )
    return icon;
}

const avatarImageCache = new Map<string, Electron.NativeImage | undefined>();
function menuAvatar(dataURL: string | undefined) {
  if (!dataURL) return;
  if (avatarImageCache.has(dataURL)) return avatarImageCache.get(dataURL);
  const image = nativeImage.createEmpty();
  image.addRepresentation({ scaleFactor: 2, dataURL });
  const resolved = image.isEmpty() ? undefined : image;
  if (avatarImageCache.size >= 64) avatarImageCache.clear();
  avatarImageCache.set(dataURL, resolved);
  return resolved;
}
