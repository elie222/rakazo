import type { SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const storeBotWebhookKey = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/adapters", () => ({ storeBotWebhookKey }));
vi.mock("@rakazo/db", () => ({ recordSecurityEvent: vi.fn() }));

const { botWebhookKey } = await import("./bot-webhook-key.js");

const bot = { id: "bot_1", spaceId: "space_1", userId: "user_1", archivedAt: null };
const findUnique = vi.fn();
const context = {
  prisma: { bot: { findUnique } } as unknown as PrismaClient,
  secrets: {} as SecretStore,
  apiUrl: "https://app.example.test",
  signal: new AbortController().signal,
};

beforeEach(() => {
  vi.clearAllMocks();
  findUnique.mockResolvedValue(bot);
});

describe("botWebhookKey", () => {
  it("prints the published inbound address when the deployment has one", async () => {
    storeBotWebhookKey.mockResolvedValue(null);
    const result = await botWebhookKey(
      { ...context, inboundOrigin: "https://hooks.example.test" },
      "bot_1",
      false,
    );
    expect(result.json.url).toBe("https://hooks.example.test/api/v1/bots/bot_1/webhook");
  });

  it("refuses a missing or archived bot before issuing anything", async () => {
    findUnique.mockResolvedValueOnce(null);
    await expect(botWebhookKey(context, "bot_1", true)).rejects.toThrow("No bot has that id");
    findUnique.mockResolvedValueOnce({ ...bot, archivedAt: new Date() });
    await expect(botWebhookKey(context, "bot_1", true)).rejects.toThrow("archived");
    expect(storeBotWebhookKey).not.toHaveBeenCalled();
  });
});
