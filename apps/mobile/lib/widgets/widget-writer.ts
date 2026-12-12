import type { WidgetSnapshot } from "./widget-snapshot";
import { widgetSnapshotContent } from "./widget-snapshot";

/** The App Group side of the widgets, in modules/rakazo-notifications (RakazoWidgetSnapshot.swift). */
type WidgetStore = {
  /**
   * Saves the snapshot, or clears it with every photo; writes `images` and deletes unnamed photos.
   * When `startedAt` is passed, native drops the write if a push landed after it on its queue.
   */
  write(json: string | null, images: Record<string, string>, startedAt?: number): void;
  /** When a push last marked a bot in the saved snapshot, in milliseconds; 0 when none has. */
  patchedAt(): number;
};

type WidgetSession = {
  generation(): number;
  /** Changes on every sign-out, account switch, or server switch; survives same-account rotation. */
  accountGeneration(): number;
  /** The generation whose change finished; a keychain read during a change says nothing. */
  readyGeneration(): number;
  token(): Promise<{ ok: true; value: string } | { ok: false }>;
  subscribe(listener: () => void): () => void;
};

/** A successful inbox read: the session it was made in, and when it was asked for. */
export type InboxRead = { generation: number; startedAt: number };

/**
 * How long a widget's or the control's bot choice counts after it last drew it. Each redraws at
 * least every quarter of an hour while it is on screen; the store drops older marks.
 */
export const CHOICE_LIFETIME_MS = 3 * 24 * 60 * 60 * 1000;

/** The bots widgets were set to show, from when each last drew them (BotsSnapshot.swift). */
export function chosenWidgetBots(seen: Record<string, number>, now: number): Set<string> {
  return new Set(
    Object.entries(seen).flatMap(([botId, at]) =>
      typeof at === "number" && now - at < CHOICE_LIFETIME_MS ? [botId] : [],
    ),
  );
}

/**
 * Hands the widgets the inbox's bots. Only a read the session still owns writes, and only one
 * asked for after a push last marked a bot, so an older inbox never undoes the push. A push
 * leaves the content the app wrote out of date, so after one the same content is written again.
 * Photos are sent once while the saved snapshot names them; the store deletes the rest.
 */
export function createWidgetWriter(store: WidgetStore, session: WidgetSession) {
  // `at` is when the written read started, the time native checks against pushes, so a write
  // native dropped for a push it found first is never taken for one it kept.
  let written: { content: string; at: number } | null = null;
  let held = new Set<string>();
  let seenPatchedAt = 0;
  let lastAccount = session.accountGeneration();
  // A snapshot built during a signed-out generation must not bring the old account back.
  let signedOutAt = -1;

  function write(snapshot: WidgetSnapshot, images: ReadonlyMap<string, string>, read: InboxRead) {
    const generation = session.generation();
    if (read.generation !== generation || generation === signedOutAt) return;
    const patchedAt = store.patchedAt();
    if (read.startedAt < patchedAt) return;
    if (patchedAt > seenPatchedAt) {
      // A push landed since our last write; a queued write before it may have been dropped on
      // native's queue, so hand over every photo again on this fresh write.
      held = new Set();
      seenPatchedAt = patchedAt;
    }
    const content = widgetSnapshotContent(snapshot);
    if (written?.content === content && written.at > patchedAt) return;
    const fresh: Record<string, string> = {};
    for (const [file, dataUrl] of images) if (!held.has(file)) fresh[file] = dataUrl;
    store.write(JSON.stringify(snapshot), fresh, read.startedAt);
    held = new Set(images.keys());
    written = { content, at: read.startedAt };
  }

  function wipe(blockCurrentGeneration: boolean) {
    if (blockCurrentGeneration) signedOutAt = session.generation();
    written = null;
    held = new Set();
    seenPatchedAt = 0;
    store.write(null, {});
  }

  /** Clears the widgets on every account/server switch, or once signed out. */
  function reconcile() {
    const account = session.accountGeneration();
    if (account !== lastAccount) {
      lastAccount = account;
      wipe(false);
    }
    const generation = session.generation();
    if (session.readyGeneration() !== generation) return;
    void session.token().then((token) => {
      if (generation !== session.generation()) return;
      if (token.ok && !token.value) wipe(true);
    });
  }

  /** Reconciles the session now, for a sign-out the app quit during, and on every change. */
  function start(): () => void {
    reconcile();
    return session.subscribe(reconcile);
  }

  return { write, start };
}
