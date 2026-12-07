// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const KEY = "rakazo.screenGestures.v2";
// Kept while the screen's default gap was 80 px.
const LEGACY_KEY = "rakazo.screenGestures";

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  };
}

const blockedStorage = {
  getItem: () => {
    throw new Error("blocked");
  },
  setItem: () => {
    throw new Error("blocked");
  },
  removeItem: () => {
    throw new Error("blocked");
  },
};

/** A fresh copy of the module, as on a page load, reading `storage`. */
async function load(storage: object = memoryStorage()) {
  vi.stubGlobal("localStorage", storage);
  vi.resetModules();
  return import("./screen-gestures");
}

const frame = () => ({ postMessage: vi.fn() });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("screen gesture memory", () => {
  it("keeps a reported change on the device", async () => {
    const storage = memoryStorage();
    const { answerScreenGestures, screenGesturesPreference } = await load(storage);
    const report = { rakazoScreenGestures: { mode: "three", gapPx: 120 } };
    expect(answerScreenGestures(report, frame())).toBe(true);
    expect(screenGesturesPreference.get()).toEqual({ mode: "three", gapPx: 120 });
    expect(JSON.parse(storage.items.get(KEY) ?? "null")).toEqual({ mode: "three", gapPx: 120 });
    // There again after a reload.
    const reloaded = await load(storage);
    expect(reloaded.screenGesturesPreference.get()).toEqual({ mode: "three", gapPx: 120 });
  });

  it("lets an 80 px gap kept before the screen's default became 120 px give way to it", async () => {
    const old = (value: unknown) => memoryStorage({ [LEGACY_KEY]: JSON.stringify(value) });
    const { SCREEN_GESTURES_STORAGE_KEY, screenGesturesPreference } = await load(
      old({ mode: "three", gapPx: 80 }),
    );
    expect(SCREEN_GESTURES_STORAGE_KEY).toBe(KEY);
    // The screen reported the whole set on every change, so a change of mode kept the old default.
    expect(screenGesturesPreference.get()).toEqual({ mode: "three", gapPx: 120 });
    // Any other gap was the person's own.
    const other = await load(old({ mode: "gap", gapPx: 100 }));
    expect(other.screenGesturesPreference.get()).toEqual({ mode: "gap", gapPx: 100 });
    expect((await load(old("broken"))).screenGesturesPreference.get()).toBeNull();
    // What is kept now wins, and an 80 px gap kept now is one the person chose.
    const both = memoryStorage({
      [LEGACY_KEY]: JSON.stringify({ mode: "gap", gapPx: 100 }),
      [KEY]: JSON.stringify({ mode: "gap", gapPx: 80 }),
    });
    expect((await load(both)).screenGesturesPreference.get()).toEqual({ mode: "gap", gapPx: 80 });
  });

  it("clamps a reported gap to the screen page's slider", async () => {
    const { screenGesturesMessage } = await load();
    expect(screenGesturesMessage({ rakazoScreenGestures: { mode: "gap", gapPx: 999 } })).toEqual({
      mode: "gap",
      gapPx: 200,
    });
    expect(screenGesturesMessage({ rakazoScreenGestures: { mode: "gap", gapPx: 1 } })).toEqual({
      mode: "gap",
      gapPx: 40,
    });
    expect(screenGesturesMessage({ rakazoScreenGestures: { mode: "gap", gapPx: 87 } })).toEqual({
      mode: "gap",
      gapPx: 88,
    });
  });

  it("reads only the settings' fields from a report", async () => {
    const { screenGesturesMessage } = await load();
    expect(
      screenGesturesMessage({ rakazoScreenGestures: { mode: "gap", gapPx: 100, extra: "x" } }),
    ).toEqual({ mode: "gap", gapPx: 100 });
  });

  it("keeps whether close fingers pinch, and gives it back to the screen", async () => {
    const storage = memoryStorage();
    const { answerScreenGestures, screenGesturesMessage, screenGesturesPreference } =
      await load(storage);
    const off = { mode: "gap", gapPx: 120, closePinch: false };
    expect(answerScreenGestures({ rakazoScreenGestures: off }, frame())).toBe(true);
    expect(screenGesturesPreference.get()).toStrictEqual(off);
    const reloaded = await load(storage);
    const screen = frame();
    reloaded.answerScreenGestures({ rakazoScreenGesturesSupported: true }, screen);
    expect(screen.postMessage).toHaveBeenCalledWith({ rakazoScreenGesturesRestore: off }, "*");
    // Anything but true or false is left out, so the screen keeps its own.
    expect(
      screenGesturesMessage({
        rakazoScreenGestures: { mode: "gap", gapPx: 120, closePinch: "no" },
      }),
    ).toStrictEqual({ mode: "gap", gapPx: 120 });
  });

  it("keeps the close-finger pinch when a screen built before it reports a change", async () => {
    const storage = memoryStorage({
      [KEY]: JSON.stringify({ mode: "gap", gapPx: 120, closePinch: false }),
    });
    const { answerScreenGestures, screenGesturesPreference } = await load(storage);
    answerScreenGestures({ rakazoScreenGestures: { mode: "three", gapPx: 100 } }, frame());
    expect(screenGesturesPreference.get()).toStrictEqual({
      mode: "three",
      gapPx: 100,
      closePinch: false,
    });
  });

  it.each([
    null,
    "text",
    {},
    { rakazoScreen: "connected" },
    { rakazoScreenGestures: null },
    { rakazoScreenGestures: "three" },
    { rakazoScreenGestures: { mode: "four", gapPx: 100 } },
    { rakazoScreenGestures: { mode: "gap" } },
    { rakazoScreenGestures: { mode: "gap", gapPx: "100" } },
    { rakazoScreenGestures: { mode: "gap", gapPx: Number.NaN } },
    { rakazoScreenGestures: { mode: "gap", gapPx: Number.POSITIVE_INFINITY } },
    { rakazoScreenGesturesSupported: "yes" },
  ])("ignores %j", async (data) => {
    const storage = memoryStorage({ [KEY]: JSON.stringify({ mode: "gap", gapPx: 60 }) });
    const { answerScreenGestures, screenGesturesPreference } = await load(storage);
    const target = frame();
    expect(answerScreenGestures(data, target)).toBe(false);
    expect(screenGesturesPreference.get()).toEqual({ mode: "gap", gapPx: 60 });
    expect(target.postMessage).not.toHaveBeenCalled();
  });

  it("gives the kept settings to a frame that says it can take them", async () => {
    const { answerScreenGestures } = await load(
      memoryStorage({ [KEY]: JSON.stringify({ mode: "three", gapPx: 120 }) }),
    );
    const target = frame();
    expect(answerScreenGestures({ rakazoScreenGesturesSupported: true }, target)).toBe(true);
    expect(target.postMessage).toHaveBeenCalledOnce();
    expect(target.postMessage).toHaveBeenCalledWith(
      { rakazoScreenGesturesRestore: { mode: "three", gapPx: 120 } },
      "*",
    );
  });

  it("gives nothing when nothing is kept, or what is kept is damaged", async () => {
    for (const storage of [
      memoryStorage(),
      memoryStorage({ [KEY]: "{not json" }),
      memoryStorage({ [KEY]: JSON.stringify({ mode: "four", gapPx: 100 }) }),
    ]) {
      const { answerScreenGestures, screenGesturesPreference } = await load(storage);
      const target = frame();
      expect(answerScreenGestures({ rakazoScreenGesturesSupported: true }, target)).toBe(true);
      expect(target.postMessage).not.toHaveBeenCalled();
      expect(screenGesturesPreference.get()).toBeNull();
    }
  });

  it("keeps the settings for this page's life when storage is blocked", async () => {
    const { answerScreenGestures } = await load(blockedStorage);
    expect(() =>
      answerScreenGestures({ rakazoScreenGestures: { mode: "three", gapPx: 100 } }, frame()),
    ).not.toThrow();
    const next = frame();
    answerScreenGestures({ rakazoScreenGesturesSupported: true }, next);
    expect(next.postMessage).toHaveBeenCalledWith(
      { rakazoScreenGesturesRestore: { mode: "three", gapPx: 100 } },
      "*",
    );
  });
});
