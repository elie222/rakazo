import { useLingui } from "@lingui/react/macro";
import type { SpaceBot } from "@rakazo/contracts";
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
import { buildWidgetSnapshot, widgetSnapshotContent } from "./widget-snapshot";
import { syncWidgetSnapshot, widgetChoices } from "./widget-sync";
import type { InboxRead } from "./widget-writer";

type Spaces = readonly { id: string; bots: readonly (MobileBot | SpaceBot)[] }[];

/**
 * Keeps the Home Screen and Lock Screen widgets in step with the inbox the user is looking at.
 * `read` is the last successful inbox read; a saved inbox never reaches the widgets.
 */
export function useWidgetSnapshot(
  spaces: Spaces,
  userId: string | null,
  read: InboxRead | null,
): void {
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
  // A widget set to a bot while the app was away is known when it next comes forward.
  const chosen = useMemo(() => (foreground ? widgetChoices() : new Set<string>()), [foreground]);
  const build = () =>
    buildWidgetSnapshot({
      apiBase: currentApiBase(),
      userId: userId ?? "",
      now: new Date(),
      previews,
      labels: { working: t`Working…`, waiting: t`Needs attention` },
      spaces,
      needsYou: botNeedsAttention,
      chosen,
    });
  // Bot activity arrives outside the inbox's own state, so it is read as an external store.
  const content = useSyncExternalStore(mobileLogoAvatarActivity.subscribe, () =>
    widgetSnapshotContent(build().snapshot),
  );
  useEffect(() => {
    if (!userId || !read) return;
    const { snapshot, images } = build();
    syncWidgetSnapshot(snapshot, images, read);
  }, [content, userId, read]);
}
