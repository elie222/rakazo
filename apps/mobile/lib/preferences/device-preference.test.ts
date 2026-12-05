import { speechRatePreference } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import * as SecureStore from "expo-secure-store";
import { expect, it, vi } from "vitest";
import { createDevicePreference } from "./device-preference";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

it("retries a locked store, shares pending reads and keeps a newer choice", async () => {
  const pending = deferred<string>();
  vi.mocked(SecureStore.getItemAsync)
    .mockRejectedValueOnce(new Error("locked"))
    .mockReturnValueOnce(pending.promise);
  const preference = createDevicePreference(speechRatePreference);
  await expect(preference.load()).resolves.toBe(1);
  const retried = preference.load();
  expect(preference.load()).toBe(retried);
  await preference.set(2);
  pending.resolve("1.5");
  await expect(retried).resolves.toBe(2);
  await preference.set(1);
  expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(speechRatePreference.key);
  expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(2);
});
