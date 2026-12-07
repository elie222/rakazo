import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { botTemplatesChangesScope } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "admin@rakazo.test",
  isDeploymentOwner: true,
};

const row = {
  id: "share-1",
  templateId: "shared-1",
  botId: "bot-1",
  userId: actor.userId,
  status: "pending",
  reason: null,
  version: null,
  createdAt: new Date("2027-01-01T00:00:00.000Z"),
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
};

function setup() {
  const publishSpaceChange = vi.fn(async () => {});
  const tx = {
    $executeRaw: vi.fn(async () => 0),
    bot: { findFirst: async () => bot },
    routine: { findMany: async () => [] },
    agentSkill: { findMany: async () => [] },
    botTemplateShare: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => row),
      create: vi.fn(async () => row),
      update: vi.fn(async () => ({ ...row, status: "approved", version: 1 })),
    },
  };
  const bot = {
    id: "bot-1",
    userId: actor.userId,
    name: "Digest",
    description: "",
    instructions: "Summarize the week.",
  };
  const client = createRouterClient(
    createRouter({
      prisma: {
        ...tx,
        space: { findUnique: async () => null },
        user: { findUnique: async () => ({ email: actor.email, emailVerified: true }) },
        botTemplateShare: { ...tx.botTemplateShare, findMany: async () => [] },
        $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
      },
      env: { adminEmails: [actor.email] },
      events: { publishSpaceChange },
    } as unknown as RouterDeps),
    { context: { actor } },
  );
  return { client, publishSpaceChange };
}

describe("bot template change signals", () => {
  it.each([
    [
      "sharing a bot",
      async (client: ReturnType<typeof setup>["client"]) => {
        const { fingerprint } = await client.bots.templateSharing({ botId: "bot-1" });
        await client.bots.shareTemplate({
          botId: "bot-1",
          fingerprint,
          summary: "A digest",
          sample: "Friday",
          apps: [],
        });
      },
    ],
    [
      "withdrawing a share",
      async (client: ReturnType<typeof setup>["client"]) => {
        await client.bots.unshareTemplate({ botId: "bot-1" });
      },
    ],
    [
      "reviewing a share",
      async (client: ReturnType<typeof setup>["client"]) => {
        await client.bots.reviewTemplateShare({ id: "share-1", decision: "approve" });
      },
    ],
  ])("tells every client to read the templates again after %s", async (_name, act) => {
    const { client, publishSpaceChange } = setup();

    await act(client);

    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
      botTemplatesChangesScope,
      "botTemplates",
    );
  });
});
