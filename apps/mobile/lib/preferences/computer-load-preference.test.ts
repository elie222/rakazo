import { COMPUTER_LOAD_STORAGE_KEY } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async (key: string) => store.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    store.set(key, value);
  }),
}));

describe("mobile computer load preference", () => {
  beforeEach(() => {
    store.clear();
    vi.resetModules();
  });

  it("stays hidden until the person turns it on", async () => {
    const { getCachedComputerLoadVisible, setComputerLoadPreference } = await import(
      "./computer-load-preference"
    );
    expect(getCachedComputerLoadVisible()).toBe(false);
    await setComputerLoadPreference(true);
    expect(getCachedComputerLoadVisible()).toBe(true);
    expect(store.get(COMPUTER_LOAD_STORAGE_KEY)).toBe("on");
  });

  it("loads a saved on preference and notifies subscribers", async () => {
    const { getCachedComputerLoadVisible, loadComputerLoadPreference, subscribeComputerLoad } =
      await import("./computer-load-preference");
    store.set(COMPUTER_LOAD_STORAGE_KEY, "on");
    const listener = vi.fn();
    subscribeComputerLoad(listener);

    await expect(loadComputerLoadPreference()).resolves.toBe(true);
    expect(getCachedComputerLoadVisible()).toBe(true);
    expect(listener).toHaveBeenCalledOnce();
  });

  it("notifies subscribers before SecureStore finishes", async () => {
    const gate = deferred();
    const { setItemAsync } = await import("expo-secure-store");
    vi.mocked(setItemAsync).mockImplementation(async () => {
      await gate.promise;
    });
    const { getCachedComputerLoadVisible, setComputerLoadPreference, subscribeComputerLoad } =
      await import("./computer-load-preference");
    const listener = vi.fn();
    subscribeComputerLoad(listener);

    const pending = setComputerLoadPreference(true);
    expect(getCachedComputerLoadVisible()).toBe(true);
    expect(listener).toHaveBeenCalledOnce();
    gate.resolve();
    await pending;
  });

  it("normalizes an empty stored value to off", async () => {
    store.set(COMPUTER_LOAD_STORAGE_KEY, "");
    const { loadComputerLoadPreference } = await import("./computer-load-preference");
    await expect(loadComputerLoadPreference()).resolves.toBe(false);
  });
});
