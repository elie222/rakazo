import { describe, expect, it, vi } from "vitest";

const validateBotModelChange = vi.fn(async () => ({ ok: true }));
vi.mock("@rakazo/adapters", () => ({ validateBotModelChange }));

const { checkedBotModelUpdate } = await import("./bot-model-update.js");

const actor = { userId: "user-1", spaceId: "space-1" };
const bot = { modelProvider: null, modelId: null, modelCredentialId: null };
const policy = (model: { provider: string; modelId: string } | null) => ({
  spacePolicy: {
    findUnique: async () =>
      model && {
        modelProvider: model.provider,
        modelId: model.modelId,
        membersCreateBots: true,
        restrictTools: false,
        allowedTools: [],
      },
  },
});

describe("checkedBotModelUpdate", () => {
  it("checks only the thinking level against a locked model, never the model again", async () => {
    await checkedBotModelUpdate(
      policy({ provider: "hosted", modelId: "locked" }) as never,
      {} as never,
      actor,
      bot,
      { thinkingLevel: "high" },
    );
    expect(validateBotModelChange).toHaveBeenLastCalledWith(
      {},
      expect.objectContaining({
        provider: "hosted",
        model: "locked",
        thinkingLevel: "high",
        current: { provider: "hosted", model: "locked", credentialId: null },
      }),
    );
  });

  it("checks the bot's own model when the Space locks none", async () => {
    await checkedBotModelUpdate(policy(null) as never, {} as never, actor, bot, {
      modelProvider: "acme",
      modelId: "fast",
    });
    expect(validateBotModelChange).toHaveBeenLastCalledWith(
      {},
      expect.objectContaining({
        provider: "acme",
        model: "fast",
        current: { provider: null, model: null, credentialId: null },
      }),
    );
  });
});
