import type { Actor } from "@autobots/contracts";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const unpausedSpace = { findUnique: async () => null };

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@autobots.test",
  isDeploymentOwner: true,
};

describe("call route gates", () => {
  it.each([undefined, false])(
    "rejects all call RPCs when disabled (%s)",
    async (phoneCallsEnabled) => {
      const query = vi.fn(() => {
        throw new Error("Unexpected database access");
      });
      const client = createRouterClient(
        createRouter({
          // Only the paused-Space check reads before the feature gate.
          prisma: new Proxy(
            {},
            { get: (_target, table) => (table === "space" ? unpausedSpace : query) },
          ),
          env: { phoneCallsEnabled },
        } as unknown as RouterDeps),
        { context: { actor } },
      );
      const input = { botId: "bot-1", callId: "call-1" };
      await expect(client.threads.endCall(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(query).not.toHaveBeenCalled();
    },
  );

  it("requires authentication even when enabled", async () => {
    const client = createRouterClient(
      createRouter({
        env: { phoneCallsEnabled: true },
        prisma: { space: unpausedSpace },
      } as unknown as RouterDeps),
      { context: { actor: null } },
    );
    const input = { botId: "bot-1", callId: "call-1" };
    await expect(client.threads.endCall(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("voice catalog", () => {
  it.each([false, true])(
    "advertises self-hosted speech only with custom endpoint access (%s)",
    async (mcpAllowPrivateEndpoint) => {
      vi.stubEnv("AUTOBOTS_OPENAI_COMPAT_ALLOW_PUBLIC", "0");
      try {
        const client = createRouterClient(
          createRouter({
            env: { mcpAllowPrivateEndpoint },
            prisma: {
              space: unpausedSpace,
              userModelPreference: { findMany: vi.fn().mockResolvedValue([]) },
              userModelCredential: { findMany: vi.fn().mockResolvedValue([]) },
            },
          } as unknown as RouterDeps),
          { context: { actor } },
        );
        const catalog = await client.voice.catalog();
        expect(catalog.some((entry) => entry.id === "openai-compatible")).toBe(
          mcpAllowPrivateEndpoint,
        );
        expect(catalog.some((entry) => entry.id === "elevenlabs")).toBe(true);
        expect(catalog.find((entry) => entry.id === "xai")).toMatchObject({ transcribe: true });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});
