import { cancelResponseBody, ResponseBodyTooLargeError } from "@rakazo/core";
import { ParseError } from "eventsource-parser/stream";
import * as z from "zod";
import {
  MCP_REQUEST_ID,
  mcpDiscovery,
  mcpProtocolReply,
  mcpRequestDecoration,
  readMcpProtocolResponse,
} from "../mcp-request-protocol.js";

const EXTENSION = "io.modelcontextprotocol/events";
const COMPLETE = z.literal("complete");
const cursor = z.string().max(8192);
const eventName = z.string().min(1).max(256);
export const MAX_EVENTS_PER_POLL = 10;

const eventType = z.object({
  name: eventName,
  title: z.string().max(256).optional(),
  inputSchema: z
    .object({
      properties: z.record(z.string(), z.unknown()).optional(),
      required: z.array(z.string()).optional(),
      patternProperties: z.record(z.string(), z.unknown()).optional(),
      additionalProperties: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
    })
    .passthrough(),
  delivery: z.array(z.string()).min(1),
});
export const eventList = z.object({
  resultType: COMPLETE,
  events: z.array(eventType).max(200),
  nextCursor: cursor.optional(),
});
export const eventPoll = z.object({
  resultType: COMPLETE,
  events: z
    .array(
      z.object({
        eventId: z.string().min(1).max(2048),
        name: eventName,
        timestamp: z.iso.datetime({ offset: true }),
        data: z.unknown().refine((value) => value !== undefined),
      }),
    )
    .max(MAX_EVENTS_PER_POLL),
  cursor: cursor.nullish(),
  truncated: z.boolean().optional(),
  hasMore: z.boolean(),
  nextPollMs: z.number().int().nonnegative().optional(),
});

export class McpEventRequestError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly status?: number,
  ) {
    super(message);
  }
}

type RequestMethod = "server/discover" | "events/list" | "events/poll";

export class EventProtocol {
  constructor(
    private readonly request: (headers: Record<string, string>, body: string) => Promise<Response>,
    private readonly signal: AbortSignal,
  ) {}

  async discover() {
    const result = mcpDiscovery
      .pick({ capabilities: true })
      .safeParse(await this.send("server/discover", {}));
    const extension = result.data?.capabilities?.extensions?.[EXTENSION];
    return extension !== null && typeof extension === "object" && !Array.isArray(extension);
  }

  async send(method: RequestMethod, params: Record<string, unknown>, routingHeaders = {}) {
    const { headers, meta } = mcpRequestDecoration(
      { extensions: { [EXTENSION]: {} } },
      {
        method,
        name: typeof params.name === "string" ? params.name : undefined,
        clientInfo: { name: "Rakazo", version: "1.0.0" },
      },
    );
    const response = await this.request(
      {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
        ...routingHeaders,
      },
      JSON.stringify({
        jsonrpc: "2.0",
        id: MCP_REQUEST_ID,
        method,
        params: { ...params, _meta: meta },
      }),
    );
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      cancelResponseBody(response);
      throw new McpEventRequestError(
        "The MCP server is temporarily unavailable.",
        true,
        response.status,
      );
    }
    if (response.status === 401 || response.status === 403) {
      cancelResponseBody(response);
      throw new McpEventRequestError(
        "Check the MCP server connection and event access.",
        false,
        response.status,
      );
    }
    let raw: unknown;
    try {
      raw = await readMcpProtocolResponse(response, this.signal);
    } catch (error) {
      if (
        error instanceof SyntaxError &&
        method === "server/discover" &&
        (response.status === 400 || response.status === 404)
      ) {
        return null;
      }
      if (error instanceof ResponseBodyTooLargeError)
        throw new McpEventRequestError("MCP event response is too large.");
      if (error instanceof SyntaxError || error instanceof ParseError) {
        throw new McpEventRequestError("The MCP server returned an invalid event response.");
      }
      throw error;
    }
    const message = mcpProtocolReply.safeParse(raw).data;
    const code = message?.error?.code;
    if (
      method === "server/discover" &&
      (code === -32601 ||
        code === -32022 ||
        (code === undefined && (response.status === 400 || response.status === 404)))
    )
      return null;
    if (code === -32025)
      throw new McpEventRequestError("The MCP server has reached its event limit.", true);
    if (code === -32024)
      throw new McpEventRequestError("Check the MCP server connection and event access.");
    if (code === -32602)
      throw new McpEventRequestError("The MCP server rejected these event arguments.");
    if (code === -32023 || code === -32026)
      throw new McpEventRequestError("This MCP event is no longer available.");
    if (
      !response.ok ||
      !message ||
      message.error ||
      message.id !== MCP_REQUEST_ID ||
      message.result === undefined
    ) {
      throw new McpEventRequestError("The MCP server returned an invalid event response.");
    }
    return message.result;
  }
}
