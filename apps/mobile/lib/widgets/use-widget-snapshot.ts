import { useLingui } from "@lingui/react/macro";
import type { SpaceBot } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect, useSyncExternalStore } from "react";
import { currentApiBase } from "../api/api";
import type { MobileBot } from "../api/mobile-types";
import { currentSessionGeneration } from "../api/session";
import { mobileLogoAvatarActivity } from "../bots/logo-avatar-activity";
import { botNeedsAttention } from "../inbox/inbox-spaces";
import {
  currentNotificationPreviews,
  subscribeNotificationPreviews,
} from "../notifications/notification-previews";
import { refreshNotificationPreviews } from "../notifications/push";
import { useAppForeground } from "../platform/app-foreground";
import { buildWidgetSnapshot, widgetSnapshotContent } from "./widget-snapshot";
import { syncWidgetSnapshot } from "./widget-sync";

type Spaces = readonly { id: string; bots: readonly (MobileBot | SpaceBot)[] }[];

/** Keeps the Home Screen and Lock Screen widgets in step with the inbox the user is looking at. */
export function useWidgetSnapshot(spaces: Spaces, userId: string | null): void {
  const { t } = useLingui();
  const foreground = useAppForeground();
  const previews = useSyncExternalStore(
    subscribeNotificationPreviews,
    currentNotificationPreviews,
    currentNotificationPreviews,
  );
  useEffect(() => {
    if (foreground) void bestEffort("refresh notification previews", refreshNotificationPreviews());
  }, [foreground]);
  const build = () =>
    buildWidgetSnapshot({
      apiBase: currentApiBase(),
      userId: userId ?? "",
      now: new Date(),
      previews,
      labels: { working: t`Working…`, waiting: t`Needs attention` },
      spaces,
      needsYou: botNeedsAttention,
    });
  // Bot activity arrives outside the inbox's own state, so it is read as an external store.
  const content = useSyncExternalStore(mobileLogoAvatarActivity.subscribe, () =>
    widgetSnapshotContent(build().snapshot),
  );
  useEffect(() => {
    if (!userId) return;
    const { snapshot, images } = build();
    syncWidgetSnapshot(snapshot, images, currentSessionGeneration());
  }, [content, userId]);
}
