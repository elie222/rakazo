import { deferred } from "@rakazo/core/test-async";
import * as SecureStore from "expo-secure-store";
import { expect, it, vi } from "vitest";
import {
  liveCallChoiceRevision,
  loadLiveCallChoice,
  saveLiveCallChoice,
  subscribeLiveCallChoice,
} from "./live-call-preference";

it("stores opt-in for the selected server and connection and removes it on opt-out", async () => {
  const changed = vi.fn();
  const unsubscribe = subscribeLiveCallChoice(changed);
  try {
    const revision = liveCallChoiceRevision();
    await saveLiveCallChoice("https://first.example.test", "account-space-connection");
    expect(await loadLiveCallChoice("https://first.example.test")).toBe("account-space-connection");
    expect(await loadLiveCallChoice("https://second.example.test")).toBeNull();
    await saveLiveCallChoice("https://first.example.test", null);
    expect(await loadLiveCallChoice("https://first.example.test")).toBeNull();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(liveCallChoiceRevision()).toBe(revision + 2);
  } finally {
    unsubscribe();
  }
});

it("stops a stale choice read after revocation while secure storage is still responding", async () => {
  await saveLiveCallChoice("https://first.example.test", "connection");
  const read = deferred<string | null>();
  vi.spyOn(SecureStore, "getItemAsync").mockReturnValueOnce(read.promise);
  const loading = loadLiveCallChoice("https://first.example.test");
  // Let the read reach secure storage before revoking its choice.
  await Promise.resolve();
  await saveLiveCallChoice("https://first.example.test", null);
  read.resolve(JSON.stringify(["https://first.example.test", "connection"]));
  expect(await loading).toBeNull();
});

it("keeps opt-in off when secure storage cannot be read", async () => {
  vi.spyOn(SecureStore, "getItemAsync").mockRejectedValueOnce(new Error("storage unavailable"));
  expect(await loadLiveCallChoice("https://first.example.test")).toBeNull();
});

it("waits for a revocation queued behind an earlier opt-in write", async () => {
  const first = deferred();
  const revoked = deferred();
  const deleting = deferred();
  let stored: string | null = null;
  vi.spyOn(SecureStore, "setItemAsync").mockImplementation(async (_key, value) => {
    await first.promise;
    stored = value;
  });
  vi.spyOn(SecureStore, "deleteItemAsync").mockImplementation(async () => {
    deleting.resolve();
    await revoked.promise;
    stored = null;
  });
  vi.spyOn(SecureStore, "getItemAsync").mockImplementation(async () => stored);
  const enabling = saveLiveCallChoice("https://example.test", "first");
  const loaded = loadLiveCallChoice("https://example.test");
  const disabling = saveLiveCallChoice("https://example.test", null);
  const answered = vi.fn();
  void loaded.then(answered);
  first.resolve();
  await deleting.promise;
  await Promise.resolve();
  expect(answered).not.toHaveBeenCalled();
  revoked.resolve();
  await Promise.all([enabling, disabling]);
  expect(await loaded).toBeNull();
});
