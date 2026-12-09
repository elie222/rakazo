import { expect, it } from "vitest";
import { EventProtocol } from "./event-protocol.js";

it("reads a Streamable HTTP reply after an empty SSE frame and a progress notification", async () => {
  const notification = { jsonrpc: "2.0", method: "notifications/progress", params: {} };
  const result = { capabilities: { extensions: { "io.modelcontextprotocol/events": {} } } };
  const reply = { jsonrpc: "2.0", id: 1, result };
  const response = new Response(
    `id: stream-1\ndata:\n\ndata: ${JSON.stringify(notification)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
  const client = new EventProtocol(async () => response, new AbortController().signal);

  await expect(client.discover()).resolves.toBe(true);
});

it("does not mistake a server message with the same ID for the reply", async () => {
  const request = { jsonrpc: "2.0", id: 1, method: "ping" };
  const result = { capabilities: { extensions: { "io.modelcontextprotocol/events": {} } } };
  const response = new Response(
    `data: ${JSON.stringify(request)}\n\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
  const client = new EventProtocol(async () => response, new AbortController().signal);

  await expect(client.discover()).resolves.toBe(true);
});

it("accepts events advertised as a plain capability, as AgentMail does", async () => {
  const result = { capabilities: { tools: { listChanged: false }, events: {} } };
  const response = Response.json({ jsonrpc: "2.0", id: 1, result });
  const client = new EventProtocol(async () => response, new AbortController().signal);

  await expect(client.discover()).resolves.toBe(true);
});

it("does not report events when neither form is advertised", async () => {
  const result = { capabilities: { tools: {}, events: null } };
  const response = Response.json({ jsonrpc: "2.0", id: 1, result });
  const client = new EventProtocol(async () => response, new AbortController().signal);

  await expect(client.discover()).resolves.toBe(false);
});
