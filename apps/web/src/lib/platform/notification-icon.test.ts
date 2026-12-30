import { flush } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notificationIcon, prepareNotificationIcons, trayIcon } from "./notification-icon.js";

let loads: string[];
let failLoad: boolean;
let context: { drawImage: ReturnType<typeof vi.fn> } | null;

class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(value: string) {
    loads.push(value);
    queueMicrotask(() => (failLoad ? this.onerror?.() : this.onload?.()));
  }
}

beforeEach(() => {
  loads = [];
  failLoad = false;
  context = { drawImage: vi.fn() };
  vi.stubGlobal("Image", FakeImage);
  vi.stubGlobal("document", {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => context,
      toDataURL: (type: string) => `data:${type};base64,cG5n`,
    }),
  });
});

afterEach(() => {
  prepareNotificationIcons([]);
  vi.unstubAllGlobals();
});

describe("notificationIcon", () => {
  it("rasterizes a drawn avatar to a 96px PNG once per avatar value", async () => {
    const bot = { id: "drawn", color: "#3366ff" };
    prepareNotificationIcons([bot]);
    expect(notificationIcon(bot)).toBeUndefined();
    await flush();
    prepareNotificationIcons([bot]);
    expect(notificationIcon(bot)).toBe("data:image/png;base64,cG5n");
    expect(loads).toHaveLength(1);
    expect(loads[0]).toMatch(/^data:image\/svg\+xml,/);
    expect(context?.drawImage).toHaveBeenCalledWith(expect.any(FakeImage), 0, 0, 96, 96);

    const edited = { ...bot, avatarSet: "rakazo" };
    expect(notificationIcon(edited)).toBeUndefined();
    prepareNotificationIcons([edited]);
    await flush();
    expect(loads).toHaveLength(2);
  });

  it("passes an uploaded photo through", () => {
    const bot = { id: "photo", color: "data:image/png;base64,cGhvdG8=" };
    prepareNotificationIcons([bot]);
    expect(notificationIcon(bot)).toBe(bot.color);
    expect(loads).toHaveLength(0);
  });

  it("forgets bots that are no longer listed", () => {
    const bot = { id: "photo", color: "data:image/png;base64,cGhvdG8=" };
    prepareNotificationIcons([bot]);
    prepareNotificationIcons([]);
    expect(notificationIcon(bot)).toBeUndefined();
  });

  it("falls back to the browser default when rasterizing fails", async () => {
    failLoad = true;
    const broken = { id: "broken-load", color: "#3366ff" };
    prepareNotificationIcons([broken]);
    await flush();
    expect(notificationIcon(broken)).toBeUndefined();

    failLoad = false;
    prepareNotificationIcons([broken]);
    await flush();
    expect(notificationIcon(broken)).toBe("data:image/png;base64,cG5n");

    context = null;
    const noCanvas = { id: "no-canvas", color: "#3366ff" };
    prepareNotificationIcons([noCanvas]);
    await flush();
    expect(notificationIcon(noCanvas)).toBeUndefined();
  });
});

it("retries failed tray artwork even when a refresh shared the pending image", async () => {
  const bot = { id: "tray", color: "#3366ff" };
  const first = new Map();
  const second = new Map();
  context = null;
  const pending = trayIcon(bot, new Map(), first);
  expect(trayIcon(bot, first, second)).toBe(pending);
  expect(await pending).toBeUndefined();

  context = { drawImage: vi.fn() };
  const third = new Map();
  expect(await trayIcon(bot, second, third)).toBe("data:image/png;base64,cG5n");
  await trayIcon(bot, third, new Map());
  expect(loads).toHaveLength(2);
});
