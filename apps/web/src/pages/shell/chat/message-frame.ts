import type { MessageBlock, MessageReaction, ThreadMessage } from "@rakazo/contracts";
import type { ChildBotBlock, FoldedTranscript, PeerExchange } from "@rakazo/core";
import {
  groupVoiceChats,
  isOwnMessage,
  peerExchangeLines,
  projectBotMentions,
  projectMessageReactions,
  separateAskAnswers,
  timeSeparatorIds,
  unreadDividerMessageId,
} from "@rakazo/core";
import { useLayoutEffect, useMemo, useRef } from "react";
import { messageHasVisibleBlocks } from "../../../lib/chat/tool-activity-view";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { projectPageCards } from "../../../lib/pages/page-cards";
import type { GalleryImage } from "./image-gallery";
import { galleryImageKey } from "./image-gallery";

type Framed = Pick<ThreadMessage, "blocks" | "role" | "author">;

const has = ({ blocks }: Pick<Framed, "blocks">, ...kinds: MessageBlock["kind"][]) =>
  blocks.some((block) => kinds.includes(block.kind));

/** A handoff's line already names both bots, so it takes no sender label. */
export const isHandoff = (message: Pick<Framed, "blocks">) => has(message, "handoff");

/** The width and place of a message's row, leaving room for the actions beside it. */
export function messageFrame(message: Framed, hasPages: boolean, meId?: string): string {
  // Equal space on both sides; in a narrow chat the leading side gives way first.
  if (has(message, "routine_event"))
    return "relative flex w-full min-w-0 before:flex-[1_999_8rem] after:flex-[1_0_8rem] [@media(hover:none)]:after:shrink-[999]";
  // Centered where it fits.
  if (isHandoff(message))
    return "relative ms-auto me-[max(8rem,calc((100%_-_72rem)/2))] w-full min-w-0 max-w-[72rem] [@media(hover:none)]:me-auto";
  if (has(message, "ask", "mcp_approval", "tool_question"))
    return "relative w-fit min-w-0 max-w-[min(calc(100%_-_8rem),48rem)] [@media(hover:none)]:max-w-3xl";
  // Product cards scroll across the transcript, wider than a bubble.
  if (has(message, "products"))
    return "relative w-full min-w-0 max-w-[calc(100%_-_8rem)] [@media(hover:none)]:max-w-none";
  const width = hasPages || has(message, "page", "computer", "phone_call") ? "w-full" : "w-fit";
  const limit = isOwnMessage(message, meId)
    ? "max-w-[min(84%,calc(100%_-_8rem),72rem)] [@media(hover:none)]:max-w-[min(84%,72rem)]"
    : "max-w-[min(88%,calc(100%_-_8rem),72rem)] [@media(hover:none)]:max-w-[min(88%,72rem)]";
  return `relative ${width} min-w-0 ${limit}`;
}

/** Reuses prior array entries when unchanged so memoized MessageView rows skip re-renders. */
function reuseUnchangedLists<T>(next: Map<string, T[]>, previous?: Map<string, T[]>) {
  if (!previous) return;
  for (const [id, list] of next) {
    const prior = previous.get(id);
    if (prior?.length === list.length && list.every((item, i) => item === prior[i]))
      next.set(id, prior);
  }
}

/** Reuses prior Set entries when unchanged so memoized MessageView rows skip re-renders. */
function stabilizeBlockSets<V>(
  next: Map<string, ReadonlySet<V>>,
  prev: Map<string, ReadonlySet<V>>,
): Map<string, ReadonlySet<V>> {
  for (const [id, blocks] of next) {
    const prior = prev.get(id);
    if (prior && prior.size === blocks.size && [...blocks].every((b) => prior.has(b))) {
      next.set(id, prior);
    }
  }
  return next;
}

/** Reuses prior reaction count Maps when unchanged so memoized MessageReactionChips skip re-renders. */
function stabilizeReactionMaps<K, V>(
  next: Map<string, Map<K, V>>,
  prev: Map<string, Map<K, V>>,
): Map<string, Map<K, V>> {
  for (const [id, counts] of next) {
    const prior = prev.get(id);
    if (prior && prior.size === counts.size) {
      let same = true;
      for (const [key, value] of counts) {
        if (prior.get(key) !== value) {
          same = false;
          break;
        }
      }
      if (same) next.set(id, prior);
    }
  }
  return next;
}

/** Reuses prior PeerExchange objects when unchanged so memoized MessageView rows skip re-renders. */
function stabilizePeerExchanges<T extends { lines: Map<string, PeerExchange> }>(
  next: T,
  prev: T | null,
): T {
  if (!prev || next.lines.size === 0) return next;
  for (const [id, line] of next.lines) {
    const prior = prev.lines.get(id);
    if (
      prior &&
      prior.direction === line.direction &&
      prior.peerBotId === line.peerBotId &&
      prior.peerBotName === line.peerBotName &&
      prior.count === line.count
    ) {
      next.lines.set(id, prior);
    }
  }
  return next;
}

/** One entry per picture, in message order, so the lightbox can walk the chat's images. */
export function collectGalleryImages(
  messages: readonly ThreadMessage[],
  artifactTarget: ArtifactTarget,
): GalleryImage[] {
  const seen = new Set<string>();
  const images: GalleryImage[] = [];
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.kind !== "image") continue;
      const image = {
        artifactId: block.artifactId,
        name: block.name,
        mimeType: block.mimeType,
        target: artifactTarget,
        threadId: message.threadId,
        messageId: message.id,
      };
      const key = galleryImageKey(image);
      if (seen.has(key)) continue;
      seen.add(key);
      images.push(image);
    }
  }
  return images;
}

/** Projects mentions, page cards, and reactions with referential stability across progress ticks. */
export function useTranscriptProjections(messages: ThreadMessage[]) {
  const committedMentions = useRef(new Map<string, ChildBotBlock[]>());
  const mentionView = useMemo(() => {
    const view = projectBotMentions(messages);
    reuseUnchangedLists(view.mentions, committedMentions.current);
    return view;
  }, [messages]);
  const committedPages = useRef<ReturnType<typeof projectPageCards> | null>(null);
  const pageView = useMemo(() => {
    const view = projectPageCards(mentionView.visibleMessages);
    const committed = committedPages.current;
    if (!committed) return view;
    reuseUnchangedLists(view.pages, committed.pages);
    if (committed.cardsKey === view.cardsKey) view.isSuperseded = committed.isSuperseded;
    return view;
  }, [mentionView]);
  const committedReactions = useRef(new Map<string, Map<MessageReaction, number>>());
  const reactionView = useMemo(() => {
    const view = projectMessageReactions(pageView.visibleMessages);
    stabilizeReactionMaps(view.reactions, committedReactions.current);
    return view;
  }, [pageView]);
  const foldViews = useRef({ mentionView, pageView });
  useLayoutEffect(() => {
    foldViews.current = { mentionView, pageView };
    committedMentions.current = mentionView.mentions;
    committedPages.current = pageView;
    committedReactions.current = reactionView.reactions;
  }, [mentionView, pageView, reactionView]);
  return { mentionView, pageView, reactionView, foldViews };
}

export function useTranscriptRows(args: {
  visibleMessages: ThreadMessage[];
  showToolActivity: boolean;
  transcript: FoldedTranscript<ThreadMessage>;
  hideDividers: boolean;
  unreadAfterSeq: number | null;
  olderCursor: number | null;
  meId: string | undefined;
}) {
  const {
    visibleMessages,
    showToolActivity,
    transcript,
    hideDividers,
    unreadAfterSeq,
    olderCursor,
    meId,
  } = args;
  const committedSeparateAnswers = useRef<ReturnType<typeof separateAskAnswers>>(new Map());
  const separateAnswers = useMemo(
    () => stabilizeBlockSets(separateAskAnswers(visibleMessages), committedSeparateAnswers.current),
    [visibleMessages],
  );
  const committedExchanges = useRef<ReturnType<typeof peerExchangeLines> | null>(null);
  const derived = useMemo(() => {
    const shown = (message: ThreadMessage) =>
      messageHasVisibleBlocks(message.blocks, showToolActivity) || Boolean(message.replyQuotes);
    const visibleReceipts = visibleMessages.filter(shown);
    const items = groupVoiceChats(visibleMessages).filter(
      (item) => item.kind === "voiceChat" || shown(item.message),
    );
    const exchanges = stabilizePeerExchanges(
      peerExchangeLines({ ...transcript, messages: visibleReceipts }),
      committedExchanges.current,
    );
    const shownMessages = visibleReceipts.filter(
      (m) => !exchanges.lineOf.has(m.id) || exchanges.lines.has(m.id),
    );
    return {
      items,
      exchanges,
      separatorIds: hideDividers ? new Set<string>() : timeSeparatorIds(shownMessages),
      unreadDividerId: hideDividers
        ? null
        : unreadDividerMessageId(shownMessages, unreadAfterSeq, olderCursor, meId),
    };
  }, [
    visibleMessages,
    showToolActivity,
    transcript,
    hideDividers,
    unreadAfterSeq,
    olderCursor,
    meId,
  ]);
  useLayoutEffect(() => {
    committedSeparateAnswers.current = separateAnswers;
    committedExchanges.current = derived.exchanges;
  }, [separateAnswers, derived.exchanges]);
  return { separateAnswers, ...derived };
}
