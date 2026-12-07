import type { Bot, Group } from "@rakazo/contracts";
import { useMemo } from "react";
import type { RecentsView } from "../../../lib/preferences/recents-view";
import type { RecentsChat } from "./recents-data";
import { recentsChats, rosterActivity } from "./recents-data";
import { RecentsDialog } from "./recents-dialog";

/** Recents over the shell, fed from the roster the sidebar already holds. */
export function RecentsOverlay({
  view,
  bots,
  groups,
  onViewChange,
  onOpenChat,
  onClose,
}: {
  view: RecentsView;
  bots: Bot[];
  groups: Group[];
  onViewChange: (view: RecentsView) => void;
  onOpenChat: (chat: RecentsChat) => void;
  onClose: () => void;
}) {
  const chats = useMemo(() => recentsChats(bots, groups), [bots, groups]);
  const activity = useMemo(() => rosterActivity(chats), [chats]);
  return (
    <RecentsDialog
      chats={chats}
      activity={activity}
      view={view}
      onViewChange={onViewChange}
      onOpenChat={onOpenChat}
      onClose={onClose}
    />
  );
}
