import { EventEmitter } from "node:events";
import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import { createMcpBrowserAuthHandlers } from "./mcp-browser-auth.js";

function makeEvent() {
  const sender = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: vi.fn(),
  });
  return { event: { sender } as unknown as IpcMainInvokeEvent, sender };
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
});
