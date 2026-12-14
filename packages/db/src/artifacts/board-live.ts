import type { RealtimeFanout } from "@autobots/adapter-kit";
import type { BoardEvent } from "@autobots/contracts";
import { bestEffort } from "@autobots/logging";
import { publishSpaceChange } from "../spaces/space-changes.js";

/** A transient "this board changed" signal. Clients refetch the list on any frame. */
export interface BoardEvents {
  notify(spaceId: string, change?: { boardId?: string; ticketId?: string }): Promise<void>;
  follow(spaceId: string, signal?: AbortSignal): AsyncGenerator<BoardEvent>;
}

export function boardEventTopic(spaceId: string): string {
  return `board:${spaceId}`;
}

/** Without a realtime fanout the notifier does nothing and the stream stays open and empty. */
export function createBoardEvents(realtime?: RealtimeFanout): BoardEvents {
  return {
    async notify(spaceId, change) {
      await publishSpaceChange(realtime, spaceId, "board");
      // compat-shim(after v0.20.0): already-open web clients still follow the dedicated board stream.
      const payload: BoardEvent = {
        spaceId,
        ...(change?.boardId ? { boardId: change.boardId } : {}),
        ...(change?.ticketId ? { ticketId: change.ticketId } : {}),
        createdAt: new Date().toISOString(),
      };
      if (realtime)
        await bestEffort(
          "legacy board signal",
          realtime.publish(boardEventTopic(spaceId), JSON.stringify(payload)),
        );
    },
    async *follow(spaceId, signal) {
      const queue: BoardEvent[] = [];
      const waiters = new Set<() => void>();
      const push = (event: BoardEvent) => {
        queue.push(event);
        for (const wake of [...waiters]) wake();
      };
      const unsubscribe = realtime
        ? await realtime
            .subscribe(boardEventTopic(spaceId), (payload) => {
              let change: { boardId?: string; ticketId?: string } = {};
              try {
                change = JSON.parse(payload) as typeof change;
              } catch {
                change = {};
              }
              push({
                spaceId,
                ...(change.boardId ? { boardId: change.boardId } : {}),
                ...(change.ticketId ? { ticketId: change.ticketId } : {}),
                createdAt: new Date().toISOString(),
              });
            })
            .catch(() => async () => {})
        : async () => {};
      try {
        while (!signal?.aborted) {
          const next = queue.shift();
          if (next) {
            yield next;
            continue;
          }
          await new Promise<void>((resolve) => {
            const wake = () => {
              waiters.delete(wake);
              signal?.removeEventListener("abort", wake);
              resolve();
            };
            waiters.add(wake);
            signal?.addEventListener("abort", wake, { once: true });
            if (signal?.aborted) wake();
          });
        }
      } finally {
        waiters.clear();
        await unsubscribe();
      }
    },
  };
}
