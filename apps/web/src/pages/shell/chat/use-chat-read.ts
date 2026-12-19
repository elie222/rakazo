import type { Bot, Group, ThreadSnapshot } from "@rakazo/contracts";
import type { ReadBoundary } from "@rakazo/core";
import { chatWoke, createChatQueues, newestMessageSeq, settleReadBoundary } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { autoReadStillWanted } from "../../../lib/chat/auto-read";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { useEventListener } from "../../../lib/use-event-listener";

/**
 * Read state for the open chat: automatic reads while it is visible, Mark as Unread holds,
 * and the "New" divider that marks where the user had read up to.
 */
export function useChatRead({
  rpc,
  snapshot,
  active,
  groupId,
  activeGroup,
  hidden,
  snoozeNow,
  setBots,
  setGroups,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  snapshot: Pick<ThreadSnapshot, "threadId" | "messages"> | null;
  active: Bot | undefined;
  groupId: string | undefined;
  activeGroup: Group | undefined;
  hidden?: boolean;
  snoozeNow: number;
  setBots: Dispatch<SetStateAction<Bot[]>>;
  setGroups: Dispatch<SetStateAction<Group[]>>;
}) {
  const manuallyUnread = useRef(new Set<string>());
  const [markedUnread, setMarkedUnread] = useState<{ visit: number; messageId: string } | null>(
    null,
  );
  // What the user had read up to when the open chat was opened; the "New" divider
  // follows it until they write in the chat or leave it. Each open of a chat is a new visit.
  const readVisit = useRef<{ chat: string | null; visit: number }>({ chat: null, visit: 0 });
  const visitReadOrder = useRef(0);
  const sidebarReadOrder = useRef(0);
  const settledSidebarOrder = useRef(new Map<string, number>());
  const firstUnreadRequestedVisit = useRef<number | null>(null);
  const readBoundaryRef = useRef<ReadBoundary | null>(null);
  const [readBoundary, setReadBoundary] = useState<ReadBoundary | null>(null);
  // A chat's markRead calls run one at a time so the request that opened it answers first.
  const [readInOrder] = useState(createChatQueues);
  const selectedChat = groupId ? `group:${groupId}` : active ? `bot:${active.id}` : null;
  const openChat = hidden ? null : selectedChat;
  if (readVisit.current.chat !== openChat) {
    readVisit.current = { chat: openChat, visit: readVisit.current.visit + 1 };
    visitReadOrder.current = 0;
  }
  const captureReadBoundary = useCallback((boundary: ReadBoundary) => {
    readBoundaryRef.current = settleReadBoundary(
      readBoundaryRef.current,
      readVisit.current.visit,
      boundary,
    );
    setReadBoundary((current) => {
      const next = settleReadBoundary(current, readVisit.current.visit, boundary);
      readBoundaryRef.current = next;
      return next;
    });
  }, []);
  // Writing in the chat means the user has caught up, so the divider goes.
  const clearReadBoundary = useCallback(() => {
    const visit = readVisit.current.visit;
    const cleared: ReadBoundary = { visit, seq: null, firstUnreadMessageId: null, order: 0 };
    firstUnreadRequestedVisit.current = visit;
    readBoundaryRef.current = cleared;
    setReadBoundary(cleared);
  }, []);
  const updateBotUnread = useCallback((id: string, unread: boolean) => {
    setBots((current) => {
      const bot = current.find((candidate) => candidate.id === id);
      if (!bot || bot.unread === unread) return current;
      return current.map((candidate) =>
        candidate.id === id ? { ...candidate, unread } : candidate,
      );
    });
  }, []);
  const acceptSidebarOrder = useCallback((chatKey: string, order: number): boolean => {
    const previous = settledSidebarOrder.current.get(chatKey) ?? 0;
    if (order < previous) return false;
    settledSidebarOrder.current.set(chatKey, order);
    return true;
  }, []);
  // A read ends a snooze that has woken, as the server does.
  const endBotWake = useCallback((id: string) => {
    setBots((current) => endWake(current, id));
  }, []);
  // An explicit Mark as Read covers the whole chat, including messages outside the window.
  const markBotRead = useCallback(
    async (id: string) => {
      manuallyUnread.current.delete(id);
      if (readVisit.current.chat === `bot:${id}`) setMarkedUnread(null);
      const sidebarOrder = ++sidebarReadOrder.current;
      const answer = await readInOrder(`bot:${id}`, () => rpc.threads.markRead({ botId: id }));
      if (!acceptSidebarOrder(`bot:${id}`, sidebarOrder)) return;
      endBotWake(id);
      if (!manuallyUnread.current.has(id)) updateBotUnread(id, answer.unread ?? false);
    },
    [acceptSidebarOrder, readInOrder, rpc, updateBotUnread, endBotWake],
  );
  const markBotUnread = useCallback(
    async (id: string, messageId?: string) => {
      manuallyUnread.current.add(id);
      const visit = readVisit.current.visit;
      const sidebarOrder = ++sidebarReadOrder.current;
      try {
        // Through the chat's read queue, so a read already sent lands first and this one wins.
        await readInOrder(`bot:${id}`, () =>
          rpc.threads.markUnread({ botId: id, ...(messageId ? { messageId } : {}) }),
        );
      } catch (err) {
        manuallyUnread.current.delete(id);
        throw err;
      }
      if (messageId && readVisit.current.visit === visit) setMarkedUnread({ visit, messageId });
      if (acceptSidebarOrder(`bot:${id}`, sidebarOrder)) updateBotUnread(id, true);
    },
    [acceptSidebarOrder, readInOrder, updateBotUnread],
  );
  // A jump loads the latest messages alongside an older window. Only the committed
  // window advances the read position, never an incoming event or the hidden tail.
  const chat = groupId ? activeGroup : active;
  const id = chat?.id;
  const displayedSeq =
    snapshot && snapshot.threadId === chat?.threadId ? newestMessageSeq(snapshot.messages) : null;
  const woke = chat && chatWoke(chat, snoozeNow);
  useEffect(() => {
    if (openChat && id) manuallyUnread.current.delete(id);
  }, [openChat, id]);

  const markVisibleRead = () => {
    if (!openChat || !id || displayedSeq === null) return;
    const visit = readVisit.current.visit;
    const wanted = () =>
      !manuallyUnread.current.has(id) && autoReadStillWanted(readVisit.current.visit, visit);
    if (!wanted()) return;
    const target = groupId ? { groupId } : { botId: id };
    const order = ++visitReadOrder.current;
    const sidebarOrder = ++sidebarReadOrder.current;
    const chatKey = openChat;
    let askedFirstUnread = false;
    const releaseFirstUnreadClaim = () => {
      if (
        askedFirstUnread &&
        firstUnreadRequestedVisit.current === visit &&
        readBoundaryRef.current?.visit !== visit
      ) {
        firstUnreadRequestedVisit.current = null;
      }
    };
    void bestEffort(
      "mark thread read",
      readInOrder(openChat, async () => {
        if (!wanted()) return null;
        const includeFirstUnread = firstUnreadRequestedVisit.current !== visit;
        if (includeFirstUnread) {
          askedFirstUnread = true;
          firstUnreadRequestedVisit.current = visit;
        }
        try {
          return await rpc.threads.markRead({
            ...target,
            displayedSeq,
            ...(includeFirstUnread ? { includeFirstUnread: true } : {}),
          });
        } catch (error) {
          releaseFirstUnreadClaim();
          throw error;
        }
      }),
    ).then((answer) => {
      if (!answer) {
        releaseFirstUnreadClaim();
        return;
      }
      captureReadBoundary({
        visit,
        seq: answer.unreadAfterSeq,
        order,
        ...(answer.firstUnreadMessageId !== undefined
          ? { firstUnreadMessageId: answer.firstUnreadMessageId }
          : {}),
      });
      if (manuallyUnread.current.has(id)) return;
      if (!acceptSidebarOrder(chatKey, sidebarOrder)) return;
      const unread = answer.unread ?? false;
      if (groupId) {
        setGroups((current) =>
          endWake(current, id).map((group) =>
            group.id === id && group.unread !== unread ? { ...group, unread } : group,
          ),
        );
      } else {
        endBotWake(id);
        updateBotUnread(id, unread);
      }
    });
  };
  useEffect(markVisibleRead, [openChat, id, displayedSeq, woke]);
  useEventListener(openChat ? window : null, "focus", markVisibleRead);
  useEventListener(openChat ? document : null, "visibilitychange", markVisibleRead);

  /** Mark as Unread from a group message: the next open starts the New divider there. */
  const markGroupUnreadFrom = useCallback(
    (groupId: string, messageId: string) => {
      manuallyUnread.current.add(groupId);
      const visit = readVisit.current.visit;
      const sidebarOrder = ++sidebarReadOrder.current;
      void readInOrder(`group:${groupId}`, () => rpc.threads.markUnread({ groupId, messageId }))
        .then(() => {
          if (readVisit.current.visit === visit) {
            setMarkedUnread({ visit, messageId });
          }
          if (acceptSidebarOrder(`group:${groupId}`, sidebarOrder)) {
            setGroups((current) =>
              current.map((group) => (group.id === groupId ? { ...group, unread: true } : group)),
            );
          }
        })
        .catch(() => manuallyUnread.current.delete(groupId));
    },
    [acceptSidebarOrder, readInOrder, rpc, setGroups],
  );

  /** Mark as Read or Unread from the chat list. */
  function toggleGroupUnread(groupId: string, unread: boolean) {
    if (unread) manuallyUnread.current.add(groupId);
    else {
      manuallyUnread.current.delete(groupId);
      if (readVisit.current.chat === `group:${groupId}`) setMarkedUnread(null);
    }
    const sidebarOrder = ++sidebarReadOrder.current;
    const request = readInOrder(`group:${groupId}`, () =>
      unread ? rpc.threads.markUnread({ groupId }) : rpc.threads.markRead({ groupId }),
    );
    void request
      .then(() => {
        if (!acceptSidebarOrder(`group:${groupId}`, sidebarOrder)) return;
        setGroups((current) =>
          (unread ? current : endWake(current, groupId)).map((group) =>
            group.id === groupId ? { ...group, unread } : group,
          ),
        );
      })
      .catch(() => {
        // A failed Mark as Unread leaves the group as it was, readable again.
        if (unread) manuallyUnread.current.delete(groupId);
      });
  }

  const markedUnreadMessageId =
    markedUnread?.visit === readVisit.current.visit &&
    manuallyUnread.current.has(groupId ?? active?.id ?? "")
      ? markedUnread.messageId
      : undefined;
  const activeReadBoundary = readBoundary?.visit === readVisit.current.visit ? readBoundary : null;
  const unreadAfterSeq = activeReadBoundary?.seq ?? null;

  return {
    clearReadBoundary,
    markBotRead,
    markBotUnread,
    markGroupUnreadFrom,
    toggleGroupUnread,
    markedUnreadMessageId,
    readBoundary: activeReadBoundary,
    unreadAfterSeq,
    transcriptProps: {
      markedUnreadMessageId,
      readBoundary: activeReadBoundary,
      readVisit: readVisit.current.visit,
      unreadAfterSeq,
    },
  };
}

function endWake<T extends { id: string; snoozedUntil?: string | null }>(
  chats: T[],
  id: string,
): T[] {
  const chat = chats.find((candidate) => candidate.id === id);
  if (!chat || !chatWoke(chat, Date.now())) return chats;
  return chats.map((candidate) =>
    candidate.id === id ? { ...candidate, snoozedUntil: null } : candidate,
  );
}
