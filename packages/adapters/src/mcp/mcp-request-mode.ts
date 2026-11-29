import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ClientCapabilities, Implementation } from "@modelcontextprotocol/sdk/types.js";
import { cancelResponseBody, deadlineSignal, isRecord, withAbort } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import {
  MCP_REQUEST_ID,
  MCP_REQUEST_VERSION,
  mcpDiscovery,
  mcpProtocolReply,
  mcpRequestDecoration,
  readMcpProtocolResponse,
} from "./mcp-request-protocol.js";

export const DEFAULT_MCP_CLIENT_INFO = { name: "rakazo", version: "0.1.0" };
const DISCOVERY_TIMEOUT_MS = 2_000;

export function createMcpHttpConnection(
  endpoint: URL,
  fetch: typeof globalThis.fetch,
  requestInit: RequestInit,
  clientInfo: Implementation,
  capabilities: ClientCapabilities,
  authProvider?: OAuthClientProvider,
) {
  let requestMode = false;

  function decorate(
    method: string,
    params: Record<string, unknown> | undefined,
    init: RequestInit,
  ) {
    const { headers, meta } = mcpRequestDecoration(capabilities, {
      method,
      name: method === "tools/call" && typeof params?.name === "string" ? params.name : undefined,
      clientInfo,
    });
    const nextHeaders = new Headers(init.headers);
    nextHeaders.delete("mcp-session-id");
    if (headers["mcp-name"] === undefined) nextHeaders.delete("mcp-name");
    for (const [key, value] of Object.entries(headers)) nextHeaders.set(key, value);
    const nextParams = {
      ...params,
      _meta: { ...(isRecord(params?._meta) ? params._meta : {}), ...meta },
    };
    return { headers: nextHeaders, params: nextParams };
  }

  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit,
    authProvider,
    fetch: (input, init) => {
      // Use the SDK's request and response handling (including OAuth retries). Only the
      // two tool POSTs change protocol; initialization, notifications and SSE do not.
      if (
        !requestMode ||
        String(input) !== endpoint.href ||
        init?.method !== "POST" ||
        typeof init.body !== "string"
      )
        return fetch(input, init);
      const message: unknown = JSON.parse(init.body);
      if (
        !isRecord(message) ||
        (message.method !== "tools/list" && message.method !== "tools/call")
      )
        return fetch(input, init);
      const { headers, params } = decorate(
        message.method,
        isRecord(message.params) ? message.params : undefined,
        init,
      );
      return fetch(input, { ...init, headers, body: JSON.stringify({ ...message, params }) });
    },
  });

  async function supportsRequestMode(signal: AbortSignal, caller?: AbortSignal): Promise<boolean> {
    try {
      signal.throwIfAborted();
      // The optional probe must not initiate SDK re-authorization on a legacy server
      // that rejects it. Use the current grant through the same guarded fetch instead.
      const tokens = await withAbort(Promise.resolve(authProvider?.tokens()), signal);
      const { headers, params } = decorate("server/discover", undefined, requestInit);
      if (tokens && !headers.has("authorization"))
        headers.set("authorization", `Bearer ${tokens.access_token}`);
      headers.set("content-type", "application/json");
      headers.set("accept", "application/json, text/event-stream");
      const response = await withAbort(
        fetch(endpoint, {
          ...requestInit,
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: MCP_REQUEST_ID,
            method: "server/discover",
            params,
          }),
        }).then((response) => {
          if (signal.aborted) cancelResponseBody(response);
          return response;
        }),
        signal,
      );
      if (response.status !== 200) {
        cancelResponseBody(response);
        return false;
      }
      const reply = mcpProtocolReply.safeParse(
        await readMcpProtocolResponse(response, signal),
      ).data;
      if (reply?.id !== MCP_REQUEST_ID || reply.error) return false;
      return (
        mcpDiscovery
          .pick({ supportedVersions: true })
          .safeParse(reply.result)
          .data?.supportedVersions?.includes(MCP_REQUEST_VERSION) === true
      );
    } catch {
      // A caller abort is the caller's, not a legacy server. Discovery itself is optional:
      // a timeout, network failure or invalid reply leaves the SDK mode alone.
      caller?.throwIfAborted();
      return false;
    }
  }

  return {
    transport,
    get requestMode() {
      return requestMode;
    },
    async discover(signal?: AbortSignal) {
      requestMode = await supportsRequestMode(deadlineSignal(DISCOVERY_TIMEOUT_MS, signal), signal);
      // The log context carries the user; the mode line names neither user nor endpoint.
      getLogger().info("mcp.protocol.mode", {
        "user.id": undefined,
        mode: requestMode ? "request" : "negotiated",
        protocolVersion: requestMode ? MCP_REQUEST_VERSION : transport.protocolVersion,
      });
    },
  };
}
