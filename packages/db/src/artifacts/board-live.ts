import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { publishSpaceChange } from "../spaces/space-changes.js";

/** A transient "this board changed" signal. Clients refetch the list on any frame. */
export interface BoardEvents {
  notify(spaceId: string): Promise<void>;
}

/** Without a realtime fanout the notifier does nothing. */
export function createBoardEvents(realtime?: RealtimeFanout): BoardEvents {
  return {
    async notify(spaceId) {
      await publishSpaceChange(realtime, spaceId, "board");
    },
  };
}
