import path from "node:path";
import { bestEffort } from "@rakazo/logging";
import type { Rectangle, Session, WebContents } from "electron";
import { app } from "electron";
import { desktop, permissionTarget } from "../desktop-state.js";
import { onDesktopLocaleChange } from "../i18n.js";
import { handleIpc } from "../ipc/ipc.js";
import { serverHeadersFor } from "../setup/setup-config.js";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";
import { fromAppFrame } from "../windows/app-frame.js";
import type { createMiniChat } from "./controller.js";
import { miniChatBinary, startMiniChat } from "./helper.js";

type Target = { url: string; session: Session; spaceId: string | null; page?: WebContents };

function bindMiniChat(
  binary: string,
  anchor: () => Rectangle | undefined,
  changed: () => void,
  reveal: (botId: string, url: string) => void,
  coverTray: (covered: boolean) => void,
) {
  const pages = new WeakMap<WebContents, Target>();
  const watched = new WeakSet<WebContents>();
  let background: Target | undefined;
  let active: Target | undefined;
  let client: ReturnType<typeof createMiniChat> | undefined;
  let createChat: typeof createMiniChat | undefined;
  let detach: (() => void) | undefined;

  function current() {
    if (desktop.quitting || desktop.replacedAppWindow || !desktop.currentTargetUrl) return;
    const target = permissionTarget();
    // WebContents can go away before or after its BrowserWindow. In either order
    // keep the same Session when macOS releases the last hidden window.
    if (!target || target.webContents.isDestroyed()) {
      const origin = URL.parse(desktop.currentTargetUrl)?.origin;
      if (
        active?.page?.isDestroyed() &&
        active.url === origin &&
        (!target || target.webContents === active.page)
      ) {
        active.page = undefined;
        background = active;
      }
      return background?.url === origin ? background : undefined;
    }
    if (target.url !== desktop.currentTargetUrl) return;
    const sender = target.webContents;
    if (!fromAppFrame(target, { sender, senderFrame: sender.mainFrame })) return;
    return pages.get(sender);
  }

  function advertise(page: WebContents | undefined, ready: boolean) {
    if (page && !page.isDestroyed()) page.send("desktop.miniChat.ready", ready);
  }
  function disconnect() {
    detach?.();
    detach = undefined;
    advertise(active?.page, false);
    client?.dispose();
    client = undefined;
    active = undefined;
  }
  function reconcile() {
    const target = createChat ? current() : undefined;
    if (active === target) return;
    disconnect();
    if (!target || !createChat) return;
    active = target;
    if (target.page) background = undefined;
    const { session, spaceId, url } = target;
    const origin = new URL(url).origin;
    const setup = desktop.currentSetup;
    const hostname = new URL(origin).hostname;
    const cookies = session.cookies;
    // A new login may have the same user ID. Do not carry drafts between logins.
    const login = (_event: Electron.Event, cookie: Electron.Cookie) => {
      if (!/^(?:__Secure-)?better-auth\.session_token$/.test(cookie.name)) return;
      const domain = cookie.domain?.replace(/^\./, "");
      if (domain && domain !== hostname && !hostname.endsWith(`.${domain}`)) return;
      client?.dispose();
      client = undefined;
      advertise(target.page, false);
      queueMicrotask(() => {
        if (active === target && !client) {
          disconnect();
          reconcile();
          changed();
        }
      });
    };
    cookies.on("changed", login);
    detach = () => cookies.removeListener("changed", login);
    const failed = () => {
      if (active !== target || client !== connection) return;
      connection.dispose();
      client = undefined;
      advertise(target.page, false);
      changed();
    };
    const connection = createChat({
      origin,
      spaceId,
      async fetch(address, init) {
        if (
          active !== target ||
          current() !== target ||
          client !== connection ||
          new URL(address).origin !== origin
        )
          throw new Error("Inactive menu bar chat");
        const response = await session.fetch(address, {
          ...init,
          bypassCustomProtocolHandlers: true,
          headers: { ...serverHeadersFor(address, setup), ...init.headers },
        });
        if (response.status === 401 || response.status === 426) failed();
        return response;
      },
      anchor: () => (active === target && current() === target ? anchor() : undefined),
      reveal: (botId) => {
        if (active === target && current() === target) reveal(botId, url);
      },
      standalone: () => !target.page,
      coverTray,
      changed() {
        if (active === target && client === connection) {
          advertise(target.page, connection.ready);
          changed();
        }
      },
      failed,
      start: (receive, fail) => startMiniChat(binary, receive, fail),
    });
    client = connection;
  }

  function space(page: WebContents, spaceId: unknown) {
    if (
      spaceId !== null &&
      (typeof spaceId !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(spaceId))
    )
      return;
    if (pages.get(page)?.spaceId === spaceId) return;
    if (!watched.has(page)) {
      watched.add(page);
      const clear = () => {
        pages.delete(page);
        reconcile();
        changed();
      };
      page.on("did-navigate", clear);
      page.on("render-process-gone", clear);
      page.on("focus", () => {
        if (active?.page === page && current() === active) client?.refresh();
      });
      page.once("destroyed", clear);
    }
    pages.set(page, {
      page,
      session: page.session,
      spaceId,
      url: new URL(page.mainFrame.url).origin,
    });
    reconcile();
    changed();
  }

  const offLocale = onDesktopLocaleChange(() => client?.showRoster());
  return {
    space,
    reconcile,
    alert(page: WebContents, tag: unknown, body: unknown, title: unknown) {
      if (
        !active ||
        active.page !== page ||
        active !== current() ||
        typeof tag !== "string" ||
        tag.length > 267 ||
        typeof body !== "string" ||
        body.length > 1024 ||
        typeof title !== "string" ||
        title.length > 512
      )
        return false;
      return client?.alert(tag, body, title) ?? false;
    },
    async setEnabled(enabled: boolean) {
      // Load only after opt-in, then bind whichever page and Space are current.
      const controller = enabled
        ? await bestEffort("load menu bar chat", import("./controller.js"))
        : undefined;
      if (desktop.quitting) return;
      createChat = controller?.createMiniChat;
      reconcile();
      changed();
    },
    get enabled() {
      return !!createChat;
    },
    get available() {
      return !!current();
    },
    get ready() {
      return !!client?.ready && active === current();
    },
    toggle() {
      return active === current() && !!client?.toggle();
    },
    dispose() {
      createChat = undefined;
      disconnect();
      offLocale();
      background = undefined;
    },
  };
}

export function installMiniChat(
  anchor: () => Rectangle | undefined,
  changed: () => void,
  reveal: (botId: string, url: string) => void,
  coverTray: (covered: boolean) => void,
) {
  const binary = miniChatBinary();
  const chat = binary ? bindMiniChat(binary, anchor, changed, reveal, coverTray) : undefined;
  handleIpc("desktop.miniChat.space", ({ sender }, spaceId) => chat?.space(sender, spaceId));
  handleIpc(
    "desktop.miniChat.alert",
    ({ sender }, tag, body, title) => chat?.alert(sender, tag, body, title) ?? false,
  );
  if (!chat) return;
  const file = path.join(app.getPath("userData"), "menu-bar-chat.txt");
  let saving = readPrivateFile(file, 8).then((pref) => {
    if (pref === "on" && !desktop.quitting) return chat.setEnabled(true);
  });
  return {
    chat,
    choose(enabled: boolean) {
      saving = saving.then(async () => {
        // Commit the preference before exposing chat contents on the desktop.
        const saved = await bestEffort(
          "save menu bar chat preference",
          writePrivateFile(file, enabled ? "on" : "off").then(() => true),
        );
        if (saved && !desktop.quitting) await chat.setEnabled(enabled);
        else changed();
      });
    },
  };
}
