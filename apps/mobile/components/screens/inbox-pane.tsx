import { usePathname } from "expo-router";
import { useState } from "react";
import { useSplitView } from "../../lib/layout/split-view";
import { PickChatPane } from "../inbox/pick-chat-pane";
import type { InboxPaneProps, InboxView } from "./home-screen";
import { HomeSession } from "./home-screen";

/**
 * The Activity tab: the same inbox, showing what needs you, what is running and what finished.
 * On a wide window the list beside the stack shows it, so the tab itself waits for a chat.
 */
export function ActivityRoute() {
  const { split } = useSplitView();
  return split ? <PickChatPane /> : <HomeSession view="activity" />;
}

/** The chat list beside the open chat on a wide window. */
export function InboxPane({ onSelectSpace, onShareSelect }: InboxPaneProps) {
  // The list follows the Chats and Activity tabs when they open, and its own toggle switches it
  // without touching the chat beside it.
  const pathname = usePathname();
  const [view, setView] = useState<InboxView>(pathname === "/activity" ? "activity" : "chats");
  const [seenPath, setSeenPath] = useState(pathname);
  if (pathname !== seenPath) {
    setSeenPath(pathname);
    if (pathname === "/activity") setView("activity");
    else if (pathname === "/") setView("chats");
  }
  const shown = onShareSelect ? "chats" : view;
  return (
    <HomeSession
      embedded
      view={shown}
      onSelectSpace={onSelectSpace}
      onShareSelect={onShareSelect}
      onToggleView={() => setView((current) => (current === "chats" ? "activity" : "chats"))}
    />
  );
}
