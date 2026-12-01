import {
  ANDROID_DEVICE_AUTHORIZATION_HEADER,
  ANDROID_DEVICE_AVAILABILITY_PATH,
  ANDROID_DEVICE_ENROLL_PATH,
  androidDeviceConsentPath,
  androidDeviceGrantConfirmationPath,
} from "@rakazo/contracts/android-device-enrollment";
import { androidUsageGrantPath } from "@rakazo/contracts/devices/android-device-settings";
import { deferred } from "@rakazo/core/test-async";
import * as SecureStore from "expo-secure-store";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  allowThisAndroidUsage,
  listAndroidDevices,
  pairThisAndroid,
  readAndroidGrant,
  readAndroidPairing,
  readAndroidSettings,
  readThisAndroid,
  revokeAndroidGrant,
  setThisAndroidConsent,
} from "./android-device-settings";

const state = vi.hoisted(() => ({
  apiBase: "https://example.test",
  generation: 1,
  storage: new Map<string, string>(),
  fetch: vi.fn<typeof fetch>(),
  alert: vi.fn(),
  platform: { OS: "android" },
}));
vi.mock("expo/fetch", () => ({ fetch: state.fetch }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async (key: string) => state.storage.get(key) ?? null),
  deleteItemAsync: async (key: string) => {
    state.storage.delete(key);
  },
  setItemAsync: async (key: string, value: string) => {
    state.storage.set(key, value);
  },
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => state.apiBase,
  MAX_MOBILE_AUTH_RESPONSE_BYTES: 256 * 1024,
  captureApiRequestContext: async () => ({
    apiBase: state.apiBase,
    sessionGeneration: state.generation,
    headers: { authorization: "Bearer account" },
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => state.generation }));
vi.mock("../api/server-headers", () => ({ serverHeadersForUrl: () => ({}) }));
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  Platform: state.platform,
}));

const scope = {
  apiBase: "https://example.test",
  sessionGeneration: 1,
  storageScope: "a".repeat(64),
};
const target = { deviceId: "phone", token: "c".repeat(64) };
const uuid = "2fbb2d4d-912a-46a1-a1cb-6935026c5383";
const challenge = "d".repeat(64);
const storageKey = `rakazo.android_device.a.${scope.storageScope}`;
beforeEach(() => {
  state.fetch.mockReset();
  state.alert.mockReset();
  state.storage.clear();
  state.apiBase = scope.apiBase;
  state.generation = 1;
  state.platform.OS = "android";
  vi.stubGlobal("expo", {
    uuidv4: () => uuid,
    uuidv5: (base: string) => (base === scope.apiBase ? "a" : "b"),
  });
});
afterEach(() => vi.unstubAllGlobals());

function reply(body: unknown) {
  state.fetch.mockResolvedValueOnce(Response.json(body));
}
function sent(index: number) {
  const [url, init] = state.fetch.mock.calls[index]!;
  return {
    url,
    headers: new Headers(init?.headers),
    body: init?.body && JSON.parse(String(init.body)),
    method: init?.method,
    redirect: init?.redirect,
  };
}
async function pair() {
  reply(target);
  await pairThisAndroid(scope, "Pixel");
}

it("looks up availability and a local binding without creating a pairing", async () => {
  reply({ available: true, storageScope: scope.storageScope });
  await expect(readAndroidSettings()).resolves.toEqual(scope);
  await expect(readThisAndroid(scope)).resolves.toEqual({ paired: false });
  expect(state.storage.size).toBe(0);
  expect(state.fetch).toHaveBeenCalledTimes(1);
  expect(sent(0)).toMatchObject({
    url: scope.apiBase + ANDROID_DEVICE_AVAILABILITY_PATH,
    method: "GET",
  });
  state.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(readAndroidSettings()).resolves.toBeNull();
});

it("replays a lost response with the saved pairing key and sends no consent or Grant", async () => {
  state.fetch.mockRejectedValueOnce(new Error("reply lost"));
  await expect(pairThisAndroid(scope, "Pixel")).rejects.toThrow("reply lost");
  expect([...state.storage.values()].map((s) => JSON.parse(s))).toEqual([{ pairingKey: uuid }]);
  await pair();
  expect(sent(0)).toEqual(sent(1));
  expect(sent(0)).toMatchObject({
    url: scope.apiBase + ANDROID_DEVICE_ENROLL_PATH,
    body: { name: "Pixel", pairingKey: uuid },
    redirect: "error",
  });
  expect(sent(0).headers.has(ANDROID_DEVICE_AUTHORIZATION_HEADER)).toBe(false);
  await pairThisAndroid(scope, "Pixel");
  expect(state.fetch).toHaveBeenCalledTimes(2);
  expect(state.alert).not.toHaveBeenCalled();
});

it.each(["{", "null", JSON.stringify({ pairingKey: false, binding: {} })])(
  "lets the user replace a damaged record only by explicitly pairing (%s)",
  async (damaged) => {
    state.storage.set(storageKey, damaged);
    await expect(readAndroidPairing(scope)).resolves.toBeUndefined();
    await expect(readThisAndroid(scope)).resolves.toEqual({ paired: false });
    expect(state.storage.get(storageKey)).toBe(damaged);
    expect(state.fetch).not.toHaveBeenCalled();

    const stale = deferred<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockReturnValueOnce(stale.promise);
    const lookup = readAndroidPairing(scope);
    reply(target);
    await Promise.all([pairThisAndroid(scope, "Pixel"), pairThisAndroid(scope, "Pixel")]);
    stale.resolve(damaged);
    await expect(lookup).resolves.toBeUndefined();
    await expect(readAndroidPairing(scope)).resolves.toEqual(target);
    expect(sent(0).body).toEqual({ name: "Pixel", pairingKey: uuid });
    expect(state.fetch).toHaveBeenCalledTimes(1);
  },
);

it("preserves the usable part of a partially damaged record", async () => {
  const originalKey = "ddf2eea3-2859-493a-9631-f6bd6a11adbb";
  state.storage.set(storageKey, JSON.stringify({ pairingKey: originalKey, binding: {} }));
  await expect(readThisAndroid(scope)).resolves.toEqual({ paired: false });
  await pair();
  expect(sent(0).body).toEqual({ name: "Pixel", pairingKey: originalKey });

  const saved = JSON.stringify({ pairingKey: "damaged", binding: target });
  state.storage.set(storageKey, saved);
  await expect(readAndroidPairing(scope)).resolves.toEqual(target);
  await pairThisAndroid(scope, "Pixel");
  expect(state.storage.get(storageKey)).toBe(saved);
  expect(state.fetch).toHaveBeenCalledTimes(1);
});

it("propagates a SecureStore read failure without replacing the existing credential", async () => {
  const saved = JSON.stringify({ pairingKey: uuid, binding: target });
  state.storage.set(storageKey, saved);
  const unavailable = new Error("SecureStore is unavailable");
  const get = vi.mocked(SecureStore.getItemAsync);
  get.mockRejectedValueOnce(unavailable);
  await expect(readThisAndroid(scope)).rejects.toBe(unavailable);
  get.mockRejectedValueOnce(unavailable);
  await expect(pairThisAndroid(scope, "Pixel")).rejects.toBe(unavailable);
  await pairThisAndroid(scope, "Pixel");
  expect(state.storage.get(storageKey)).toBe(saved);
  expect(state.fetch).not.toHaveBeenCalled();
});

it("requires a second, separately confirmed on-device prompt for the action Grant", async () => {
  await pair();
  reply({ status: "pending", challenge });
  reply({ status: "confirmed" });
  const consent = setThisAndroidConsent(scope, target.deviceId, true, () => true);
  await vi.waitFor(() => expect(state.alert).toHaveBeenCalledTimes(1));
  expect(state.fetch).toHaveBeenCalledTimes(2);
  state.alert.mock.calls[0]![2][1].onPress();
  await consent;
  const consentUrl = scope.apiBase + androidDeviceConsentPath(target.deviceId);
  expect([sent(1).url, sent(2).url]).toEqual([consentUrl, consentUrl]);
  expect(sent(2).body).toEqual({ type: "confirm", challenge });
  expect(sent(2).headers.get(ANDROID_DEVICE_AUTHORIZATION_HEADER)).toBe(`Bearer ${target.token}`);
  reply({ status: "pending", challenge });
  reply({ status: "confirmed" });
  const grant = allowThisAndroidUsage(scope, target.deviceId, () => true);
  await vi.waitFor(() => expect(state.alert).toHaveBeenCalledTimes(2));
  expect(state.fetch).toHaveBeenCalledTimes(4);
  state.alert.mock.calls[1]![2][1].onPress();
  await grant;
  expect(sent(4).url).toBe(scope.apiBase + androidDeviceGrantConfirmationPath(target.deviceId));
});

it("discards only a definitely rejected enrollment intent, allowing an explicit retry", async () => {
  const next = "ddf2eea3-2859-493a-9631-f6bd6a11adbb";
  vi.stubGlobal("expo", {
    uuidv5: () => "a",
    uuidv4: vi.fn().mockReturnValueOnce(uuid).mockReturnValueOnce(next),
  });
  state.fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
  await expect(pairThisAndroid(scope, "Pixel")).rejects.toThrow();
  expect(state.storage.size).toBe(0);
  await pair();
  expect(sent(1).body).toEqual({ name: "Pixel", pairingKey: next });
});

it("requires an exact disable acknowledgement for the local phone", async () => {
  await pair();
  reply({ status: "confirmed" });
  await expect(setThisAndroidConsent(scope, target.deviceId, false, () => true)).rejects.toThrow();
  expect(sent(1).body).toEqual({ type: "disable" });
});

it("preserves the original binding without presenting it under another session or server", async () => {
  await pair();
  const saved = [...state.storage.entries()];
  state.generation = 2;
  await expect(readThisAndroid(scope)).rejects.toThrow();
  await expect(
    readThisAndroid({ ...scope, sessionGeneration: 2, storageScope: "b".repeat(64) }),
  ).resolves.toEqual({ paired: false });
  state.apiBase = "https://other.example.test";
  await expect(
    readThisAndroid({ ...scope, sessionGeneration: 2, apiBase: state.apiBase }),
  ).resolves.toEqual({ paired: false });
  expect([...state.storage.entries()]).toEqual(saved);
  expect(state.fetch).toHaveBeenCalledTimes(1);
});

it("lists and revokes with account auth alone, and checks the exact acknowledgement", async () => {
  reply({ devices: [{ id: target.deviceId, name: "Pixel" }] });
  reply({ status: "confirmed" });
  reply({ revoked: false });
  await expect(listAndroidDevices(scope)).resolves.toEqual([
    { id: target.deviceId, name: "Pixel" },
  ]);
  await expect(readAndroidGrant(scope, target.deviceId)).resolves.toBe("confirmed");
  await expect(revokeAndroidGrant(scope, target.deviceId)).rejects.toThrow();
  reply({ revoked: true });
  await revokeAndroidGrant(scope, target.deviceId);
  for (let i = 0; i < 4; i++) {
    expect(sent(i).headers.get("authorization")).toBe("Bearer account");
    expect(sent(i).headers.has(ANDROID_DEVICE_AUTHORIZATION_HEADER)).toBe(false);
  }
  expect(sent(3)).toMatchObject({
    url: scope.apiBase + androidUsageGrantPath(target.deviceId),
    method: "DELETE",
  });
});
