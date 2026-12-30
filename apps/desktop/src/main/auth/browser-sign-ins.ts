import type { App, WebContents } from "electron";
import { net } from "electron";
import { desktop, serverUrlsForSender } from "../desktop-state.js";
import { handleIpc } from "../ipc/ipc.js";
import { serverHeadersFor } from "../setup/setup-config.js";
import { serverWindowTarget } from "../windows/server-windows.js";
import { createBrowserAuthHandlers } from "./browser-auth.js";
import { createMcpBrowserAuthHandlers } from "./mcp-browser-auth.js";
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
  reveal: (sender: WebContents) => void,
  serverOrigins: (sender: WebContents) => Iterable<string> = serverUrlsForSender,
): {
  onSsoReturn: ReturnType<typeof createSsoHandlers>["complete"];
  onMcpOAuthReturn: ReturnType<typeof createMcpBrowserAuthHandlers>["complete"];
} {
  const browserAuth = createBrowserAuthHandlers(openExternal, reveal);
  handleIpc("desktop.oauth.open", browserAuth.open);
  handleIpc("desktop.oauth.cancel", browserAuth.cancel);
  app.on("before-quit", browserAuth.cancelAll);
  const mcpBrowserAuth = createMcpBrowserAuthHandlers(openExternal, reveal, serverOrigins);
  handleIpc("desktop.mcpBrowser.open", mcpBrowserAuth.open);
  handleIpc("desktop.mcpBrowser.cancel", mcpBrowserAuth.cancel);
  app.on("before-quit", mcpBrowserAuth.cancelAll);
  const sso = createSsoHandlers(
    openExternal,
    sessionExchange(
      (input, init) => net.fetch(input, init),
      (url, sender) =>
        serverHeadersFor(
          url,
          (sender ? serverWindowTarget(sender)?.setup : undefined) ?? desktop.currentSetup,
        ),
    ),
    reveal,
  );
  handleIpc("desktop.sso.prepare", sso.prepare);
  handleIpc("desktop.sso.open", sso.open);
  handleIpc("desktop.sso.cancel", sso.cancel);
  app.on("before-quit", sso.cancelAll);
  return { onSsoReturn: sso.complete, onMcpOAuthReturn: mcpBrowserAuth.complete };
}
