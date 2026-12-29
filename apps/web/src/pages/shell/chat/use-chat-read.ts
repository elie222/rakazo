import type { Bot, Group, ThreadSnapshot } from "@rakazo/contracts";
import type { ReadBoundary } from "@rakazo/core";
import { chatWoke, createChatQueues, newestMessageSeq, settleReadBoundary } from "@rakazo/core";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { autoReadStillWanted } from "../../../lib/chat/auto-read";
import type { OptimisticUnreadKey } from "../../../lib/chat/optimistic-unread";
import {
  beginOptimisticRead,
  clearOptimisticRead,
  settleOptimisticRead,
} from "../../../lib/chat/optimistic-unread";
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
  const manuallyUnread = useRef(new Map<string, { count: number }>());
  // Each failed write releases only its own hold, even across a reopen.
  const holdUnread = useCallback((id: string) => {
    const holds = manuallyUnread.current;
    const hold = holds.get(id) ?? { count: 0 };
    hold.count++;
    holds.set(id, hold);
    return {
      current: () => holds.get(id) === hold,
      release: () => {
        hold.count--;
        if (!hold.count && holds.get(id) === hold) holds.delete(id);
      },
    };
  }, []);
  const [markedUnread, setMarkedUnread] = useState<{ visit: number; messageId: string } | null>(
    null,
  );
  // What the user had read up to when the open chat was opened; the "New" divider
  // follows it until they write in the chat or leave it. Each open of a chat is a new visit.
  const readVisit = useRef<{ chat: string | null; visit: number }>({ chat: null, visit: 0 });
  const [readBoundary, setReadBoundary] = useState<ReadBoundary | null>(null);
  // A chat's markRead calls run one at a time so the request that opened it answers first.
  const [readInOrder] = useState(createChatQueues);
  const selectedChat = groupId ? `group:${groupId}` : active ? `bot:${active.id}` : null;
  const openChat = hidden ? null : selectedChat;
  if (readVisit.current.chat !== openChat) {
    readVisit.current = { chat: openChat, visit: readVisit.current.visit + 1 };
  }
  const captureReadBoundary = useCallback((visit: number, seq: number | null) => {
    setReadBoundary((current) =>
      settleReadBoundary(current, readVisit.current.visit, { visit, seq }),
    );
  }, []);
  // Writing in the chat means the user has caught up, so the divider goes.
  const clearReadBoundary = useCallback(() => {
    setReadBoundary({ visit: readVisit.current.visit, seq: null });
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
  // A read ends a snooze that has woken, as the server does.
  const endBotWake = useCallback((id: string) => {
    setBots((current) => endWake(current, id));
  }, []);
  // An explicit Mark as Read covers the whole chat, including messages outside the window.
  const markBotRead = useCallback(
    async (id: string) => {
      manuallyUnread.current.delete(id);
      if (readVisit.current.chat === `bot:${id}`) setMarkedUnread(null);
      const key: OptimisticUnreadKey = `bot:${id}`;
      const token = beginOptimisticRead(key);
      let prior: { unread: boolean; snoozedUntil?: string | null } | undefined;
      setBots((current) => {
        const target = current.find((candidate) => candidate.id === id);
        if (!target) return current;
        prior = { unread: target.unread, snoozedUntil: target.snoozedUntil };
        const nextSnooze = chatWoke(target, Date.now()) ? null : target.snoozedUntil;
        if (!target.unread && nextSnooze === target.snoozedUntil) return current;
        return current.map((candidate) =>
          candidate.id === id
            ? { ...candidate, unread: false, snoozedUntil: nextSnooze }
            : candidate,
        );
      });
      try {
        const answer = await readInOrder(key, () => rpc.threads.markRead({ botId: id }));
        settleOptimisticRead(key, token);
        endBotWake(id);
        if (!manuallyUnread.current.has(id)) updateBotUnread(id, answer.unread ?? false);
      } catch (err) {
        if (settleOptimisticRead(key, token) && prior) {
          const snapshotPrior = prior;
          setBots((current) =>
            current.map((candidate) =>
              candidate.id === id
                ? {
                    ...candidate,
                    unread: snapshotPrior.unread ? true : candidate.unread,
                    snoozedUntil:
                      candidate.snoozedUntil === null
                        ? snapshotPrior.snoozedUntil
                        : candidate.snoozedUntil,
                  }
                : candidate,
            ),
          );
        }
        throw err;
      }
    },
    [readInOrder, rpc, setBots, updateBotUnread, endBotWake],
  );
  const markBotUnread = useCallback(
    async (id: string, messageId?: string) => {
      const key: OptimisticUnreadKey = `bot:${id}`;
      clearOptimisticRead(key);
      const hold = holdUnread(id);
      const visit = readVisit.current.visit;
      try {
        // Through the chat's read queue, so a read already sent lands first and this one wins.
        await readInOrder(key, () =>
          rpc.threads.markUnread({ botId: id, ...(messageId ? { messageId } : {}) }),
        );
      } catch (err) {
        hold.release();
        throw err;
      }
      if (messageId && readVisit.current.visit === visit && hold.current()) {
        setMarkedUnread({ visit, messageId });
      }
      updateBotUnread(id, true);
    },
    [readInOrder, updateBotUnread, holdUnread],
  );
  // A jump loads the latest messages alongside an older window. Only the committed
  // window advances the read position, never an incoming event or the hidden tail.
  const chat = groupId ? activeGroup : active;
  const id = chat?.id;
  const displayedSeq =
    snapshot && snapshot.threadId === chat?.threadId ? newestMessageSeq(snapshot.messages) : null;
  const woke = chat && chatWoke(chat, snoozeNow);
  const optimisticOpenToken = useRef<{
    key: OptimisticUnreadKey;
    token: number;
    group: boolean;
    id: string;
    priorUnread: boolean;
    priorSnoozedUntil: string | null | undefined;
  } | null>(null);
  const restorePriorRead = (saved: {
    group: boolean;
    id: string;
    priorUnread: boolean;
    priorSnoozedUntil: string | null | undefined;
  }) => {
    if (saved.group) {
      setGroups((current) =>
        current.map((group) =>
          group.id === saved.id
            ? {
                ...group,
                unread: saved.priorUnread ? true : group.unread,
                snoozedUntil:
                  group.snoozedUntil === null ? saved.priorSnoozedUntil : group.snoozedUntil,
              }
            : group,
        ),
      );
    } else {
      setBots((current) =>
        current.map((bot) =>
          bot.id === saved.id
            ? {
                ...bot,
                unread: saved.priorUnread ? true : bot.unread,
                snoozedUntil:
                  bot.snoozedUntil === null ? saved.priorSnoozedUntil : bot.snoozedUntil,
              }
            : bot,
        ),
      );
    }
  };
  useEffect(() => {
    if (openChat && id) manuallyUnread.current.delete(id);
  }, [openChat, id]);

  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Clear the blue unread dot immediately on open (even before threads.get returns),
  // holding an optimistic token so stale spaces.list refreshes cannot flicker it back on.
  const applyOptimisticOpenRead = () => {
    if (!openChat || !id) return;
    const visit = readVisit.current.visit;
    if (
      !mounted.current ||
      manuallyUnread.current.has(id) ||
      !autoReadStillWanted(readVisit.current.visit, visit)
    ) {
      return;
    }
    if (!chat?.unread && !woke) return;
    const key = openChat as OptimisticUnreadKey;
    const token = beginOptimisticRead(key);
    optimisticOpenToken.current = {
      key,
      token,
      group: Boolean(groupId),
      id,
      priorUnread: Boolean(chat?.unread),
      priorSnoozedUntil: chat?.snoozedUntil,
    };
    if (groupId) {
      setGroups((current) =>
        endWake(current, id).map((group) =>
          group.id === id && group.unread ? { ...group, unread: false } : group,
        ),
      );
    } else {
      endBotWake(id);
      updateBotUnread(id, false);
    }
  };
  useEffect(() => {
    applyOptimisticOpenRead();
    return () => {
      // If the user left before markRead ever fired, release the uncommitted optimistic hold
      // and restore the prior unread/snooze state so the chat isn't silently marked read.
      const held = optimisticOpenToken.current;
      if (held && held.key === openChat) {
        optimisticOpenToken.current = null;
        if (settleOptimisticRead(held.key, held.token)) {
          restorePriorRead(held);
        }
      }
    };
  }, [openChat, id, woke]);

  const markVisibleRead = () => {
    if (!openChat || !id || displayedSeq === null) return;
    const visit = readVisit.current.visit;
    const wanted = () =>
      mounted.current &&
      !manuallyUnread.current.has(id) &&
      autoReadStillWanted(readVisit.current.visit, visit);
    if (!wanted()) return;
    const key = openChat as OptimisticUnreadKey;
    const held = optimisticOpenToken.current;
    const sameHeld = held?.key === key ? held : null;
    const token = sameHeld ? sameHeld.token : beginOptimisticRead(key);
    if (sameHeld) optimisticOpenToken.current = null;
    const prior = sameHeld ?? {
      group: Boolean(groupId),
      id,
      priorUnread: Boolean(chat?.unread),
      priorSnoozedUntil: chat?.snoozedUntil,
    };
    if (chat?.unread || woke) {
      if (groupId) {
        setGroups((current) =>
          endWake(current, id).map((group) =>
            group.id === id && group.unread ? { ...group, unread: false } : group,
          ),
        );
      } else {
        endBotWake(id);
        updateBotUnread(id, false);
      }
    }
    const target = groupId ? { groupId } : { botId: id };
    void readInOrder(openChat, () =>
      wanted() ? rpc.threads.markRead({ ...target, displayedSeq }) : Promise.resolve(null),
    )
      .then((answer) => {
        const released = settleOptimisticRead(key, token);
        if (!answer) {
          if (released && !manuallyUnread.current.has(id)) restorePriorRead(prior);
          return;
        }
        captureReadBoundary(visit, answer.unreadAfterSeq);
        if (manuallyUnread.current.has(id)) return;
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
      })
      .catch(() => {
        if (settleOptimisticRead(key, token) && !manuallyUnread.current.has(id)) {
          restorePriorRead(prior);
        }
      });
  };
  useEffect(markVisibleRead, [openChat, id, displayedSeq, woke]);
  useEventListener(openChat ? window : null, "focus", () => {
    applyOptimisticOpenRead();
    markVisibleRead();
  });
  useEventListener(openChat ? document : null, "visibilitychange", () => {
    applyOptimisticOpenRead();
    markVisibleRead();
  });

  /** Mark as Unread from a group message: the next open starts the New divider there. */
  const markGroupUnreadFrom = useCallback(
    (groupId: string, messageId: string) => {
      const key: OptimisticUnreadKey = `group:${groupId}`;
      clearOptimisticRead(key);
      const hold = holdUnread(groupId);
      const visit = readVisit.current.visit;
      void readInOrder(key, () => rpc.threads.markUnread({ groupId, messageId }))
        .then(() => {
          if (readVisit.current.visit === visit && hold.current()) {
            setMarkedUnread({ visit, messageId });
          }
          setGroups((current) =>
            current.map((group) => (group.id === groupId ? { ...group, unread: true } : group)),
          );
        })
        .catch(hold.release);
    },
    [readInOrder, rpc, setGroups, holdUnread],
  );

  /** Mark as Read or Unread from the chat list. */
  function toggleGroupUnread(groupId: string, unread: boolean) {
    const key: OptimisticUnreadKey = `group:${groupId}`;
    const hold = unread ? holdUnread(groupId) : undefined;
    let token: number | undefined;
    let prior: { unread: boolean; snoozedUntil?: string | null } | undefined;
    if (unread) {
      clearOptimisticRead(key);
    } else {
      manuallyUnread.current.delete(groupId);
      if (readVisit.current.chat === key) setMarkedUnread(null);
      token = beginOptimisticRead(key);
      setGroups((current) => {
        const target = current.find((group) => group.id === groupId);
        if (!target) return current;
        prior = { unread: target.unread, snoozedUntil: target.snoozedUntil };
        const nextSnooze = chatWoke(target, Date.now()) ? null : target.snoozedUntil;
        if (!target.unread && nextSnooze === target.snoozedUntil) return current;
        return current.map((group) =>
          group.id === groupId ? { ...group, unread: false, snoozedUntil: nextSnooze } : group,
        );
      });
    }
    const request = readInOrder(key, () =>
      unread ? rpc.threads.markUnread({ groupId }) : rpc.threads.markRead({ groupId }),
    );
    void request
      .then(() => {
        if (token !== undefined) settleOptimisticRead(key, token);
        setGroups((current) =>
          (unread ? current : endWake(current, groupId)).map((group) =>
            group.id === groupId ? { ...group, unread } : group,
          ),
        );
      })
      .catch(() => {
        if (token !== undefined && settleOptimisticRead(key, token) && prior) {
          const snapshotPrior = prior;
          setGroups((current) =>
            current.map((group) =>
              group.id === groupId
                ? {
                    ...group,
                    unread: snapshotPrior.unread ? true : group.unread,
                    snoozedUntil:
                      group.snoozedUntil === null ? snapshotPrior.snoozedUntil : group.snoozedUntil,
                  }
                : group,
            ),
          );
        }
        // A failed Mark as Unread leaves the group as it was, readable again.
        hold?.release();
      });
  }

  const markedUnreadMessageId =
    markedUnread?.visit === readVisit.current.visit &&
    manuallyUnread.current.has(groupId ?? active?.id ?? "")
      ? markedUnread.messageId
      : undefined;
  const unreadAfterSeq = readBoundary?.visit === readVisit.current.visit ? readBoundary.seq : null;

  return {
    clearReadBoundary,
    markBotRead,
    markBotUnread,
    markGroupUnreadFrom,
    toggleGroupUnread,
    markedUnreadMessageId,
    unreadAfterSeq,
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
