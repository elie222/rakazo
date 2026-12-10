import { requireOptionalNativeModule } from "expo-modules-core";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  snapshotSessionToken,
  subscribeSessionGeneration,
} from "../api/session";
import { subscribeAppState } from "../platform/app-foreground";
import type { WidgetSnapshot } from "./widget-snapshot";
import { widgetSnapshotContent } from "./widget-snapshot";

type NativeWidgets = {
  /** Saves the snapshot, writes the photos it names that are new, and deletes the rest. */
  writeWidgetSnapshot?(json: string | null, images: Record<string, string>): void;
};

// Only the iOS build of the module has these, so elsewhere every call does nothing.
const native = requireOptionalNativeModule<NativeWidgets>("RakazoNotifications");

let written: string | null = null;
// The last snapshot built, rewritten when the app opens: a push may have patched the saved one.
let latest: { snapshot: WidgetSnapshot; images: ReadonlyMap<string, string> } | null = null;
// Photos already handed over in this process; the module keeps any file it still has.
const writtenImages = new Set<string>();
// A snapshot built before the last sign-out must not bring the old account back.
let clearedAt = -1;

/** Hands the App Group the bots the widgets draw, writing only when something they show changed. */
export function syncWidgetSnapshot(
  snapshot: WidgetSnapshot,
  images: ReadonlyMap<string, string>,
  generation: number,
): void {
  if (!native?.writeWidgetSnapshot || generation !== currentSessionGeneration()) return;
  if (generation === clearedAt) return;
  latest = { snapshot, images };
  const content = widgetSnapshotContent(snapshot);
  if (content === written) return;
  written = content;
  const fresh: Record<string, string> = {};
  for (const [file, dataUrl] of images) {
    if (!writtenImages.has(file)) fresh[file] = dataUrl;
    writtenImages.add(file);
  }
  native.writeWidgetSnapshot(JSON.stringify(snapshot), fresh);
}

function clearWidgetSnapshot(): void {
  clearedAt = currentSessionGeneration();
  written = null;
  latest = null;
  writtenImages.clear();
  native?.writeWidgetSnapshot?.(null, {});
}

/**
 * Clears the widgets, their bots and photos, when the user signs out, and writes the inbox's bots
 * again whenever the app opens, which also refreshes the times the widgets show.
 */
export function startWidgetSync(): () => void {
  if (!native?.writeWidgetSnapshot) return () => undefined;
  const sessions = subscribeSessionGeneration(() => {
    const generation = currentSessionGeneration();
    // Only a finished change counts; a keychain read that failed says nothing about the account.
    if (currentReadySessionGeneration() !== generation) return;
    void snapshotSessionToken().then((session) => {
      if (generation !== currentSessionGeneration()) return;
      if (session.ok && !session.value) clearWidgetSnapshot();
    });
  });
  const opens = subscribeAppState((state) => {
    if (state !== "active" || !latest) return;
    written = null;
    syncWidgetSnapshot(latest.snapshot, latest.images, currentSessionGeneration());
  });
  return () => {
    sessions();
    opens();
  };
}
