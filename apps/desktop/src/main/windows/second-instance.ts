import type { App, BrowserWindow } from "electron";
import { desktop, POINT_ASK_ARGUMENT, SIGN_IN_ARGUMENT } from "../desktop-state.js";
import { sessionPartitionForServerUrl } from "../setup/setup-config.js";
import type { ParsedDeepLink, ParsedMcpOAuthLink, ParsedSsoLink } from "./deep-link.js";
import {
  DEEP_LINK_SCHEME,
  extractDeepLinkFromArgv,
  extractMcpOAuthLinkFromArgv,
  extractSsoLinkFromArgv,
  navigateWindowToDeepLink,
  parseDeepLink,
  parseMcpOAuthLink,
  parseSsoLink,
} from "./deep-link.js";
import { openServerUrls, trayWindows, windowForServer } from "./server-windows.js";

/** The window a duplicate launch raises: setup while onboarding, main after. */
export function secondInstanceWindow(
  setupWindow: BrowserWindow | null,
  mainWindow: BrowserWindow | null,
): BrowserWindow | null {
  const win = setupWindow !== null && !setupWindow.isDestroyed() ? setupWindow : mainWindow;
  return win !== null && !win.isDestroyed() ? win : null;
}

export function revealSecondInstanceWindow(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/** Opening the app brings back every window in the tray, with `win` in front. */
export function revealApp(win: BrowserWindow): void {
  if (win === desktop.mainWindow) {
    clearTimeout(desktop.warmWindowTimer);
    for (const hidden of [...trayWindows]) if (hidden !== win) revealSecondInstanceWindow(hidden);
  }
  revealSecondInstanceWindow(win);
}

/** Listen before Electron is ready so macOS can deliver cold-start links. */
export function registerDeepLinkHandlers(
  app: Pick<App, "on"> & Partial<Pick<App, "relaunch">>,
  {
    initialArgv,
    isOpening,
    reopen,
    onSsoLink,
    onClosedPageServer,
    onMcpOAuthLink,
  }: {
    initialArgv: readonly string[];
    isOpening: () => boolean;
    reopen: () => void;
    onClosedPageServer: (link: ParsedDeepLink) => void;
    /** A sign-in the browser finished. Only an attempt already waiting for it takes it. */
    onSsoLink: (link: ParsedSsoLink) => void;
    /** An MCP OAuth sign-in the browser finished. Only an attempt already waiting for it takes it. */
    onMcpOAuthLink?: (link: ParsedMcpOAuthLink) => void;
  },
) {
  let pending = extractDeepLinkFromArgv(initialArgv);
  let startupReady = false;
  let relaunchScheduled = false;
  let ask = initialArgv.includes(POINT_ASK_ARGUMENT);
  let pointAsk: (() => void) | undefined;

  // The browser was in front; nothing of the link waits for a window, so the handover is immediate.
  function returnSso(link: ParsedSsoLink) {
    if (desktop.quitting) return;
    onSsoLink(link);
  }

  function returnMcpOAuth(link: ParsedMcpOAuthLink) {
    if (desktop.quitting) return;
    onMcpOAuthLink?.(link);
  }

  function applyPending() {
    if (pending === null || !startupReady || desktop.quitting || isOpening()) return;
    if (pending.pageServer) {
      // A page can select an already-open server, never supply a navigation origin.
      const key = pending.pageServer;
      const url = openServerUrls().find((origin) => sessionPartitionForServerUrl(origin) === key);
      const owner = url && windowForServer(url);
      const page = pending;
      pending = null;
      if (!owner) return onClosedPageServer(page);
      if (!navigateWindowToDeepLink(owner, page, url)) return;
      if (owner === desktop.mainWindow) clearTimeout(desktop.warmWindowTimer);
      revealSecondInstanceWindow(owner);
      return;
    }
    const win = secondInstanceWindow(desktop.setupWindow, desktop.mainWindow);
    if (win === null || win === desktop.setupWindow) return;
    if (navigateWindowToDeepLink(win, pending, desktop.currentTargetUrl)) pending = null;
  }

  function revealWindow() {
    const win = secondInstanceWindow(desktop.setupWindow, desktop.mainWindow);
    if (win === null) return false;
    revealApp(win);
    return true;
  }

  function relaunchWhileQuitting(incomingArg?: string) {
    if (relaunchScheduled || desktop.installingUpdate || desktop.desktopUpdater?.isInstalling())
      return;
    relaunchScheduled = true;
    const args = initialArgv
      .slice(1)
      .filter(
        (arg) =>
          arg !== POINT_ASK_ARGUMENT &&
          arg !== SIGN_IN_ARGUMENT &&
          !arg.toLowerCase().startsWith(`${DEEP_LINK_SCHEME}:`),
      );
    if (incomingArg) args.push(incomingArg);
    app.relaunch?.({ args });
  }

  function receive(link: ParsedDeepLink | null, rawLink?: string) {
    if (desktop.quitting) {
      relaunchWhileQuitting(rawLink);
      return;
    }
    desktop.launchHidden = false;
    if (link?.pageServer) {
      pending = link;
      applyPending();
      return;
    }
    if (link !== null) pending = link;
    if (!revealWindow() && startupReady && !isOpening()) reopen();
    if (link !== null) applyPending();
  }

  function activatePointAsk() {
    if (pointAsk) pointAsk();
    else ask = true;
  }

  app.on("second-instance", (_event, argv) => {
    if (argv.includes(SIGN_IN_ARGUMENT)) return;
    if (argv.includes(POINT_ASK_ARGUMENT)) {
      if (desktop.quitting) relaunchWhileQuitting(POINT_ASK_ARGUMENT);
      else activatePointAsk();
      return;
    }
    const sso = extractSsoLinkFromArgv(argv);
    if (sso !== null) returnSso(sso);
    else {
      const mcpOAuth = extractMcpOAuthLinkFromArgv(argv);
      if (mcpOAuth !== null) returnMcpOAuth(mcpOAuth);
      else {
        const rawLink = argv.findLast((arg) => parseDeepLink(arg) !== null);
        receive(rawLink ? parseDeepLink(rawLink) : null, rawLink);
      }
    }
  });
  app.on("open-url", (event, url) => {
    if (url === "rakazo://billing" || url === "rakazo://billing/") {
      event.preventDefault();
      receive(null);
      return;
    }
    const sso = parseSsoLink(url);
    if (sso !== null) {
      event.preventDefault();
      returnSso(sso);
      return;
    }
    const mcpOAuth = parseMcpOAuthLink(url);
    if (mcpOAuth !== null) {
      event.preventDefault();
      returnMcpOAuth(mcpOAuth);
      return;
    }
    const link = parseDeepLink(url);
    if (link === null) return;
    event.preventDefault();
    receive(link, url);
  });
  return {
    activatePointAsk,
    applyPending,
    registerActivate() {
      app.on("activate", () => {
        if (!desktop.quitting && !revealWindow() && !isOpening()) reopen();
      });
    },
    finishStartup(activate?: () => void) {
      startupReady = true;
      pointAsk = activate;
      applyPending();
      if (ask) pointAsk?.();
      ask = false;
    },
  };
}
