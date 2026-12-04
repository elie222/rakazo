import type { Actor } from "@rakazo/contracts";
import type { Prisma } from "../database/client.js";
import { IsolationError } from "../database/scope.js";
import { lockSpaceForContentCreation } from "../spaces/spaces.js";
import { visibleSectionTarget } from "./bot-visibility.js";

/**
 * The Space's section with this name, created when there is none yet, for a bot or group the
 * actor can see. Takes the Space's content lock, so call it before any group or bot row lock.
 */
export async function findOrCreateBotSectionInTx(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: { botId?: string; groupId?: string; name: string },
) {
  const target = await visibleSectionTarget(tx, actor, input);
  if (!target) throw new IsolationError();

  // Sections belong to the space: a name another member already used is the same section.
  await lockSpaceForContentCreation(tx, actor);
  const section =
    (await tx.botSection.findFirst({
      where: { spaceId: actor.spaceId, name: input.name },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    })) ??
    (await tx.botSection.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name: input.name,
        position:
          ((
            await tx.botSection.aggregate({
              where: { spaceId: actor.spaceId },
              _max: { position: true },
            })
          )._max.position ?? -1) + 1,
      },
    }));
  return { target, section };
}
