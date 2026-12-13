import { expect, it, vi } from "vitest";

it("keeps the keychain across a module reload, like the device keychain", async () => {
  const first = await import("expo-secure-store");
  await first.setItemAsync("token", "saved");
  vi.resetModules();
  const second = await import("expo-secure-store");
  expect(await second.getItemAsync("token")).toBe("saved");
});

it("starts each test with an empty keychain", async () => {
  const store = await import("expo-secure-store");
  expect(await store.getItemAsync("token")).toBeNull();
});
