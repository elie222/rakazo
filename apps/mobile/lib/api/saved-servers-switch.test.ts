vi.mock("../settings/ai-consent", () => ({ promptAiConsent: vi.fn() }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

import * as SecureStore from "expo-secure-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteAccount, signOut } from "../auth/api-auth.js";
import { currentApiBase, readSessionInbox, selectedSpaceId } from "./api.js";
import {
  forgetSavedServer,
  loadApiBase,
  resetApiBase,
  saveApiBase,
  selectSpace,
  switchAccount,
} from "./api-server.js";
import { defaultApiBase } from "./endpoint.js";
import { loadSavedServers, savedServers } from "./saved-servers.js";
import {
  currentSessionAccount,
  loadParkedAccounts,
  loadServerSession,
  noteSessionAccount,
  parkedAccounts,
  registerAccountCacheInvalidator,
} from "./server-sessions.js";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  loadSessionToken,
  restoreSessionToken,
  subscribeSessionGeneration,
} from "./session.js";
import { updateSessionChatPin } from "./session-request.js";

vi.mock("../notifications/live-notifications.js", () => ({
  resumeLiveNotifications: vi.fn(async () => undefined),
  stopLiveNotifications: vi.fn(async () => undefined),
}));
vi.mock("./network-cache.js", () => ({ clearNetworkCache: vi.fn() }));

const ONE = "https://one.example.test";
const TWO = "https://two.example.test";
const ACCESS = { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "secret" };
const SAVED_KEY = "rakazo.saved_servers";

let store: Map<string, string>;

function listed() {
  return savedServers().map((entry) => entry.apiBase);
}

beforeEach(async () => {
  store = new Map();
  vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => store.get(key) ?? null);
  vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
    store.set(key, value);
  });
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
    store.delete(key);
  });
  await resetApiBase();
  store.clear();
  await loadSavedServers();
  await loadParkedAccounts();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("saved servers across a server switch", () => {
  it("remembers the server it moved to and the default server it left is not listed", async () => {
    await expect(saveApiBase(ONE, ACCESS)).resolves.toEqual({ ok: true, url: ONE });
    expect(savedServers()).toEqual([{ apiBase: ONE, headers: ACCESS }]);
  });

  it("lists the server it left, with its headers, so it can be returned to", async () => {
    await saveApiBase(ONE, ACCESS);
    await saveApiBase(TWO, {});
    expect(savedServers()).toEqual([
      { apiBase: TWO, headers: {} },
      { apiBase: ONE, headers: ACCESS },
    ]);
    await resetApiBase();
    expect(listed()).toEqual([TWO, ONE]);
  });

  it("keeps a server set up before the list existed when it is left for the default", async () => {
    store.set("rakazo.api_base", ONE);
    store.set("rakazo.server_headers", JSON.stringify({ apiBase: ONE, headers: ACCESS }));
    await loadApiBase();
    expect(currentApiBase()).toBe(ONE);
    expect(savedServers()).toEqual([]);
    await resetApiBase();
    expect(savedServers()).toEqual([{ apiBase: ONE, headers: ACCESS }]);
  });

  it("saving the same server again updates its headers without a duplicate", async () => {
    await saveApiBase(ONE, {});
    await saveApiBase(ONE, ACCESS);
    expect(savedServers()).toEqual([{ apiBase: ONE, headers: ACCESS }]);
  });

  it("lists nothing for the default server, with or without headers", async () => {
    await saveApiBase(defaultApiBase(), {});
    expect(savedServers()).toEqual([]);
    await saveApiBase(defaultApiBase(), ACCESS);
    expect(savedServers()).toEqual([]);
    expect(store.has(SAVED_KEY)).toBe(false);
  });

  it("lists nothing when the switch fails", async () => {
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.api_base") throw new Error("device locked");
      store.set(key, value);
    });
    await expect(saveApiBase(ONE, ACCESS)).resolves.toEqual({
      ok: false,
      error: "Could not save the server URL",
    });
    expect(currentApiBase()).toBe(defaultApiBase());
    expect(savedServers()).toEqual([]);
    expect(store.has(SAVED_KEY)).toBe(false);
  });

  it("does not fail a committed switch when the list cannot be written", async () => {
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === SAVED_KEY) throw new Error("device locked");
      store.set(key, value);
    });
    await expect(saveApiBase(ONE, ACCESS)).resolves.toEqual({ ok: true, url: ONE });
    expect(currentApiBase()).toBe(ONE);
    expect(savedServers()).toEqual([]);
    await expect(resetApiBase()).resolves.toEqual({ ok: true, url: defaultApiBase() });
    expect(currentApiBase()).toBe(defaultApiBase());
  });

  it("loads the list at launch next to the server it belongs to", async () => {
    await saveApiBase(ONE, ACCESS);
    await saveApiBase(TWO, {});
    await loadSavedServers();
    store.set("rakazo.api_base", TWO);
    await loadApiBase();
    expect(listed()).toEqual([TWO, ONE]);
  });

  it("leaving a server whose headers did not load keeps the headers it was saved with", async () => {
    await saveApiBase(ONE, ACCESS);
    // The headers value is damaged at launch, so the app holds none for the server it is on.
    store.set("rakazo.server_headers", "damaged");
    await loadApiBase();
    expect(currentApiBase()).toBe(ONE);
    await resetApiBase();
    expect(savedServers()).toEqual([{ apiBase: ONE, headers: ACCESS }]);
  });

  it("removing a server signs out of the session kept for it, with its headers", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await saveApiBase(ONE, ACCESS);
    await restoreSessionToken("one-token");
    await resetApiBase();
    fetchMock.mockClear();

    await expect(forgetSavedServer(ONE)).resolves.toBe(true);

    expect(listed()).toEqual([]);
    await expect(loadServerSession(ONE)).resolves.toEqual({ ok: true, value: null });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${ONE}/api/auth/sign-out`);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer one-token");
    expect(new Headers(init.headers).get("CF-Access-Client-Id")).toBe("id.access");
  });

  it("signs out of a kept session once its server falls off the list", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await saveApiBase(ONE, ACCESS);
    await restoreSessionToken("one-token");
    for (const index of [2, 3, 4, 5, 6]) await saveApiBase(`https://s${index}.example.test`, {});
    expect(listed()).not.toContain(ONE);

    await expect(loadServerSession(ONE)).resolves.toEqual({ ok: true, value: null });
    await vi.waitFor(() =>
      expect(fetchMock.mock.calls.map(([url]) => url)).toContain(`${ONE}/api/auth/sign-out`),
    );
  });
});

describe("signed-in accounts", () => {
  const signOutCalls = () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    return () =>
      fetchMock.mock.calls
        .filter(([url]) => String(url).endsWith("/api/auth/sign-out"))
        .map(([url, init]) => [
          String(url),
          new Headers((init as RequestInit).headers).get("authorization"),
        ]);
  };

  async function signInAs(token: string, userId: string) {
    await restoreSessionToken(token);
    noteSessionAccount(currentSessionGeneration(), currentApiBase(), {
      userId,
      email: `${userId}@example.com`,
    });
  }

  const here = () => ({ apiBase: currentApiBase(), headers: {} });
  const accounts = () => parkedAccounts().map((entry) => [entry.apiBase, entry.userId]);

  it("reads another inbox without using cookies or expiring the active account on rejection", async () => {
    await signInAs("active-token", "a");
    await selectSpace("active-space");
    const request = vi.fn<typeof globalThis.fetch>(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", request);
    const record = { apiBase: ONE, token: "other-token", headers: ACCESS };
    await expect(readSessionInbox(record, "other-space")).resolves.toBeNull();
    expect(request).toHaveBeenCalledWith(
      `${ONE}/rpc/spaces/list`,
      expect.objectContaining({
        credentials: "omit",
        redirect: "error",
        headers: expect.objectContaining({
          ...ACCESS,
          authorization: "Bearer other-token",
          "x-rakazo-space-id": "other-space",
        }),
      }),
    );
    expect(await loadSessionToken()).toBe("active-token");
    expect(selectedSpaceId()).toBe("active-space");
    const current = {
      id: "other-space",
      name: "Other",
      bots: [],
      groups: [],
      externalConversations: [],
      botSections: [],
    };
    request.mockResolvedValueOnce(Response.json({ json: { current, spaces: [] } }));
    await expect(readSessionInbox(record, "other-space")).resolves.toEqual(current);
  });

  it("pins or unpins a parked chat without using cookies or expiring the active account on rejection", async () => {
    await signInAs("active-token", "a");
    await selectSpace("active-space");
    const request = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ json: { message: "Session expired" } }, { status: 401 }),
    );
    vi.stubGlobal("fetch", request);
    const record = { apiBase: ONE, token: "other-token", headers: ACCESS };

    await expect(
      updateSessionChatPin(record, "other-space", "bot", "bot-1", true),
    ).resolves.toEqual({ ok: false, error: "Session expired" });
    expect(request).toHaveBeenCalledWith(
      `${ONE}/rpc/bots/update`,
      expect.objectContaining({
        method: "POST",
        credentials: "omit",
        redirect: "error",
        body: JSON.stringify({ json: { botId: "bot-1", pinned: true } }),
        headers: expect.objectContaining({
          ...ACCESS,
          authorization: "Bearer other-token",
          "x-rakazo-space-id": "other-space",
        }),
      }),
    );
    expect(await loadSessionToken()).toBe("active-token");
    expect(selectedSpaceId()).toBe("active-space");

    request.mockResolvedValueOnce(Response.json({ json: { id: "group-1", pinned: false } }));
    await expect(
      updateSessionChatPin(record, "other-space", "group", "group-1", false),
    ).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenLastCalledWith(
      `${ONE}/rpc/groups/update`,
      expect.objectContaining({
        body: JSON.stringify({ json: { groupId: "group-1", pinned: false } }),
      }),
    );
  });

  it("adding an account parks the one in use and signs in to none on the same server", async () => {
    signOutCalls();
    await signInAs("a-token", "a");
    await expect(switchAccount(here(), null)).resolves.toEqual({
      ok: true,
      url: defaultApiBase(),
    });
    expect(await loadSessionToken()).toBe("");
    expect(currentApiBase()).toBe(defaultApiBase());
    expect(accounts()).toEqual([[defaultApiBase(), "a"]]);

    // Sign-in offers the way back until another account signs in.
    await switchAccount(here(), "a");
    expect(await loadSessionToken()).toBe("a-token");
    expect(accounts()).toEqual([]);
  });

  it("adds no account while the session in use has not reported its account", async () => {
    signOutCalls();
    await restoreSessionToken("unknown-token");
    expect(await switchAccount(here(), null)).toMatchObject({ ok: false });
    expect(await loadSessionToken()).toBe("unknown-token");
    expect(accounts()).toEqual([]);
  });

  it("leaves no Space of the account parked to restore at the next launch", async () => {
    signOutCalls();
    await signInAs("a-token", "a");
    await selectSpace("space-a");

    await switchAccount(here(), null);

    expect(store.has("rakazo.space_rollback")).toBe(false);
  });

  it("switches between two accounts on one server, parking the one left", async () => {
    const calls = signOutCalls();
    await signInAs("a-token", "a");
    await switchAccount(here(), null);
    await signInAs("b-token", "b");

    await switchAccount(here(), "a");

    expect(await loadSessionToken()).toBe("a-token");
    expect(accounts()).toEqual([[defaultApiBase(), "b"]]);
    await expect(loadServerSession(defaultApiBase(), "b")).resolves.toMatchObject({
      ok: true,
      value: { token: "b-token" },
    });
    expect(calls()).toEqual([]);
  });

  it("switches to an account on another server and back to the one last used here", async () => {
    signOutCalls();
    await signInAs("a-token", "a");
    await saveApiBase(ONE, ACCESS);
    await signInAs("one-token", "c");

    await switchAccount({ apiBase: defaultApiBase(), headers: {} }, "a");
    expect(currentApiBase()).toBe(defaultApiBase());
    expect(await loadSessionToken()).toBe("a-token");

    await saveApiBase(ONE, ACCESS);
    expect(await loadSessionToken()).toBe("one-token");
    expect(accounts()).toEqual([[defaultApiBase(), "a"]]);
  });

  it("keeps a parked account parked when its server is entered with another session in use", async () => {
    signOutCalls();
    await signInAs("a-token", "a");
    await switchAccount(here(), null);
    await signInAs("b-token", "b");

    await loadApiBase();

    expect(await loadSessionToken()).toBe("b-token");
    expect(accounts()).toEqual([[defaultApiBase(), "a"]]);
  });

  it("opens no parked account at the launch after signing out", async () => {
    signOutCalls();
    await signInAs("a-token", "a");
    await switchAccount(here(), null);
    await signInAs("b-token", "b");
    await signOut();

    await loadApiBase();

    expect(await loadSessionToken()).toBe("");
    expect(accounts()).toEqual([[defaultApiBase(), "a"]]);
  });

  it("deleting an account forgets a copy kept from an earlier sign-in to it", async () => {
    signOutCalls();
    await signInAs("a-token", "a");
    await switchAccount(here(), null);
    await signInAs("a-again-token", "a");

    await deleteAccount("password");

    expect(accounts()).toEqual([]);
    await expect(loadServerSession(defaultApiBase(), "a")).resolves.toEqual({
      ok: true,
      value: null,
    });
  });

  it("signing out of all accounts revokes every parked session", async () => {
    const calls = signOutCalls();
    await signInAs("a-token", "a");
    await saveApiBase(ONE, ACCESS);
    await signInAs("one-token", "c");
    await switchAccount(here(), null);
    await signInAs("b-token", "b");

    await signOut({ allAccounts: true });

    expect(accounts()).toEqual([]);
    await vi.waitFor(() =>
      expect(calls().sort()).toEqual(
        [
          [`${ONE}/api/auth/sign-out`, "Bearer b-token"],
          [`${ONE}/api/auth/sign-out`, "Bearer one-token"],
          [`${defaultApiBase()}/api/auth/sign-out`, "Bearer a-token"],
        ].sort(),
      ),
    );
  });

  it("signing out signs out an earlier session of the same account kept on the device", async () => {
    const calls = signOutCalls();
    await signInAs("a-token", "a");
    await switchAccount(here(), null);
    await signInAs("a-again-token", "a");

    await signOut();

    expect(accounts()).toEqual([]);
    await vi.waitFor(() =>
      expect(
        calls()
          .map(([, auth]) => auth)
          .sort(),
      ).toEqual(["Bearer a-again-token", "Bearer a-token"]),
    );
  });

  it("keeps an account parked, with its server's headers, once its server falls off the list", async () => {
    const calls = signOutCalls();
    await saveApiBase(ONE, ACCESS);
    await signInAs("c-token", "c");
    for (const index of [2, 3, 4, 5, 6]) await saveApiBase(`https://s${index}.example.test`, {});
    expect(listed()).not.toContain(ONE);

    expect(parkedAccounts()).toMatchObject([{ apiBase: ONE, userId: "c", headers: ACCESS }]);
    await expect(loadServerSession(ONE, "c")).resolves.toMatchObject({
      ok: true,
      value: { token: "c-token" },
    });
    expect(calls()).toEqual([]);
  });

  it("removing a server signs out of every account parked on it", async () => {
    const calls = signOutCalls();
    await saveApiBase(ONE, ACCESS);
    await signInAs("c-token", "c");
    await switchAccount(here(), null);
    await signInAs("d-token", "d");
    await resetApiBase();

    await expect(forgetSavedServer(ONE)).resolves.toBe(true);

    expect(accounts()).toEqual([]);
    await vi.waitFor(() =>
      expect(
        calls()
          .map(([, auth]) => auth)
          .sort(),
      ).toEqual(["Bearer c-token", "Bearer d-token"]),
    );
  });

  it("keeps signed-in account caches on switch and invalidates only evicted accounts", async () => {
    signOutCalls();
    const events: string[] = [];
    const unregister = registerAccountCacheInvalidator({
      forgetAccount: (apiBase, userId) => events.push(`account:${apiBase}:${userId}`),
      forgetServer: (apiBase) => events.push(`server:${apiBase}`),
      clearAll: () => events.push("all"),
    });
    try {
      await signInAs("a-token", "a");
      await switchAccount(here(), null);
      await signInAs("b-token", "b");
      // Switching back and forth between signed-in accounts never invalidates inbox caches.
      await expect(switchAccount(here(), "a")).resolves.toMatchObject({ ok: true });
      await expect(switchAccount(here(), "b")).resolves.toMatchObject({ ok: true });
      expect(events).toEqual([]);

      // Signing out of account b invalidates only b, leaving parked account a intact.
      await signOut();
      expect(events).toEqual([`account:${defaultApiBase()}:b`]);
      events.length = 0;

      // Removing a server invalidates parked accounts on that server and the server directory.
      await saveApiBase(ONE, ACCESS);
      await signInAs("c-token", "c");
      await resetApiBase();
      expect(events).toEqual([]);
      await expect(forgetSavedServer(ONE)).resolves.toBe(true);
      expect(events).toEqual([`account:${ONE}:c`, `server:${ONE}`]);
      events.length = 0;

      // Full sign-out clears every account cache.
      await signOut({ allAccounts: true });
      expect(events).toContain("all");
    } finally {
      unregister();
    }
  });

  it("records the target account identity before publishing the switched ready session generation", async () => {
    signOutCalls();
    await signInAs("a-token", "a");
    await switchAccount(here(), null);
    await signInAs("b-token", "b");

    const seenOnReady: Array<string | undefined> = [];
    let lastReady = currentReadySessionGeneration();
    const unsubscribe = subscribeSessionGeneration(() => {
      const ready = currentReadySessionGeneration();
      if (ready !== lastReady) {
        lastReady = ready;
        seenOnReady.push(currentSessionAccount(currentApiBase())?.userId);
      }
    });
    try {
      await expect(switchAccount(here(), "a")).resolves.toMatchObject({ ok: true });
      expect(seenOnReady.at(-1)).toBe("a");
    } finally {
      unsubscribe();
    }
  });

  it("distinguishes HTTP 401 from transient failures in readSessionInbox", async () => {
    const record = { apiBase: ONE, token: "revoked-token", headers: ACCESS };
    const onUnauthorized = vi.fn();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("server error", { status: 500 })),
    );
    await expect(readSessionInbox(record, "space-1", { onUnauthorized })).resolves.toBeNull();
    expect(onUnauthorized).not.toHaveBeenCalled();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unauthorized", { status: 401 })),
    );
    await expect(readSessionInbox(record, "space-1", { onUnauthorized })).resolves.toBeNull();
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });
});
