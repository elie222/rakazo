import {
  cancelResponseBody,
  ResponseBodyTooLargeError,
  readBoundedJsonResponse,
  withAbort,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { EventSourceParserStream, ParseError } from "eventsource-parser/stream";
import * as z from "zod";
import { encodeMcpHeader } from "./event-headers.js";

const PROTOCOL = "2026-07-28";
const EXTENSION = "io.modelcontextprotocol/events";
const MAX_RESPONSE_BYTES = 256 * 1024;
const COMPLETE = z.literal("complete");
const cursor = z.string().max(8192);
const eventName = z.string().min(1).max(256);
export const MAX_EVENTS_PER_POLL = 10;

const discovery = z.object({
  capabilities: z.object({
    extensions: z.record(z.string(), z.unknown()).optional(),
    // Some servers (AgentMail) advertise the events capability directly, not as an extension.
    events: z.unknown().optional(),
  }),
});
const isObject = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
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
const occurrence = z.object({
  eventId: z.string().min(1).max(2048),
  name: eventName,
  timestamp: z.iso.datetime({ offset: true }),
  data: z.unknown().refine((value) => value !== undefined),
});
export const eventPoll = z.object({
  resultType: COMPLETE,
  events: z.array(occurrence).max(MAX_EVENTS_PER_POLL),
  cursor: cursor.nullish(),
  truncated: z.boolean().optional(),
  hasMore: z.boolean(),
  nextPollMs: z.number().int().nonnegative().optional(),
});

/**
 * What `events/subscribe` answers. Servers differ on the expiry's form, so an ISO time and epoch
 * milliseconds are both read, and a missing one means the requested TTL.
 */
export const eventSubscription = z.object({
  id: z.string().min(1).max(2048).optional(),
  refreshBefore: z
    .union([z.iso.datetime({ offset: true }), z.number().int().positive()])
    .optional(),
});

/** One event a webhook subscription posts; the cursor is the server's and is not kept. */
export const eventDelivery = occurrence.extend({ cursor: cursor.nullish() });

/** The signed handshake a server posts before its first delivery, answered with the challenge. */
export const eventVerification = z.object({
  type: z.literal("verification"),
  challenge: z.string().min(1).max(1024),
});

const reply = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.never().optional(),
  id: z.union([z.number(), z.null()]).optional(),
  error: z.object({ code: z.number().int() }).optional(),
  result: z.unknown().optional(),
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

async function responseMessage(response: Response, signal: AbortSignal) {
  if (
    !response.body ||
    !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")
  ) {
    return readBoundedJsonResponse<unknown>(response, MAX_RESPONSE_BYTES, signal);
  }
  const reader = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream({ maxBufferSize: MAX_RESPONSE_BYTES }))
    .getReader();
  let size = 0;
  try {
    for (;;) {
      const frame = await withAbort(reader.read(), signal);
      if (frame.done) return null;
      size += Buffer.byteLength(frame.value.data);
      if (size > MAX_RESPONSE_BYTES)
        throw new McpEventRequestError("MCP event response is too large.");
      if (!frame.value.data) continue;
      const value: unknown = JSON.parse(frame.value.data);
      if (reply.safeParse(value).data?.id === 1) {
        return value;
      }
    }
  } finally {
    void bestEffort("mcp.events.stream_close", reader.cancel());
  }
}

type RequestMethod =
  | "server/discover"
  | "events/list"
  | "events/poll"
  | "events/subscribe"
  | "events/unsubscribe";

export class EventProtocol {
  constructor(
    private readonly request: (headers: Record<string, string>, body: string) => Promise<Response>,
    private readonly signal: AbortSignal,
  ) {}

  async discover() {
    const result = discovery.safeParse(await this.send("server/discover", {}));
    const capabilities = result.data?.capabilities;
    return isObject(capabilities?.extensions?.[EXTENSION]) || isObject(capabilities?.events);
  }

  async send(method: RequestMethod, params: Record<string, unknown>, routingHeaders = {}) {
    const response = await this.request(
      {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL,
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": encodeMcpHeader(params.name) } : {}),
        ...routingHeaders,
      },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientInfo": { name: "Rakazo", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": { extensions: { [EXTENSION]: {} } },
          },
        },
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
      raw = await responseMessage(response, this.signal);
    } catch (error) {
      if (
        error instanceof SyntaxError &&
        method === "server/discover" &&
        (response.status === 400 || response.status === 404)
      ) {
        return null;
      }
      if (
        error instanceof SyntaxError ||
        error instanceof ResponseBodyTooLargeError ||
        error instanceof ParseError
      ) {
        throw new McpEventRequestError("The MCP server returned an invalid event response.");
      }
      throw error;
    }
    const message = reply.safeParse(raw).data;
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
      message.id !== 1 ||
      message.result === undefined
    ) {
      throw new McpEventRequestError("The MCP server returned an invalid event response.");
    }
    return message.result;
  }
}
