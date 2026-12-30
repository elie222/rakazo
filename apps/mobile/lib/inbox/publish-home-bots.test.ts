import { isServerUnreachable } from "@rakazo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectedSpaceId, subscribeSessionRejected } from "../api/api";
import {
  loadApiBase,
  loadOrganizationSpaces,
  subscribeConfirmedSpaceSwitch,
} from "../api/api-server";
import {
  deferredFetch,
  jsonResponse,
  mockSecureStore,
  rpcErrorResponse,
} from "../api/api-test-helpers";
import { restoreSessionToken } from "../api/session";
import { queryClient } from "../query/query";
import { organizationSwitchEpoch } from "../spaces/organizations";
import {
  beginHomeBotsRead,
  invalidateHomeBotsForSpace,
  publishHomeBots,
  selectWidgetSpace,
} from "./publish-home-bots";

const setHomeBots = vi.hoisted(() => vi.fn());
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: (name: string) =>
    name === "RakazoNotifications" ? { setHomeBots } : null,
}));

vi.mock("../notifications/live-notifications", () => ({
  resumeLiveNotifications: vi.fn(async () => undefined),
  stopLiveNotifications: vi.fn(async () => undefined),
}));
vi.mock("../api/network-cache", () => ({ clearNetworkCache: vi.fn() }));
vi.mock("../settings/ai-consent", () => ({
  promptAiConsent: vi.fn(),
  promptPageRevisionConsent: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("widget destinations", () => {
  const team = {
    id: "team",
    paused: false,
    inHomeOrganization: true,
    bots: [{ id: "planner", name: "Planner", color: "#abc", status: "idle" }],
  };
  async function start(space: string) {
    const store = new Map([
      ["rakazo.session_token", "session"],
      ["rakazo.space_id", space],
    ]);
    mockSecureStore(store);
    await restoreSessionToken("session");
    await loadApiBase();
    queryClient.clear();
    return store;
  }
  it("keeps the roster within an organization but clears it immediately on entering a guest chat", () => {
    setHomeBots.mockClear();
    const current = {
      id: "work",
      name: "Work",
      bots: [],
      groups: [],
      botSections: [],
      externalConversations: [],
      isDefault: false,
      hasContent: false,
      inHomeOrganization: true,
    };
    const spaces = [
      current,
      { ...current, id: "team" },
      { ...current, id: "guest", inHomeOrganization: false },
    ];
    publishHomeBots({ current, spaces, firstBotDue: false });
    invalidateHomeBotsForSpace("team");
    expect(setHomeBots).toHaveBeenCalledTimes(1);
    invalidateHomeBotsForSpace("guest");
    expect(setHomeBots).toHaveBeenLastCalledWith(null);
  });

  it("can switch to the installed Page's Space even when it has no home bots", async () => {
    const store = await start("work");
    const empty = { ...team, bots: [] };
    vi.stubGlobal("fetch", async (url: string) =>
      String(url).endsWith("/organizations/list")
        ? jsonResponse({ json: { organizations: [] } })
        : jsonResponse({ json: { current: empty, spaces: [empty] } }),
    );
    expect(await selectWidgetSpace("team", null, new AbortController().signal)).toBe(true);
    expect(store.get("rakazo.space_id")).toBe("team");
  });

  it("remembers a paused space on a cold widget switch and publishes the destination roster", async () => {
    const store = await start("work");
    const epoch = organizationSwitchEpoch();
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (String(url).endsWith("/organizations/list")) {
        if (new Headers(init.headers).get("x-rakazo-space-id") !== "team")
          return rpcErrorResponse(403, "SPACE_PAUSED", "Space paused");
        return jsonResponse({
          json: {
            organizations: [
              { id: "old", spaceIds: ["work"] },
              { id: "new", spaceIds: ["team"] },
            ],
          },
        });
      }
      expect(new Headers(init.headers).get("x-rakazo-space-id")).toBe("team");
      // An inbox refresh in the old space completes during the tap.
      publishHomeBots(null);
      return jsonResponse({ json: { current: team, spaces: [team] } });
    });
    expect(await selectWidgetSpace("team", "planner", new AbortController().signal)).toBe(true);
    expect(store.get("rakazo.space_id")).toBe("team");
    expect(await loadOrganizationSpaces()).toMatchObject({ old: "work" });
    expect(organizationSwitchEpoch()).toBe(epoch + 1);
    expect(setHomeBots).toHaveBeenLastCalledWith(expect.stringContaining("Planner"));
  });
  it("publishes a committed destination even if the chat loses focus during notification setup", async () => {
    await start("work");
    const controller = new AbortController();
    const unsubscribe = subscribeConfirmedSpaceSwitch(() => controller.abort());
    vi.stubGlobal("fetch", async (url: string) =>
      String(url).endsWith("/organizations/list")
        ? jsonResponse({ json: { organizations: [] } })
        : jsonResponse({ json: { current: team, spaces: [team] } }),
    );
    try {
      setHomeBots.mockClear();
      expect(await selectWidgetSpace("team", "planner", controller.signal)).toBe(false);
      expect(selectedSpaceId()).toBe("team");
      expect(setHomeBots).toHaveBeenLastCalledWith(expect.stringContaining("Planner"));
    } finally {
      unsubscribe();
    }
  });

  it.each([true, false])(
    "distinguishes expired credentials from revoked space access (expired %s)",
    async (expired) => {
      const store = await start("work");
      const spaces: (string | null)[] = [];
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        const space = new Headers(init.headers).get("x-rakazo-space-id");
        spaces.push(space);
        if (String(_url).endsWith("/api/auth/get-session"))
          return jsonResponse(expired ? null : { user: { id: "owner" } });
        if (space === "team" || expired)
          return rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized");
        return jsonResponse({ json: { current: { id: "work", bots: [] }, spaces: [] } });
      });
      const rejected = vi.fn();
      const unsubscribe = subscribeSessionRejected(rejected);
      try {
        const result = selectWidgetSpace("team", "planner", new AbortController().signal);
        await expect(result).resolves.toBe(false);
        expect(spaces).toEqual(expired ? ["team", null] : ["team", null, "work"]);
        if (!expired) expect(setHomeBots).toHaveBeenLastCalledWith("[]");
        expect(rejected).toHaveBeenCalledTimes(expired ? 1 : 0);
        expect(store.has("rakazo.session_token")).toBe(!expired);
        if (!expired) expect(selectedSpaceId()).toBe("work");
      } finally {
        unsubscribe();
      }
    },
  );
  it("keeps a newer inbox publication when an earlier widget tap finishes late", async () => {
    await start("team");
    const { fetchMock, fetchStarted, resolveFetch } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const pending = selectWidgetSpace("team", "planner", new AbortController().signal);
    await fetchStarted;
    const current = {
      id: "team",
      name: "Team",
      bots: [],
      groups: [],
      botSections: [],
      externalConversations: [],
    };
    publishHomeBots({ current, spaces: [], firstBotDue: false });
    resolveFetch(jsonResponse({ json: { current: team, spaces: [team] } }));
    await pending;
    expect(setHomeBots).toHaveBeenLastCalledWith("[]");
  });

  it("keeps revoked bots cleared when an older inbox response arrives", async () => {
    const store = await start("team");
    const publish = beginHomeBotsRead();
    vi.stubGlobal("fetch", async (url: string) =>
      String(url).endsWith("/api/auth/get-session")
        ? jsonResponse({ user: { id: "owner" } })
        : rpcErrorResponse(401, "UNAUTHORIZED", "Unauthorized"),
    );
    expect(await selectWidgetSpace("team", "planner", new AbortController().signal)).toBe(false);
    const current = {
      ...team,
      name: "Team",
      bots: [],
      groups: [],
      botSections: [],
      externalConversations: [],
    };
    publish({ current, spaces: [], firstBotDue: false });
    expect(setHomeBots).toHaveBeenLastCalledWith(null);
    expect(store.has("rakazo.session_token")).toBe(true);
  });

  it("refuses paused destinations and archived picks even when the next tap is offline", async () => {
    await start("work");
    const signal = new AbortController().signal;
    vi.stubGlobal("fetch", async () =>
      jsonResponse({ json: { current: team, spaces: [{ ...team, paused: true }] } }),
    );
    expect(await selectWidgetSpace("team", "planner", signal)).toBe(false);
    expect(selectedSpaceId()).toBe("work");
    const current = { id: "work", bots: [] };
    vi.stubGlobal("fetch", async () => jsonResponse({ json: { current, spaces: [current] } }));
    expect(await selectWidgetSpace("work", "planner", signal)).toBe(false);
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Network request failed");
    });
    await expect(selectWidgetSpace("work", "planner", signal)).rejects.toSatisfy(
      isServerUnreachable,
    );
    await expect(selectWidgetSpace("team", "planner", signal)).rejects.toSatisfy(
      isServerUnreachable,
    );
  });
});
