import { describe, expect, it } from "vitest";
import { ApiError, createClient } from "./client.js";
import { readEvents } from "./sse.js";

function streamOf(...chunks: string[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

const config = { url: "https://rakazo.example.test", key: "rkz_key" };

describe("readEvents", () => {
  it("joins events split across chunks and skips keep-alives", async () => {
    const events = [];
    for await (const event of readEvents(
      streamOf("event: task\nda", 'ta: {"a":1}\n\n: keep-alive\n\n', "data: [DONE]\r\n\r\n"),
    ))
      events.push(event);
    expect(events).toEqual([
      { event: "task", data: '{"a":1}' },
      { event: "message", data: "[DONE]" },
    ]);
  });

  it("ends the last event at EOF without a blank line and drops a cut-off line", async () => {
    const events = [];
    for await (const event of readEvents(streamOf('data: [DONE]\ndata: {"cho'))) events.push(event);
    expect(events).toEqual([{ event: "message", data: "[DONE]" }]);
  });
});

describe("createClient", () => {
  it("streams a chat reply from OpenAI-style chunks, sending the key as a bearer", async () => {
    let request: Request | undefined;
    const client = createClient(config, async (input, init) => {
      request = new Request(input, init);
      return new Response(
        streamOf(
          `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`,
          "data: [DONE]\n\n",
        ),
      );
    });
    const parts = [];
    for await (const part of client.chat("Scout", "hi")) parts.push(part);
    expect(parts.join("")).toBe("Hello");
    expect(request?.url).toBe("https://rakazo.example.test/api/v1/chat/completions");
    expect(request?.headers.get("authorization")).toBe("Bearer rkz_key");
    expect(await request?.json()).toMatchObject({ model: "Scout", stream: true });
  });

  it("sends the key only over HTTPS, or plain HTTP to this machine", () => {
    expect(() => createClient({ url: "http://rakazo.example.test", key: "rkz_key" })).toThrow(
      "https://",
    );
    expect(() => createClient({ url: "http://localhost:5173", key: "rkz_key" })).not.toThrow();
  });

  it("rejects a successful HTTP response without a reply stream", async () => {
    const client = createClient(config, async () => new Response(null, { status: 204 }));
    await expect(client.chat("Scout", "hi").next()).rejects.toMatchObject({ status: 502 });
  });

  it("fails a reply whose stream ends before it finishes", async () => {
    const client = createClient(
      config,
      async () =>
        new Response(
          streamOf(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`),
        ),
    );
    const parts: string[] = [];
    await expect(
      (async () => {
        for await (const part of client.chat("Scout", "hi")) parts.push(part);
      })(),
    ).rejects.toThrow(/^The reply stopped before it finished$/);
    expect(parts).toEqual(["Hel"]);
  });

  it.each([
    { finish: "length", drop: false, status: 504, reason: "The bot is still working" },
    { finish: null, drop: false, status: 502, reason: "The reply stopped before it finished" },
    { finish: null, drop: true, status: 502, reason: "The reply stopped before it finished" },
  ])("names the task to wait for: $status, dropped $drop", async (reply) => {
    const chunk = { choices: [{ delta: {}, finish_reason: reply.finish }] };
    const body = async function* () {
      yield new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`);
      // What fetch throws when the connection drops.
      if (reply.drop) throw new TypeError("terminated");
    };
    const client = createClient(
      config,
      async () =>
        new Response(ReadableStream.from(body()), { headers: { "x-rakazo-task-id": "task-1" } }),
    );
    await expect(client.chat("Scout", "hi").next()).rejects.toEqual(
      new ApiError(reply.status, `${reply.reason}; run \`rakazo task wait task-1\` for the rest`),
    );
  });

  it("reports a task stream's refusal with its own status", async () => {
    const client = createClient(
      config,
      async () =>
        new Response(
          streamOf(
            `event: error\ndata: ${JSON.stringify({ error: { status: 401, message: "Invalid API key" } })}\n\n`,
          ),
        ),
    );
    await expect(
      (async () => {
        for await (const _ of client.followTask("task-1")) void _;
      })(),
    ).rejects.toEqual(new ApiError(401, "Invalid API key"));
  });

  it("reports the server's error message", async () => {
    const client = createClient(config, async () =>
      Response.json({ error: { message: "Invalid API key" } }, { status: 401 }),
    );
    await expect(client.bots()).rejects.toEqual(new ApiError(401, "Invalid API key"));
  });

  it("falls back to the status text when a proxy answers instead of the API", async () => {
    const client = createClient(
      config,
      async () =>
        new Response("<html>Bad gateway</html>", { status: 502, statusText: "Bad Gateway" }),
    );
    await expect(client.bots()).rejects.toEqual(new ApiError(502, "Bad Gateway"));
  });
});
