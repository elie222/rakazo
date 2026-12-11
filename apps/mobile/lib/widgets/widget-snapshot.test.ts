import { describe, expect, it } from "vitest";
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
const build = (
  bots: TestBot[],
  previews: WidgetPreviews = "always",
  at = now,
  chosen?: ReadonlySet<string>,
) =>
  buildWidgetSnapshot({
    apiBase: "https://api.example.test",
    userId: "user-1",
    now: at,
    previews,
    labels: { working: "Working…", waiting: "Needs attention" },
    spaces: [{ id: "space-1", bots }],
    needsYou: (entry) => entry.needsYou === true,
    chosen,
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

  it("keeps a bot a widget was set to show however far down the list it is", () => {
    const busy = Array.from({ length: MAX_WIDGET_BOTS }, (_, index) =>
      bot(`b${index}`, { needsYou: true }),
    );
    const quiet = bot("chosen", { updatedAt: "2025-01-01T00:00:00.000Z" });
    const ids = (chosen?: Set<string>) =>
      build([...busy, quiet], "always", now, chosen).snapshot.bots.map((entry) => entry.id);
    expect(ids()).not.toContain("chosen");
    expect(ids(new Set(["chosen", "gone"]))).toEqual([...busy.map((entry) => entry.id), "chosen"]);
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

  it("previews the bot's own latest message, plain text from the server, as one short line", () => {
    const long = `Wrap it in <div> and **bold**\n\nfor ${"later ".repeat(60)}`;
    const [entry] = snapshotOf([bot("a", { preview: long, previewFromBot: true })]).bots;
    expect(entry?.preview).toMatch(/^Wrap it in <div> and \*\*bold\*\* for later later/);
    expect(entry?.preview).not.toMatch(/\n/);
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

  it("cuts and cleans text so one odd name cannot break the snapshot Swift decodes", () => {
    // An emoji across the cut, a lone surrogate and a control character.
    const name = `${"a".repeat(58)}😀😀 \uD800tail\u0007`;
    const { snapshot } = build([
      bot("a", { name, preview: `Done \uDC00\u0000 ${"😀".repeat(100)}`, previewFromBot: true }),
    ]);
    const json = JSON.stringify(snapshot);
    expect(json).not.toMatch(/\\u(d[89ab]|0000|0007)/i);
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(json))).not.toThrow();
    const [entry] = snapshot.bots;
    expect(entry?.name).toBe(`${"a".repeat(58)}…`);
    expect(entry?.preview?.length).toBeLessThanOrEqual(MAX_PREVIEW_LENGTH);
    expect(entry?.preview?.startsWith("Done \uFFFD\uFFFD 😀")).toBe(true);
  });

  it("carries the rules a push applies while the app is closed, and the chat each row opens", () => {
    const { snapshot } = build([{ ...bot("a"), threadId: "thread-a" } as TestBot]);
    expect(snapshot.rules.order).toEqual(["waiting", "working", "idle"]);
    // A teammate's message (a completion with no run) settles nothing.
    expect(snapshot.rules.push).toEqual({
      help: "waiting",
      takeover: "waiting",
      failure: "idle",
      "completion:run": "idle",
    });
    expect(snapshot.bots[0]?.threadId).toBe("thread-a");
  });

  it("marks bots that cannot enter waiting so background pushes match the inbox", () => {
    const { snapshot } = buildWidgetSnapshot({
      apiBase: "https://api.example.test",
      userId: "user-1",
      now,
      previews: "always",
      labels: { working: "Working…", waiting: "Needs attention" },
      spaces: [{ id: "space-1", bots: [bot("logo"), bot("photo")] }],
      needsYou: () => false,
      canWait: (entry) => entry.id === "logo",
    });
    expect(snapshot.bots.find((entry) => entry.id === "logo")?.canWait).toBeUndefined();
    expect(snapshot.bots.find((entry) => entry.id === "photo")?.canWait).toBe(false);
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
