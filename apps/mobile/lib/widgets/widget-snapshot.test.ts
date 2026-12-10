import { describe, expect, it, vi } from "vitest";
import type { WidgetPreviews } from "./widget-snapshot";
import {
  buildWidgetSnapshot,
  MAX_PREVIEW_LENGTH,
  MAX_WIDGET_BOTS,
  MAX_WIDGET_IMAGES,
  widgetSnapshotContent,
} from "./widget-snapshot";

const now = new Date("2026-01-10T12:00:00.000Z");
type TestBot = {
  id: string;
  name: string;
  color: string;
  status: string;
  updatedAt: string;
  unread?: boolean;
  preview?: string;
  previewFromBot?: boolean;
  archivedAt?: string | null;
  snoozedUntil?: string | null;
  needsYou?: boolean;
};
const bot = (id: string, extra: Partial<TestBot> = {}): TestBot => ({
  id,
  name: `Bot ${id}`,
  color: "#8B5CF6::shape_1",
  status: "idle",
  updatedAt: "2026-01-10T11:00:00.000Z",
  ...extra,
});
const build = (bots: TestBot[], previews: WidgetPreviews = "always", at = now) =>
  buildWidgetSnapshot({
    apiBase: "https://api.example.test",
    userId: "user-1",
    now: at,
    previews,
    labels: { working: "Working…", waiting: "Needs attention" },
    spaces: [{ id: "space-1", bots }],
    needsYou: (entry) => entry.needsYou === true,
  });
const snapshotOf = (bots: TestBot[], previews?: WidgetPreviews) => build(bots, previews).snapshot;

describe("widget snapshot", () => {
  it("lists bots that need you first, then working ones, newest first, and counts every waiting bot", () => {
    const snapshot = snapshotOf([
      bot("idle-new", { updatedAt: "2026-01-10T11:59:00.000Z" }),
      bot("working", { status: "running" }),
      bot("waiting-old", { needsYou: true, updatedAt: "2026-01-09T11:00:00.000Z" }),
      // An approval waits on the user even while its run is still open.
      bot("waiting-new", { needsYou: true, status: "running" }),
      bot("failed", { status: "failed" }),
    ]);
    expect(snapshot.bots.map((entry) => [entry.id, entry.state, entry.activity])).toEqual([
      ["waiting-new", "waiting", "Needs attention"],
      ["waiting-old", "waiting", "Needs attention"],
      ["working", "working", "Working…"],
      ["idle-new", "idle", undefined],
      ["failed", "idle", undefined],
    ]);
    expect(snapshot).toMatchObject({ waiting: 2, userId: "user-1", version: 2 });
    expect(snapshot.bots[0]?.spaceId).toBe("space-1");
  });

  it("caps the list but still counts the waiting bots past it", () => {
    const bots = Array.from({ length: MAX_WIDGET_BOTS + 4 }, (_, index) =>
      bot(`b${index}`, { needsYou: true }),
    );
    const snapshot = snapshotOf(bots);
    expect(snapshot.bots).toHaveLength(MAX_WIDGET_BOTS);
    expect(snapshot.waiting).toBe(MAX_WIDGET_BOTS + 4);
  });

  it("leaves out archived and snoozed bots", () => {
    const snapshot = snapshotOf([
      bot("archived", { needsYou: true, archivedAt: "2026-01-01T00:00:00.000Z" }),
      bot("snoozed", { needsYou: true, snoozedUntil: "2026-01-11T00:00:00.000Z" }),
      bot("woken", { needsYou: true, snoozedUntil: "2026-01-09T00:00:00.000Z" }),
    ]);
    expect(snapshot.bots.map((entry) => entry.id)).toEqual(["woken"]);
    expect(snapshot.waiting).toBe(1);
  });

  it("marks the bots the inbox shows as unread", () => {
    const snapshot = snapshotOf([bot("read"), bot("unread", { unread: true })]);
    expect(Object.fromEntries(snapshot.bots.map((entry) => [entry.id, entry.unread]))).toEqual({
      read: false,
      unread: true,
    });
  });

  it("previews the bot's own latest message as one short plain line", () => {
    const long = `**Booked** the [train](https://example.test)\n\nfor ${"later ".repeat(60)}`;
    const [entry] = snapshotOf([bot("a", { preview: long, previewFromBot: true })]).bots;
    expect(entry?.preview).toMatch(/^Booked the train for later later/);
    expect(entry?.preview).not.toMatch(/[*[\]\n]/);
    expect(entry?.preview?.length).toBeLessThanOrEqual(MAX_PREVIEW_LENGTH);
    expect(entry?.preview?.endsWith("…")).toBe(true);
  });

  it("never carries the user's own words or anything the bot keeps private", () => {
    const secret = "my bank code is 1234";
    const snapshot = snapshotOf([
      // The latest message is the user's, so there is nothing of the bot's to show.
      bot("a", { preview: secret, previewFromBot: false }),
      bot("b", { preview: secret }),
      { ...bot("c"), instructions: secret, instructionHistory: [secret] } as TestBot,
    ]);
    expect(JSON.stringify(snapshot)).not.toContain(secret);
  });

  it("leaves message text out when notification previews are off", () => {
    const bots = [bot("a", { preview: "Draft is ready", previewFromBot: true })];
    expect(JSON.stringify(snapshotOf(bots, "never"))).not.toContain("Draft is ready");
    expect(snapshotOf(bots, "never").previews).toBe("never");
    expect(snapshotOf(bots, "unlocked").bots[0]?.preview).toBe("Draft is ready");
  });

  it("caps the photos it writes and draws the rest as colours", () => {
    const bots = Array.from({ length: MAX_WIDGET_IMAGES + 2 }, (_, index) =>
      bot(`b${index}`, {
        color: `data:image/png;base64,${Buffer.from(`photo ${index}`).toString("base64")}`,
      }),
    );
    const { snapshot, images } = build(bots);
    expect(images.size).toBe(MAX_WIDGET_IMAGES);
    expect(snapshot.bots.filter((entry) => entry.avatar.kind === "image")).toHaveLength(
      MAX_WIDGET_IMAGES,
    );
    expect(snapshot.bots.at(-1)?.avatar.kind).toBe("plain");
    // The photos go to files, never into the snapshot itself.
    expect(JSON.stringify(snapshot)).not.toContain("base64");
  });

  it("changes content with the account, not with the time it was taken", () => {
    const first = snapshotOf([bot("a")]);
    const later = build([bot("a")], "always", new Date(now.getTime() + 60_000)).snapshot;
    expect(widgetSnapshotContent(later)).toBe(widgetSnapshotContent(first));
    expect(widgetSnapshotContent({ ...first, userId: "user-2" })).not.toBe(
      widgetSnapshotContent(first),
    );
  });
});

describe("widget sync", () => {
  async function load(generation = 1) {
    vi.resetModules();
    const write = vi.fn();
    vi.doMock("expo-modules-core", () => ({
      requireOptionalNativeModule: () => ({ writeWidgetSnapshot: write }),
    }));
    const session = { generation, ready: generation, listeners: new Set<() => void>(), token: "t" };
    vi.doMock("../api/session", () => ({
      currentSessionGeneration: () => session.generation,
      currentReadySessionGeneration: () => session.ready,
      snapshotSessionToken: async () => ({ ok: true, value: session.token }),
      subscribeSessionGeneration: (listener: () => void) => {
        session.listeners.add(listener);
        return () => session.listeners.delete(listener);
      },
    }));
    const appState = new Set<(state: string) => void>();
    vi.doMock("../platform/app-foreground", () => ({
      subscribeAppState: (listener: (state: string) => void) => {
        appState.add(listener);
        return () => appState.delete(listener);
      },
    }));
    const sync = await import("./widget-sync");
    const open = () => {
      for (const listener of appState) listener("active");
    };
    return { ...sync, write, session, open };
  }

  it("writes only what changed and never for a session that has ended", async () => {
    const { syncWidgetSnapshot, write, session } = await load();
    const { snapshot, images } = build([bot("a")]);
    syncWidgetSnapshot(snapshot, images, 1);
    syncWidgetSnapshot({ ...snapshot, updatedAt: "later" }, images, 1);
    expect(write).toHaveBeenCalledTimes(1);
    syncWidgetSnapshot(snapshotOf([bot("b")]), new Map(), 1);
    expect(write).toHaveBeenCalledTimes(2);
    session.generation = 2;
    syncWidgetSnapshot(snapshotOf([bot("c")]), new Map(), 1);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("hands each photo over once", async () => {
    const { syncWidgetSnapshot, write } = await load();
    const photo = bot("a", {
      color: `data:image/png;base64,${Buffer.from("x").toString("base64")}`,
    });
    const first = build([photo]);
    syncWidgetSnapshot(first.snapshot, first.images, 1);
    expect(Object.keys(write.mock.lastCall?.[1] ?? {})).toHaveLength(1);
    const second = build([photo, bot("b")]);
    syncWidgetSnapshot(second.snapshot, second.images, 1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.lastCall?.[1]).toEqual({});
  });

  it("writes the inbox's bots again when the app opens, over a push's mark", async () => {
    const { startWidgetSync, syncWidgetSnapshot, write, open } = await load();
    const stop = startWidgetSync();
    const { snapshot, images } = build([bot("a")]);
    syncWidgetSnapshot(snapshot, images, 1);
    open();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.lastCall?.[0]).toBe(JSON.stringify(snapshot));
    stop();
  });

  it("clears the snapshot and photos on sign-out and ignores one built before it", async () => {
    const { startWidgetSync, syncWidgetSnapshot, write, session, open } = await load();
    const stop = startWidgetSync();
    syncWidgetSnapshot(snapshotOf([bot("a")]), new Map(), 1);
    session.token = "";
    for (const listener of session.listeners) listener();
    await vi.waitFor(() => expect(write).toHaveBeenLastCalledWith(null, {}));
    syncWidgetSnapshot(snapshotOf([bot("late")]), new Map(), 1);
    open();
    expect(write).toHaveBeenCalledTimes(2);
    stop();
  });
});
