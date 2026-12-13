vi.mock("../settings/ai-consent", () => ({ promptAiConsent: vi.fn() }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

import * as SecureStore from "expo-secure-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteAccount, signOut } from "../auth/api-auth.js";
import { currentApiBase } from "./api.js";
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
  loadParkedAccounts,
  loadServerSession,
  noteSessionAccount,
  parkedAccounts,
} from "./server-sessions.js";
import { currentSessionGeneration, loadSessionToken, restoreSessionToken } from "./session.js";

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

    await expect(forgetSavedServer(ONE)).resolves.toBe("removed");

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

    await expect(forgetSavedServer(ONE)).resolves.toBe("removed");

    expect(accounts()).toEqual([]);
    await vi.waitFor(() =>
      expect(
        calls()
          .map(([, auth]) => auth)
          .sort(),
      ).toEqual(["Bearer c-token", "Bearer d-token"]),
    );
  });

  it("keeps a server listed while the accounts parked on this device cannot be read", async () => {
    const calls = signOutCalls();
    await saveApiBase(ONE, ACCESS);
    await signInAs("c-token", "c");
    await switchAccount(here(), null);
    await resetApiBase();
    const read = vi.mocked(SecureStore.getItemAsync).getMockImplementation()!;
    const unreadable = async (key: string) => {
      if (key === "rakazo.parked_accounts") throw new Error("locked");
      return read(key);
    };
    vi.mocked(SecureStore.getItemAsync).mockImplementation(unreadable);
    await loadParkedAccounts();
    expect(parkedAccounts()).toEqual([]);

    await expect(forgetSavedServer(ONE)).resolves.toBe("failed");
    expect(listed()).toEqual([ONE]);
    expect(calls()).toEqual([]);

    // Once the accounts can be read, removing it reaches the one parked there.
    vi.mocked(SecureStore.getItemAsync).mockImplementation(read);
    await expect(forgetSavedServer(ONE)).resolves.toBe("removed");
    expect(listed()).toEqual([]);
    await vi.waitFor(() => expect(calls().map(([, auth]) => auth)).toContain("Bearer c-token"));
  });

  it("says a server's sessions were signed out when the list could not drop it", async () => {
    signOutCalls();
    await saveApiBase(ONE, ACCESS);
    await signInAs("c-token", "c");
    await switchAccount(here(), null);
    await resetApiBase();
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === SAVED_KEY) throw new Error("locked");
      store.delete(key);
    });

    await expect(forgetSavedServer(ONE)).resolves.toBe("signedOut");
    expect(listed()).toEqual([ONE]);
    expect(accounts()).toEqual([]);
  });
});
