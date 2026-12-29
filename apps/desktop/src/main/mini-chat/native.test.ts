import { flush } from "@rakazo/core/test-async";
import { expect, it, onTestFinished, vi } from "vitest";
import { nativeMenuChat } from "./native.js";
import type { MiniChatUpdate } from "./protocol.js";

const account = {
  type: "start",
  origin: "https://chat.example.test",
  token: "fixture-token",
  userId: "viewer",
  spaceId: "design",
};

function open() {
  const events: unknown[] = [];
  const requests: Request[] = [];
  const packets: MiniChatUpdate[] = [];
  let emit: (input: unknown) => void = () => {
    throw new Error("Panel not started");
  };
  const stop = vi.fn();
  let userId = account.userId;
  const client = nativeMenuChat(
    (receive) => {
      emit = receive;
      return {
        stop,
        write(packet) {
          packets.push(packet);
          return true;
        },
      };
    },
    (event) => events.push(event),
    async (address, init) => {
      const request = new Request(address, init);
      requests.push(request);
      const path = new URL(address).pathname;
      if (path === "/rpc/me") return Response.json({ json: { userId, spaceId: account.spaceId } });
      if (path === "/rpc/bots/list")
        return Response.json({
          json: [
            {
              id: "studio",
              name: "Studio",
              spaceId: account.spaceId,
              threadId: "thread",
              unread: false,
              color: "blue",
            },
          ],
        });
      if (path === "/rpc/notifications/subscribe")
        return new Response(
          new ReadableStream({
            start(controller) {
              request.signal.addEventListener("abort", () => controller.close(), { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      throw new Error("Unexpected request");
    },
  );
  onTestFinished(client.close);
  return {
    events,
    requests,
    packets,
    stop,
    emit: (input: unknown) => emit(input),
    client,
    changeUser() {
      userId = "other";
    },
  };
}

it("does not send native credentials to a cleartext remote server or accept a second sign-in", async () => {
  const blocked = open();
  blocked.client.push(`${JSON.stringify({ ...account, origin: "http://chat.example.test" })}\n`);
  expect(blocked.events).toEqual([{ type: "failed" }]);
  expect(blocked.requests).toEqual([]);
  const active = open();
  active.client.push(`${JSON.stringify(account)}\n`);
  await flush();
  active.client.push(`${JSON.stringify({ ...account, spaceId: "other" })}\n`);
  expect(active.stop).toHaveBeenCalledOnce();
  expect(active.events).toEqual([{ type: "failed" }]);
});

it("binds the first read and panel to one account and disposes the feed on an account change", async () => {
  const f = open();
  const command = JSON.stringify(account);
  f.client.push(command.slice(0, 12));
  f.client.push(`${command.slice(12)}\n`);
  await flush();
  f.emit({ type: "ready" });
  expect(f.events).toEqual([{ type: "ready" }]);
  expect(f.packets[0]?.type).toBe("roster");
  expect(JSON.stringify(f.packets)).not.toContain(account.token);
  for (const request of f.requests) {
    expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
    expect(request.headers.get("x-rakazo-expected-user-id")).toBe(account.userId);
    expect(request.headers.get("x-rakazo-space-id")).toBe(account.spaceId);
    expect(request.redirect).toBe("error");
  }
  const toggle = { type: "toggle", anchor: { x: 2, y: 0, width: 20, height: 20 } };
  f.emit({ ...toggle, session: "stale" });
  expect(f.packets).toHaveLength(1);
  f.emit({ ...toggle, session: f.packets[0]?.session });
  expect(f.packets[1]).toMatchObject(toggle);
  f.changeUser();
  f.client.push('{"type":"refresh"}\n');
  await flush();
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.events.at(-1)).toEqual({ type: "failed" });
  expect(f.requests.find((req) => req.url.endsWith("/subscribe"))?.signal.aborted).toBe(true);
});

it("refuses an initial account mismatch before reading the roster", async () => {
  const f = open();
  f.changeUser();
  f.client.push(`${JSON.stringify(account)}\n`);
  await flush();
  expect(f.requests.some((req) => req.url.endsWith("/bots/list"))).toBe(false);
  expect(f.events).toEqual([{ type: "failed" }]);
});
