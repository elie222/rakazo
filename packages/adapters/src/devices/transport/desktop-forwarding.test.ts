import { describe, expect, it, vi } from "vitest";
import {
  DesktopDeviceForwarder,
  DesktopDispatchRefusal,
  forwardedDesktopStream,
  userDeviceForwardBody,
} from "./desktop-forwarding.js";

const route = { userId: "owner", deviceId: "desktop", connectionId: "socket" };
const request = { method: "environment", botId: "bot" } as const;
const address = "http://127.0.0.1:3100";

describe("the existing desktop forwarding wire format", () => {
  it("distinguishes a host refusal from a broken stream only for peers that requested provenance", async () => {
    const signal = new AbortController().signal;
    const reason = "Observation interrupted";
    async function* refused() {
      yield { error: reason };
    }
    async function* disconnected() {
      yield { heartbeat: true };
      throw new Error(reason);
    }
    const legacy = await forwardedDesktopStream(signal, refused).text();
    const host = await forwardedDesktopStream(signal, refused, true).text();
    const lost = await forwardedDesktopStream(signal, disconnected, true).text();
    expect(JSON.parse(legacy)).toEqual({ error: reason });
    expect(JSON.parse(host)).toEqual({ error: reason, reportedBy: "desktop" });
    expect(
      lost
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([{ heartbeat: true }, { error: reason }]);
  });
  it("keeps the fenced request and disconnect envelopes, including frames split inside UTF-8", async () => {
    const encoded = new TextEncoder().encode('{"value":"\u2603"}\n{"done":true}\n');
    // The first byte of the snowman ends the first chunk.
    const split = encoded.indexOf(0xe2) + 1;
    expect(split).toBeGreaterThan(0);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.slice(0, split));
        controller.enqueue(encoded.slice(split));
        controller.close();
      },
    });
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(stream))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = new DesktopDeviceForwarder("fixture-secret", send);
    const signal = new AbortController().signal;
    const frames = [];
    for await (const frame of client.frames(address, route, request, signal)) frames.push(frame);
    expect(frames).toEqual([{ value: "\u2603" }, { done: true }]);
    await client.disconnect(address, route.deviceId, "session-ended");
    const calls = send.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: init?.method,
      redirect: init?.redirect,
      headers: init?.headers,
      body: JSON.parse(String(init?.body)),
    }));
    const options = {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer fixture-secret", "content-type": "application/json" },
    };
    expect(calls).toEqual([
      { ...options, url: `${address}/internal/user-devices/request`, body: { ...route, request } },
      {
        ...options,
        url: `${address}/internal/user-devices/disconnect`,
        body: { deviceId: "desktop", reason: "session-ended" },
      },
    ]);
    expect(send.mock.calls[0]?.[1]?.signal).toBe(signal);
  });

  it.each(["screenObserve", "screenAct", "execute"] as const)(
    "keeps an approved %s out of an older holder's legacy request parser",
    async (method) => {
      const send = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"done":true}\n'));
      const client = new DesktopDeviceForwarder("fixture-secret", send);
      const identity = {
        botId: "bot",
        runId: "run",
        invocationId: "347a805e-e736-45b3-a695-c36cf3f59a00",
      };
      const action =
        method === "screenObserve"
          ? { ...identity, method, app: "Fixture" }
          : method === "screenAct"
            ? {
                ...identity,
                method,
                app: "Fixture",
                actions: [{ kind: "click" as const, element: 1 }],
              }
            : {
                ...identity,
                method,
                command: {
                  argv: ["/bin/sh", "-lc", "echo fixture"],
                  cwd: "/fixture",
                  timeoutMs: 1000,
                },
                approvedShell: { command: "echo fixture", timeoutMs: 1000 },
              };
      for await (const frame of client.frames(address, route, action, new AbortController().signal))
        expect(frame).toEqual({ done: true });
      const body = JSON.parse(String(send.mock.calls[0]?.[1]?.body));
      expect(body).not.toHaveProperty("request");
      expect(userDeviceForwardBody.parse(body)).toEqual({ ...route, request: action });
    },
  );

  it.each([400, 409, 503])(
    "distinguishes pre-dispatch rejections from an unknown failure (%i)",
    async (status) => {
      const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }));
      const client = new DesktopDeviceForwarder("fixture-secret", send);
      const action = {
        method: "screenObserve" as const,
        app: "Fixture",
        botId: "bot",
        runId: "run",
        invocationId: "347a805e-e736-45b3-a695-c36cf3f59a00",
      };
      const frames = client.frames(address, route, action, new AbortController().signal);
      const first = frames[Symbol.asyncIterator]().next();
      if (status === 503)
        await expect(first).rejects.toThrow("Rakazo could not reach your computer.");
      else await expect(first).rejects.toBeInstanceOf(DesktopDispatchRefusal);
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it("releases an unread HTTP body if a forwarding consumer leaves after one frame", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"value":"first"}\n'));
      },
      cancel,
    });
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
    const client = new DesktopDeviceForwarder("fixture-secret", send);
    for await (const frame of client.frames(
      address,
      route,
      request,
      new AbortController().signal,
    )) {
      expect(frame).toEqual({ value: "first" });
      break;
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });
});
