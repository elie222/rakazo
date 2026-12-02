import { MediaGenerationError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { FakeMediaGenerationProvider } from "../media/media-generation-provider.js";
import type { BotAvatarGenerationDeps } from "./bot-avatar-generation.js";
import { generateBotAvatar } from "./bot-avatar-generation.js";

const scope = { userId: "owner", spaceId: "space" };
const bot = { id: "bot", name: "Luna", description: "" };

function deps(mediaGeneration?: FakeMediaGenerationProvider): BotAvatarGenerationDeps {
  return {
    prisma: {
      userModelCredential: { findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
      userModelRoleChoice: { findMany: vi.fn().mockResolvedValue([]) },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      deploymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as BotAvatarGenerationDeps["prisma"],
    secretStore: { load: vi.fn() },
    mediaGeneration,
  };
}

const generate = (provider?: FakeMediaGenerationProvider) =>
  generateBotAvatar(deps(provider), scope, bot, "an owl", new AbortController().signal);

describe("generateBotAvatar", () => {
  it("refuses with a stable code when no image model is set up", async () => {
    await expect(generate()).rejects.toMatchObject({ code: "media_unavailable" });
  });

  it("tells the member a busy model is temporary", async () => {
    const provider = new FakeMediaGenerationProvider();
    provider.generateImage = async () => {
      throw new MediaGenerationError("rate_limit");
    };
    await expect(generate(provider)).rejects.toMatchObject({ kind: "TOO_MANY_REQUESTS" });
  });
});
