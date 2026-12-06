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

export type DismissedChoiceQuestions = ReadonlyMap<string, ReadonlySet<string>>;

function applyChoiceDismissals(
  messages: readonly MobileMessage[],
  dismissedChoiceQuestions?: DismissedChoiceQuestions,
): readonly MobileMessage[] {
  if (!dismissedChoiceQuestions || dismissedChoiceQuestions.size === 0) return messages;
  return messages.map((message) => {
    const dismissed = dismissedChoiceQuestions.get(message.id);
    if (!dismissed) return message;
    const blocks = applyLocalChoiceDismissals(message.blocks, dismissed);
    return blocks === message.blocks ? message : { ...message, blocks: [...blocks] };
  });
}

function projectMobileReactionView(
  messages: readonly MobileMessage[],
  dismissedChoiceQuestions?: DismissedChoiceQuestions,
) {
  const mentionView = projectBotMentions(
    applyChoiceDismissals(messages, dismissedChoiceQuestions).filter(
      // A reply made only of quotes has no blocks of its own to show.
      (message) =>
        hasVisibleMessagePresentation(message.blocks) || Boolean(message.replyQuotes?.length),
    ),
  );
  return {
    ...projectMessageReactions(mentionView.visibleMessages),
    mentions: mentionView.mentions,
    foldedInto: mentionView.foldedInto,
  };
}

/** Projects stored messages to the visible rows drawn on mobile (folding peer replies, mentions, reactions, and dismissed choices). */
export function projectVisibleMobileMessages(
  messages: readonly MobileMessage[],
  dismissedChoiceQuestions?: DismissedChoiceQuestions,
): MobileMessage[] {
  const peerTranscript = foldPeerReplies(messages, { includePeerReceipts: true });
  const reactionView = projectMobileReactionView(peerTranscript.messages, dismissedChoiceQuestions);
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
  const reactionView = useMemo(
    () =>
      projectMobileReactionView(
        expandPeerReplies(peerTranscript, expandedPeerMarkers),
        dismissedChoiceQuestions,
      ),
    [dismissedChoiceQuestions, expandedPeerMarkers, peerTranscript],
  );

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
    dismissedChoiceQuestions,
    dismissChoice,
    exchanges,
    visibleMessages,
  };
}
