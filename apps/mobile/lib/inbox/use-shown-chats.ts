import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { MobileBot, MobileGroup, MobileSpace } from "../api/mobile-types";
import { applyUnreadOverrides, withoutArchiving } from "./inbox-swipe";
import { applyReadMarks, localReadMarks } from "./local-read-marks";

/**
 * The inbox's chats as shown: read state just changed here laid over the last load, and chats
 * being archived left out. A visible inbox reloads when a read landed after a load began.
 */
export function useShownChats({
  bots,
  groups,
  spaces,
  unreadOverrides,
  archiving,
  reload,
  visible,
}: {
  bots: MobileBot[];
  groups: MobileGroup[];
  spaces: MobileSpace[];
  unreadOverrides: ReadonlyMap<string, boolean>;
  archiving: ReadonlySet<string>;
  reload: () => Promise<unknown>;
  visible: boolean;
}) {
  const marks = useSyncExternalStore(localReadMarks.subscribe, localReadMarks.snapshot);
  useEffect(
    () =>
      visible
        ? localReadMarks.onSettledAfterLoad(() => bestEffort("reload inbox after read", reload()))
        : undefined,
    [reload, visible],
  );
  const shownBots = useMemo(
    () =>
      withoutArchiving(
        "bot",
        applyUnreadOverrides("bot", applyReadMarks(marks, "bot", bots), unreadOverrides),
        archiving,
      ),
    [bots, marks, unreadOverrides, archiving],
  );
  const shownGroups = useMemo(
    () =>
      withoutArchiving(
        "group",
        applyUnreadOverrides("group", applyReadMarks(marks, "group", groups), unreadOverrides),
        archiving,
      ),
    [groups, marks, unreadOverrides, archiving],
  );
  const shownSpaces = useMemo(
    () =>
      archiving.size === 0 && marks.size === 0
        ? spaces
        : spaces.map((space) => ({
            ...space,
            bots: withoutArchiving("bot", applyReadMarks(marks, "bot", space.bots), archiving),
            groups: withoutArchiving(
              "group",
              applyReadMarks(marks, "group", space.groups),
              archiving,
            ),
          })),
    [spaces, marks, archiving],
  );
  return { shownBots, shownGroups, shownSpaces };
}
