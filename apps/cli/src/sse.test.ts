import { describe, expect, it } from "vitest";
import type { ServerSentEvent } from "./sse.js";
import { readEvents } from "./sse.js";

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collectEvents(chunks: string[]): Promise<ServerSentEvent[]> {
  const events: ServerSentEvent[] = [];
  for await (const event of readEvents(streamFromChunks(chunks))) events.push(event);
  return events;
}

describe("readEvents", () => {
  it("parses standard and CRLF-delimited events across chunks", async () => {
    const events = await collectEvents([
      'event: task\r\ndata: {"id":"1"}\r\n\r\n',
      "data: hello\ndata:",
      " world\n\n",
    ]);
    expect(events).toEqual([
      { event: "task", data: '{"id":"1"}' },
      { event: "message", data: "hello\nworld" },
    ]);
  });

  it("flushes the final event when EOF arrives without a trailing blank line", async () => {
    await expect(collectEvents(["event: task\ndata: [DONE]\n"])).resolves.toEqual([
      { event: "task", data: "[DONE]" },
    ]);
  });

  it("flushes a final data line when EOF arrives without a trailing newline", async () => {
    await expect(collectEvents(["data: [DONE]"])).resolves.toEqual([
      { event: "message", data: "[DONE]" },
    ]);
  });
});
