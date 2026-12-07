import { createRouterClient } from "@orpc/server";
import type { Actor, ChatAlert } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const unpausedSpace = { findUnique: async () => null };

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};

const alert: ChatAlert = {
  kind: "completion",
  title: "Scout finished",
  body: "The report is ready.",
  spaceId: "space-1",
  botId: "bot-1",
  threadId: "thread-1",
};

describe("notifications.subscribe", () => {
  it("streams the user's alerts for this space only", async () => {
    const controller = new AbortController();
    const followChatAlerts = vi.fn(async function* () {
      yield { ...alert, spaceId: "space-2", body: "Another space" };
      yield alert;
    });
    const client = createRouterClient(
      createRouter({
        prisma: { space: unpausedSpace },
        events: { followChatAlerts },
      } as unknown as RouterDeps),
      { context: { actor, signal: controller.signal } },
    );
    try {
      const iterator = (await client.notifications.subscribe())[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toEqual({ type: "alert", alert });
      expect(followChatAlerts).toHaveBeenCalledWith(
        actor.userId,
        actor.spaceId,
        expect.any(AbortSignal),
      );
    } finally {
      controller.abort();
    }
  });

  it("interleaves roster signals with alerts on the same stream", async () => {
    const controller = new AbortController();
    const roster = deferred();
    const followChatAlerts = vi.fn(async function* (
      _userId: string,
      _spaceId: string,
      signal: AbortSignal,
    ) {
      await roster.promise;
      yield alert;
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
    });
    const followRosterChanges = vi.fn(async function* () {
      yield { own: true };
      roster.resolve();
      await flush();
      yield { own: false };
    });
    const client = createRouterClient(
      createRouter({
        prisma: { space: unpausedSpace },
        events: { followChatAlerts, followRosterChanges },
      } as unknown as RouterDeps),
      { context: { actor, signal: controller.signal } },
    );
    try {
      const iterator = (await client.notifications.subscribe())[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toEqual({ type: "roster", own: true });
      expect((await iterator.next()).value).toEqual({ type: "alert", alert });
      expect((await iterator.next()).value).toEqual({ type: "roster", own: false });
      expect(followRosterChanges).toHaveBeenCalledWith(actor.userId, expect.any(AbortSignal));
    } finally {
      controller.abort();
    }
  });

  it("keeps streaming alerts for half a minute after roster signals fail, then ends", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const followChatAlerts = vi.fn(async function* () {
      await flush();
      yield alert;
    });
    const followRosterChanges = vi.fn(async function* (): AsyncGenerator<{ own: boolean }> {
      await Promise.reject(new Error("roster lookup failed"));
      yield { own: false };
    });
    const client = createRouterClient(
      createRouter({
        prisma: { space: unpausedSpace },
        events: { followChatAlerts, followRosterChanges },
      } as unknown as RouterDeps),
      { context: { actor, signal: controller.signal } },
    );
    try {
      const iterator = (await client.notifications.subscribe())[Symbol.asyncIterator]();
      const first = iterator.next();
      await vi.advanceTimersByTimeAsync(0);
      expect((await first).value).toEqual({ type: "alert", alert });
      let ended = false;
      const drained = (async () => {
        try {
          while (!(await iterator.next()).done);
        } finally {
          ended = true;
        }
      })();
      drained.catch(() => {});
      await vi.advanceTimersByTimeAsync(29_000);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(drained).rejects.toThrow("roster lookup failed");
    } finally {
      controller.abort();
      vi.useRealTimers();
    }
  });

  it("requires a signed-in user", async () => {
    const client = createRouterClient(createRouter({} as unknown as RouterDeps), {
      context: { actor: null },
    });
    await expect(client.notifications.subscribe()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});
