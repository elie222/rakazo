import { flush } from "@rakazo/core/test-async";
import { describe, expect, it } from "vitest";
import { buildWidgetSnapshot } from "./widget-snapshot";
import { chosenWidgetBots, createWidgetWriter } from "./widget-writer";

const DAY = 24 * 60 * 60 * 1000;
const photo = (text: string) => `data:image/png;base64,${Buffer.from(text).toString("base64")}`;
const bot = (id: string, color = "#8B5CF6::shape_1") => ({
  id,
  name: `Bot ${id}`,
  color,
  status: "idle",
  updatedAt: "2026-01-10T11:00:00.000Z",
});
const build = (bots: ReturnType<typeof bot>[]) =>
  buildWidgetSnapshot({
    apiBase: "https://api.example.test",
    userId: "user-1",
    now: new Date("2026-01-10T12:00:00.000Z"),
    previews: "always",
    labels: { working: "Working…", waiting: "Needs attention" },
    spaces: [{ id: "space-1", bots }],
    needsYou: () => false,
  });

/** The App Group as the native store keeps it, with a push that can mark it, and a session. */
function setup() {
  let clock = 1_000;
  const files = new Set<string>();
  const store = {
    json: null as string | null,
    writes: [] as { json: string | null; images: Record<string, string>; startedAt?: number }[],
    patched: 0,
    write(json: string | null, images: Record<string, string>, startedAt?: number) {
      store.writes.push(startedAt === undefined ? { json, images } : { json, images, startedAt });
      store.json = json;
      // Native keeps only the photos the snapshot names and writes the ones it is handed.
      const named = new Set(
        json
          ? (JSON.parse(json) as ReturnType<typeof build>["snapshot"]).bots.flatMap((entry) =>
              entry.avatar.kind === "image" ? [entry.avatar.file] : [],
            )
          : [],
      );
      for (const file of [...files]) if (!named.has(file)) files.delete(file);
      for (const file of Object.keys(images)) if (named.has(file)) files.add(file);
    },
    patchedAt: () => store.patched,
    push() {
      store.patched = ++clock;
      store.json = "patched";
    },
  };
  const listeners = new Set<() => void>();
  const session = {
    current: 1,
    account: 1,
    ready: 1,
    generation: () => session.current,
    accountGeneration: () => session.account,
    readyGeneration: () => session.ready,
    token: async () => ({ ok: true as const, value: session.tokenValue }),
    tokenValue: "token",
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    change(token: string, ready = true, sameAccount = false) {
      session.current += 1;
      if (!sameAccount) session.account = session.current;
      if (ready) session.ready = session.current;
      session.tokenValue = token;
      for (const listener of listeners) listener();
    },
  };
  const writer = createWidgetWriter(store, session);
  const read = () => ({ generation: session.current, startedAt: ++clock });
  return { store, files, session, writer, read };
}

describe("widget writer", () => {
  it("writes only what changed, and nothing from a session that has ended", () => {
    const { store, session, writer, read } = setup();
    const inbox = read();
    const { snapshot, images } = build([bot("a")]);
    writer.write(snapshot, images, inbox);
    writer.write({ ...snapshot, updatedAt: "later" }, images, inbox);
    expect(store.writes).toHaveLength(1);
    const late = read();
    session.change("other");
    writer.write(build([bot("b")]).snapshot, new Map(), late);
    expect(store.writes).toHaveLength(1);
  });

  it("keeps a push's mark until an inbox read asked for after it", () => {
    const { store, writer, read } = setup();
    const before = read();
    const { snapshot, images } = build([bot("a")]);
    writer.write(snapshot, images, before);
    store.push();
    // The app comes back with the inbox it read before the push.
    writer.write(snapshot, images, before);
    writer.write(build([bot("a"), bot("b")]).snapshot, new Map(), before);
    expect(store.json).toBe("patched");
    // A read after the push replaces it, even with the same bots as before.
    writer.write(snapshot, images, read());
    expect(store.json).toBe(JSON.stringify(snapshot));
  });

  it("writes the same bots again when native kept a push that landed as it wrote", () => {
    const { store, writer, read } = setup();
    const { snapshot, images } = build([bot("a")]);
    const write = store.write;
    // The push lands after the writer checked, so native keeps its mark and drops the write.
    store.write = () => store.push();
    writer.write(snapshot, images, read());
    store.write = write;
    expect(store.json).toBe("patched");
    writer.write(snapshot, images, read());
    expect(store.json).toBe(JSON.stringify(snapshot));
  });

  it("hands a photo over again when it comes back after leaving", () => {
    const { store, files, writer, read } = setup();
    const withPhoto = build([bot("a", photo("a"))]);
    const [file] = [...withPhoto.images.keys()];
    writer.write(withPhoto.snapshot, withPhoto.images, read());
    writer.write(withPhoto.snapshot, withPhoto.images, read());
    expect(store.writes).toHaveLength(1);
    const without = build([bot("b")]);
    writer.write(without.snapshot, without.images, read());
    expect(files.size).toBe(0);
    writer.write(withPhoto.snapshot, withPhoto.images, read());
    expect(Object.keys(store.writes.at(-1)?.images ?? {})).toEqual([file]);
    expect([...files]).toEqual([file]);
  });

  it("clears a signed-out session at start, as well as on a later sign-out", async () => {
    const { store, session, writer, read } = setup();
    // The app quit after the sign-out removed the token, before it cleared the widgets.
    session.tokenValue = "";
    const stop = writer.start();
    await flush();
    expect(store.writes).toEqual([{ json: null, images: {} }]);
    session.change("token");
    const inbox = read();
    writer.write(build([bot("a")]).snapshot, new Map(), inbox);
    session.change("");
    await flush();
    expect(store.writes.at(-1)).toEqual({ json: null, images: {} });
    // A snapshot built before the sign-out never brings the account back.
    writer.write(build([bot("late")]).snapshot, new Map(), inbox);
    expect(store.json).toBeNull();
    stop();
  });

  it("leaves the widgets alone during a verified same-account token rotation", async () => {
    const { store, session, writer } = setup();
    const stop = writer.start();
    // Same-account rotation does not change accountGeneration; mid-write keychain may read empty.
    session.change("", false, true);
    await flush();
    expect(store.writes).toEqual([]);
    stop();
  });

  it("clears the previous account immediately on a direct account switch, then accepts the new one", async () => {
    const { store, session, writer, read } = setup();
    const stop = writer.start();
    await flush();
    const oldRead = read();
    writer.write(build([bot("a")]).snapshot, new Map(), oldRead);
    expect(store.json).not.toBeNull();
    // Direct non-empty to non-empty switch: token never reads empty, but accountGeneration advances.
    session.change("other-account-token");
    await flush();
    expect(store.json).toBeNull();
    // A late read from the previous account cannot bring it back.
    writer.write(build([bot("old")]).snapshot, new Map(), oldRead);
    expect(store.json).toBeNull();
    // A fresh read owned by the new account writes cleanly.
    const next = build([bot("b")]).snapshot;
    writer.write(next, new Map(), read());
    expect(store.json).toBe(JSON.stringify(next));
    stop();
  });

  it("passes read.startedAt to native and re-sends photos after a push advances patchedAt", () => {
    const { store, writer, read } = setup();
    const withPhoto = build([bot("a", photo("a"))]);
    const [file] = [...withPhoto.images.keys()];
    const first = read();
    writer.write(withPhoto.snapshot, withPhoto.images, first);
    expect(store.writes.at(-1)?.startedAt).toBe(first.startedAt);
    store.push();
    const afterPush = read();
    writer.write(withPhoto.snapshot, withPhoto.images, afterPush);
    expect(store.writes.at(-1)?.startedAt).toBe(afterPush.startedAt);
    expect(Object.keys(store.writes.at(-1)?.images ?? {})).toEqual([file]);
  });
});

describe("chosen widget bots", () => {
  it("keeps the bots a widget drew lately", () => {
    const now = 10 * DAY;
    expect(chosenWidgetBots({ a: now - DAY, b: now - 4 * DAY, c: "x" as never }, now)).toEqual(
      new Set(["a"]),
    );
  });
});
