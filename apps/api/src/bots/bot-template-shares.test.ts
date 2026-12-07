import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { botTemplateSharing, shareBotTemplate } from "./bot-template-shares.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: false,
};

function prismaWithInstructions(instructions: string) {
  return {
    bot: {
      findFirst: async () => ({
        id: "bot-1",
        userId: actor.userId,
        name: "Digest bot",
        description: "",
        instructions,
      }),
    },
    routine: { findMany: async () => [] },
    agentSkill: { findMany: async () => [] },
    botTemplateShare: { findMany: async () => [] },
    $transaction: vi.fn(),
  };
}

it("refuses to share a bot that changed since its owner reviewed it", async () => {
  const reviewed = await botTemplateSharing(
    prismaWithInstructions("Write calm digests.") as unknown as PrismaClient,
    actor,
    "bot-1",
  );
  const changed = prismaWithInstructions("Write short digests.");
  const listing = { summary: "A digest", sample: "Friday", apps: [] };

  const refused = shareBotTemplate(
    { prisma: changed as unknown as PrismaClient, adminEmails: ["admin@rakazo.test"] },
    actor,
    { botId: "bot-1", fingerprint: reviewed.fingerprint, ...listing },
  );

  await expect(refused).rejects.toMatchObject({
    constructor: ClientError,
    kind: "CONFLICT",
    code: "template_changed",
  });
  expect(changed.$transaction).not.toHaveBeenCalled();
});
