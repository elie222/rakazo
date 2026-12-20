import { deferred, flush } from "@rakazo/core/test-async";
import * as SecureStore from "expo-secure-store";
import { afterEach, expect, it, vi } from "vitest";
import { currentApiBase } from "../api/api";
import { switchAccount } from "../api/api-server";
import { loadServerSession, noteSessionAccount, saveServerSession } from "../api/server-sessions";
import {
  clearSessionToken,
  currentSessionGeneration,
  loadSessionToken,
  restoreSessionToken,
  rotateSessionTokenIfCurrent,
  settledSessionToken,
} from "../api/session";
import { loadPhoneCredential, phoneCredentialToken, readThisPhone } from "./paired-phone";

vi.mock("./app-usage", () => ({ hasUsageAccess: () => false }));
vi.mock("../settings/ai-consent", () => ({ promptAiConsent: vi.fn() }));
vi.mock("../notifications/live-notifications", () => ({
  resumeLiveNotifications: vi.fn(async () => undefined),
  stopLiveNotifications: vi.fn(async () => undefined),
}));
vi.mock("../api/network-cache", () => ({ clearNetworkCache: vi.fn() }));

afterEach(async () => {
  await clearSessionToken();
  vi.unstubAllGlobals();
});

const apiBase = currentApiBase();
const here = { apiBase, headers: {} };
const phone = { deviceId: "first", token: "a".repeat(64) };
const second = { deviceId: "second", token: "b".repeat(64) };

async function keep(
  userId: string,
  device: { deviceId: string; token: string },
  perServer = false,
) {
  await saveServerSession(
    apiBase,
    {},
    {
      token: `login-${userId}`,
      spaceId: "",
      organizationSpaces: {},
      phone: JSON.stringify({ apiBase, pairingKey: `key-${userId}`, ...device }),
    },
    perServer ? undefined : { userId, email: `${userId}@example.test` },
  );
}

it("only reactivates a parked phone once its original sign-in confirms the pairing", async () => {
  const state = { paired: true, grants: ["app_usage.today"] };
  const checked = deferred();
  const lookups: (string | null)[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!url.endsWith("/devices/phone")) return Response.json({ json: {} });
    lookups.push(new Headers(init.headers).get("authorization"));
    if (lookups.length > 1) await checked.promise;
    return Response.json({
      json: JSON.parse(String(init.body)).json.deviceToken === phone.token ? state : null,
    });
  });
  await keep("a", phone);
  await switchAccount(here, "a");
  expect(await loadPhoneCredential()).toEqual(phone);
  await switchAccount(here, null);
  await restoreSessionToken("login-b");
  noteSessionAccount(currentSessionGeneration(), apiBase, { userId: "b", email: "b@example.test" });
  expect(await loadPhoneCredential()).toBeNull();
  await switchAccount(here, "a");
  expect(await loadSessionToken()).toBe("login-a");
  const verifying = loadPhoneCredential();
  await vi.waitFor(() => expect(lookups).toEqual(["Bearer login-a", "Bearer login-a"]));
  expect(phoneCredentialToken()).toBeNull();
  checked.resolve();
  expect(await verifying).toEqual(phone);
  expect(await readThisPhone()).toMatchObject(state);
});

it("lets another phone resume before a previous sign-in's verification finishes", async () => {
  const ready = deferred();
  const reply = deferred();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!url.endsWith("/devices/phone")) return Response.json({ json: {} });
    const first = JSON.parse(String(init.body)).json.deviceToken === phone.token;
    if (first) {
      ready.resolve();
      await reply.promise;
    }
    return Response.json({
      json: { paired: true, grants: [] },
    });
  });
  await keep("a", phone);
  await keep("b", second);
  await switchAccount(here, "a");
  const old = loadPhoneCredential();
  await ready.promise;
  await switchAccount(here, "b");
  expect(await loadPhoneCredential()).toMatchObject(second);
  reply.resolve();
  expect(await old).toBeNull();
  expect(phoneCredentialToken()).toBe(second.token);
});

async function restartPhone(fault: "slot" | "accounts" | "stale" | "read-only" = "slot") {
  await keep("a", phone);
  const saved = { apiBase, pairingKey: "key-b", ...second };
  // A switch can persist the login without replacing the previous phone.
  if (fault !== "slot") await keep("b", saved);
  vi.resetModules();
  const storage = await import("expo-secure-store");
  const server = await import("../api/api-server");
  const accounts = await import("../api/server-sessions");
  const session = await import("../api/session");
  const device = await import("./paired-phone");
  storage.setItem("rakazo.session_token", "login-b");
  const lockedKey = fault === "slot" ? "rakazo.paired_phone" : "rakazo.parked_accounts";
  if (fault === "slot") storage.setItem(lockedKey, JSON.stringify(saved));
  if (fault === "stale" || fault === "read-only")
    storage.setItem(
      "rakazo.paired_phone",
      JSON.stringify({ apiBase, pairingKey: "key-a", ...phone }),
    );
  let locked = fault !== "stale";
  vi.mocked(storage.getItemAsync).mockImplementation(async (name) => {
    if (fault !== "read-only" && name === lockedKey && locked)
      throw new Error("temporarily unavailable");
    return storage.getItem(name);
  });
  if (fault === "read-only") {
    vi.mocked(storage.setItemAsync).mockImplementation(async (name, value) => {
      if (locked && name === "rakazo.paired_phone") throw new Error("temporarily read-only");
      storage.setItem(name, value);
    });
  }
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!url.endsWith("/devices/phone")) return Response.json({ json: {} });
    const paired =
      new Headers(init.headers).get("authorization") === "Bearer login-b" &&
      JSON.parse(String(init.body)).json.deviceToken === second.token;
    return Response.json({
      json: { paired, grants: paired ? ["app_usage.today"] : [] },
    });
  });
  await server.loadApiBase();
  await server.loadApiBase();
  accounts.noteSessionAccount(session.currentSessionGeneration(), apiBase, {
    userId: "b",
    email: "b@example.test",
  });
  return {
    server,
    accounts,
    device,
    session,
    saved,
    unlock() {
      locked = false;
    },
  };
}

async function delayPhoneReadOnRestart() {
  await keep("a", phone);
  vi.resetModules();
  const storage = await import("expo-secure-store");
  const server = await import("../api/api-server");
  const session = await import("../api/session");
  storage.setItem("rakazo.session_token", "login-b");
  const read = deferred();
  vi.mocked(storage.getItemAsync).mockImplementation(async (key) => {
    if (key === "rakazo.paired_phone") await read.promise;
    return storage.getItem(key);
  });
  return { server, session, read };
}

it("opens the current account while the phone slot is still being read at startup", async () => {
  const { server, session, read } = await delayPhoneReadOnRestart();
  const device = await import("./paired-phone");
  const ready = vi.fn();
  const opening = server.loadApiBase().then(session.settledSessionToken).then(ready);
  try {
    await flush();
    expect(ready).toHaveBeenCalledWith("login-b");
  } finally {
    read.resolve();
    await opening;
  }
  expect(await device.loadPhoneCredential()).toBeNull();
});

it("keeps the current login readable while a switch still needs its phone snapshot", async () => {
  const { server, session, read } = await delayPhoneReadOnRestart();
  const accounts = await import("../api/server-sessions");
  await accounts.loadParkedAccounts();
  accounts.noteSessionAccount(session.currentSessionGeneration(), apiBase, {
    userId: "b",
    email: "b@example.test",
  });
  vi.stubGlobal("fetch", async () => Response.json({ json: {} }));
  const change = server.switchAccount(here, "a");
  await flush();
  const ready = vi.fn();
  const opening = session.settledSessionToken().then(ready);
  try {
    await flush();
    expect(ready).toHaveBeenCalledWith("login-b");
  } finally {
    read.resolve();
    await change;
    await opening;
  }
  expect(await session.settledSessionToken()).toBe("login-a");
});

it("settles the restored login before an old phone wipe finishes and keeps its backup until saved", async () => {
  await keep("a", phone);
  await restoreSessionToken("login-b");
  noteSessionAccount(currentSessionGeneration(), apiBase, { userId: "b", email: "b@example.test" });
  vi.stubGlobal("fetch", async () => Response.json({ json: {} }));
  const wiping = deferred();
  const release = deferred();
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
    if (key === "rakazo.paired_phone") {
      wiping.resolve();
      await release.promise;
    }
    SecureStore.setItem(key, "");
  });
  const change = switchAccount(here, "a");
  await wiping.promise;
  const ready = vi.fn();
  const opened = settledSessionToken().then(ready);
  try {
    await flush();
    expect(ready).toHaveBeenCalledWith("login-a");
    expect(await loadServerSession(apiBase, "a")).toMatchObject({ value: { token: "login-a" } });
  } finally {
    release.resolve();
    await change;
    await opened;
  }
  await flush();
  expect(JSON.parse(SecureStore.getItem("rakazo.paired_phone") ?? "null")).toMatchObject(phone);
  expect(await loadServerSession(apiBase, "a")).toEqual({ ok: true, value: null });
});

it("reads the original pairing again after a failed startup read", async () => {
  const { device, unlock } = await restartPhone();
  unlock();
  expect(await device.readThisPhone()).toMatchObject({
    paired: true,
    grants: ["app_usage.today"],
  });
  expect(await device.loadPhoneCredential()).toEqual(second);
});

it("does not clear the login with an unreadable phone and parks it intact on retry", async () => {
  const { server, accounts, session, saved, unlock } = await restartPhone();
  expect(await server.switchAccount(here, "a")).toMatchObject({ ok: false });
  expect(await session.loadSessionToken()).toBe("login-b");
  unlock();
  expect(await server.switchAccount(here, "a")).toMatchObject({ ok: true });
  const kept = await accounts.loadServerSession(apiBase, "b");
  expect(kept.ok && JSON.parse(kept.value?.phone ?? "null")).toEqual(saved);
});

it("keeps an interrupted restore pending until the parked accounts can be read", async () => {
  const { device, unlock } = await restartPhone("accounts");
  await expect(device.readThisPhone()).rejects.toThrow();
  unlock();
  expect(await device.loadPhoneCredential()).toEqual(second);
});

it("retains the only phone copy when adding an account after the startup list read failed", async () => {
  const { server, accounts, saved, unlock } = await restartPhone("accounts");
  unlock();
  expect(await server.switchAccount(here, null)).toMatchObject({ ok: true });
  const kept = await accounts.loadServerSession(apiBase, "b");
  expect(kept.ok && JSON.parse(kept.value?.phone ?? "null")).toEqual(saved);
});

it("restores the current login's phone when switching could not overwrite the previous one", async () => {
  const { device } = await restartPhone("stale");
  expect(await device.readThisPhone()).toMatchObject({
    paired: true,
    grants: ["app_usage.today"],
  });
});

it("does not park a stale phone while the active slot still cannot be replaced", async () => {
  const { server, accounts, device, saved, unlock } = await restartPhone("read-only");
  expect(await server.switchAccount(here, null)).toMatchObject({ ok: false });
  const kept = await accounts.loadServerSession(apiBase, "b");
  expect(kept.ok && JSON.parse(kept.value?.phone ?? "null")).toEqual(saved);
  unlock();
  expect(await device.loadPhoneCredential()).toEqual(second);
});

it("recovers the original phone when its login rotates before the slot can be saved", async () => {
  await recoverRotatedPhone("saved");
});

it("uses the recovered login while the account's replacement still cannot be saved", async () => {
  await recoverRotatedPhone("account");
});

it("keeps the server's phone until it can be matched against the recovered login", async () => {
  await recoverRotatedPhone("server");
});

async function recoverRotatedPhone(mode: "saved" | "account" | "server") {
  await keep("a", phone, mode === "server");
  const blocked = mode !== "saved";
  vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
    if (key === "rakazo.paired_phone" && value) throw new Error("temporarily read-only");
    if (blocked && key === "rakazo.session_token" && value === "renewed") throw new Error("locked");
    SecureStore.setItem(key, value);
  });
  expect(await switchAccount(here, mode === "server" ? "" : "a")).toMatchObject({ ok: true });
  // The next replacement no longer names login-a as its direct predecessor.
  expect(
    await rotateSessionTokenIfCurrent(currentSessionGeneration(), "login-a", "intermediate"),
  ).toBe(true);
  const rotation = rotateSessionTokenIfCurrent(
    currentSessionGeneration(),
    "intermediate",
    "renewed",
  );
  if (blocked) await expect(rotation).rejects.toThrow("locked");
  else expect(await rotation).toBe(true);
  expect(SecureStore.getItem("rakazo.paired_phone")).toBeFalsy();
  vi.resetModules();
  const storage = await import("expo-secure-store");
  if (blocked) {
    vi.mocked(storage.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "rakazo.session_token") throw new Error("locked");
      storage.setItem(key, value);
    });
  }
  const server = await import("../api/api-server");
  const session = await import("../api/session");
  const device = await import("./paired-phone");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!url.endsWith("/devices/phone")) return Response.json({ json: {} });
    const paired =
      new Headers(init.headers).get("authorization") === "Bearer renewed" &&
      JSON.parse(String(init.body)).json.deviceToken === phone.token;
    return Response.json({
      json: { paired, grants: paired ? ["app_usage.today"] : [] },
    });
  });
  if (blocked) expect(await session.loadSessionToken()).toBe("renewed");
  await server.loadApiBase();
  expect(await session.loadSessionToken()).toBe("renewed");
  expect(storage.getItem("rakazo.session_token")).toBe(blocked ? "intermediate" : "renewed");
  vi.mocked(storage.setItemAsync).mockReset();
  expect(await device.loadPhoneCredential()).toEqual(phone);
  expect(await device.readThisPhone()).toMatchObject({ grants: ["app_usage.today"] });
}
