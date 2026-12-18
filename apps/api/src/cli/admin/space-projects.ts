import { createThreadEvents } from "@rakazo/db";
import type { AdminCommand } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

export const spaceProjectsCommand: AdminCommand = {
  path: ["space", "projects"],
  usage: "<spaceId> enable|disable|status",
  flags: [],
  parse([spaceId, action, ...extra]) {
    if (!spaceId || extra.length || !["enable", "disable", "status"].includes(action ?? ""))
      return null;
    return async ({ prisma, realtime }) => {
      const space = await prisma.space.findUnique({
        where: { id: spaceId },
        select: { name: true },
      });
      if (!space) throw new AdminCommandError("No Space has that id");
      const enabled = await prisma.$transaction(async (tx) => {
        if (action === "status") {
          const policy = await tx.spacePolicy.findUnique({
            where: { spaceId },
            select: { allowDevWorkspaces: true },
          });
          return policy?.allowDevWorkspaces === true;
        }
        const allowDevWorkspaces = action === "enable";
        await tx.spacePolicy.upsert({
          where: { spaceId },
          create: { spaceId, allowDevWorkspaces },
          update: { allowDevWorkspaces },
        });
        if (!allowDevWorkspaces) {
          await tx.devPlanGrant.updateMany({
            where: { spaceId, status: { in: ["granted", "consumed"] } },
            data: {
              status: "invalidated",
              invalidatedAt: new Date(),
              invalidationReason: "Projects disabled for this Space.",
            },
          });
        }
        return allowDevWorkspaces;
      });
      if (action !== "status")
        await createThreadEvents(prisma, realtime).publishSpaceChange?.(spaceId, "projects");
      return {
        text: `Projects ${enabled ? "enabled" : "disabled"} for ${space.name} (${spaceId}).`,
        json: { spaceId, enabled },
      };
    };
  },
};
