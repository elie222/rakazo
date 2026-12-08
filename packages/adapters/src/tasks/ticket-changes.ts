import type { JobPublisher } from "@rakazo/adapter-kit";
import type { LabFeature } from "@rakazo/contracts";
import type { BoardEvents, PrismaClient } from "@rakazo/db";
import { wakeTicketAssignee } from "./ticket-wake.js";

/** Without a `ticketId` the change is to the board itself, such as its fields. */
export type TicketChange = {
  spaceId: string;
  boardId: string;
  ticketId?: string;
  assigneeBotId?: string | null;
  wakeAssignee?: boolean;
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
    if (change.wakeAssignee && change.assigneeBotId && change.ticketId) {
      await wakeTicketAssignee(deps, {
        spaceId: change.spaceId,
        ticketId: change.ticketId,
        botId: change.assigneeBotId,
      });
    }
  };
}
