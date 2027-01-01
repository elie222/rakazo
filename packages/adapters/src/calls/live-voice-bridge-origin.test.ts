import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { LiveVoiceBridge } from "./live-voice-bridge.js";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** Screen-control upgrades fail before authentication, so no database is needed. */
async function upgradeStatus(origin: string | undefined, screen: boolean): Promise<number> {
  const bridge = new LiveVoiceBridge({
    prisma: {} as never,
    events: {} as never,
    jobs: {} as never,
    realtime: {} as never,
    authenticate: async () => null,
    trustedOrigin: (value) => value === "https://app.example.test",
    resolveBotThread: async () => null,
    openRealtime: async () => {
      throw new Error("should not open a realtime session");
    },
  });
  const http = createServer();
  http.on("upgrade", bridge.handleUpgrade);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as AddressInfo).port;
  closers.push(async () => {
    await bridge.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const path = screen
    ? "/api/voice/live?screen=1&callId=call-1"
    : "/api/voice/live?botId=bot-1&callId=call-1";
  return new Promise<number>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin });
    socket.once("unexpected-response", (_request, response) => {
      resolve(response.statusCode ?? 0);
      socket.terminate();
    });
    socket.once("error", reject);
  });
}

describe("live voice screen-control upgrade origin", () => {
  it("requires a trusted Origin for screen sessions", async () => {
    expect(await upgradeStatus(undefined, true)).toBe(403);
    expect(await upgradeStatus("https://evil.example.test", true)).toBe(403);
  });

  it("allows a trusted Origin through to authentication", async () => {
    expect(await upgradeStatus("https://app.example.test", true)).toBe(401);
  });

  it("keeps non-screen upgrades accepting clients without an Origin", async () => {
    expect(await upgradeStatus(undefined, false)).toBe(401);
    expect(await upgradeStatus("https://evil.example.test", false)).toBe(403);
  });
});
