import type { Space } from "@rakazo/contracts";
import { DESKTOP_RECENT_BOTS_LIMIT } from "@rakazo/contracts";
import { chatSnoozed } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { RefObject } from "react";
import { useEffect, useEffectEvent, useMemo, useReducer, useRef } from "react";
import { desktopBridge } from "../../../lib/platform/desktop";

export function useDesktopRecentBots(
  spaces: readonly Pick<Space, "bots">[],
  userId: string | undefined,
  now: number,
  openSpaceChat: RefObject<(spaceId: string, path: string) => void>,
  retryTray: RefObject<(() => void) | null>,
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
  const [retry, requestRetry] = useReducer((n: number) => n + 1, 0);
  const lastSent = useRef<{ snapshot: string } | null>(null);

  useEffect(() => tray?.onOpenBot((id) => openBot(id)), [tray]);
  useEffect(() => {
    if (!tray || !userId) return;
    return () => {
      icons.current.clear();
      retryTray.current = null;
      lastSent.current = null;
      void bestEffort("clear desktop recent bots", tray.setRecentBots([]));
    };
  }, [tray, userId, retryTray]);
  useEffect(() => {
    if (!tray || !userId) return;
    let cancelled = false;
    const previousIcons = icons.current;
    const nextIcons = new Map<string, Promise<string | undefined>>();
    const renderer = recent.length
      ? bestEffort("load tray artwork", import("../../../lib/platform/notification-icon.js"))
      : undefined;
    const rows = recent.map(async (bot) => {
      const artwork = await renderer;
      const icon = await artwork?.trayIcon(bot, previousIcons, nextIcons);
      return { id: bot.id, name: bot.name, unread: bot.unread, icon };
    });
    icons.current = nextIcons;
    void bestEffort(
      "render desktop tray avatars",
      Promise.all(rows).then((bots) => {
        if (cancelled) return;
        const snapshot = JSON.stringify(bots);
        if (lastSent.current?.snapshot === snapshot) return;
        retryTray.current = null;
        const attempt = { snapshot };
        lastSent.current = attempt;
        void bestEffort(
          "update desktop recent bots",
          tray.setRecentBots(bots).catch((error) => {
            if (lastSent.current === attempt) {
              lastSent.current = null;
              // An unchanged roster refresh can skip rendering the entire sidebar.
              retryTray.current = requestRetry;
            }
            throw error;
          }),
        );
      }),
    );
    return () => {
      cancelled = true;
    };
  }, [tray, userId, recent, retryTray, retry]);
}
