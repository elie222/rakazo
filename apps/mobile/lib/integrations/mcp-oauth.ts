import { t } from "@lingui/core/macro";
import type { RpcInput, RpcOutput } from "@rakazo/contracts";
import { MOBILE_MCP_OAUTH_CALLBACK_URL } from "@rakazo/contracts";
import type { SaveSend } from "../query/query";

type McpSignIn = "connected" | "cancelled" | RpcOutput<"mcp/oauth/begin">["status"];

/** Signs in to an MCP server in the in-app browser, which the web callback hands back to the app. */
export async function signInToMcpServer(
  send: SaveSend,
  serverId: string,
  expectedEndpoint?: string,
  signal?: AbortSignal,
  botId?: string,
  card?: RpcInput<"mcp/oauth/begin">["card"],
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
  );
}

/** Runs a sign-in the server started, such as one from connecting a catalog server. */
export async function finishMcpSignIn(
  send: SaveSend,
  started: RpcOutput<"mcp/oauth/begin">,
  signal?: AbortSignal,
): Promise<McpSignIn> {
  if (signal?.aborted) return "cancelled";
  if (started.status !== "authorization_required") return started.status;
  // Deferred, as sign-in does, so an older binary without the module fails with a message.
  const { openAuthSessionAsync } = await import("expo-web-browser").catch(() => {
    throw new Error(t`Could not continue`);
  });
  if (signal?.aborted) return "cancelled";
  const result = await openAuthSessionAsync(
    started.authorizationUrl,
    MOBILE_MCP_OAUTH_CALLBACK_URL,
  );
  if (signal?.aborted || result.type !== "success") return "cancelled";
  const params = new URL(result.url).searchParams;
  const code = params.get("code");
  const state = params.get("state");
  if (!code) {
    const error = params.get("error");
    if (!error || error === "access_denied") return "cancelled";
    throw new Error(params.get("error_description") ?? t`Could not sign in`);
  }
  if (state !== started.sessionId) throw new Error(t`Could not sign in`);
  const completed = await send("mcp/oauth/complete", { sessionId: started.sessionId, code, state });
  if (completed.cardError) throw new Error(completed.cardError);
  return "connected";
}
