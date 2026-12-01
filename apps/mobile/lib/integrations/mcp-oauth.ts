import { t } from "@lingui/core/macro";
import type { RpcOutput } from "@rakazo/contracts";
import {
  MOBILE_MCP_OAUTH_CALLBACK_URL,
  matchesOAuthCallbackIss,
  parseOAuthCallbackParams,
} from "@rakazo/contracts";
import type { SaveSend } from "../query/query";

export type McpSignIn = "connected" | "cancelled" | RpcOutput<"mcp/oauth/begin">["status"];

/** Signs in to an MCP server in the in-app browser, which the web callback hands back to the app. */
export async function signInToMcpServer(send: SaveSend, serverId: string): Promise<McpSignIn> {
  return finishMcpSignIn(
    send,
    await send("mcp/oauth/begin", { serverId, client: "mobile", supportsIssuerCallback: true }),
  );
}

/** Runs a sign-in the server started, such as one from connecting a catalog server. */
export async function finishMcpSignIn(
  send: SaveSend,
  started: RpcOutput<"mcp/oauth/begin">,
): Promise<McpSignIn> {
  if (started.status !== "authorization_required") return started.status;
  // Deferred, as sign-in does, so an older binary without the module fails with a message.
  const { openAuthSessionAsync } = await import("expo-web-browser").catch(() => {
    throw new Error(t`Could not continue`);
  });
  const result = await openAuthSessionAsync(
    started.authorizationUrl,
    MOBILE_MCP_OAUTH_CALLBACK_URL,
  );
  if (result.type !== "success") return "cancelled";
  const parsed = parseOAuthCallbackParams(new URL(result.url).searchParams);
  const hasIssuerExpectation =
    typeof started.expectedIssuer === "string" &&
    started.expectedIssuer.length > 0 &&
    typeof started.issRequired === "boolean";
  const issValid =
    parsed !== undefined &&
    (hasIssuerExpectation
      ? matchesOAuthCallbackIss(parsed.iss, started)
      : started.issRequired !== true);
  // Validate `state`, single-valued OAuth params, and RFC 9207 `iss` before trusting
  // `error_description`, treating a refusal as cancelled, or completing the authorization code.
  if (!parsed || parsed.state !== started.sessionId || !issValid) {
    throw new Error(t`Could not sign in`);
  }
  if (parsed.kind !== "code") {
    if (parsed.kind === "empty" || parsed.error === "access_denied") return "cancelled";
    throw new Error(parsed.errorDescription ?? t`Could not sign in`);
  }
  await send("mcp/oauth/complete", {
    sessionId: started.sessionId,
    code: parsed.code,
    state: parsed.state,
    ...(parsed.iss !== undefined ? { iss: parsed.iss } : {}),
  });
  return "connected";
}
