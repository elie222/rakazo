import { t } from "@lingui/core/macro";
import type { RpcOutput } from "@rakazo/contracts";
import {
  MOBILE_MCP_OAUTH_CALLBACK_URL,
  matchesOAuthCallbackIss,
  readOAuthCallbackIss,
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
  const params = new URL(result.url).searchParams;
  const states = params.getAll("state");
  const state = states.length === 1 ? states[0] : null;
  const codes = params.getAll("code");
  const errors = params.getAll("error");
  const errorDescriptions = params.getAll("error_description");
  const hasCodeParam = codes.length > 0;
  const hasErrorParam = errors.length > 0;
  const hasErrorDescriptionParam = errorDescriptions.length > 0;
  const code = codes.length === 1 && codes[0]?.trim() ? codes[0] : undefined;
  const error = errors.length === 1 && errors[0]?.trim() ? errors[0] : undefined;
  const issResult = readOAuthCallbackIss(params);
  const hasIssuerExpectation =
    typeof started.expectedIssuer === "string" &&
    started.expectedIssuer.length > 0 &&
    typeof started.issRequired === "boolean";
  const issValid =
    issResult.ok &&
    (hasIssuerExpectation
      ? matchesOAuthCallbackIss(issResult.iss, started)
      : started.issRequired !== true);
  // Validate `state`, single-valued OAuth params, and RFC 9207 `iss` before trusting
  // `error_description`, treating a refusal as cancelled, or completing the authorization code.
  if (
    state !== started.sessionId ||
    !issValid ||
    codes.length > 1 ||
    errors.length > 1 ||
    errorDescriptions.length > 1 ||
    (hasCodeParam && (hasErrorParam || hasErrorDescriptionParam)) ||
    (hasCodeParam && code === undefined) ||
    (hasErrorParam && error === undefined) ||
    (!hasErrorParam && hasErrorDescriptionParam)
  ) {
    throw new Error(t`Could not sign in`);
  }
  if (!code) {
    if (!error || error === "access_denied") return "cancelled";
    throw new Error(errorDescriptions[0] ?? t`Could not sign in`);
  }
  await send("mcp/oauth/complete", {
    sessionId: started.sessionId,
    code,
    state,
    ...(issResult.iss !== undefined ? { iss: issResult.iss } : {}),
  });
  return "connected";
}
