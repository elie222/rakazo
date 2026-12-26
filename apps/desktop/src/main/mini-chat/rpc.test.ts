import { expect, it } from "vitest";
import { createMiniRpc } from "./rpc.js";

const origin = "https://chat.example.com";

it("sends a scoped oRPC envelope with the app session and no redirects", async () => {
  const input = {
    botId: "bot-1",
    expectedThreadId: "thread-1",
    clientNonce: "nonce-1",
    text: "中文\n🌊",
  };
  const result = { taskId: "task-1", runId: "run-1", seq: 0 };
  const rpc = createMiniRpc(
    origin,
    async (url, init) => {
      const request = new Request(url, init);
      expect(request.url).toBe(`${origin}/rpc/threads/send`);
      expect(request.method).toBe("POST");
      expect(request.credentials).toBe("include");
      expect(request.redirect).toBe("error");
      expect(init.headers).toMatchObject({
        origin,
        "content-type": "application/json",
        "x-rakazo-space-id": "space-1",
        "x-rakazo-expected-user-id": "user-1",
      });
      expect(await request.json()).toEqual({ json: input });
      return Response.json({ json: result });
    },
    "space-1",
    "user-1",
  );
  expect(await rpc.threads.send(input)).toEqual(result);
});

it("streams notifications before EOF and aborts the underlying session request", async () => {
  const session = new AbortController();
  const rpc = createMiniRpc(origin, async (url, init) => {
    expect(url).toBe(`${origin}/rpc/notifications/subscribe`);
    expect(new Headers(init.headers).has("x-rakazo-space-id")).toBe(false);
    expect(new Headers(init.headers).has("x-rakazo-expected-user-id")).toBe(false);
    expect(init.signal).toBe(session.signal);
    const stream = new ReadableStream({
      start(controller) {
        init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
        controller.enqueue(
          new TextEncoder().encode('event: message\ndata: {"json":{"type":"roster"}}\n\n'),
        );
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  const events = await rpc.notifications.subscribe(undefined, { signal: session.signal });
  expect(await events.next()).toEqual({ done: false, value: { type: "roster" } });
  const pending = events.next();
  session.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
});
