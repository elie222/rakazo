import type { App } from "electron";
import { net } from "electron";
import { handleIpc } from "../ipc/ipc.js";
import { createBrowserAuthHandlers } from "./browser-auth.js";
import { createSsoHandlers, sessionExchange } from "./sso-browser.js";

/**
 * The sign-ins the app page starts in the user's browser, registered before the app is ready
 * beside the deep-link handlers that hand single sign-in its return. Each ends every attempt
 * in flight as the app quits. The single sign-on return is swapped through Chromium's network
 * stack, so the proxies and certificates the computer is configured with apply to it.
 */
export function registerBrowserSignIns(
  app: Pick<App, "on">,
  openExternal: (url: string) => Promise<unknown>,
): { onSsoReturn: ReturnType<typeof createSsoHandlers>["complete"] } {
  const browserAuth = createBrowserAuthHandlers(openExternal);
  handleIpc("desktop.oauth.open", browserAuth.open);
  handleIpc("desktop.oauth.cancel", browserAuth.cancel);
  app.on("before-quit", browserAuth.cancelAll);
  const sso = createSsoHandlers(
    openExternal,
    sessionExchange((input, init) => net.fetch(input, init)),
  );
  handleIpc("desktop.sso.prepare", sso.prepare);
  handleIpc("desktop.sso.open", sso.open);
  handleIpc("desktop.sso.cancel", sso.cancel);
  app.on("before-quit", sso.cancelAll);
  return { onSsoReturn: sso.complete };
}
