import { useLingui } from "@lingui/react/macro";
import type { SpaceBot } from "@rakazo/contracts";
import { usesLogoAvatar } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { currentApiBase } from "../api/api";
import type { MobileBot } from "../api/mobile-types";
import { mobileLogoAvatarActivity } from "../bots/logo-avatar-activity";
import { botNeedsAttention } from "../inbox/inbox-spaces";
import {
  currentNotificationPreviews,
  subscribeNotificationPreviews,
} from "../notifications/notification-previews";
import { refreshNotificationPreviews } from "../notifications/push";
import { useAppForeground } from "../platform/app-foreground";
import { buildWidgetSnapshot } from "./widget-snapshot";
import { syncWidgetSnapshot, widgetChoices, widgetSyncSupported } from "./widget-sync";
import type { InboxRead } from "./widget-writer";

type Spaces = readonly { id: string; bots: readonly (MobileBot | SpaceBot)[] }[];

const noopSubscribe = () => () => undefined;
const neverPreviews = () => "never" as const;
let activityVersion = 0;
const getActivityVersion = () => activityVersion;
const zero = () => 0;

function subscribeActivity(listener: () => void): () => void {
  return mobileLogoAvatarActivity.subscribe(() => {
    activityVersion += 1;
    listener();
  });
}

/**
 * Keeps the Home Screen and Lock Screen widgets in step with the inbox the user is looking at.
 * `read` is the last successful inbox read; a saved inbox never reaches the widgets. `snoozeClock`
 * moves when the inbox's snoozed chats wake, so a woken chat comes back to the widgets with its row.
 */
export function useWidgetSnapshot(
  spaces: Spaces,
  userId: string | null,
  read: InboxRead | null,
  snoozeClock: number,
): void {
  const supported = widgetSyncSupported();
  const { t } = useLingui();
  const foreground = useAppForeground();
  const previews = useSyncExternalStore(
    supported ? subscribeNotificationPreviews : noopSubscribe,
    supported ? currentNotificationPreviews : neverPreviews,
    neverPreviews,
  );
  // Bot activity arrives outside the inbox's own state; track changes with a version counter.
  const activity = useSyncExternalStore(
    supported ? subscribeActivity : noopSubscribe,
    supported ? getActivityVersion : zero,
    zero,
  );
  useEffect(() => {
    if (supported && foreground) {
      void bestEffort("refresh notification previews", refreshNotificationPreviews());
    }
  }, [supported, foreground]);
  // Read on every foreground change: coming forward finds a widget set to a bot while the app was
  // away, and leaving keeps every chosen bot in the snapshot written then.
  const chosen = useMemo(
    () => (supported ? widgetChoices() : new Set<string>()),
    [supported, foreground],
  );
  const workingLabel = t`Working…`;
  const waitingLabel = t`Needs attention`;
  const apiBase = supported ? currentApiBase() : "";
  const built = useMemo(() => {
    if (!supported || !userId || !read) return null;
    // Reference `activity` and `snoozeClock` so memo invalidates when bot attention changes or a
    // snoozed chat wakes.
    void activity;
    void snoozeClock;
    return buildWidgetSnapshot({
      apiBase,
      userId,
      now: new Date(),
      previews,
      labels: { working: workingLabel, waiting: waitingLabel },
      spaces,
      needsYou: botNeedsAttention,
      canWait: usesLogoAvatar,
      chosen,
    });
  }, [
    supported,
    apiBase,
    userId,
    read,
    snoozeClock,
    previews,
    workingLabel,
    waitingLabel,
    spaces,
    chosen,
    activity,
  ]);
  useEffect(() => {
    if (!built || !read) return;
    syncWidgetSnapshot(built.snapshot, built.images, read);
  }, [built, read]);
}
