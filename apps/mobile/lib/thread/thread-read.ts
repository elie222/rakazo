import { useLingui } from "@lingui/react/macro";
import type { ReadBoundary } from "@rakazo/core";
import { createChatQueues, settleReadBoundary } from "@rakazo/core";
import { useNavigation } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AppState } from "react-native";
import { rpc, selectedSpaceId } from "../api/api";
import type { MobileMessage } from "../api/mobile-types";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { localReadMarks } from "../inbox/local-read-marks";
import { dismissThreadNotifications } from "../notifications/live-notifications";

/**
 * Read state for one open chat: each open or return is a visit, the chat is marked read while it
 * is on screen, and "Mark as unread" holds it unread for the rest of that visit.
 */
export function useThreadRead({
  botId,
  groupId,
  focused,
  readOnly,
  displayedSeq,
  snapshotReady = true,
}: {
  botId?: string;
  groupId?: string;
  focused: boolean;
  readOnly: boolean;
  /** Highest message sequence currently rendered for this chat. */
  displayedSeq?: number;
  /**
   * Whether a snapshot for this chat has been committed. Until then the rendered frontier is
   * unknown, so an acknowledgement would be uncapped and could over-read (#8449).
   */
  snapshotReady?: boolean;
}) {
  const { t } = useLingui();
  const navigation = useNavigation();
  const activeThreadId = useRef<string | undefined>(undefined);
  const readVisibleTarget = useRef<string | null>(null);
  // Highest rendered sequence seen on the latest render, read by the stable ack callback.
  const displayedSeqRef = useRef<number | undefined>(displayedSeq);
  displayedSeqRef.current = displayedSeq;
  // Whether a snapshot has been committed, read by the stable ack callback.
  const snapshotReadyRef = useRef(snapshotReady);
  snapshotReadyRef.current = snapshotReady;
  // Cap already sent for the current visit/target, so a re-render does not re-ack the same frontier.
  const readAckedSeq = useRef<number | undefined>(undefined);
  // What the user had read up to when this chat opened; the "New" divider follows it all visit.
  // Each open or return to a chat is a new visit.
  const readVisit = useRef<{ target: string | undefined; visit: number; focused: boolean }>({
    target: undefined,
    visit: 0,
    focused,
  });
  const [readBoundary, setReadBoundary] = useState<ReadBoundary | null>(null);
  // A chat's markRead calls run one at a time so the request that opened it answers first.
  const [readInOrder] = useState(createChatQueues);
  const threadKey = groupId ?? botId;
  if (readVisit.current.target !== threadKey || (focused && !readVisit.current.focused)) {
    readVisit.current = { target: threadKey, visit: readVisit.current.visit + 1, focused };
    readVisibleTarget.current = null;
    readAckedSeq.current = undefined;
  }
  readVisit.current.focused = focused;

  // After "Mark as unread" on a message, the chat stays unread for the rest of this visit. The
  // hold names the visit, so returning to the chat (a new visit) reads it again.
  const heldUnread = useRef<number | null>(null);
  const [markedUnread, setMarkedUnread] = useState<{ visit: number; messageId: string } | null>(
    null,
  );
  const markedUnreadMessageId =
    markedUnread?.visit === readVisit.current.visit ? markedUnread.messageId : undefined;
  const markUnreadFrom = (message: MobileMessage) => {
    const visit = readVisit.current.visit;
    const target = groupId ?? botId;
    if (!target) return;
    heldUnread.current = visit;
    const shown = localReadMarks.write(groupId ? "group" : "bot", target, true);
    // Through the chat's read queue, so a read already sent lands first and this one wins.
    void readInOrder(target, () =>
      rpc("threads/markUnread", {
        ...(groupId ? { groupId } : { botId: botId! }),
        messageId: message.id,
      }),
    )
      .then(() => {
        shown(true);
        if (readVisit.current.visit === visit) {
          setMarkedUnread({ visit, messageId: message.id });
        }
      })
      .catch((err) => {
        shown(false);
        if (heldUnread.current === visit) heldUnread.current = null;
        Alert.alert(t`Could not update chat`, errorText(err, t`Try again.`));
      });
  };

  const markReadIfVisible = useCallback(() => {
    if (
      readOnly ||
      heldUnread.current === readVisit.current.visit ||
      AppState.currentState !== "active" ||
      !navigation.isFocused()
    )
      return;
    const target = groupId ?? botId;
    if (!target) return;
    // Before the first snapshot commits the rendered frontier is unknown. Defer the visit's ack
    // rather than sending an uncapped read that could pass the cached transcript (#8449). The
    // readiness effect below retries once the snapshot (and its cap) is available.
    if (!snapshotReadyRef.current) return;
    // Cap the ack at the frontier actually rendered. A cached snapshot behind the
    // server must not acknowledge unseen messages (rakazo#8449).
    const cap = displayedSeqRef.current;
    // The same visit re-acks only when the rendered frontier advanced.
    if (readVisibleTarget.current === target && readAckedSeq.current === cap) return;
    readVisibleTarget.current = target;
    readAckedSeq.current = cap;
    const visit = readVisit.current.visit;
    if (activeThreadId.current) {
      void dismissThreadNotifications({ threadId: activeThreadId.current }).catch(() => undefined);
    }
    // A rendered cap is safe to send after navigation. Never read to latest off screen.
    const session = currentSessionGeneration();
    const space = selectedSpaceId();
    const shown = localReadMarks.write(groupId ? "group" : "bot", target, false);
    void readInOrder(target, () =>
      session === currentSessionGeneration() &&
      space === selectedSpaceId() &&
      heldUnread.current !== visit &&
      (cap !== undefined ||
        (readVisit.current.visit === visit &&
          AppState.currentState === "active" &&
          navigation.isFocused()))
        ? rpc("threads/markRead", {
            ...(groupId ? { groupId } : { botId: botId! }),
            ...(cap !== undefined ? { displayedSeq: cap } : {}),
          })
        : Promise.resolve(null),
    )
      .then((answer) => {
        const sameContext = session === currentSessionGeneration() && space === selectedSpaceId();
        shown(Boolean(answer) && sameContext);
        if (!answer) {
          if (readVisibleTarget.current === target) readVisibleTarget.current = null;
          if (readAckedSeq.current === cap) readAckedSeq.current = undefined;
          return;
        }
        if (!sameContext) return;
        setReadBoundary((current) =>
          settleReadBoundary(current, readVisit.current.visit, {
            visit,
            seq: answer.unreadAfterSeq ?? null,
          }),
        );
      })
      .catch(() => {
        shown(false);
        if (readVisibleTarget.current === target) readVisibleTarget.current = null;
        if (readAckedSeq.current === cap) readAckedSeq.current = undefined;
      });
  }, [botId, groupId, navigation, readInOrder, readOnly]);

  // Once the snapshot is ready, and again when a refreshed/longer transcript renders a new
  // frontier while the chat stays open, acknowledge through it so the capped read advances and
  // the unread state clears. An empty ready snapshot has no cap and reads to latest as before.
  useEffect(() => {
    if (!snapshotReady) return;
    markReadIfVisible();
  }, [snapshotReady, displayedSeq, markReadIfVisible]);

  return {
    threadKey,
    activeThreadId,
    readVisit,
    readVisibleTarget,
    readBoundary,
    setReadBoundary,
    markedUnreadMessageId,
    markUnreadFrom,
    markReadIfVisible,
  };
}
