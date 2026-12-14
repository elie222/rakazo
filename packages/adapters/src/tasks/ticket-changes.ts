import type { JobPublisher } from "@autobots/adapter-kit";
import type { LabFeature } from "@autobots/contracts";
import type { BoardEvents, PrismaClient } from "@autobots/db";
import { wakeTicketAssignee } from "./ticket-wake.js";

export type TicketChange = {
  spaceId: string;
  boardId: string;
  ticketId: string;
  assigneeBotId: string | null;
  wakeAssignee: boolean;
};
export type TicketChangeNotifier = (change: TicketChange) => Promise<void>;

export function createTicketChangeNotifier(deps: {
  boardEvents: BoardEvents;
  prisma: PrismaClient;
  jobs: JobPublisher;
  deploymentLabs?: readonly LabFeature[];
}): TicketChangeNotifier {
  return async (change) => {
    await deps.boardEvents.notify(change.spaceId, {
      boardId: change.boardId,
      ticketId: change.ticketId,
    });
    if (change.wakeAssignee && change.assigneeBotId) {
      await wakeTicketAssignee(deps, {
        spaceId: change.spaceId,
        ticketId: change.ticketId,
        botId: change.assigneeBotId,
      });
    }
  };
}
