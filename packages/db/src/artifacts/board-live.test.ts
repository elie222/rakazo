import { SpaceChangeKind } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { describe, expect, it } from "vitest";
import { followSpaceChanges } from "../spaces/space-changes.js";
import { createBoardEvents } from "./board-live.js";

function fakeFanout() {
  const subscribers = new Map<string, Set<(payload: string) => void>>();
  return {
    publish: async (topic: string, payload: string) => {
      for (const subscriber of subscribers.get(topic) ?? []) subscriber(payload);
    },
    subscribe: (topic: string, callback: (payload: string) => void) => {
      const set = subscribers.get(topic) ?? new Set();
      set.add(callback);
      subscribers.set(topic, set);
      return Promise.resolve(async () => {
        set.delete(callback);
      });
    },
  };
}

describe("createBoardEvents", () => {
  it("does not throw without a realtime fanout", async () => {
    const events = createBoardEvents();
    await expect(events.notify("space-1")).resolves.toBeUndefined();
  });
});

it("signals a board change to the Space's app-wide stream", async () => {
  const fanout = fakeFanout();
  const changes = followSpaceChanges(fanout as never, "space-1")[Symbol.asyncIterator]();
  // The first pass yields every kind once, as on connect.
  for (let i = 0; i < SpaceChangeKind.options.length; i += 1) await changes.next();
  const next = changes.next();
  await flush();
  await createBoardEvents(fanout as never).notify("space-1");
  expect((await next).value).toBe("board");
  await changes.return?.(undefined);
});
