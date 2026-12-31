import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ClientCapabilities, Implementation } from "@modelcontextprotocol/sdk/types.js";
import {
  cancelResponseBody,
  deadlineSignal,
  isRecord,
  readBoundedJsonResponse,
  withAbort,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { mcpArgumentHeaders, mcpHeaderParams } from "./mcp-param-headers.js";
import {
  MCP_REQUEST_ID,
  MCP_REQUEST_VERSION,
  mcpDiscovery,
  mcpProtocolReply,
  mcpRequestDecoration,
  readMcpProtocolResponse,
} from "./mcp-request-protocol.js";
import { MAX_MCP_RESPONSE_BYTES } from "./mcp-response-limit.js";
import { mcpEndpointHeaders } from "./mcp-server-headers.js";

export const DEFAULT_MCP_CLIENT_INFO = { name: "rakazo", version: "0.1.0" };
const DISCOVERY_TIMEOUT_MS = 2_000;
const RELIST_TIMEOUT_MS = 15_000;
const RELIST_MAX_PAGES = 20;
const HEADER_MISMATCH = -32020;

export function createMcpHttpConnection(
  endpoint: URL,
  fetch: typeof globalThis.fetch,
  initialRequestInit: RequestInit,
  clientInfo: Implementation,
  capabilities: ClientCapabilities,
  authProvider?: OAuthClientProvider,
) {
  const requestInit: RequestInit = {
    ...initialRequestInit,
    headers: mcpEndpointHeaders(
      endpoint,
      initialRequestInit.headers === undefined
        ? undefined
        : Object.fromEntries(new Headers(initialRequestInit.headers)),
    ),
  };
  let requestMode = false;
  /** Per listed tool, the arguments its schema says to repeat as headers. */
  const headerParams = new Map<string, NonNullable<ReturnType<typeof mcpHeaderParams>>>();
  const pendingLists = new Set<unknown>();

  /** Remembers each tool's header annotations. The protocol has a client leave out a tool
   * whose annotations it cannot follow. */
  function learnTools(tools: unknown[]) {
    return tools.filter((tool) => {
      if (!isRecord(tool) || typeof tool.name !== "string") return true;
      const params = mcpHeaderParams(tool.inputSchema);
      if (params) {
        headerParams.set(tool.name, params);
        return true;
      }
      headerParams.delete(tool.name);
      getLogger().warn("mcp.tool.header_annotation_invalid", { tool: tool.name });
      return false;
    });
  }

  function argumentHeaders(params: Record<string, unknown>) {
    const specs = typeof params.name === "string" ? headerParams.get(params.name) : undefined;
    const args = isRecord(params.arguments) ? params.arguments : {};
    // Arguments that do not fit the schema go without headers, for the server to refuse.
    return (specs && mcpArgumentHeaders(specs, args)) ?? {};
  }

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

  async function isHeaderMismatch(response: Response, signal: AbortSignal) {
    const body = await readBoundedJsonResponse<unknown>(
      response.clone(),
      MAX_MCP_RESPONSE_BYTES,
      signal,
    );
    return mcpProtocolReply.safeParse(body).data?.error?.code === HEADER_MISMATCH;
  }

  /** Reads the tool list again, over the refused call's own headers and so its credentials. */
  async function relist(init: RequestInit, signal: AbortSignal) {
    let cursor: string | undefined;
    for (let page = 0; page < RELIST_MAX_PAGES; page += 1) {
      const { headers, params } = decorate("tools/list", cursor ? { cursor } : undefined, init);
      const response = await fetch(endpoint, {
        ...init,
        headers,
        signal,
        body: JSON.stringify({ jsonrpc: "2.0", id: MCP_REQUEST_ID, method: "tools/list", params }),
      });
      if (!response.ok) return cancelResponseBody(response);
      const reply = mcpProtocolReply.safeParse(
        await readMcpProtocolResponse(response, signal, MAX_MCP_RESPONSE_BYTES),
      ).data;
      const result = reply?.result;
      if (!isRecord(result) || !Array.isArray(result.tools)) return;
      learnTools(result.tools);
      if (typeof result.nextCursor !== "string") return;
      cursor = result.nextCursor;
    }
  }

  /** A call refused over its headers never ran: when the server's current list asks for other
   * headers (or this connection never listed the tool), it is sent once more with them. */
  async function callTool(
    input: string | URL,
    init: RequestInit,
    message: Record<string, unknown>,
    params: Record<string, unknown>,
  ) {
    const { headers, params: decorated } = decorate("tools/call", params, init);
    const body = JSON.stringify({ ...message, params: decorated });
    const send = (extra: Record<string, string>) => {
      const withArguments = new Headers(headers);
      for (const [key, value] of Object.entries(extra)) withArguments.set(key, value);
      return fetch(input, { ...init, headers: withArguments, body });
    };
    const sent = argumentHeaders(params);
    const response = await send(sent);
    if (response.status !== 400) return response;
    const signal = deadlineSignal(RELIST_TIMEOUT_MS, init.signal ?? undefined);
    try {
      if (!(await isHeaderMismatch(response, signal))) return response;
      await relist(init, signal);
    } catch {
      // A failed reread leaves the server's own refusal to report; only a stop is the caller's.
      init.signal?.throwIfAborted();
      return response;
    }
    const current = argumentHeaders(params);
    if (JSON.stringify(current) === JSON.stringify(sent)) return response;
    cancelResponseBody(response);
    return send(current);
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
      const requested = isRecord(message.params) ? message.params : undefined;
      if (message.method === "tools/call") return callTool(input, init, message, requested ?? {});
      pendingLists.add(message.id);
      const { headers, params } = decorate(message.method, requested, init);
      const body = JSON.stringify({ ...message, params });
      return fetch(input, { ...init, headers, body }).then((response) => {
        // A refused list never reaches `onmessage`.
        if (!response.ok) pendingLists.delete(message.id);
        return response;
      });
    },
  });

  /** Tool lists reach the SDK, as JSON or as an event, through the transport's `onmessage`. */
  function readToolLists() {
    const deliver = transport.onmessage;
    transport.onmessage = (message) => {
      // Any reply ends the wait for a list, an error too.
      if (
        !("method" in message) &&
        pendingLists.delete(message.id) &&
        "result" in message &&
        Array.isArray(message.result.tools)
      )
        message.result.tools = learnTools(message.result.tools);
      deliver?.(message);
    };
  }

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
    /** `deadline` is the connection's own: it ends the probe, and the connection goes on. */
    async discover(caller?: AbortSignal, deadline = caller) {
      const probe = deadlineSignal(DISCOVERY_TIMEOUT_MS, deadline);
      requestMode = await supportsRequestMode(probe, caller);
      if (requestMode) readToolLists();
      // The log context carries the user; the mode line names neither user nor endpoint.
      getLogger().info("mcp.protocol.mode", {
        "user.id": undefined,
        mode: requestMode ? "request" : "negotiated",
        protocolVersion: requestMode ? MCP_REQUEST_VERSION : transport.protocolVersion,
      });
    },
  };
}
