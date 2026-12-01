import { MCP_SIGNIN_WINDOW_PREFIX, matchesOAuthCallbackIss } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { MCP_OAUTH_CALLBACK_PATH } from "../auth/sign-in-next";
import { desktopBridge } from "../platform/desktop";
import type { RpcClient } from "../query/rpc";
import { createSpaceRpc, rpc, selectedSpaceId } from "../query/rpc";
import {
  MCP_OAUTH_CHANNEL,
  removeStoredMcpOAuthSession,
  writeLegacyMcpOAuthSession,
  writeStoredMcpOAuthSession,
} from "./mcp-oauth-channel";

export { MCP_OAUTH_CHANNEL } from "./mcp-oauth-channel";

const MCP_OAUTH_TIMEOUT_MS = 2 * 60 * 1000;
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

/**
 * Web popups read RFC 9207 `iss` directly on `/mcp/oauth/callback`, while desktop shells
 * forward `iss` once `mcpBrowser.expectOAuth` is available. Older desktop shells keep their
 * per-server cookie jar and loopback capture while signaling `false` here.
 */
function supportsIssuerCallback(): boolean {
  const browser = desktopBridge()?.mcpBrowser;
  return !browser || typeof browser.expectOAuth === "function";
}

/** Run the browser OAuth popup flow for an MCP server: request an
 * authorization URL, open the popup, and wait until the callback page
 * broadcasts completion or the popup is closed without finishing.
 *
 * The BroadcastChannel (not window.opener) is the completion signal because
 * provider login pages with COOP sever the opener link. The desktop shell
 * gives each server its own browser session, so its popup never reaches the
 * callback page; the main process captures the code and reports it instead. */
export async function connectMcpOauth(
  serverId: string,
  /** The Space the sign-in is for; unset follows the selected one. */
  spaceId?: string | null,
  card?: { botId: string; threadId: string; messageId: string },
): Promise<McpOauthResult> {
  const client = spaceId === undefined ? rpc : createSpaceRpc(spaceId);
  const started = await client.mcp.oauth.begin({
    serverId,
    card,
    redirectUri: mcpOAuthRedirectUri(),
    capturesLoopback: capturesLoopback(),
    supportsIssuerCallback: supportsIssuerCallback(),
  });
  if (started.status !== "authorization_required") return started.status;
  return await signInInPopup(serverId, started, client, spaceId);
}

/** Adds a remote MCP server by URL, or reuses the one already added, and signs in to it. The
 * bot gets the server once the sign-in finishes, even when it finishes in this tab instead. */
export async function connectMcpEndpoint(input: {
  name: string;
  endpoint: string;
  botId?: string;
}): Promise<McpOauthResult> {
  const { server, signIn } = await rpc.mcp.servers.connect({
    ...input,
    redirectUri: mcpOAuthRedirectUri(),
    capturesLoopback: capturesLoopback(),
    supportsIssuerCallback: supportsIssuerCallback(),
  });
  if (signIn.status !== "authorization_required") return signIn.status;
  // The popup opens only now: on desktop its name carries the server id.
  return await signInInPopup(server.id, signIn);
}

async function signInInPopup(
  serverId: string,
  started: {
    sessionId: string;
    authorizationUrl: string;
    expectedIssuer?: string;
    issRequired?: boolean;
  },
  client: RpcClient = rpc,
  spaceId: string | null = selectedSpaceId(),
): Promise<McpOauthResult> {
  const browser = desktopBridge()?.mcpBrowser;
  const expectOAuth = browser?.expectOAuth;
  const expectedIssuer =
    typeof started.expectedIssuer === "string" && started.expectedIssuer.length > 0
      ? started.expectedIssuer
      : undefined;
  const issRequired = started.issRequired === true;
  const hasIssuerExpectation =
    expectedIssuer !== undefined && typeof started.issRequired === "boolean";
  const writeLocalExpectation = () => {
    if (hasIssuerExpectation) {
      writeStoredMcpOAuthSession(MCP_OAUTH_CHANNEL, started.sessionId, {
        spaceId,
        serverId,
        expectedIssuer,
        issRequired,
      });
    } else {
      // Earlier API releases omit issuer fields; keep the plain Space ID format so
      // `/mcp/oauth/callback` completes cleanly during rolling deploys and rollbacks.
      writeLegacyMcpOAuthSession(MCP_OAUTH_CHANNEL, started.sessionId, spaceId);
    }
  };
  if (expectOAuth) {
    await expectOAuth(
      hasIssuerExpectation
        ? {
            serverId,
            state: started.sessionId,
            expectedIssuer,
            issRequired,
          }
        : {
            serverId,
            state: started.sessionId,
            issRequired: false,
          },
    );
  } else if (!browser) {
    // The callback page finishes the sign-in in this Space and verifies `state` + `iss`
    // before completing or showing any provider error, in a popup or after this tab leaves.
    writeLocalExpectation();
  }
  let popup: Window | null;
  try {
    popup = window.open(
      started.authorizationUrl,
      // The desktop shell gives a per-server window its own browser session.
      browser
        ? `${MCP_SIGNIN_WINDOW_PREFIX}${serverId}`
        : `${MCP_OAUTH_CHANNEL}:${started.sessionId}`,
      "popup,width=560,height=720",
    );
  } catch (error) {
    if (browser?.cancelOAuth) {
      void bestEffort(
        "clear MCP OAuth expectation",
        browser.cancelOAuth(serverId, started.sessionId),
      );
    } else {
      removeStoredMcpOAuthSession(MCP_OAUTH_CHANNEL, started.sessionId);
    }
    throw error;
  }
  if (!popup) {
    if (browser?.cancelOAuth) {
      void bestEffort(
        "clear MCP OAuth expectation",
        browser.cancelOAuth(serverId, started.sessionId),
      );
    }
    if (browser) writeLocalExpectation();
    // Popup blocked: navigate this tab instead; the callback page returns to /app.
    window.location.assign(started.authorizationUrl);
    return "cancelled";
  }
  return await new Promise<McpOauthResult>((resolve, reject) => {
    const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
    let settled = false;
    let captured = false;
    let pollTimer = 0;
    let graceTimer = 0;
    let timeoutTimer = 0;
    let unsubscribe: (() => void) | undefined;
    const finish = (result: McpOauthResult | Error) => {
      if (settled) return;
      settled = true;
      // Keep the browser expectation on cancel/refocus: COOP providers make Chromium report
      // `popup.closed === true` while the popup is still live, so deleting it here would reject
      // a valid callback when that popup returns. On desktop, Electron main clears its
      // expectation on the real BrowserWindow `closed` event (not fooled by COOP).
      if (result !== "cancelled") {
        removeStoredMcpOAuthSession(MCP_OAUTH_CHANNEL, started.sessionId);
      }
      window.clearInterval(pollTimer);
      window.clearTimeout(graceTimer);
      window.clearTimeout(timeoutTimer);
      channel.close();
      unsubscribe?.();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    // COOP makes an open popup read as closed, but it keeps focus until the
    // user really closes it.
    pollTimer = window.setInterval(() => {
      if (!popup.closed || !document.hasFocus()) return;
      if (!browser) return finish("cancelled");
      // A captured sign-in closes the popup as it hands over the code; give
      // that message its turn before counting the closed window as a cancel.
      window.clearInterval(pollTimer);
      graceTimer = window.setTimeout(() => {
        if (captured) return;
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
    const expected = hasIssuerExpectation ? { expectedIssuer, issRequired } : undefined;
    const complete = (code: string | null, iss?: string) => {
      // Validate RFC 9207 `iss` before consuming the attempt or treating a refusal as cancel.
      if (expected && !matchesOAuthCallbackIss(iss, expected)) return;
      // A sign-in session completes only once; ignore a repeated report.
      if (captured) return;
      captured = true;
      window.clearTimeout(timeoutTimer);
      if (code === null) return finish("cancelled");
      void client.mcp.oauth
        .complete({
          sessionId: started.sessionId,
          code,
          state: started.sessionId,
          ...(iss !== undefined ? { iss } : {}),
        })
        .then(
          () => {
            // Other open views refresh on the same signal the callback page sends.
            channel.postMessage({ type: "mcp-oauth-complete", sessionId: started.sessionId });
            finish("connected");
          },
          (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
        );
    };
    const releaseCallback = browser?.onOAuthCallback((callback) => {
      if (callback.serverId !== serverId || callback.state !== started.sessionId) return;
      complete(callback.code, callback.iss);
    });
    // A provider sent back to a loopback address is captured as any loopback sign-in is; the
    // state says it is this one.
    const releaseLoopback = browser
      ? desktopBridge()?.oauth?.onCallback((callback) => {
          if (callback.state === started.sessionId) complete(callback.code, callback.iss);
        })
      : undefined;
    unsubscribe = () => {
      releaseCallback?.();
      releaseLoopback?.();
    };
  });
}
