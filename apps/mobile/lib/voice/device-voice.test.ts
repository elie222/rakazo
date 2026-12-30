import { deferred } from "@rakazo/core/test-async";
import * as SecureStore from "expo-secure-store";
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async (key: string) => store.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    store.set(key, value);
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    store.delete(key);
  }),
}));

const status = vi.hoisted(() => ({
  ready: false,
  fail: false,
  gate: undefined as Promise<void> | undefined,
}));
vi.mock("../api/api", () => ({
  rpc: vi.fn(async () => {
    await status.gate;
    if (status.fail) throw new Error("offline");
    return { ready: status.ready };
  }),
}));

describe("device voice preference", () => {
  beforeEach(() => {
    store.clear();
    status.ready = false;
    status.fail = false;
    status.gate = undefined;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key: string, value: string) => {
      store.set(key, value);
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key: string) => {
      store.delete(key);
    });
  });

  it("defaults to off without querying the server on a fresh install", async () => {
    const { DEVICE_VOICE_KEY, loadDeviceVoiceEnabled } = await import("./device-voice");
    const { rpc } = await import("../api/api");
    const asked = vi.mocked(rpc).mock.calls.length;
    expect(await loadDeviceVoiceEnabled()).toBe(false);
    expect(store.has(DEVICE_VOICE_KEY)).toBe(false);
    expect(vi.mocked(rpc).mock.calls.length).toBe(asked);
  });

  it("preserves a legacy on-device choice when a hosted voice is ready", async () => {
    store.set("rakazo.device-voice", "1");
    status.ready = true;
    const { DEVICE_VOICE_KEY, loadDeviceVoiceEnabled } = await import("./device-voice");
    expect(await loadDeviceVoiceEnabled()).toBe(true);
    expect(store.get(DEVICE_VOICE_KEY)).toBe("1");
  });

  it("resets a legacy auto-default when no hosted voice is ready", async () => {
    store.set("rakazo.device-voice", "1");
    status.ready = false;
    const { DEVICE_VOICE_KEY, loadDeviceVoiceEnabled } = await import("./device-voice");
    expect(await loadDeviceVoiceEnabled()).toBe(false);
    expect(store.get(DEVICE_VOICE_KEY)).toBe("0");
    status.ready = true;
    const { needsDeviceVoiceConfirmation } = await import("./device-voice");
    expect(await needsDeviceVoiceConfirmation()).toBe(true);
  });

  it("fails closed without persisting when migrating a legacy choice offline", async () => {
    store.set("rakazo.device-voice", "1");
    status.fail = true;
    const { DEVICE_VOICE_KEY, loadDeviceVoiceEnabled } = await import("./device-voice");
    expect(await loadDeviceVoiceEnabled()).toBe(true);
    expect(store.has(DEVICE_VOICE_KEY)).toBe(false);
  });

  it("checks eligibility without migrating until an explicit choice is saved", async () => {
    const { DEVICE_VOICE_KEY, needsDeviceVoiceConfirmation, saveDeviceVoiceEnabled } = await import(
      "./device-voice"
    );
    store.set("rakazo.device-voice", "1");
    expect(await needsDeviceVoiceConfirmation()).toBe(true);
    expect(store.has(DEVICE_VOICE_KEY)).toBe(false);
    await saveDeviceVoiceEnabled(false);
    expect(await needsDeviceVoiceConfirmation()).toBe(false);
  });

  it("retires an already migrated automatic choice after confirming device voice", async () => {
    const {
      DEVICE_VOICE_KEY,
      needsDeviceVoiceConfirmation,
      saveDeviceVoiceEnabled,
      loadDeviceVoiceEnabled,
    } = await import("./device-voice");
    store.set("rakazo.device-voice", "1");
    store.set(DEVICE_VOICE_KEY, "1");
    expect(await needsDeviceVoiceConfirmation()).toBe(true);
    await saveDeviceVoiceEnabled(true);
    expect(await needsDeviceVoiceConfirmation()).toBe(false);
    expect(await loadDeviceVoiceEnabled()).toBe(true);
  });

  it("keeps rollback playback local and permits retry if confirmation cleanup fails", async () => {
    const { DEVICE_VOICE_KEY, needsDeviceVoiceConfirmation, saveDeviceVoiceEnabled } = await import(
      "./device-voice"
    );
    store.set("rakazo.device-voice", "1");
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error("locked"));
    await expect(saveDeviceVoiceEnabled(true)).rejects.toThrow("locked");
    expect(store.get(DEVICE_VOICE_KEY)).toBe("1");
    expect(await needsDeviceVoiceConfirmation()).toBe(true);
    await saveDeviceVoiceEnabled(true);
    expect(await needsDeviceVoiceConfirmation()).toBe(false);
  });

  it("persists on and off", async () => {
    const { loadDeviceVoiceEnabled, saveDeviceVoiceEnabled } = await import("./device-voice");
    await saveDeviceVoiceEnabled(true);
    expect(await loadDeviceVoiceEnabled()).toBe(true);
    await saveDeviceVoiceEnabled(false);
    expect(await loadDeviceVoiceEnabled()).toBe(false);
  });

  it("reads a choice still being saved instead of racing ahead of it", async () => {
    const { DEVICE_VOICE_KEY, loadDeviceVoiceEnabled, saveDeviceVoiceEnabled } = await import(
      "./device-voice"
    );
    const landed = deferred();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (key, value) => {
      await landed.promise;
      store.set(key, value);
    });
    store.set("rakazo.device-voice", "1");
    const { needsDeviceVoiceConfirmation } = await import("./device-voice");
    const saving = saveDeviceVoiceEnabled(true);
    const confirming = needsDeviceVoiceConfirmation();
    const loading = loadDeviceVoiceEnabled();
    landed.resolve();
    await saving;
    expect(await loading).toBe(true);
    expect(await confirming).toBe(false);
    expect(store.get(DEVICE_VOICE_KEY)).toBe("1");
  });

  it("tells listeners at once and keeps a save that a listener fails in", async () => {
    const { saveDeviceVoiceEnabled, subscribeDeviceVoiceChoice } = await import("./device-voice");
    const heard = vi.fn(() => {
      throw new Error("listener broke");
    });
    const unsubscribe = subscribeDeviceVoiceChoice(heard);
    try {
      const saving = saveDeviceVoiceEnabled(true);
      expect(heard).toHaveBeenCalledOnce();
      await expect(saving).resolves.toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it("rejects when SecureStore cannot write, so callers can roll back", async () => {
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error("device locked"));
    const { saveDeviceVoiceEnabled, loadDeviceVoiceEnabled } = await import("./device-voice");

    await expect(saveDeviceVoiceEnabled(true)).rejects.toThrow("device locked");
    expect(await loadDeviceVoiceEnabled()).toBe(false);
  });

  it("rejects when SecureStore cannot read, instead of treating the preference as off", async () => {
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error("device locked"));
    const { loadDeviceVoiceEnabled } = await import("./device-voice");

    await expect(loadDeviceVoiceEnabled()).rejects.toThrow("device locked");
  });

  it("uses a cloud choice saved while a legacy status check was going offline", async () => {
    const { loadDeviceVoiceEnabled, saveDeviceVoiceEnabled } = await import("./device-voice");
    const { rpc } = await import("../api/api");
    const started = deferred();
    const finish = deferred();
    store.set("rakazo.device-voice", "1");
    vi.mocked(rpc).mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      throw new Error("offline");
    });
    const loading = loadDeviceVoiceEnabled();
    await started.promise;
    await saveDeviceVoiceEnabled(false);
    finish.resolve();
    expect(await loading).toBe(false);
  });
});
