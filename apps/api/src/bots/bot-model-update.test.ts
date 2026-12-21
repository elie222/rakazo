import { describe, expect, it, vi } from "vitest";
import { validateBotModelUpdate } from "./bot-model-update.js";

vi.mock("@rakazo/adapters", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  validateBotModelChange: async () => ({ ok: true }),
  listPiCatalog: () => [
    { provider: "anthropic", id: "claude-opus", label: "Opus" },
    // A declared custom vision model is listed under its raw ID.
    {
      provider: "openai-compatible",
      id: "acme-private-vision",
      label: "acme-private-vision",
      placeholder: true,
    },
  ],
}));

const prisma = { spacePolicy: { findUnique: async () => null } };
const actor = { userId: "user-1", spaceId: "space-1" };
const existing = {
  modelProvider: "openai",
  modelId: "gpt",
  modelCredentialId: null,
  thinkingLevel: null,
};

async function modelChangeTo(modelProvider: string, modelId: string) {
  const result = await validateBotModelUpdate(prisma as never, {} as never, actor, existing, {
    modelProvider,
    modelId,
  });
  return result.modelChange;
}

describe("model change notice", () => {
  it("names a catalog model", async () => {
    await expect(modelChangeTo("anthropic", "claude-opus")).resolves.toEqual({
      kind: "model_change",
      name: "Opus",
    });
  });

  it("keeps a placeholder entry's raw ID out of the shared notice", async () => {
    await expect(modelChangeTo("openai-compatible", "acme-private-vision")).resolves.toStrictEqual({
      kind: "model_change",
    });
  });
});
