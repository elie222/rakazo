import { expect, it, vi } from "vitest";
import { ExpoPushProvider } from "./expo-push.js";
import { MemoryPushTokenStore } from "./push-token-store.test-support.js";

it("sends a private destination only to an active session, without a chat fallback", async () => {
  const tokens = new MemoryPushTokenStore();
  await tokens.save("owner", "legacy");
  await tokens.save("owner", "tablet", "expired");
  await tokens.save("owner", "phone", "active");
  const push = new ExpoPushProvider(tokens, {
    sessionExpiresAt: async (id) => (id === "active" ? new Date(Date.now() + 60_000) : null),
  });
  const calls: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ data: { status: "ok", id: "ticket" } });
  });
  try {
    const target = { userId: "owner", spaceId: "space", botId: "bot", itemId: "opaque" };
    await push.privateSuggestions(target, Date.now() - 1);
    await push.privateSuggestions(target, Date.now() + 60_000);
    expect(calls).toEqual([
      expect.objectContaining({
        to: "phone",
        data: {
          personalSpace: "space",
          personalBot: "bot",
          personalItem: "opaque",
          deliveryId: expect.any(String),
        },
      }),
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
