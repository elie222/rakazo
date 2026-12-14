import type { Deferred } from "@autobots/core/test-async";
import { deferred } from "@autobots/core/test-async";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { artifactCacheSession } from "../artifacts/artifact-cache-session";
import { clearAppBadge, syncAppBadge } from "../notifications/app-badge";
import { stopLiveNotifications } from "../notifications/live-notifications.js";
import { clearFailedSends } from "../thread/send/thread-feedback.js";
import { clearNetworkCache } from "./network-cache.js";
import {
  clearSessionToken,
  currentSessionAccountGeneration,
  currentSessionGeneration,
  loadSessionToken,
  loadVerifiedScope,
  registerSessionDiskCache,
  replaceSessionTokenIfCurrent,
  restoreSessionToken,
  rotateSessionTokenIfCurrent,
  saveRotatedSessionToken,
  saveSessionToken,
  saveVerifiedScope,
  snapshotSessionToken,
  subscribeSessionGeneration,
  tokenFromAuthResponse,
} from "./session.js";

vi.mock("expo-notifications", () => ({ setBadgeCountAsync: vi.fn(async () => true) }));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock("../notifications/live-notifications.js", () => ({
  stopLiveNotifications: vi.fn(async () => undefined),
}));
vi.mock("../thread/send/thread-feedback.js", () => ({ clearFailedSends: vi.fn() }));
vi.mock("./network-cache.js", () => ({ clearNetworkCache: vi.fn() }));

describe("mobile session storage", () => {
  beforeEach(async () => {
    vi.mocked(SecureStore.getItemAsync).mockReset();
    vi.mocked(SecureStore.setItemAsync).mockReset();
    vi.mocked(SecureStore.deleteItemAsync).mockReset();
    await restoreSessionToken("");
  });

  it("hides the previous bearer while a replacement token is being stored", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("fake-old-token");
    const write = deferred();
    const setItem = vi.fn(() => write.promise);
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(setItem);
    const listener = vi.fn();
    const unsubscribe = subscribeSessionGeneration(listener);
    const saving = saveSessionToken("fake-new-token");
    expect(listener).toHaveBeenCalledOnce();
    unsubscribe();
    await vi.waitFor(() => expect(setItem).toHaveBeenCalled());
    expect(await snapshotSessionToken()).toEqual({ ok: true, value: "" });
    write.resolve();
    await saving;
  });

  it("wipes the outbox on sign-in, sign-out and server-session restoration", async () => {
    vi.mocked(clearFailedSends).mockClear();
    await saveSessionToken("fake-a");
    await clearSessionToken();
    await restoreSessionToken("fake-b");
    expect(vi.mocked(clearFailedSends).mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("deletes registered disk caches on sign-in, sign-out and restore", async () => {
    const clear = vi.fn();
    registerSessionDiskCache(clear);
    await saveSessionToken("fake-a");
    expect(clear).toHaveBeenCalledTimes(1);
    await clearSessionToken();
    expect(clear).toHaveBeenCalledTimes(2);
    await restoreSessionToken("fake-b");
    expect(clear.mock.calls.length).toBeGreaterThan(2);
  });

  it("clears the icon badge on sign-out and server-session restoration", async () => {
    registerSessionDiskCache(() => void clearAppBadge());
    await syncAppBadge(3);
    vi.mocked(Notifications.setBadgeCountAsync).mockClear();
    await clearSessionToken();
    expect(Notifications.setBadgeCountAsync).toHaveBeenLastCalledWith(0);
    await syncAppBadge(2);
    await restoreSessionToken("fake-other-server");
    expect(Notifications.setBadgeCountAsync).toHaveBeenLastCalledWith(0);
  });

  it("clears delivered notifications only when the session ends", async () => {
    vi.mocked(stopLiveNotifications).mockClear();
    await saveSessionToken("fake-a");
    await restoreSessionToken("fake-b");
    expect(stopLiveNotifications).not.toHaveBeenCalled();
    await clearSessionToken();
    expect(stopLiveNotifications).toHaveBeenCalledWith(true);
  });

  it("still signs out and runs every other wipe when one disk cache throws", async () => {
    const after = vi.fn();
    registerSessionDiskCache(() => {
      throw new Error("disk unavailable");
    });
    registerSessionDiskCache(after);
    await expect(clearSessionToken()).resolves.toBe(true);
    expect(after).toHaveBeenCalledOnce();
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("autobots.integrations-scope");
  });

  it("stores and clears only the session token key", async () => {
    await saveSessionToken("secret-token");
    await clearSessionToken();

    expect(SecureStore.setItemAsync).toHaveBeenCalledWith("autobots.session_token", "secret-token");
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith("autobots.session_token");
  });

  it("rotates the artifact namespace on session save, clear and restore", async () => {
    await saveSessionToken("fake-cache-token");
    let previous = await artifactCacheSession("fake-cache-token");
    for (const change of [
      () => saveSessionToken("fake-cache-token"),
      () => clearSessionToken(),
      () => restoreSessionToken("fake-cache-token"),
    ]) {
      await change();
      const next = await artifactCacheSession("fake-cache-token");
      expect(next).not.toBe(previous);
      previous = next;
    }
  });

  it("clears the system network cache on session save, clear and restore", async () => {
    for (const change of [
      () => saveSessionToken("fake-cache-token"),
      () => clearSessionToken(),
      () => restoreSessionToken("fake-cache-token"),
    ]) {
      vi.mocked(clearNetworkCache).mockClear();
      await change();
      expect(clearNetworkCache).toHaveBeenCalled();
    }
  });

  it("forgets unsent messages on sign-out", async () => {
    vi.mocked(clearFailedSends).mockClear();
    await clearSessionToken();
    expect(clearFailedSends).toHaveBeenCalledOnce();
  });

  it("overwrites the token when SecureStore delete fails", async () => {
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      if (key === "autobots.session_token") throw new Error("device locked");
    });
    await expect(clearSessionToken()).resolves.toBe(true);
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith("autobots.session_token", "");
  });

  it("invalidates the in-memory session when SecureStore cannot clear the token", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue("secret-token");
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValue(new Error("device locked"));
    vi.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error("device locked"));

    await expect(clearSessionToken()).resolves.toBe(false);
    await expect(loadSessionToken()).resolves.toBe("");
  });

  it("returns an empty token when secure storage is empty or unavailable", async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(null);
    await expect(loadSessionToken()).resolves.toBe("");

    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error("device locked"));
    await expect(loadSessionToken()).resolves.toBe("");

    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(2);
    expect(SecureStore.getItemAsync).toHaveBeenNthCalledWith(1, "autobots.session_token");
    expect(SecureStore.getItemAsync).toHaveBeenNthCalledWith(2, "autobots.session_token");
  });

  it("restores the active session in memory when persistence is unavailable", async () => {
    vi.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error("device locked"));

    await restoreSessionToken("secret-token");
    await expect(loadSessionToken()).resolves.toBe("secret-token");
    await expect(snapshotSessionToken()).resolves.toEqual({ ok: true, value: "secret-token" });

    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValue(new Error("device locked"));
    await expect(clearSessionToken()).resolves.toBe(false);
    await expect(loadSessionToken()).resolves.toBe("");
  });

  it("distinguishes an unreadable token store from an empty session", async () => {
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error("device locked"));

    await expect(snapshotSessionToken()).resolves.toEqual({ ok: false });
  });
});

describe("password change token rotation", () => {
  const NAMESPACE_KEY = "autobots.artifact-cache-session";
  let disk: Map<string, string>;
  let namespace: string;
  beforeEach(async () => {
    disk = new Map();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => disk.get(key) ?? null);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      disk.set(key, value);
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      disk.delete(key);
    });
    await saveSessionToken("fake-old");
    namespace = await artifactCacheSession("fake-old");
    vi.mocked(clearFailedSends).mockClear();
  });
  const failNamespaceWrite = () =>
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (key) => {
      if (key === NAMESPACE_KEY) throw new Error("keychain unavailable");
    });
  const stored = () => JSON.parse(disk.get(NAMESPACE_KEY) ?? "null");

  it("keeps unsent messages and their cache namespace for the same account", async () => {
    const account = currentSessionAccountGeneration();
    await rotateSessionTokenIfCurrent(currentSessionGeneration(), "fake-old", "fake-new");

    expect(currentSessionAccountGeneration()).toBe(account);
    expect(clearFailedSends).not.toHaveBeenCalled();
    expect(await artifactCacheSession("fake-new")).toBe(namespace);
    expect(disk.get("autobots.session_token")).toBe("fake-new");
    expect(stored()).toEqual({ token: "fake-new", namespace, previous: "fake-old" });
  });

  it("still wipes unsent messages and the namespace for a sign-in, SSO or passkey session", async () => {
    const account = currentSessionAccountGeneration();
    await replaceSessionTokenIfCurrent(currentSessionGeneration(), "fake-new");

    expect(currentSessionAccountGeneration()).not.toBe(account);
    expect(clearFailedSends).toHaveBeenCalledOnce();
    expect(await artifactCacheSession("fake-new")).not.toBe(namespace);
  });

  it("saves the token only after its namespace, and reports a failed namespace save", async () => {
    failNamespaceWrite();

    await expect(
      rotateSessionTokenIfCurrent(currentSessionGeneration(), "fake-old", "fake-new"),
    ).rejects.toThrow("keychain unavailable");

    // A restart still finds the previous token beside the namespace that names the queue.
    expect(disk.get("autobots.session_token")).toBe("fake-old");
    expect(stored()).toEqual({ token: "fake-old", namespace });
    await expect(loadSessionToken()).resolves.toBe("fake-new");
    expect(clearFailedSends).not.toHaveBeenCalled();
  });

  it("saves a failed rotation's namespace only together with its token", async () => {
    failNamespaceWrite();
    await expect(
      rotateSessionTokenIfCurrent(currentSessionGeneration(), "fake-old", "fake-new"),
    ).rejects.toThrow();

    // A cache read in the meantime must not pair the new namespace with the revoked token.
    expect(await artifactCacheSession("fake-new")).toBe(namespace);
    expect(stored()).toEqual({ token: "fake-old", namespace });

    await saveRotatedSessionToken();
    expect(disk.get("autobots.session_token")).toBe("fake-new");
    expect(stored()).toEqual({ token: "fake-new", namespace, previous: "fake-old" });
  });

  it("does not save a failed rotation after another session change", async () => {
    failNamespaceWrite();
    await expect(
      rotateSessionTokenIfCurrent(currentSessionGeneration(), "fake-old", "fake-new"),
    ).rejects.toThrow();
    await clearSessionToken();

    await saveRotatedSessionToken();
    expect(disk.has("autobots.session_token")).toBe(false);
    expect(disk.has(NAMESPACE_KEY)).toBe(false);
  });

  async function restart() {
    vi.resetModules();
    const session = await import("./session.js");
    const artifacts = await import("../artifacts/artifact-cache-session");
    return { ...session, ...artifacts };
  }

  it("finishes after a restart a rotation that stopped between its two saves", async () => {
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      // The app stops after the namespace is saved, before the token is.
      if (key === "autobots.session_token") throw new Error("app stopped");
      disk.set(key, value);
    });
    await expect(
      rotateSessionTokenIfCurrent(currentSessionGeneration(), "fake-old", "fake-new"),
    ).rejects.toThrow();
    expect(disk.get("autobots.session_token")).toBe("fake-old");
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      disk.set(key, value);
    });

    const next = await restart();
    await expect(next.loadSessionToken()).resolves.toBe("fake-new");
    expect(disk.get("autobots.session_token")).toBe("fake-new");
    expect(await next.artifactCacheSession("fake-new")).toBe(namespace);
  });

  it("retries an unfinished rotation after a failed read instead of using the revoked token", async () => {
    disk.set(NAMESPACE_KEY, JSON.stringify({ token: "fake-new", namespace, previous: "fake-old" }));
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(
      async (key) => disk.get(key) ?? null,
    );
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(async () => {
      throw new Error("keychain unavailable");
    });

    const next = await restart();
    await expect(next.snapshotSessionToken()).resolves.toEqual({ ok: false });
    await expect(next.loadSessionToken()).resolves.toBe("fake-new");
    expect(disk.get("autobots.session_token")).toBe("fake-new");
  });

  it.each([
    ["sign-out", ""],
    ["sign-in", "fake-other"],
  ])("lets a %s during the recovery write win", async (change, expected) => {
    disk.set(NAMESPACE_KEY, JSON.stringify({ token: "fake-new", namespace, previous: "fake-old" }));
    let recoveryWrite: Deferred | undefined;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (value === "fake-new") {
        recoveryWrite = deferred();
        await recoveryWrite.promise;
      }
      disk.set(key, value);
    });

    const next = await restart();
    const recovering = next.loadSessionToken();
    await vi.waitFor(() => expect(recoveryWrite).toBeDefined());
    const changing =
      change === "sign-out" ? next.clearSessionToken() : next.saveSessionToken(expected);
    // The session change runs as far as it can before the delayed recovery write finishes.
    await new Promise((resolve) => setTimeout(resolve, 10));
    recoveryWrite?.resolve();
    await Promise.all([recovering, changing]);

    expect(disk.get("autobots.session_token") ?? "").toBe(expected);
    await expect(next.loadSessionToken()).resolves.toBe(expected);
  });

  it("finishes the recovery when a scope save makes the first token read", async () => {
    disk.set(NAMESPACE_KEY, JSON.stringify({ token: "fake-new", namespace, previous: "fake-old" }));
    const scope = {
      apiBase: "https://api.example.test",
      userId: "u",
      spaceId: "s",
      selectionId: null,
    };

    const next = await restart();
    await next.saveVerifiedScope(0, scope);
    expect(disk.get("autobots.session_token")).toBe("fake-new");
    await expect(next.loadVerifiedScope()).resolves.toEqual(scope);
  });

  it("does not adopt a rotation recorded for a different saved token", async () => {
    disk.set(
      NAMESPACE_KEY,
      JSON.stringify({ token: "fake-new", namespace, previous: "fake-someone-else" }),
    );

    const next = await restart();
    await expect(next.loadSessionToken()).resolves.toBe("fake-old");
    expect(disk.get("autobots.session_token")).toBe("fake-old");
  });
});

describe("auth response token parsing", () => {
  it("prefers the signed set-auth-token header over the cookie and an unsigned body token", () => {
    const response = new Response(null, {
      headers: {
        "set-auth-token": "header-token.c2lnbmF0dXJl%2B%3D",
        "set-cookie": "better-auth.session_token=cookie-token.sig; Path=/",
      },
    });

    expect(tokenFromAuthResponse(response, { token: "header-token" })).toBe(
      "header-token.c2lnbmF0dXJl+=",
    );
  });

  it("prefers the signed cookie over an unsigned body token", () => {
    const response = new Response(null, {
      headers: { "set-cookie": "better-auth.session_token=cookie-token.sig; Path=/" },
    });

    expect(tokenFromAuthResponse(response, { token: "cookie-token" })).toBe("cookie-token.sig");
  });

  it("falls back to JSON tokens, including nested session responses", () => {
    const response = new Response(null);

    expect(tokenFromAuthResponse(response, { token: "body-token.sig" })).toBe("body-token.sig");
    expect(tokenFromAuthResponse(response, { session: { token: "nested-token.sig" } })).toBe(
      "nested-token.sig",
    );
  });

  it.each(["better-auth.session_token", "__Secure-better-auth.session_token"])(
    "falls back to and decodes the %s cookie",
    (name) => {
      const response = new Response(null, {
        headers: { "set-cookie": `${name}=abc%2F123%3D; Path=/; HttpOnly` },
      });

      expect(tokenFromAuthResponse(response, {})).toBe("abc/123=");
    },
  );

  it("finds a secure session after another Set-Cookie value", () => {
    const response = new Response(null, {
      headers: {
        "set-cookie":
          "other=value; Path=/, __Secure-better-auth.session_token=secure-token; Path=/; HttpOnly",
      },
    });

    expect(tokenFromAuthResponse(response, {})).toBe("secure-token");
  });

  it("rejects unrelated cookies and malformed response bodies", () => {
    const unrelated = new Response(null, {
      headers: { "set-cookie": "notbetter-auth.session_token=attacker; Path=/" },
    });
    const malformed = new Response(null, {
      headers: { "set-cookie": "better-auth.session_token=bad%ZZ; Path=/" },
    });
    expect(tokenFromAuthResponse(unrelated, { token: 123 })).toBe("");
    expect(tokenFromAuthResponse(unrelated, null)).toBe("");
    expect(tokenFromAuthResponse(malformed, {})).toBe("");
  });
});

describe("verified integration session scope", () => {
  const scope = {
    apiBase: "https://api.example.test",
    userId: "user-a",
    spaceId: "space-a",
    selectionId: "space-a",
  };
  let disk: Map<string, string>;
  beforeEach(async () => {
    disk = new Map();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => disk.get(key) ?? null);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      disk.set(key, value);
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      disk.delete(key);
    });
    await restoreSessionToken("");
    await saveSessionToken("fake-session-a");
  });
  it("loads the scope only for the exact stored session", async () => {
    await saveVerifiedScope(currentSessionGeneration(), scope);
    expect(await loadVerifiedScope()).toEqual(scope);
    disk.set("autobots.session_token", "fake-session-b");
    expect(await loadVerifiedScope()).toBeNull();
  });
  it.each(["sign-out", "replacement", "restore"])("invalidates the scope on %s", async (change) => {
    await saveVerifiedScope(currentSessionGeneration(), scope);
    if (change === "sign-out") await clearSessionToken();
    if (change === "replacement") await saveSessionToken("fake-session-a");
    if (change === "restore") await restoreSessionToken("fake-session-a");
    expect(await loadVerifiedScope()).toBeNull();
    expect(disk.has("autobots.integrations-scope")).toBe(false);
  });
  it("rejects a late verification after session replacement", async () => {
    const generation = currentSessionGeneration();
    await saveSessionToken("fake-session-b");
    await saveVerifiedScope(generation, scope);
    expect(disk.has("autobots.integrations-scope")).toBe(false);
  });
  it("serializes an in-flight scope write before sign-out deletes it", async () => {
    const pending = deferred();
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (key === "autobots.integrations-scope") await pending.promise;
      disk.set(key, value);
    });
    const saving = saveVerifiedScope(currentSessionGeneration(), scope);
    await Promise.resolve();
    await Promise.resolve();
    const clearing = clearSessionToken();
    pending.resolve();
    await Promise.all([saving, clearing]);
    expect(disk.has("autobots.integrations-scope")).toBe(false);
    expect(await loadVerifiedScope()).toBeNull();
  });
  it("treats malformed stored scopes as misses", async () => {
    await saveVerifiedScope(currentSessionGeneration(), scope);
    disk.set("autobots.integrations-scope", "{");
    expect(await loadVerifiedScope()).toBeNull();
  });
});
