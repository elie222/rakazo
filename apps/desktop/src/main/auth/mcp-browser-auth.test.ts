import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import { createMcpBrowserAuthHandlers } from "./mcp-browser-auth.js";

function makeEvent(url?: string) {
  const sender = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: vi.fn(),
    ...(url !== undefined ? { getURL: () => url } : {}),
  });
  return { event: { sender } as unknown as IpcMainInvokeEvent, sender };
}

async function occupyLoopbackPort(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function freeLoopbackPort(): Promise<number> {
  const occupied = await occupyLoopbackPort();
  await occupied.close();
  return occupied.port;
}

describe("createMcpBrowserAuthHandlers", () => {
  it("opens the provider in the system browser and delivers the deep-link callback", async () => {
    const openExternal = vi.fn(async () => undefined);
    const reveal = vi.fn();
    const handlers = createMcpBrowserAuthHandlers(openExternal, reveal);
    const { event, sender } = makeEvent();

    await handlers.open(
      event,
      "srv_1",
      "https://provider.example.com/authorize?redirect_uri=https%3A%2F%2Fapp.rakazo.com%2Fmcp%2Foauth%2Fcallback&state=desktop-sess1",
      "desktop-sess1",
    );

    expect(openExternal).toHaveBeenCalledWith(
      "https://provider.example.com/authorize?redirect_uri=https%3A%2F%2Fapp.rakazo.com%2Fmcp%2Foauth%2Fcallback&state=desktop-sess1",
    );

    handlers.complete({ state: "desktop-sess1", code: "code-1" });
    // A duplicate delivery is ignored once the attempt is consumed.
    handlers.complete({ state: "desktop-sess1", code: "code-2" });

    expect(reveal).toHaveBeenCalledExactlyOnceWith(sender);
    expect(sender.send).toHaveBeenCalledExactlyOnceWith("desktop.mcpBrowser.callback", {
      serverId: "srv_1",
      code: "code-1",
      state: "desktop-sess1",
    });
  });

  it("delivers a refusal and drops cancelled attempts", async () => {
    const openExternal = vi.fn(async () => undefined);
    const handlers = createMcpBrowserAuthHandlers(openExternal);
    const { event, sender } = makeEvent();

    await handlers.open(
      event,
      "srv_1",
      "https://provider.example.com/authorize?state=desktop-refused",
      "desktop-refused",
    );
    handlers.complete({ state: "desktop-refused", code: null });
    expect(sender.send).toHaveBeenCalledExactlyOnceWith("desktop.mcpBrowser.callback", {
      serverId: "srv_1",
      code: null,
      state: "desktop-refused",
    });

    sender.send.mockClear();
    await handlers.open(
      event,
      "srv_1",
      "https://provider.example.com/authorize?state=desktop-cancelled",
      "desktop-cancelled",
    );
    handlers.cancel(event, "desktop-cancelled");
    handlers.complete({ state: "desktop-cancelled", code: "late" });
    expect(sender.send).not.toHaveBeenCalled();
  });

  it("rejects non-desktop session ids and non-HTTPS URLs", async () => {
    const openExternal = vi.fn(async () => undefined);
    const handlers = createMcpBrowserAuthHandlers(openExternal);
    const { event } = makeEvent();

    await expect(
      handlers.open(event, "srv_1", "https://provider.example.com/authorize", "mobile-1"),
    ).rejects.toThrow("Invalid sign-in request.");
    await expect(
      handlers.open(event, "srv_1", "http://provider.example.com/authorize", "desktop-1"),
    ).rejects.toThrow("Sign-in requires an HTTPS URL.");
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("skips the loopback listener when redirect_uri targets the app server's own /mcp/oauth/callback", async () => {
    const localStack = await occupyLoopbackPort();
    try {
      const origin = `http://127.0.0.1:${localStack.port}`;
      const redirectUri = `${origin}/mcp/oauth/callback`;
      const authorizationUrl = `https://provider.example.com/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=desktop-local1`;

      const openExternal = vi.fn(async () => undefined);
      const reveal = vi.fn();
      const handlers = createMcpBrowserAuthHandlers(openExternal, reveal, () => [origin]);
      const { event, sender } = makeEvent("https://mac.tailnet.ts.net/app");

      await handlers.open(event, "srv_1", authorizationUrl, "desktop-local1");
      expect(openExternal).toHaveBeenCalledExactlyOnceWith(authorizationUrl);

      handlers.complete({ state: "desktop-local1", code: "code-local" });
      expect(reveal).toHaveBeenCalledExactlyOnceWith(sender);
      expect(sender.send).toHaveBeenCalledExactlyOnceWith("desktop.mcpBrowser.callback", {
        serverId: "srv_1",
        code: "code-local",
        state: "desktop-local1",
      });

      const senderOriginOpenExternal = vi.fn(async () => undefined);
      const senderOriginHandlers = createMcpBrowserAuthHandlers(senderOriginOpenExternal);
      const senderEvent = makeEvent(`${origin}/app`);
      const secondAuthUrl = `https://provider.example.com/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=desktop-local2`;
      await senderOriginHandlers.open(senderEvent.event, "srv_1", secondAuthUrl, "desktop-local2");
      expect(senderOriginOpenExternal).toHaveBeenCalledExactlyOnceWith(secondAuthUrl);
      senderOriginHandlers.cancelAll();
    } finally {
      await localStack.close();
    }
  });

  it("still uses the loopback listener for a provider loopback fallback on a different port", async () => {
    const localStack = await occupyLoopbackPort();
    try {
      const callbackPort = await freeLoopbackPort();
      const callbackUrl = `http://127.0.0.1:${callbackPort}/callback`;
      const authorizationUrl = `https://provider.example.com/authorize?redirect_uri=${encodeURIComponent(callbackUrl)}&state=desktop-lb1`;

      const openExternal = vi.fn(async () => {
        const res = await fetch(`${callbackUrl}?code=lb-code&state=desktop-lb1`);
        expect(res.status).toBe(200);
      });
      const reveal = vi.fn();
      const handlers = createMcpBrowserAuthHandlers(openExternal, reveal, () => [
        `http://127.0.0.1:${localStack.port}`,
      ]);
      const { event, sender } = makeEvent(`http://127.0.0.1:${localStack.port}/app`);

      await handlers.open(event, "srv_1", authorizationUrl, "desktop-lb1");
      expect(openExternal).toHaveBeenCalledExactlyOnceWith(authorizationUrl);
      expect(reveal).toHaveBeenCalledExactlyOnceWith(sender);
      expect(sender.send).toHaveBeenCalledExactlyOnceWith("desktop.mcpBrowser.callback", {
        serverId: "srv_1",
        code: "lb-code",
        state: "desktop-lb1",
      });
    } finally {
      await localStack.close();
    }
  });

  it("includes the underlying errno code when binding a non-app loopback callback fails", async () => {
    const occupied = await occupyLoopbackPort();
    try {
      const callbackUrl = `http://127.0.0.1:${occupied.port}/callback`;
      const authorizationUrl = `https://provider.example.com/authorize?redirect_uri=${encodeURIComponent(callbackUrl)}&state=desktop-busy`;
      const openExternal = vi.fn(async () => undefined);
      const handlers = createMcpBrowserAuthHandlers(openExternal);
      const { event } = makeEvent("https://app.rakazo.com/app");

      await expect(handlers.open(event, "srv_1", authorizationUrl, "desktop-busy")).rejects.toThrow(
        "Could not open browser sign-in. Close other sign-in attempts and retry. (EADDRINUSE)",
      );
      expect(openExternal).not.toHaveBeenCalled();
    } finally {
      await occupied.close();
    }
  });
});
