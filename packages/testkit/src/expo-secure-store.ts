import { vi } from "vitest";

/**
 * `expo-secure-store` as a test runs it: an in-memory keychain. Each function is a `vi.fn`, so a
 * test can grab it with `vi.mocked` to fail a read or check a write. The keychain and the
 * functions are reset before each test (see pin-test-env.ts). The keychain lives on globalThis, so
 * like the real one it survives a reload with vi.resetModules() within a test.
 */
const keychainKey = Symbol.for("rakazo.test-secure-store-keychain");
const globals = globalThis as { [keychainKey]?: Map<string, string> };
globals[keychainKey] ??= new Map();
const keychain = globals[keychainKey];

export const AFTER_FIRST_UNLOCK = 0;
export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 1;
export const ALWAYS = 2;
export const WHEN_PASSCODE_SET_THIS_DEVICE_ONLY = 3;
export const ALWAYS_THIS_DEVICE_ONLY = 4;
export const WHEN_UNLOCKED = 5;
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 6;

export const getItem = vi.fn((key: string): string | null => keychain.get(key) ?? null);
export const setItem = vi.fn((key: string, value: string): void => {
  keychain.set(key, value);
});
export const getItemAsync = vi.fn(
  async (key: string): Promise<string | null> => keychain.get(key) ?? null,
);
export const setItemAsync = vi.fn(async (key: string, value: string): Promise<void> => {
  keychain.set(key, value);
});
export const deleteItemAsync = vi.fn(async (key: string): Promise<void> => {
  keychain.delete(key);
});
export const isAvailableAsync = vi.fn(async () => true);
export const canUseBiometricAuthentication = vi.fn(() => false);

const fakes = [
  getItem,
  setItem,
  getItemAsync,
  setItemAsync,
  deleteItemAsync,
  isAvailableAsync,
  canUseBiometricAuthentication,
];

// pin-test-env.ts runs every registered reset before each test.
const resets = Symbol.for("rakazo.test-stub-resets");
// A Set, so a copy loaded again after vi.resetModules() adds its reset instead of replacing one.
const registry = globalThis as { [resets]?: Set<() => void> };
registry[resets] ??= new Set();
registry[resets].add(() => {
  keychain.clear();
  for (const fake of fakes) fake.mockReset();
});
