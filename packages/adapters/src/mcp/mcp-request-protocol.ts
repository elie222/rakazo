import type { ClientCapabilities, Implementation } from "@modelcontextprotocol/sdk/types.js";
import { ResponseBodyTooLargeError, readBoundedJsonResponse, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { EventSourceParserStream } from "eventsource-parser/stream";
import * as z from "zod";

export const MCP_REQUEST_VERSION = "2026-07-28";
export const MCP_REQUEST_ID = 1;
const MAX_RESPONSE_BYTES = 256 * 1024;

export const mcpDiscovery = z.object({
  supportedVersions: z.array(z.string()).optional(),
  capabilities: z.object({ extensions: z.record(z.string(), z.unknown()).optional() }).optional(),
});

export const mcpProtocolReply = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.never().optional(),
  id: z.union([z.number(), z.null()]).optional(),
  error: z.object({ code: z.number().int() }).optional(),
  result: z.unknown().optional(),
});

export function encodeMcpHeader(value: string): string {
  const sentinel = value.startsWith("=?base64?") && value.endsWith("?=");
  if (sentinel || value.trim() !== value || /[^ -~]/.test(value)) {
    return `=?base64?${Buffer.from(value).toString("base64")}?=`;
  }
  return value;
}

/** Legacy elicitation repeats just the capabilities. Request mode also sends matching routing headers. */
export function mcpRequestDecoration(
  capabilities?: ClientCapabilities,
  request?: { method: string; name?: string; clientInfo: Implementation },
) {
  const headers: Record<string, string> = {};
  const meta: Record<string, unknown> = {};
  if (capabilities) meta["io.modelcontextprotocol/clientCapabilities"] = capabilities;
  if (request) {
    headers["mcp-protocol-version"] = MCP_REQUEST_VERSION;
    headers["mcp-method"] = request.method;
    if (request.name !== undefined) headers["mcp-name"] = encodeMcpHeader(request.name);
    meta["io.modelcontextprotocol/protocolVersion"] = MCP_REQUEST_VERSION;
    meta["io.modelcontextprotocol/clientInfo"] = request.clientInfo;
  }
  return { headers, meta: capabilities || request ? meta : undefined };
}

export async function readMcpProtocolResponse(
  response: Response,
  signal: AbortSignal,
  maxBytes = MAX_RESPONSE_BYTES,
) {
  if (
    !response.body ||
    !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")
  ) {
    return readBoundedJsonResponse<unknown>(response, maxBytes, signal);
  }
  const reader = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream({ maxBufferSize: maxBytes }))
    .getReader();
  let size = 0;
  try {
    for (;;) {
      const frame = await withAbort(reader.read(), signal);
      if (frame.done) return null;
      size += Buffer.byteLength(frame.value.data);
      if (size > maxBytes) throw new ResponseBodyTooLargeError(maxBytes);
      if (!frame.value.data) continue;
      const value: unknown = JSON.parse(frame.value.data);
      if (mcpProtocolReply.safeParse(value).data?.id === MCP_REQUEST_ID) return value;
    }
  } finally {
    void bestEffort("mcp.protocol.stream_close", reader.cancel());
  }
}
