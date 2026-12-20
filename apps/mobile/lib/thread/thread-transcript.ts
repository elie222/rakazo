import {
  expandPeerReplies,
  foldPeerReplies,
  peerExchangeLines,
  projectMobileMessages,
  shouldShowBotSenderName,
} from "@rakazo/core";
import { useMemo, useRef, useState } from "react";
import type { MobileMessage } from "../api/mobile-types";
import { applyLocalChoiceDismissals } from "../messages/message-presentation";

function equalValues(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false;
    for (const [key, value] of a) {
      if (!b.has(key) || !equalValues(value, b.get(key))) return false;
    }
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => equalValues(item, b[index]))
    );
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const keys = Object.keys(aObj);
  return (
    keys.length === Object.keys(bObj).length &&
    keys.every((key) => Object.hasOwn(bObj, key) && equalValues(aObj[key], bObj[key]))
  );
}

function retainMap<K, V>(previous: Map<K, V>, next: Map<K, V>): Map<K, V> {
  if (previous === next) return previous;
  let same = previous.size === next.size;
  const merged = new Map<K, V>();
  for (const [key, value] of next) {
    const prev = previous.get(key);
    if (prev !== undefined && equalValues(prev, value)) {
      merged.set(key, prev);
    } else {
      same = false;
      merged.set(key, value);
    }
  }
  return same ? previous : merged;
}

/**
 * What the chat draws from its messages: peer replies folded under their marker until expanded,
 * mentions and reactions folded into the message they belong to, and choices the user dismissed
 * here hidden.
 */
export function useThreadTranscript(messages: MobileMessage[] | undefined, inGroup: boolean) {
  const [dismissedChoiceQuestions, setDismissedChoiceQuestions] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const [expandedPeerMarkers, setExpandedPeerMarkers] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const showBotSenderName = useMemo(
    () =>
      shouldShowBotSenderName({
        isGroup: inGroup,
        speakerBotIds: (messages ?? [])
          .filter((message) => message.role === "bot")
          .map((message) => message.botId),
      }),
    [inGroup, messages],
  );
  const peerTranscript = useMemo(
    () => foldPeerReplies(messages ?? [], { includePeerReceipts: true }),
    [messages],
  );
  const prevReactionsRef = useRef<ReturnType<typeof projectMobileMessages>["reactions"]>(new Map());
  const prevMentionsRef = useRef<ReturnType<typeof projectMobileMessages>["mentions"]>(new Map());
  const reactionView = useMemo(() => {
    const projected = projectMobileMessages(
      expandPeerReplies(peerTranscript, expandedPeerMarkers).map((message) => {
        const dismissed = dismissedChoiceQuestions.get(message.id);
        if (!dismissed) return message;
        const blocks = applyLocalChoiceDismissals(message.blocks, dismissed);
        return blocks === message.blocks ? message : { ...message, blocks: [...blocks] };
      }),
    );
    const reactions = retainMap(prevReactionsRef.current, projected.reactions);
    prevReactionsRef.current = reactions;
    const mentions = retainMap(prevMentionsRef.current, projected.mentions);
    prevMentionsRef.current = mentions;
    return {
      ...projected,
      reactions,
      mentions,
    };
  }, [dismissedChoiceQuestions, expandedPeerMarkers, peerTranscript]);

  function dismissChoice(messageId: string, question: string) {
    setDismissedChoiceQuestions((current) => {
      const existing = current.get(messageId);
      if (existing?.has(question)) return current;
      const next = new Map(current);
      const questions = new Set(existing);
      questions.add(question);
      next.set(messageId, questions);
      return next;
    });
  }

  const prevExchangeLinesRef = useRef<ReturnType<typeof peerExchangeLines>["lines"]>(new Map());
  const exchanges = useMemo(() => {
    const next = peerExchangeLines({
      ...peerTranscript,
      messages: reactionView.visibleMessages,
    });
    const lines = retainMap(prevExchangeLinesRef.current, next.lines);
    prevExchangeLinesRef.current = lines;
    return lines === next.lines ? next : { ...next, lines };
  }, [peerTranscript, reactionView]);

  return {
    showBotSenderName,
    peerTranscript,
    expandedPeerMarkers,
    reactionView,
    setExpandedPeerMarkers,
    dismissChoice,
    exchanges,
    visibleMessages: exchanges.visibleMessages,
  };
}
