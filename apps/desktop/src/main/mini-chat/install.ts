import { bestEffort } from "@rakazo/logging";
import type { Session, WebContents } from "electron";
import { app } from "electron";
import { desktop, permissionTarget } from "../desktop-state.js";
import { onDesktopLocaleChange } from "../i18n.js";
import { handleIpc } from "../ipc/ipc.js";
import { installServerHeaders } from "../setup/server-request-headers.js";
import { serverHeadersFor } from "../setup/setup-config.js";
import { fromAppFrame } from "../windows/app-frame.js";
import { serverWindowTarget } from "../windows/server-windows.js";
import type { createMiniChat } from "./controller.js";
import { miniChatBinary, startMiniChat } from "./helper.js";
import type { MiniChatPreferences } from "./preferences.js";
import { readMiniChatPreferences, writeMiniChatPreference } from "./preferences.js";
import type { MenuAnchor } from "./protocol.js";

type Target = { origin: string; session: Session; spaceId: string | null; page?: WebContents };
type Connection = {
  target: Target;
  client?: ReturnType<typeof createMiniChat>;
  removeHeaders?: () => void;
  detach: () => void;
};

type Tray = {
  anchor: () => MenuAnchor | undefined;
  refreshMenu: () => void;
  openBot: (botId: string, origin: string) => void;
  coverTray: (covered: boolean) => void;
};

export function installMiniChat(tray: Tray) {
  const binary = miniChatBinary();
  if (!binary) return;

  const start = startMiniChat.bind(null, binary);
  const directory = app.getPath("userData");
  const pages = new WeakMap<WebContents, Target | null>();
  let preferences: MiniChatPreferences | undefined;
  let selected: Target | undefined;
  let connection: Connection | undefined;

  function current() {
    const url = desktop.currentTargetUrl;
    if (desktop.quitting || desktop.replacedAppWindow || !url) return;
    const window = permissionTarget();
    if (!window || window.webContents.isDestroyed()) {
      // macOS can release the last hidden window. Keep its session only for the
      // same server, regardless of whether the page or window disappears first.
      if (!selected || selected.origin !== URL.parse(url)?.origin) return;
      const page = selected.page;
      if (!page || (page.isDestroyed() && (!window || page === window.webContents)))
        return selected;
      return;
    }
    const page = window.webContents;
    if (window.url !== url || !fromAppFrame(window, { sender: page, senderFrame: page.mainFrame }))
      return;
    return pages.get(page) ?? undefined;
  }

  function previewSource(): "page" | "background" | undefined {
    if (!preferences?.previews || !connection || connection.target !== current()) return;
    return connection.target.page ? "page" : "background";
  }

  function updateHandoff() {
    const page = connection?.target.page;
    if (page && !page.isDestroyed())
      page.send(
        "desktop.miniChat.ready",
        !!connection?.client?.ready && previewSource() === "page",
      );
  }

  function stopClient() {
    if (!connection) return;
    connection.removeHeaders?.();
    connection.removeHeaders = undefined;
    connection.client?.dispose();
    connection.client = undefined;
    updateHandoff();
  }

  function disconnect() {
    stopClient();
    connection?.detach();
    connection = undefined;
  }

  function connect(target: Target) {
    const { origin, session, spaceId } = target;
    const window = target.page && serverWindowTarget(target.page);
    const setup = window ? (window.setup ?? null) : desktop.currentSetup;
    const headers = serverHeadersFor(origin, setup);
    const hostname = new URL(origin).hostname;
    const cookies = session.cookies;
    // A new login can have the same user ID. Retire drafts before reconnecting.
    const login = (_event: Electron.Event, cookie: Electron.Cookie) => {
      if (!/^(?:__Secure-)?better-auth\.session_token$/.test(cookie.name)) return;
      const domain = cookie.domain?.replace(/^\./, "");
      if (domain && domain !== hostname && !hostname.endsWith(`.${domain}`)) return;
      disconnect();
      queueMicrotask(tray.refreshMenu);
    };
    cookies.on("changed", login);
    const owner: Connection = {
      target,
      detach: () => cookies.removeListener("changed", login),
    };
    connection = owner;
    const ownsTarget = () => connection === owner && current() === target;
    const failed = () => {
      if (connection !== owner) return;
      // Keep the cookie listener so a new login can recover the feature.
      stopClient();
      tray.refreshMenu();
    };

    void bestEffort("load menu bar chat", import("./controller.js")).then((module) => {
      if (!module || !ownsTarget()) return;
      // The session outlives the hidden window and its header registration.
      if (Object.keys(headers).length)
        owner.removeHeaders = installServerHeaders(session, setup, Symbol("mini-chat"));
      owner.client = module.createMiniChat({
        origin,
        spaceId,
        async fetch(address, init) {
          if (!ownsTarget() || !owner.client || new URL(address).origin !== origin)
            throw new Error("Inactive menu bar chat");
          const response = await session.fetch(address, {
            ...init,
            bypassCustomProtocolHandlers: true,
            headers: { ...headers, ...init.headers },
          });
          if (response.status === 401 || response.status === 426) failed();
          return response;
        },
        anchor: () => (ownsTarget() ? tray.anchor() : undefined),
        reveal: (botId) => {
          if (ownsTarget()) tray.openBot(botId, origin);
        },
        previewSource,
        coverTray: tray.coverTray,
        changed() {
          if (connection !== owner) return;
          updateHandoff();
          tray.refreshMenu();
        },
        failed,
        start,
      });
    });
  }

  handleIpc("desktop.miniChat.space", ({ sender: page }, spaceId) => {
    if (
      spaceId !== null &&
      (typeof spaceId !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(spaceId))
    )
      return;
    if (pages.get(page)?.spaceId === spaceId) return;
    if (!pages.has(page)) {
      const clear = () => {
        // A later document in the same WebContents will report its own Space.
        pages.set(page, null);
        tray.refreshMenu();
      };
      page.on("did-navigate", clear);
      page.on("render-process-gone", clear);
      page.once("destroyed", clear);
      page.on("focus", () => {
        if (current()?.page === page && connection?.target.page === page)
          connection.client?.refresh();
      });
    }
    pages.set(page, {
      page,
      session: page.session,
      spaceId,
      origin: new URL(page.mainFrame.url).origin,
    });
    tray.refreshMenu();
  });

  handleIpc("desktop.miniChat.alert", ({ sender }, tag, body, title) => {
    if (
      connection?.target.page !== sender ||
      typeof tag !== "string" ||
      tag.length > 267 ||
      typeof body !== "string" ||
      body.length > 1024 ||
      typeof title !== "string" ||
      title.length > 512
    )
      return false;
    return connection.client?.alert(tag, body, title) ?? false;
  });

  const offLocale = onDesktopLocaleChange(() => connection?.client?.showRoster());
  let saving = readMiniChatPreferences(directory).then((initial) => {
    if (desktop.quitting) return;
    preferences = initial;
    tray.refreshMenu();
  });

  return {
    // Server, document and preference changes all come through this menu refresh.
    sync() {
      selected = current();
      if (selected?.page?.isDestroyed()) selected.page = undefined;
      const target = preferences?.enabled ? selected : undefined;
      if (connection?.target !== target) {
        disconnect();
        if (target) connect(target);
      }
      return selected ? preferences : undefined;
    },
    choose(key: keyof MiniChatPreferences, value: boolean) {
      saving = saving.then(async () => {
        if (!preferences || desktop.quitting) return;
        const saved = await bestEffort(
          "save menu bar chat preference",
          writeMiniChatPreference(directory, key, value).then(() => true),
        );
        if (desktop.quitting) return;
        if (saved) preferences = { ...preferences, [key]: value };
        tray.refreshMenu();
        updateHandoff();
      });
    },
    get ready() {
      return !!connection?.client?.ready;
    },
    toggle() {
      return connection?.client?.toggle() ?? false;
    },
    dispose() {
      disconnect();
      offLocale();
      selected = undefined;
    },
  };
}
