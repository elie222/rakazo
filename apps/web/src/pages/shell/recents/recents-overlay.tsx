import type { Bot, Group, Space } from "@rakazo/contracts";
import { useEffect, useMemo } from "react";
import type { RecentsView } from "../../../lib/preferences/recents-view";
import { recentsViewPreference } from "../../../lib/preferences/recents-view";
import type { RecentsChat } from "./recents-data";
import { recentsChats, recentsRoster, rosterActivity } from "./recents-data";
import { RecentsDialog } from "./recents-dialog";

/** Recents over the shell, fed from every space's roster the sidebar already holds. */
export function RecentsOverlay({
  view,
  bots,
  groups,
  spaces,
  openSpaceId,
  onViewChange,
  onOpenChat,
  onClose,
}: {
  view: RecentsView;
  bots: Bot[];
  groups: Group[];
  spaces: Space[];
  openSpaceId: string | undefined;
  onViewChange: (view: RecentsView) => void;
  onOpenChat: (chat: RecentsChat) => void;
  onClose: () => void;
}) {
  const chats = useMemo(() => {
    const roster = recentsRoster(spaces, openSpaceId, bots, groups);
    return recentsChats(roster.bots, roster.groups);
  }, [spaces, openSpaceId, bots, groups]);
  const spaceNames = useMemo(
    () => new Map(spaces.map((space) => [space.id, space.name])),
    [spaces],
  );
  useEffect(() => {
    recentsViewPreference.set(view);
  }, [view]);
  const activity = useMemo(() => rosterActivity(chats), [chats]);
  return (
    <RecentsDialog
      chats={chats}
      activity={activity}
      view={view}
      spaceNames={spaceNames}
      onViewChange={onViewChange}
      onOpenChat={onOpenChat}
      onClose={onClose}
    />
  );
}
