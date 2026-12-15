import { createRouterClient } from "@orpc/server";
import type { Actor, ChatAlert } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { desktopPresence } from "../account/desktop-push.js";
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
        undefined,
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

describe("desktop push", () => {
  it("keeps pushes enabled through heartbeats until the listener reconnects", async () => {
    const markDesktopLive = vi.fn(async () => {});
    const presence = desktopPresence(
      {
        env: { desktopPushEnabled: true },
        pushTokens: { markDesktopLive },
      } as unknown as RouterDeps,
      { actor, sessionId: "session-1" },
      true,
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    async function* frames() {
      await presence.onListening?.(true);
      yield "alert";
      await presence.onListening?.(false);
      now.mockReturnValue(130_000);
      yield "heartbeat";
      await presence.onListening?.(true);
      yield "alert";
    }
    try {
      const stream = presence.follow(frames())[Symbol.asyncIterator]();
      await stream.next();
      await stream.next();
      expect(markDesktopLive).toHaveBeenCalledTimes(2);
      expect(markDesktopLive).toHaveBeenLastCalledWith(
        "user-1",
        "session-1",
        null,
        expect.any(Date),
      );
      await stream.next();
      expect(markDesktopLive).toHaveBeenLastCalledWith(
        "user-1",
        "session-1",
        expect.objectContaining({ spaceId: "space-1" }),
        undefined,
      );
      await stream.return?.();
    } finally {
      now.mockRestore();
    }
  });

  it("marks this session's desktop app live for the Space while the stream is open", async () => {
    const controller = new AbortController();
    const markDesktopLive = vi.fn(async () => {});
    const followChatAlerts = vi.fn(async function* (_user, _space, _signal, onListening) {
      expect(markDesktopLive).not.toHaveBeenCalled();
      await onListening(true);
      yield alert;
    });
    const client = createRouterClient(
      createRouter({
        prisma: { space: unpausedSpace },
        events: { followChatAlerts },
        pushTokens: { markDesktopLive },
        env: { desktopPushEnabled: true },
      } as unknown as RouterDeps),
      { context: { actor, sessionId: "session-1", signal: controller.signal } },
    );
    const iterator = (await client.notifications.subscribe({ desktopAlerts: true }))[
      Symbol.asyncIterator
    ]();
    await iterator.next();
    expect(markDesktopLive).toHaveBeenCalledWith(
      "user-1",
      "session-1",
      { spaceId: "space-1", since: expect.any(Date), until: expect.any(Date) },
      undefined,
    );
    await iterator.return?.(undefined);
    // Clearing names the mark this stream wrote, so it cannot clear a newer stream's.
    const [, , liveMark] = markDesktopLive.mock.calls[0] as unknown as [
      string,
      string,
      { until: Date },
    ];
    expect(markDesktopLive).toHaveBeenLastCalledWith("user-1", "session-1", null, liveMark.until);
    controller.abort();
  });

  it("keeps streaming busy alerts while a live mark renewal is pending", async () => {
    const controller = new AbortController();
    const renewal = deferred();
    const markDesktopLive = vi
      .fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => renewal.promise);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const followChatAlerts = vi.fn(async function* (_user, _space, _signal, onListening) {
      expect(markDesktopLive).not.toHaveBeenCalled();
      await onListening(true);
      yield alert;
      now += 21_000;
      yield alert;
    });
    const client = createRouterClient(
      createRouter({
        prisma: { space: unpausedSpace },
        events: { followChatAlerts },
        pushTokens: { markDesktopLive },
        env: { desktopPushEnabled: true },
      } as unknown as RouterDeps),
      { context: { actor, sessionId: "session-1", signal: controller.signal } },
    );
    try {
      const iterator = (await client.notifications.subscribe({ desktopAlerts: true }))[
        Symbol.asyncIterator
      ]();
      await iterator.next();
      const received = vi.fn();
      const next = iterator.next().then(received);
      await flush();
      expect(received).toHaveBeenCalledOnce();
      await next;
      const live = markDesktopLive.mock.calls.filter((call) => (call as unknown[])[2] !== null);
      expect(live).toHaveLength(2);
    } finally {
      renewal.resolve();
      controller.abort();
      vi.restoreAllMocks();
    }
  });

  it.each([true, false])(
    "ignores streams without a desktop alert handler (push enabled: %s)",
    async (enabled) => {
      const controller = new AbortController();
      const markDesktopLive = vi.fn(async () => {});
      const client = createRouterClient(
        createRouter({
          prisma: { space: unpausedSpace },
          events: {
            followChatAlerts: async function* (
              _user: string,
              _space: string,
              _signal: AbortSignal,
              onListening?: (on: boolean) => void,
            ) {
              onListening?.(true);
              yield alert;
            },
          },
          pushTokens: { markDesktopLive },
          env: { desktopPushEnabled: enabled },
        } as unknown as RouterDeps),
        { context: { actor, sessionId: "session-1", signal: controller.signal } },
      );
      await (await client.notifications.subscribe(enabled ? undefined : { desktopAlerts: true }))
        [Symbol.asyncIterator]()
        .next();
      expect(markDesktopLive).not.toHaveBeenCalled();
      controller.abort();
    },
  );

  it("registers a token only when the server can push to desktops", async () => {
    const saveDesktop = vi.fn(async () => true);
    const token = "c".repeat(64);
    const enabled = createRouterClient(
      createRouter({
        prisma: { space: unpausedSpace },
        pushTokens: { saveDesktop },
        env: { desktopPushEnabled: true },
      } as unknown as RouterDeps),
      { context: { actor, sessionId: "session-1" } },
    );
    await expect(enabled.notifications.registerDesktopPush({ token })).resolves.toEqual({
      ok: true,
    });
    expect(saveDesktop).toHaveBeenCalledWith("user-1", token, "session-1");
    // A registration that lost a race with sign-out answers as signed out.
    saveDesktop.mockResolvedValueOnce(false);
    await expect(enabled.notifications.registerDesktopPush({ token })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    const disabled = createRouterClient(
      createRouter({
        prisma: { space: unpausedSpace },
        pushTokens: { saveDesktop },
        env: {},
      } as unknown as RouterDeps),
      { context: { actor, sessionId: "session-1" } },
    );
    await expect(disabled.notifications.registerDesktopPush({ token })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});
