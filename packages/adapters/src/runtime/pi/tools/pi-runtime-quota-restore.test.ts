import type { AgentRunModel } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { restoreTurnModel, turnModelSelection } from "./pi-runtime-computer-mode.js";

describe("quota checkpoint model restoration", () => {
  const original: AgentRunModel = {
    provider: "anthropic",
    id: "claude-sonnet-4-6",
    connectionId: "original-connection",
    apiKey: "fixture-key",
    resumeOnQuotaExhaustion: true,
  };

  const selection = turnModelSelection(original);

  it("resolves the original model and connection", async () => {
    const resolveFallbackModel = vi.fn().mockResolvedValue(original);

    const restored = await restoreTurnModel({ resolveFallbackModel }, selection);

    expect(resolveFallbackModel).toHaveBeenCalledWith(
      original.provider,
      original.id,
      original.connectionId,
    );
    expect(restored).toMatchObject(original);
  });

  it("accepts rotated credentials on the same connection", async () => {
    const rotated = { ...original, apiKey: "rotated-fixture-key" };

    const restored = await restoreTurnModel(
      { resolveFallbackModel: vi.fn().mockResolvedValue(rotated) },
      selection,
    );

    expect(restored.apiKey).toBe("rotated-fixture-key");
  });

  it.each([
    { connectionId: "different-connection" },
    { connectionId: undefined },
    { id: "different-model" },
    { provider: "different-provider" },
  ])("rejects a substituted target: %j", async (change) => {
    await expect(
      restoreTurnModel(
        {
          resolveFallbackModel: vi.fn().mockResolvedValue({
            ...original,
            ...change,
          }),
        },
        selection,
      ),
    ).rejects.toThrow("Pinned turn model is unavailable");
  });

  it("rejects an unavailable original connection", async () => {
    await expect(
      restoreTurnModel({ resolveFallbackModel: vi.fn().mockResolvedValue(undefined) }, selection),
    ).rejects.toThrow("Pinned turn model is unavailable");
  });
});
