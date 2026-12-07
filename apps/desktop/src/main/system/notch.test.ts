import { EventEmitter } from "node:events";
import { screen } from "electron";
import type { Mock } from "vitest";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseNotchState, registerDesktopNotch } from "./notch.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, arg?: unknown) => unknown>(),
  windows: [] as Array<{ destroy: Mock }>,
}));

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeWindow extends EventEmitter {
    destroyed = false;
    destroy = vi.fn(() => {
      this.destroyed = true;
    });
    isDestroyed = () => this.destroyed;
    webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    });
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    loadFile = vi.fn(async () => undefined);
    setBounds = vi.fn();
    showInactive = vi.fn();
    constructor() {
      super();
      mocks.windows.push(this);
    }
    static getAllWindows = () => [];
    static fromWebContents = (contents: { appWindow?: unknown }) => contents.appWindow ?? null;
  }
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } };
  return {
    BrowserWindow: FakeWindow,
    app: new EventEmitter(),
    screen: Object.assign(new EventEmitter(), {
      getAllDisplays: () => [display],
      getPrimaryDisplay: () => display,
      getDisplayMatching: () => display,
    }),
  };
});
vi.mock("../ipc/ipc.js", () => ({
  handleIpc: (channel: string, handler: (event: unknown, arg?: unknown) => unknown) =>
    mocks.handlers.set(channel, handler),
}));

const avatar = { id: "a", color: "#FF781C", avatarSet: "rakazo", pose: "writing" };
const row = {
  chatKey: "bot:a",
  spaceId: "s1",
  title: "Maya",
  line: "Needs you",
  status: "waiting",
  avatar,
};
const photo = `data:image/webp;base64,${"A".repeat(100)}`;

it("keeps a well-formed state and caps its rows and a group's members", () => {
  const rows = Array.from({ length: 10 }, () => ({ ...row, members: Array(5).fill(avatar) }));
  const parsed = parseNotchState({ count: 10, waiting: 10, rows, more: 2, locale: "it" });
  expect(parsed?.rows).toHaveLength(8);
  expect(parsed?.rows[0]?.members).toHaveLength(3);
  expect(parsed).toMatchObject({ more: 2, locale: "it" });
});

it("drops what the Notch does not draw", () => {
  const rows = [{ ...row, secret: "x", avatar: { ...avatar, extra: 1 } }];
  expect(parseNotchState({ count: 1, waiting: 1, rows, token: "x" })).toEqual({
    count: 1,
    waiting: 1,
    rows: [{ ...row }],
  });
});

it("keeps a photo thumbnail and a shape, and refuses a photo that is too big", () => {
  const color = (value: string) => [{ ...row, avatar: { ...avatar, color: value } }];
  expect(parseNotchState({ count: 1, waiting: 0, rows: color(photo) })).not.toBeNull();
  expect(parseNotchState({ count: 1, waiting: 0, rows: color("#A97EFE::shape_3") })).not.toBeNull();
  expect(
    parseNotchState({ count: 1, waiting: 0, rows: color("#A97EFE::shape_1234") }),
  ).not.toBeNull();
  const big = `data:image/webp;base64,${"A".repeat(40_001)}`;
  expect(parseNotchState({ count: 1, waiting: 0, rows: color(big) })).toBeNull();
});

it.each([
  null,
  "state",
  { count: -1, waiting: 0, rows: [] },
  { count: 1, waiting: 0, rows: [{ ...row, status: "done" }] },
  { count: 1, waiting: 0, rows: [{ ...row, avatar: undefined }] },
  { count: 1, waiting: 0, rows: [{ ...row, avatar: { ...avatar, pose: "Not a pose" } }] },
  { count: 1, waiting: 0, rows: [{ ...row, avatar: { ...avatar, color: "url(javascript:1)" } }] },
  { count: 1, waiting: 0, rows: [{ ...row, spaceId: undefined }] },
  { count: 1, waiting: 0, rows: [{ ...row, spaceId: "../x" }] },
  { count: 1, waiting: 0, rows: [{ ...row, since: "yesterday-ish" }] },
])("rejects a malformed state (%j)", (state) => {
  expect(parseNotchState(state)).toBeNull();
});

it("shortens a long name or line instead of refusing the whole state", () => {
  const long = "x".repeat(500);
  const parsed = parseNotchState({
    count: 1,
    waiting: 0,
    alert: long,
    rows: [{ ...row, title: long, line: long, prompt: long, spaceName: long }],
  });
  expect(parsed?.alert).toHaveLength(200);
  expect(parsed?.rows[0]).toMatchObject({
    title: "x".repeat(200),
    line: "x".repeat(200),
    prompt: "x".repeat(200),
    spaceName: "x".repeat(200),
  });
  expect(parseNotchState({ count: 1, waiting: 0, rows: [{ ...row, line: 5 }] })).toBeNull();
});

it("hides the Notch when the page that feeds it navigates away, and not on an in-page route", () => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  onTestFinished(() => {
    Object.defineProperty(process, "platform", { value: platform });
  });
  registerDesktopNotch(() => undefined);
  // Nothing watches the screens while there is no Notch.
  expect(screen.listenerCount("display-added")).toBe(0);
  const set = mocks.handlers.get("desktop.notch.set");
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const state = { count: 1, waiting: 0, rows: [row] };
  set?.({ sender }, state);
  set?.({ sender }, state);
  expect(mocks.windows).toHaveLength(1);
  expect(sender.listenerCount("did-navigate")).toBe(1);
  expect(screen.listenerCount("display-added")).toBe(1);

  sender.emit("did-navigate-in-page");
  expect(mocks.windows[0]?.destroy).not.toHaveBeenCalled();
  sender.emit("did-navigate");
  expect(mocks.windows[0]?.destroy).toHaveBeenCalledTimes(1);
  expect(screen.listenerCount("display-added")).toBe(0);

  // The next page shows it again, and a crashed renderer hides it too.
  set?.({ sender }, state);
  expect(mocks.windows).toHaveLength(2);
  sender.emit("render-process-gone");
  expect(mocks.windows[1]?.destroy).toHaveBeenCalledTimes(1);

  // Another page takes over: the first no longer owns it, and its listeners are gone.
  const other = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  set?.({ sender: other }, state);
  expect(sender.listenerCount("did-navigate")).toBe(0);
  expect(other.listenerCount("did-navigate")).toBe(1);
  other.emit("destroyed");
  expect(mocks.windows[2]?.destroy).toHaveBeenCalledTimes(1);
  expect(other.listenerCount("did-navigate")).toBe(0);
});

it("closes the Notch with the app window that macOS keeps warm, and brings it back with the latest state", () => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  onTestFinished(() => {
    Object.defineProperty(process, "platform", { value: platform });
  });
  registerDesktopNotch(() => undefined);
  const set = mocks.handlers.get("desktop.notch.set");
  const appWindow = Object.assign(new EventEmitter(), { isVisible: () => true });
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, appWindow });
  const state = { count: 1, waiting: 1, rows: [row], alert: "bot:a" };
  const first = mocks.windows.length;
  set?.({ sender }, state);
  expect(mocks.windows).toHaveLength(first + 1);

  appWindow.emit("close");
  expect(mocks.windows[first]?.destroy).toHaveBeenCalledTimes(1);
  // States that arrive while it is closed are kept, not shown.
  const later = { ...state, count: 2 };
  set?.({ sender }, later);
  expect(mocks.windows).toHaveLength(first + 1);

  appWindow.emit("show");
  expect(mocks.windows).toHaveLength(first + 2);
  const shown = mocks.windows[first + 1] as unknown as {
    webContents: EventEmitter & { send: Mock };
  };
  shown.webContents.emit("did-finish-load");
  const [, sent] =
    shown.webContents.send.mock.calls.find(([channel]) => channel === "desktop.notch.state") ?? [];
  // The rows come back; the alert, which was for then, does not.
  expect(sent).toMatchObject({ count: 2 });
  expect(sent).not.toHaveProperty("alert");
});

it("waits a moment before closing on a null, so a Space switch does not blink it", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  onTestFinished(() => {
    Object.defineProperty(process, "platform", { value: platform });
  });
  registerDesktopNotch(() => undefined);
  const set = mocks.handlers.get("desktop.notch.set");
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const state = { count: 1, waiting: 0, rows: [row] };
  const first = mocks.windows.length;
  set?.({ sender }, state);
  set?.({ sender }, null);
  set?.({ sender }, state);
  vi.advanceTimersByTime(5000);
  expect(mocks.windows[first]?.destroy).not.toHaveBeenCalled();
  set?.({ sender }, null);
  vi.advanceTimersByTime(5000);
  expect(mocks.windows[first]?.destroy).toHaveBeenCalledTimes(1);
});
