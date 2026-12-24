import type { RpcInput, RpcOutput } from "@rakazo/contracts";
import { MCP_SIGNIN_WINDOW_PREFIX } from "@rakazo/contracts";
import { MCP_OAUTH_CALLBACK_PATH } from "../auth/sign-in-next";
import { desktopBridge } from "../platform/desktop";
import type { RpcClient } from "../query/rpc";
import { createSpaceRpc, selectedSpaceId } from "../query/rpc";
import { MCP_OAUTH_CHANNEL } from "./mcp-oauth-channel";

export { MCP_OAUTH_CHANNEL } from "./mcp-oauth-channel";

const MCP_OAUTH_TIMEOUT_MS = 2 * 60 * 1000;
/** Re-enable retry in the UI if a system-browser sign-in has not returned quickly. */
const SYSTEM_BROWSER_SLOW_MS = 5_000;
/** The main process closes a captured popup just before its message reaches us. */
const CAPTURE_GRACE_MS = 500;

export type McpOauthResult =
  | "connected"
  | "cancelled"
  | "already_connected"
  | "authorization_not_requested";

/** Where providers send the user back; a pre-registered client must allow it. */
export function mcpOAuthRedirectUri(): string {
  return `${window.location.origin}${MCP_OAUTH_CALLBACK_PATH}`;
}

/**
 * The desktop shell's sign-in window reads the code from a loopback redirect itself, so the
 * server may fall back to one for a provider that refuses the web callback. A browser popup
 * would only land on an address nothing answers.
 */
function capturesLoopback(): true | undefined {
  const desktop = desktopBridge();
  // An older desktop app has no loopback capture to report the code with.
  return desktop?.mcpBrowser && desktop.oauth ? true : undefined;
}

/** Desktop apps whose OS delivers `rakazo://` links sign in through the user's regular browser. */
function desktopBrowserClient(): "desktop" | undefined {
  return desktopBridge()?.mcpBrowser?.open ? "desktop" : undefined;
}

/** Run the browser OAuth flow for an MCP server: request an authorization URL,
 * open the user's regular browser (on desktop when supported) or a popup, and
 * wait until completion arrives or the sign-in is cancelled.
 *
 * The BroadcastChannel (not window.opener) is the completion signal in web
 * popups because provider login pages with COOP sever the opener link. */
export async function connectMcpOauth(
  serverId: string,
  /** The Space the sign-in is for; unset follows the selected one. */
  spaceId: string | null = selectedSpaceId(),
  card?: RpcInput<"mcp/oauth/begin">["card"],
  options?: {
    botId?: string;
    expectedEndpoint?: string;
    manageOnReturn?: boolean;
    signal?: AbortSignal;
    onSlow?: () => void;
  },
): Promise<McpOauthResult> {
  const client = createSpaceRpc(spaceId);
  const started = await client.mcp.oauth.begin({
    serverId,
    expectedEndpoint: options?.expectedEndpoint,
    botId: options?.botId,
    card,
    client: desktopBrowserClient(),
    redirectUri: mcpOAuthRedirectUri(),
    capturesLoopback: capturesLoopback(),
  });
  if (started.status !== "authorization_required") return started.status;
  return await signIn(serverId, started, client, spaceId, options);
}

/** Adds a remote MCP server by URL, or reuses the one already added, and signs in to it. The
 * bot gets the server once the sign-in finishes, even when it finishes in this tab instead. */
export async function connectMcpEndpoint(input: {
  name: string;
  card?: RpcInput<"mcp/servers/connect">["card"];
  account?: RpcInput<"mcp/servers/connect">["account"];
  offerSetup?: boolean;
  /** Show bot access after OAuth even if a blocked popup sends this tab away. */
  manageOnReturn?: boolean;
  onServer?: (result: RpcOutput<"mcp/servers/connect">) => void;
  endpoint: string;
  botId?: string;
  spaceId?: string | null;
  signal?: AbortSignal;
  onSlow?: () => void;
}): Promise<McpOauthResult> {
  const { spaceId = selectedSpaceId(), signal, onSlow, onServer, manageOnReturn, ...rest } = input;
  const client = createSpaceRpc(spaceId);
  const result = await client.mcp.servers.connect({
    ...rest,
    client: desktopBrowserClient(),
    redirectUri: mcpOAuthRedirectUri(),
    capturesLoopback: capturesLoopback(),
  });
  onServer?.(result);
  if (result.setupRequired) return "cancelled";
  const { server, signIn: started } = result;
  if (started.status !== "authorization_required") return started.status;
  return await signIn(server.id, started, client, spaceId, { signal, onSlow, manageOnReturn });
}

async function signIn(
  serverId: string,
  started: { sessionId: string; authorizationUrl: string },
  client: RpcClient,
  spaceId: string | null,
  options?: { signal?: AbortSignal; onSlow?: () => void; manageOnReturn?: boolean },
): Promise<McpOauthResult> {
  const browser = desktopBridge()?.mcpBrowser;
  if (browser?.open) {
    return await signInInSystemBrowser(
      { open: browser.open, cancel: browser.cancel, onOAuthCallback: browser.onOAuthCallback },
      serverId,
      started,
      client,
      options,
    );
  }
  return await signInInPopup(serverId, started, client, spaceId, options);
}

type DesktopMcpBrowser = NonNullable<NonNullable<ReturnType<typeof desktopBridge>>["mcpBrowser"]>;

async function signInInSystemBrowser(
  browser: {
    open: NonNullable<DesktopMcpBrowser["open"]>;
    cancel: DesktopMcpBrowser["cancel"];
    onOAuthCallback: DesktopMcpBrowser["onOAuthCallback"];
  },
  serverId: string,
  started: { sessionId: string; authorizationUrl: string },
  client: RpcClient,
  options?: { signal?: AbortSignal; onSlow?: () => void },
): Promise<McpOauthResult> {
  if (options?.signal?.aborted) return "cancelled";
  return await new Promise<McpOauthResult>((resolve, reject) => {
    const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
    let settled = false;
    let captured = false;
    const onAbort = () => finish("cancelled");
    const finish = (result: McpOauthResult | Error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutTimer);
      window.clearTimeout(slowTimer);
      options?.signal?.removeEventListener("abort", onAbort);
      channel.close();
      releaseCallback();
      if (!captured) void browser.cancel?.(started.sessionId);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    const slowTimer = options?.onSlow
      ? window.setTimeout(() => {
          if (!settled && !captured) options.onSlow?.();
        }, SYSTEM_BROWSER_SLOW_MS)
      : 0;
    const timeoutTimer = window.setTimeout(() => {
      finish("cancelled");
    }, MCP_OAUTH_TIMEOUT_MS);
    const releaseCallback = browser.onOAuthCallback((callback) => {
      if (callback.serverId !== serverId || callback.state !== started.sessionId) return;
      if (captured || settled) return;
      captured = true;
      window.clearTimeout(timeoutTimer);
      window.clearTimeout(slowTimer);
      if (callback.code === null) return finish("cancelled");
      void client.mcp.oauth
        .complete({ sessionId: started.sessionId, code: callback.code, state: started.sessionId })
        .then(
          (result) => {
            if (settled) return;
            if (result.cardError) return finish(new Error(result.cardError));
            channel.postMessage({ type: "mcp-oauth-complete", sessionId: started.sessionId });
            finish("connected");
          },
          (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
        );
    });
    void browser
      .open(serverId, started.authorizationUrl, started.sessionId)
      .catch((error: unknown) => {
        finish(error instanceof Error ? error : new Error(String(error)));
      });
  });
}

async function signInInPopup(
  serverId: string,
  started: { sessionId: string; authorizationUrl: string },
  client: RpcClient,
  spaceId: string | null,
  { signal, manageOnReturn }: { signal?: AbortSignal; manageOnReturn?: boolean } = {},
): Promise<McpOauthResult> {
  if (signal?.aborted) return "cancelled";
  // The callback page finishes the sign-in in this Space, in a popup or after this tab leaves.
  const spaceKey = `${MCP_OAUTH_CHANNEL}:${started.sessionId}`;
  try {
    localStorage.setItem(spaceKey, spaceId ?? "");
  } catch {
    // Without storage the callback page finishes in the selected Space, as before.
  }
  const browser = desktopBridge()?.mcpBrowser;
  const popup = window.open(
    started.authorizationUrl,
    // The desktop shell gives a per-server window its own browser session.
    browser
      ? `${MCP_SIGNIN_WINDOW_PREFIX}${serverId}`
      : `${MCP_OAUTH_CHANNEL}:${started.sessionId}`,
    "popup,width=560,height=720",
  );
  if (!popup) {
    // Popup blocked: navigate this tab instead; the callback page returns to /app.
    if (manageOnReturn) {
      try {
        sessionStorage.setItem(`${spaceKey}:access`, serverId);
      } catch {
        // Without storage the user can open the saved connection from Integrations.
      }
    }
    window.location.assign(started.authorizationUrl);
    return "cancelled";
  }
  return await new Promise<McpOauthResult>((resolve, reject) => {
    const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
    let settled = false;
    const onAbort = () => {
      popup.close();
      finish("cancelled");
    };
    let captured = false;
    let pollTimer = 0;
    let timeoutTimer = 0;
    let unsubscribe: (() => void) | undefined;
    const finish = (result: McpOauthResult | Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      // An abandoned catalog popup has no callback page to clear its Space.
      if (browser || manageOnReturn) {
        try {
          localStorage.removeItem(spaceKey);
        } catch {
          // A key left behind only names a finished sign-in's Space.
        }
      }
      window.clearInterval(pollTimer);
      window.clearTimeout(timeoutTimer);
      channel.close();
      unsubscribe?.();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    // COOP makes an open popup read as closed, but it keeps focus until the
    // user really closes it.
    pollTimer = window.setInterval(() => {
      if (!popup.closed || !document.hasFocus()) return;
      if (!browser) return finish("cancelled");
      // A captured sign-in closes the popup as it hands over the code; give
      // that message its turn before counting the closed window as a cancel.
      window.clearInterval(pollTimer);
      window.setTimeout(() => {
        if (captured || settled) return;
        // COOP can misreport an open popup as closed; close it so a sign-in
        // nobody is waiting for cannot be finished there.
        popup.close();
        finish("cancelled");
      }, CAPTURE_GRACE_MS);
    }, 500);
    timeoutTimer = window.setTimeout(() => {
      popup.close();
      finish("cancelled");
    }, MCP_OAUTH_TIMEOUT_MS);
    channel.onmessage = (event: MessageEvent) => {
      const message = event.data as { type?: string; sessionId?: string; message?: string } | null;
      if (message?.sessionId !== started.sessionId) return;
      const type = message?.type;
      if (type === "mcp-oauth-failed") {
        finish(new Error(message?.message));
        return;
      }
      if (type !== "mcp-oauth-complete") return;
      finish("connected");
    };
    const complete = (code: string | null) => {
      // A sign-in session completes only once; ignore a repeated report.
      if (captured || settled) return;
      captured = true;
      window.clearTimeout(timeoutTimer);
      if (code === null) return finish("cancelled");
      void client.mcp.oauth
        .complete({ sessionId: started.sessionId, code, state: started.sessionId })
        .then(
          (result) => {
            if (settled) return;
            if (result.cardError) return finish(new Error(result.cardError));
            // Other open views refresh on the same signal the callback page sends.
            channel.postMessage({ type: "mcp-oauth-complete", sessionId: started.sessionId });
            finish("connected");
          },
          (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
        );
    };
    const releaseCallback = browser?.onOAuthCallback((callback) => {
      if (callback.serverId !== serverId || callback.state !== started.sessionId) return;
      complete(callback.code);
    });
    // A provider sent back to a loopback address is captured as any loopback sign-in is; the
    // state says it is this one.
    const releaseLoopback = browser
      ? desktopBridge()?.oauth?.onCallback((callback) => {
          if (callback.state === started.sessionId) complete(callback.code);
        })
      : undefined;
    unsubscribe = () => {
      releaseCallback?.();
      releaseLoopback?.();
    };
  });
}
