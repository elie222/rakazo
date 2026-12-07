import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { botTemplatesChangesScope } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const share = vi.hoisted(() => ({
  id: "share-1",
  status: "pending" as const,
  reason: null,
  createdAt: "2027-01-01T00:00:00.000Z",
  template: {
    name: "Digest",
    summary: "A digest",
    sample: "Friday",
    description: "",
    instructions: "Summarize the week.",
    skills: [],
    routines: [],
    apps: [],
  },
}));

vi.mock("../auth/admins.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth/admins.js")>()),
  requireAdmin: vi.fn(async () => {}),
}));
vi.mock("../bots/bot-template-shares.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bots/bot-template-shares.js")>()),
  shareBotTemplate: vi.fn(async () => share),
  unshareBotTemplate: vi.fn(async () => ({ ok: true as const })),
  reviewBotTemplateShare: vi.fn(async () => share),
}));

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};

function clientWith(publishSpaceChange: () => Promise<void>) {
  return createRouterClient(
    createRouter({
      prisma: { space: { findUnique: async () => null } },
      env: { adminEmails: [] },
      events: { publishSpaceChange },
    } as unknown as RouterDeps),
    { context: { actor } },
  );
}

describe("bot template change signals", () => {
  it.each([
    [
      "sharing a bot",
      (client: ReturnType<typeof clientWith>) =>
        client.bots.shareTemplate({
          botId: "bot-1",
          fingerprint: "seen",
          summary: "A digest",
          sample: "Friday",
          apps: [],
        }),
    ],
    [
      "withdrawing a share",
      (client: ReturnType<typeof clientWith>) => client.bots.unshareTemplate({ botId: "bot-1" }),
    ],
    [
      "reviewing a share",
      (client: ReturnType<typeof clientWith>) =>
        client.bots.reviewTemplateShare({ id: "share-1", decision: "approve" }),
    ],
  ])("tells every client to read the templates again after %s", async (_name, act) => {
    const publishSpaceChange = vi.fn(async () => {});

    await act(clientWith(publishSpaceChange));

    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
      botTemplatesChangesScope,
      "botTemplates",
    );
  });
});
