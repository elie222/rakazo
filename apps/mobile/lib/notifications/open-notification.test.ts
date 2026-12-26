import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import type { NavigationState } from "expo-router/react-navigation";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-notifications", () => ({
  DEFAULT_ACTION_IDENTIFIER: "expo.modules.notifications.actions.DEFAULT",
  addNotificationResponseReceivedListener: vi.fn(),
  clearLastNotificationResponse: vi.fn(),
  getLastNotificationResponse: vi.fn(),
  useLastNotificationResponse: vi.fn(),
}));
vi.mock("expo-router/react-navigation", () => ({
  CommonActions: { reset: (payload: unknown) => ({ type: "RESET", payload }) },
}));
vi.mock("../artifacts/artifact-cache-session", () => ({ artifactCacheSession: vi.fn() }));
vi.mock("../api/session", () => ({
  currentSessionGeneration: vi.fn(() => 1),
  snapshotSessionToken: vi.fn(),
}));

import * as Notifications from "expo-notifications";
import { router } from "expo-router";
import { currentSessionGeneration, snapshotSessionToken } from "../api/session";
import { artifactCacheSession } from "../artifacts/artifact-cache-session";
import { threadRouteId } from "./notification-open";
import { openNotificationResponse as openResponse } from "./open-notification";

type SessionSnapshot = Awaited<ReturnType<typeof snapshotSessionToken>>;
const signedIn = { ok: true, value: "token" } as const;
const signedOut = { ok: true, value: "" } as const;
const DEFAULT_ACTION = "expo.modules.notifications.actions.DEFAULT";
const navigation = { getRootState: vi.fn<() => NavigationState>(), dispatch: vi.fn() };

function openNotificationResponse(response: Notifications.NotificationResponse | null) {
  return openResponse(response, navigation);
}

function rootWithChatStack(routes: NavigationState["routes"]): NavigationState {
  const stack: NavigationState = {
    stale: false,
    type: "stack",
    key: "app-stack",
    index: routes.length - 1,
    routeKeySeq: routes.length,
    routeNames: [
      "index",
      "thread",
      "group-thread",
      "(settings)",
      "share",
      "new-bot",
      "new-group",
      "new-space",
    ],
    routes,
  };
  return {
    stale: false,
    type: "stack",
    key: "expo-root",
    index: 0,
    routeKeySeq: 1,
    routeNames: ["__root"],
    routes: [{ name: "__root", key: "root-slot", state: stack }],
  };
}

function settingsSheet(
  pages: (string | NavigationState["routes"][number])[],
  key = "settings",
): NavigationState["routes"][number] {
  const routes = pages.map((page) => (typeof page === "string" ? { name: page, key: page } : page));
  return {
    name: "(settings)",
    key,
    state: {
      stale: false,
      type: "stack",
      key: "settings-stack",
      index: routes.length - 1,
      routeKeySeq: routes.length,
      routeNames: routes.map(({ name }) => name),
      routes,
    },
  };
}

function tap(
  id: string,
  data: Record<string, unknown> = { botId: "bot-1", threadId: "thread-1" },
  date?: number,
) {
  return {
    actionIdentifier: DEFAULT_ACTION,
    notification: {
      ...(date === undefined ? {} : { date }),
      request: { identifier: id, content: { data } },
    },
  } as Notifications.NotificationResponse;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(currentSessionGeneration).mockReturnValue(1);
  navigation.getRootState.mockReset();
});

describe("opening a notification tap", () => {
  it("only opens a place reminder in its original device session, once", async () => {
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    vi.mocked(artifactCacheSession).mockResolvedValue("active");
    const params = { groupId: "group-1", spaceId: "space-1", messageId: "message-1" };
    const data = { ...params, kind: "placeReminder" };
    for (const reminderSession of [undefined, "old"]) {
      const stale = tap(`place-${reminderSession}`, { ...data, reminderSession });
      await expect(openNotificationResponse(stale)).resolves.toBe(false);
    }
    expect(router.push).not.toHaveBeenCalled();
    const current = tap("place-current", { ...data, reminderSession: "active" });
    await expect(openNotificationResponse(current)).resolves.toBe(true);
    await expect(openNotificationResponse(current)).resolves.toBe(false);
    expect(router.push).toHaveBeenCalledExactlyOnceWith(
      { pathname: "/group-thread", params },
      { dangerouslySingular: threadRouteId, withAnchor: true },
    );
  });

  it("opens a different chat with the list as its back route", async () => {
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    const inbox = { name: "index", key: "inbox" };
    navigation.getRootState.mockReturnValue(
      rootWithChatStack([inbox, { name: "thread", key: "prior-chat", params: { botId: "bot-2" } }]),
    );

    await expect(openNotificationResponse(tap("tap-over-other-chat"))).resolves.toBe(true);
    expect(navigation.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        target: "app-stack",
        payload: expect.objectContaining({
          index: 1,
          routes: [inbox, { name: "thread", params: { botId: "bot-1", threadId: "thread-1" } }],
        }),
      }),
    );
  });

  it("returns to the chat list after opening a notification from settings", async () => {
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    const inbox = { name: "index", key: "inbox" };
    navigation.getRootState.mockReturnValue(
      rootWithChatStack([
        inbox,
        { name: "thread", key: "prior-chat", params: { botId: "bot-2" } },
        settingsSheet(["account", "memory-note"]),
      ]),
    );

    await expect(openNotificationResponse(tap("tap-over-settings"))).resolves.toBe(true);

    expect(navigation.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "RESET",
        target: "app-stack",
        payload: expect.objectContaining({
          index: 1,
          routes: [inbox, { name: "thread", params: { botId: "bot-1", threadId: "thread-1" } }],
        }),
      }),
    );
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each([...["new-bot", "new-group", "new-space"].map((name) => ({ name, key: name }))])(
    "opens above $key without removing it",
    async (screen) => {
      vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
      navigation.getRootState.mockReturnValue(
        rootWithChatStack([
          { name: "index", key: "inbox" },
          { name: "thread", key: "prior-chat", params: { botId: "bot-2" } },
          screen,
        ]),
      );

      await expect(openNotificationResponse(tap(`tap-over-${screen.key}`))).resolves.toBe(true);

      expect(navigation.dispatch).not.toHaveBeenCalled();
      expect(router.dismissTo).not.toHaveBeenCalled();
      expect(router.push).toHaveBeenCalledExactlyOnceWith(
        { pathname: "/thread", params: { botId: "bot-1", threadId: "thread-1" } },
        { dangerouslySingular: threadRouteId },
      );
    },
  );

  it("opens a notification above the protected share picker with ordinary chat parameters", async () => {
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    navigation.getRootState.mockReturnValue(
      rootWithChatStack([
        { name: "index", key: "inbox" },
        { name: "share", key: "share" },
      ]),
    );

    await expect(openNotificationResponse(tap("tap-over-share"))).resolves.toBe(true);

    expect(navigation.dispatch).not.toHaveBeenCalled();
    expect(router.dismissTo).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledExactlyOnceWith(
      {
        pathname: "/thread",
        params: { botId: "bot-1", threadId: "thread-1" },
      },
      { dangerouslySingular: threadRouteId },
    );
  });

  it("keeps the open chat screen for a new delivery and makes Back return to the list", async () => {
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    const inbox = { name: "index", key: "inbox" };
    navigation.getRootState.mockReturnValue(
      rootWithChatStack([
        inbox,
        { name: "group-thread", key: "other-chat", params: { groupId: "bot-1" } },
        { name: "thread", key: "active-chat", params: { botId: "bot-1", readOnly: "1" } },
      ]),
    );
    const params = { botId: "bot-1", threadId: "thread-1", spaceId: "space-1" };

    await expect(openNotificationResponse(tap("active-chat", params))).resolves.toBe(true);

    expect(navigation.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "RESET",
        target: "app-stack",
        payload: expect.objectContaining({
          index: 1,
          routes: [inbox, { name: "thread", key: "active-chat", params }],
        }),
      }),
    );
    expect(router.dismissTo).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("keeps each notification's message target when opening or revisiting a chat", async () => {
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    const inbox = { name: "index", key: "inbox" };
    navigation.getRootState.mockReturnValue(rootWithChatStack([inbox]));
    const first = { botId: "bot-1", threadId: "thread-1", messageId: "message-1" };
    await expect(openNotificationResponse(tap("message-tap-1", first))).resolves.toBe(true);
    expect(navigation.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ routes: [inbox, { name: "thread", params: first }] }),
      }),
    );
    navigation.getRootState.mockReturnValue(
      rootWithChatStack([inbox, { name: "thread", key: "chat", params: first }]),
    );
    const second = { ...first, messageId: "message-2" };
    await expect(openNotificationResponse(tap("message-tap-2", second))).resolves.toBe(true);
    expect(navigation.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          routes: [inbox, { name: "thread", key: "chat", params: second }],
        }),
      }),
    );
  });

  it("keeps a group opened by a deep link and adds a chat-list back route", async () => {
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    const params = { groupId: "group-1", threadId: "thread-2" };
    const group = { name: "group-thread", key: "active-group", params };
    navigation.getRootState.mockReturnValue(rootWithChatStack([group]));

    await expect(openNotificationResponse(tap("active-group", params))).resolves.toBe(true);

    expect(navigation.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        target: "app-stack",
        payload: expect.objectContaining({ index: 1, routes: [{ name: "index" }, group] }),
      }),
    );
  });

  it("opens a signed-in tap once when the cold start and the listener both see it", async () => {
    let release!: Deferred<SessionSnapshot>;
    vi.mocked(snapshotSessionToken).mockImplementation(() => {
      release = deferred<SessionSnapshot>();
      return release.promise;
    });
    const response = tap("tap-signed-in");
    const first = openNotificationResponse(response);
    const second = openNotificationResponse(response);
    release.resolve(signedIn);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(router.dismissTo).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(
      { pathname: "/thread", params: { botId: "bot-1", threadId: "thread-1" } },
      { dangerouslySingular: threadRouteId, withAnchor: true },
    );
    expect(Notifications.clearLastNotificationResponse).not.toHaveBeenCalled();
  });

  it("keeps an opened tap claimed if clearing the native response fails", async () => {
    const response = tap("tap-cleanup");
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(response);
    vi.mocked(Notifications.clearLastNotificationResponse).mockImplementationOnce(() => {
      throw new Error("Native cleanup failed");
    });

    const opened = await openNotificationResponse(response);
    await openNotificationResponse(response);

    expect(router.push).toHaveBeenCalledTimes(1);
    expect(opened).toBe(true);
  });

  it("drops a signed-out tap so a later cold start cannot replay it", async () => {
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedOut);
    const response = tap("tap-signed-out", {
      botId: "bot-1",
      threadId: "thread-1",
      spaceId: "space-2",
    });
    vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(response);
    await expect(openNotificationResponse(response)).resolves.toBe(false);
    expect(router.dismissTo).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1);

    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    await expect(openNotificationResponse(response)).resolves.toBe(true);
    expect(router.push).toHaveBeenCalledTimes(1);
  });

  it.each(["original delivery is last", "newer delivery is last", "session read rejects"])(
    "drops a tap spanning a session change when the %s",
    async (scenario) => {
      const token = deferred<SessionSnapshot>();
      vi.mocked(snapshotSessionToken).mockReturnValueOnce(token.promise);
      const id = `tap-session-change-${scenario}`;
      const older = tap(id, { botId: "bot-1", deliveryId: "old" });
      const newer = tap(id, { botId: "bot-2", deliveryId: "new" });
      vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(older);
      const pending = openNotificationResponse(older);

      vi.mocked(currentSessionGeneration).mockReturnValue(2);
      const hasNewerDelivery = scenario === "newer delivery is last";
      if (hasNewerDelivery)
        vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(newer);
      if (scenario === "session read rejects") token.reject(new Error("locked"));
      else token.resolve(signedIn);
      await expect(pending).resolves.toBe(false);
      expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(
        hasNewerDelivery ? 0 : 1,
      );
      expect(router.push).not.toHaveBeenCalled();
      expect(navigation.dispatch).not.toHaveBeenCalled();

      vi.mocked(snapshotSessionToken).mockResolvedValue({ ok: true, value: "new-session" });
      await expect(openNotificationResponse(older)).resolves.toBe(false);
      await expect(openNotificationResponse(newer)).resolves.toBe(true);
      expect(router.push).toHaveBeenCalledTimes(1);
    },
  );

  const legacyDate = 1_700_000_000.25;
  it.each([
    { label: "later legacy delivery", data: {}, date: legacyDate + 0.25 },
    { label: "modern delivery", data: { deliveryId: String(legacyDate) }, date: legacyDate },
  ])(
    "keeps a $label tappable when the prior legacy tap spans a session change",
    async ({ data, date }) => {
      const id = `thread-reused-${date}`;
      const target = { botId: "bot-1", threadId: id };
      const older = tap(id, target, legacyDate);
      const newer = tap(id, { ...target, ...data }, date);
      const token = deferred<SessionSnapshot>();
      vi.mocked(snapshotSessionToken).mockReturnValueOnce(token.promise);
      const pending = openNotificationResponse(older);
      vi.mocked(currentSessionGeneration).mockReturnValue(2);
      vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(newer);
      token.resolve({ ok: true, value: "old-session" });

      await expect(pending).resolves.toBe(false);
      await expect(openNotificationResponse(tap(id, target, legacyDate))).resolves.toBe(false);
      expect(Notifications.clearLastNotificationResponse).not.toHaveBeenCalled();
      expect(router.push).not.toHaveBeenCalled();

      vi.mocked(snapshotSessionToken).mockResolvedValue({ ok: true, value: "new-session" });
      await expect(openNotificationResponse(newer)).resolves.toBe(true);
      expect(router.push).toHaveBeenCalledExactlyOnceWith(
        { pathname: "/thread", params: target },
        { dangerouslySingular: threadRouteId, withAnchor: true },
      );
      expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1);
      await expect(openNotificationResponse(newer)).resolves.toBe(false);
    },
  );

  it.each([
    ["missing and zero dates", undefined, 0],
    ["negative and infinite dates", -1, Number.POSITIVE_INFINITY],
    ["equal positive dates", 42, 42],
  ] as const)("suppresses an interrupted legacy delivery with %s", async (label, first, next) => {
    const id = `ambiguous-${label}`;
    const token = deferred<SessionSnapshot>();
    vi.mocked(snapshotSessionToken).mockReturnValueOnce(token.promise);
    const pending = openNotificationResponse(tap(id, undefined, first));
    vi.mocked(currentSessionGeneration).mockReturnValue(2);
    const repeated = tap(id, undefined, next);
    vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(repeated);
    token.resolve({ ok: true, value: "old-session" });

    await expect(pending).resolves.toBe(false);
    await expect(openNotificationResponse(repeated)).resolves.toBe(false);
    expect(snapshotSessionToken).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
  });

  it("leaves the last response in place when the tap cannot be opened", async () => {
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedOut);
    await expect(openNotificationResponse(null)).resolves.toBe(false);
    await expect(openNotificationResponse(tap("tap-empty", { kind: "completion" }))).resolves.toBe(
      false,
    );
    expect(Notifications.clearLastNotificationResponse).not.toHaveBeenCalled();
  });

  it.each(["unreadable store", "rejected read"])(
    "retains the current session's tap for a retry after a %s",
    async (scenario) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const response = tap(`tap-${scenario}`);
      vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(response);
      if (scenario === "unreadable store") {
        vi.mocked(snapshotSessionToken).mockResolvedValueOnce({ ok: false });
      } else {
        vi.mocked(snapshotSessionToken).mockRejectedValueOnce(
          new Error("synthetic-private-detail"),
        );
      }

      await expect(openNotificationResponse(response)).resolves.toBe(false);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        scenario === "unreadable store"
          ? "Could not read the session for a notification tap"
          : "The session read unexpectedly failed for a notification tap",
      );
      expect(router.push).not.toHaveBeenCalled();
      expect(Notifications.clearLastNotificationResponse).not.toHaveBeenCalled();

      vi.mocked(snapshotSessionToken).mockResolvedValueOnce(signedIn);
      await expect(openNotificationResponse(response)).resolves.toBe(true);
      expect(router.push).toHaveBeenCalledTimes(1);
      expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1);
    },
  );

  it("discards a tap that became retryable before the session changed", async () => {
    vi.spyOn(console, "warn").mockImplementationOnce(() => {});
    const response = tap("tap-retry-after-session-change");
    vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(response);
    vi.mocked(snapshotSessionToken).mockResolvedValueOnce({ ok: false });

    await expect(openNotificationResponse(response)).resolves.toBe(false);
    expect(Notifications.clearLastNotificationResponse).not.toHaveBeenCalled();

    vi.mocked(currentSessionGeneration).mockReturnValue(2);
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    await expect(openNotificationResponse(response)).resolves.toBe(false);
    expect(snapshotSessionToken).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
    expect(navigation.dispatch).not.toHaveBeenCalled();
    expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1);
  });

  it("leaves a newer last response in place when an older signed-out tap is rejected", async () => {
    let release!: Deferred<SessionSnapshot>;
    vi.mocked(snapshotSessionToken).mockImplementation(() => {
      release = deferred<SessionSnapshot>();
      return release.promise;
    });
    const older = tap("tap-older");
    const newer = tap("tap-newer", { botId: "bot-2", threadId: "thread-2" });
    vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(older);
    const pending = openNotificationResponse(older);
    vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(newer);
    release.resolve(signedOut);
    await expect(pending).resolves.toBe(false);
    expect(Notifications.clearLastNotificationResponse).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();

    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    await expect(openNotificationResponse(newer)).resolves.toBe(true);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(
      { pathname: "/thread", params: { botId: "bot-2", threadId: "thread-2" } },
      { dangerouslySingular: threadRouteId, withAnchor: true },
    );
  });

  it("treats two deliveries that share a request identifier as different taps", async () => {
    const releases: Array<(session: SessionSnapshot) => void> = [];
    vi.mocked(snapshotSessionToken).mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(resolve);
        }),
    );
    const shared = { botId: "bot-1", threadId: "thread-1" };
    const older = tap("thread-shared-out", { ...shared, deliveryId: "delivery-out-1" });
    const newer = tap("thread-shared-out", { ...shared, deliveryId: "delivery-out-2" });
    vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(older);
    const pendingOlder = openNotificationResponse(older);
    vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(newer);
    const pendingNewer = openNotificationResponse(newer);

    releases[0]?.(signedOut);
    await expect(pendingOlder).resolves.toBe(false);
    expect(Notifications.clearLastNotificationResponse).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();

    releases[1]?.(signedIn);
    await expect(pendingNewer).resolves.toBe(true);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1);
  });

  it("opens both signed-in deliveries that share a request identifier", async () => {
    const releases: Array<(session: SessionSnapshot) => void> = [];
    vi.mocked(snapshotSessionToken).mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(resolve);
        }),
    );
    const shared = { botId: "bot-1", threadId: "thread-1" };
    const first = tap("thread-shared-in", { ...shared, deliveryId: "delivery-in-1" });
    const second = tap("thread-shared-in", { ...shared, deliveryId: "delivery-in-2" });
    vi.mocked(Notifications.getLastNotificationResponse).mockReturnValue(second);
    const pendingFirst = openNotificationResponse(first);
    const pendingSecond = openNotificationResponse(second);
    releases[0]?.(signedIn);
    releases[1]?.(signedIn);
    await expect(pendingFirst).resolves.toBe(true);
    await expect(pendingSecond).resolves.toBe(true);
    expect(router.push).toHaveBeenCalledTimes(2);
    expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1);
  });

  it("opens one shared-identifier delivery only once", async () => {
    vi.mocked(snapshotSessionToken).mockResolvedValue(signedIn);
    const data = { botId: "bot-1", threadId: "thread-1", deliveryId: "delivery-once" };
    await expect(openNotificationResponse(tap("thread-shared-once", data, 10))).resolves.toBe(true);
    await expect(openNotificationResponse(tap("thread-shared-once", data, 11))).resolves.toBe(
      false,
    );
    expect(router.push).toHaveBeenCalledTimes(1);
  });
});
