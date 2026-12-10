import { requireOptionalNativeModule } from "expo-modules-core";
import {
  currentReadySessionGeneration,
  currentSessionAccountGeneration,
  currentSessionGeneration,
  snapshotSessionToken,
  subscribeSessionGeneration,
} from "../api/session";
import type { WidgetSnapshot } from "./widget-snapshot";
import type { InboxRead } from "./widget-writer";
import { CHOICE_LIFETIME_MS, chosenWidgetBots, createWidgetWriter } from "./widget-writer";

// Only the iOS build of the module has these, so elsewhere every call does nothing.
const native = requireOptionalNativeModule<{
  writeWidgetSnapshot?(
    json: string | null,
    images: Record<string, string>,
    startedAt?: number,
  ): void;
  widgetSnapshotPatchedAt?(): number;
  widgetChoices?(maxAge: number): Record<string, number>;
}>("RakazoNotifications");

const writer = native?.writeWidgetSnapshot
  ? createWidgetWriter(
      {
        write: (json, images, startedAt) => native.writeWidgetSnapshot?.(json, images, startedAt),
        patchedAt: () => native.widgetSnapshotPatchedAt?.() ?? 0,
      },
      {
        generation: currentSessionGeneration,
        accountGeneration: currentSessionAccountGeneration,
        readyGeneration: currentReadySessionGeneration,
        token: () => snapshotSessionToken(),
        subscribe: subscribeSessionGeneration,
      },
    )
  : null;

/** True when this build writes Home Screen / Lock Screen widget snapshots. */
export function widgetSyncSupported(): boolean {
  return writer !== null;
}

/** Hands the App Group the bots the widgets draw, from an inbox read the session still owns. */
export function syncWidgetSnapshot(
  snapshot: WidgetSnapshot,
  images: ReadonlyMap<string, string>,
  read: InboxRead,
): void {
  writer?.write(snapshot, images, read);
}

/** Clears the widgets, their bots and photos, whenever the app finds itself signed out. */
export function startWidgetSync(): () => void {
  return writer?.start() ?? (() => undefined);
}

/** The bots widgets and the Talk to Bot control were set to show. */
export function widgetChoices(): ReadonlySet<string> {
  return chosenWidgetBots(native?.widgetChoices?.(CHOICE_LIFETIME_MS) ?? {}, Date.now());
}
