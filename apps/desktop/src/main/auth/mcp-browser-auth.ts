import { DESKTOP_MCP_OAUTH_STATE_PREFIX } from "@rakazo/contracts";
import type { WebContents } from "electron";
import { t } from "../i18n.js";
import type { IpcHandler } from "../ipc/ipc.js";
import type { ParsedMcpOAuthLink } from "../windows/deep-link.js";
import { isMcpOAuthServerId } from "../windows/window-open.js";
import { openBrowserAuth } from "./browser-auth.js";
import { LOOPBACK_HOSTS, MCP_OAUTH_CALLBACK_PATH } from "./oauth-callback.js";

const ATTEMPT_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 8;

type Attempt = {
  serverId: string;
  webContents: WebContents;
  controller: AbortController;
};

function knownServerOrigins(
  sender: WebContents,
  serverOrigins?: (sender: WebContents) => Iterable<string>,
): Set<string> {
  const origins = new Set<string>();
  const add = (candidate: string | undefined) => {
    if (!candidate) return;
    try {
      origins.add(new URL(candidate).origin);
    } catch {
      // Ignore non-URL values such as empty strings.
    }
  };
  if (serverOrigins) {
    for (const candidate of serverOrigins(sender)) add(candidate);
  }
  if (typeof sender.getURL === "function") add(sender.getURL());
  return origins;
}

function needsLoopbackListener(url: URL, appOrigins: ReadonlySet<string>): boolean {
  const redirect = url.searchParams.get("redirect_uri");
  if (!redirect) return false;
  try {
    const parsed = new URL(redirect);
    if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname)) return false;
    // The app's own server already listens on this origin and handles /mcp/oauth/callback.
    if (appOrigins.has(parsed.origin) && parsed.pathname === MCP_OAUTH_CALLBACK_PATH) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * The `desktop.mcpBrowser.open` and `desktop.mcpBrowser.cancel` handlers, plus the return
 * handler for `rakazo://mcp-oauth` deep links. Loopback-only providers reuse `openBrowserAuth`
 * so both callback styles run in the user's regular browser.
 */
export function createMcpBrowserAuthHandlers(
  openExternal: (url: string) => Promise<unknown>,
  reveal?: (sender: WebContents) => void,
  serverOrigins?: (sender: WebContents) => Iterable<string>,
) {
  const attempts = new Map<string, Attempt>();

  const deliver = (attempt: Attempt, state: string, code: string | null) => {
    if (attempts.get(state) !== attempt) return;
    attempt.controller.abort();
    if (!attempt.webContents.isDestroyed()) {
      reveal?.(attempt.webContents);
      attempt.webContents.send("desktop.mcpBrowser.callback", {
        serverId: attempt.serverId,
        code,
        state,
      });
    }
  };

  const open: IpcHandler<"desktop.mcpBrowser.open"> = async (
    event,
    serverId,
    authorizationUrl,
    sessionId,
  ) => {
    if (
      !isMcpOAuthServerId(serverId) ||
      typeof authorizationUrl !== "string" ||
      authorizationUrl.length > 16_384 ||
      typeof sessionId !== "string" ||
      !sessionId.startsWith(DESKTOP_MCP_OAUTH_STATE_PREFIX) ||
      sessionId.length > 128
    ) {
      throw new Error("Invalid sign-in request.");
    }
    let url: URL;
    try {
      url = new URL(authorizationUrl);
    } catch {
      throw new Error("Invalid sign-in request.");
    }
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new Error("Sign-in requires an HTTPS URL.");
    }
    if (attempts.has(sessionId) || attempts.size >= MAX_ATTEMPTS) {
      throw new Error(t("A sign-in attempt is already active. Cancel it and retry."));
    }
    const controller = new AbortController();
    const attempt: Attempt = { serverId, webContents: event.sender, controller };
    attempts.set(sessionId, attempt);
    const stop = () => controller.abort();
    const expiry = setTimeout(stop, ATTEMPT_TTL_MS);
    expiry.unref();
    event.sender.once("destroyed", stop);
    event.sender.once("did-navigate", stop);
    controller.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(expiry);
        event.sender.removeListener("destroyed", stop);
        event.sender.removeListener("did-navigate", stop);
        if (attempts.get(sessionId) === attempt) attempts.delete(sessionId);
      },
      { once: true },
    );
    try {
      const appOrigins = knownServerOrigins(event.sender, serverOrigins);
      if (needsLoopbackListener(url, appOrigins)) {
        await openBrowserAuth(url.href, {
          signal: controller.signal,
          openExternal,
          onCallback: ({ code, state }) => {
            if (state !== sessionId) return;
            deliver(attempt, sessionId, code);
          },
          onRefusal: (state) => {
            if (state !== sessionId) return;
            deliver(attempt, sessionId, null);
          },
        });
      } else {
        await openExternal(url.href);
      }
    } catch (error) {
      controller.abort();
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const message = t("Could not open browser sign-in. Close other sign-in attempts and retry.");
      throw new Error(typeof code === "string" && code ? `${message} (${code})` : message);
    }
  };

  const cancel: IpcHandler<"desktop.mcpBrowser.cancel"> = (_event, sessionId) => {
    if (typeof sessionId === "string") attempts.get(sessionId)?.controller.abort();
  };

  const complete = (link: ParsedMcpOAuthLink) => {
    const attempt = attempts.get(link.state);
    if (!attempt) return;
    deliver(attempt, link.state, link.code);
  };

  const cancelAll = () => {
    for (const attempt of attempts.values()) attempt.controller.abort();
    attempts.clear();
  };

  return { open, cancel, complete, cancelAll };
}
