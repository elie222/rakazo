import { t } from "@lingui/core/macro";
import type { RpcInput, RpcOutput } from "@rakazo/contracts";
import { MOBILE_MCP_OAUTH_CALLBACK_URL, mcpOAuthRefusalCode } from "@rakazo/contracts";
import type { SystemAuthBrowser } from "../platform/browser-auth";
import { openSystemAuthSession } from "../platform/browser-auth";
import type { SaveSend } from "../query/query";

type McpSignIn = "connected" | "cancelled" | RpcOutput<"mcp/oauth/begin">["status"];

/** Signs in to an MCP server in the system browser, which the web callback hands back to the app. */
export async function signInToMcpServer(
  send: SaveSend,
  serverId: string,
  expectedEndpoint?: string,
  signal?: AbortSignal,
  botId?: string,
  card?: RpcInput<"mcp/oauth/begin">["card"],
  browser?: SystemAuthBrowser,
): Promise<McpSignIn> {
  return finishMcpSignIn(
    send,
    await send("mcp/oauth/begin", {
      serverId,
      client: "mobile",
      ...(card ? { card } : {}),
      ...(botId ? { botId } : {}),
      ...(expectedEndpoint ? { expectedEndpoint } : {}),
    }),
    signal,
    browser,
  );
}

/** Runs a sign-in the server started, such as one from connecting a catalog server. */
export async function finishMcpSignIn(
  send: SaveSend,
  started: RpcOutput<"mcp/oauth/begin">,
  signal?: AbortSignal,
  browser?: SystemAuthBrowser,
): Promise<McpSignIn> {
  if (signal?.aborted) return "cancelled";
  if (started.status !== "authorization_required") return started.status;
  const result = await openSystemAuthSession(
    started.authorizationUrl,
    MOBILE_MCP_OAUTH_CALLBACK_URL,
    { signal, browser },
  );
  if (signal?.aborted || result.type !== "success") return "cancelled";
  const params = new URL(result.url).searchParams;
  const code = params.get("code");
  const state = params.get("state");
  if (!code) {
    const error = params.get("error");
    if (!error || error === "access_denied") return "cancelled";
    throw Object.assign(new Error(params.get("error_description") ?? t`Could not sign in`), {
      code: mcpOAuthRefusalCode(error, started.authorizationUrl),
    });
  }
  if (state !== started.sessionId) throw new Error(t`Could not sign in`);
  const completed = await send("mcp/oauth/complete", { sessionId: started.sessionId, code, state });
  if (completed.cardError) throw new Error(completed.cardError);
  return "connected";
}
