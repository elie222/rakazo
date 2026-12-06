import {
  expandPeerReplies,
  foldPeerReplies,
  peerExchangeLines,
  projectBotMentions,
  projectMessageReactions,
  shouldShowBotSenderName,
} from "@rakazo/core";
import { useMemo, useState } from "react";
import type { MobileMessage } from "../api/mobile-types";
import {
  applyLocalChoiceDismissals,
  hasVisibleMessagePresentation,
} from "../messages/message-presentation";

/** Projects stored messages to the visible rows drawn on mobile (folding peer replies, mentions and reactions). */
export function projectVisibleMobileMessages(messages: readonly MobileMessage[]): MobileMessage[] {
  const peerTranscript = foldPeerReplies(messages, { includePeerReceipts: true });
  const mentionView = projectBotMentions(
    peerTranscript.messages.filter(
      (message) =>
        hasVisibleMessagePresentation(message.blocks) || Boolean(message.replyQuotes?.length),
    ),
  );
  const reactionView = projectMessageReactions(mentionView.visibleMessages);
  const exchanges = peerExchangeLines({
    ...peerTranscript,
    messages: reactionView.visibleMessages,
  });
  return reactionView.visibleMessages.filter(
    (message) => !exchanges.lineOf.has(message.id) || exchanges.lines.has(message.id),
  );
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
  const reactionView = useMemo(() => {
    const mentionView = projectBotMentions(
      expandPeerReplies(peerTranscript, expandedPeerMarkers)
        .map((message) => {
          const dismissed = dismissedChoiceQuestions.get(message.id);
          if (!dismissed) return message;
          const blocks = applyLocalChoiceDismissals(message.blocks, dismissed);
          return blocks === message.blocks ? message : { ...message, blocks: [...blocks] };
        })
        // A reply made only of quotes has no blocks of its own to show.
        .filter(
          (message) =>
            hasVisibleMessagePresentation(message.blocks) || Boolean(message.replyQuotes?.length),
        ),
    );
    return {
      ...projectMessageReactions(mentionView.visibleMessages),
      mentions: mentionView.mentions,
      foldedInto: mentionView.foldedInto,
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

  const exchanges = useMemo(
    () =>
      peerExchangeLines({
        ...peerTranscript,
        messages: reactionView.visibleMessages,
      }),
    [peerTranscript, reactionView],
  );
  const visibleMessages = useMemo(
    () =>
      reactionView.visibleMessages.filter(
        (message) => !exchanges.lineOf.has(message.id) || exchanges.lines.has(message.id),
      ),
    [reactionView, exchanges],
  );

  return {
    showBotSenderName,
    peerTranscript,
    reactionView,
    setExpandedPeerMarkers,
    dismissChoice,
    exchanges,
    visibleMessages,
  };
}
