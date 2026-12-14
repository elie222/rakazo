import type { Space } from "@autobots/contracts";
import { DESKTOP_RECENT_BOTS_LIMIT } from "@autobots/contracts";
import { chatSnoozed, notificationAvatarSource } from "@autobots/core";
import { bestEffort } from "@autobots/logging/best-effort";
import type { RefObject } from "react";
import { useEffect, useEffectEvent, useMemo, useRef } from "react";
import { desktopBridge } from "../../../lib/platform/desktop";
import { rasterizeAvatar } from "../../../lib/platform/notification-icon";

export function useDesktopRecentBots(
  spaces: readonly Pick<Space, "bots">[],
  userId: string | undefined,
  now: number,
  openSpaceChat: RefObject<(spaceId: string, path: string) => void>,
) {
  const tray = desktopBridge()?.tray;
  const recent = useMemo(
    () =>
      tray && userId
        ? spaces
            .flatMap((space) => space.bots)
            .filter((bot) => !chatSnoozed(bot, now))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, DESKTOP_RECENT_BOTS_LIMIT)
        : [],
    [tray, userId, spaces, now],
  );
  const openBot = useEffectEvent((id: string) => {
    const bot = recent.find((item) => item.id === id);
    if (bot) openSpaceChat.current(bot.spaceId, `/app/${bot.id}`);
  });
  const icons = useRef(new Map<string, Promise<string | undefined>>());
  const lastSent = useRef("");

  useEffect(() => tray?.onOpenBot((id) => openBot(id)), [tray]);
  useEffect(() => {
    if (!tray || !userId) return;
    return () => {
      icons.current.clear();
      lastSent.current = "";
      void bestEffort("clear desktop recent bots", tray.setRecentBots([]));
    };
  }, [tray, userId]);
  useEffect(() => {
    if (!tray || !userId) return;
    let cancelled = false;
    const nextIcons = new Map<string, Promise<string | undefined>>();
    const rows = recent.map(async (bot) => {
      const avatar = notificationAvatarSource(bot);
      // Keep the native menu independent of network loads. Photo avatars use the bot's
      // generated silhouette here, so a slow image never holds up a menu update.
      const source = avatar.startsWith("data:image/svg+xml,")
        ? avatar
        : notificationAvatarSource({ ...bot, color: "" });
      const image =
        nextIcons.get(source) ?? icons.current.get(source) ?? rasterizeAvatar(source, 32);
      nextIcons.set(source, image);
      return { id: bot.id, name: bot.name, unread: bot.unread, icon: await image };
    });
    icons.current = nextIcons;
    void Promise.all(rows).then((bots) => {
      if (cancelled) return;
      const snapshot = JSON.stringify(bots);
      if (lastSent.current === snapshot) return;
      lastSent.current = snapshot;
      void bestEffort("update desktop recent bots", tray.setRecentBots(bots));
    });
    return () => {
      cancelled = true;
    };
  }, [tray, userId, recent]);
}
