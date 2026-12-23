import { randomUUID } from "node:crypto";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { expect, it } from "vitest";
import { loadAgentScratchpadContext } from "./scratchpad-context.js";

const url = process.env.DATABASE_URL;
it.skipIf(process.env.VERIFY_DATABASE !== "1" || !url)(
  "bounds scratchpad rows and keeps member notes out of shared prompts",
  async () => {
    const { prisma, pool } = createDb(url!);
    const system = asSystem(prisma);
    try {
      const { spaceId, botId, userId } = await runAsSystem("scratchpad fixture", () =>
        provisionMessagingIdentity(prisma, { provider: "test", address: randomUUID() }),
      );
      const scope = { spaceId, botId, userId };
      try {
        await system.scratchpadItem.createMany({
          data: [
            ...Array.from({ length: 41 }, (_, i) => ({
              ...scope,
              title: "open" + i,
              updatedAt: new Date(i * 1000),
            })),
            { ...scope, title: "personal", memberUserId: userId },
            { ...scope, title: "later", status: "parked" },
            { ...scope, title: "finished", status: "done", userCompletedAt: new Date(1000) },
            { ...scope, title: "future", status: "done", userCompletedAt: new Date(3000) },
          ],
        });
        const prompt = await runAsTenant({ spaceId, userId }, () =>
          loadAgentScratchpadContext({ prisma }, { spaceId, botId, userTurnAt: new Date(2000) }),
        );
        expect(prompt).toContain("open40");
        expect(prompt).toContain("1 more");
        expect(prompt).toContain("1 parked");
        expect(prompt).toContain("finished");
        expect(prompt).not.toMatch(/open0|personal|future|later/);
      } finally {
        await system.messagingIdentity.deleteMany({ where: { userId } });
        await system.organization.deleteMany({ where: { id: spaceId } });
        await system.user.deleteMany({ where: { id: userId } });
      }
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  },
);
