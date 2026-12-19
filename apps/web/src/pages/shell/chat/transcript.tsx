import { i18n } from "@lingui/core";
import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type {
  BotAvatarSet,
  ComputerReleaseReason,
  LoginFieldInput,
  MessageReaction,
  ThreadMessage,
} from "@rakazo/contracts";
import type { ChildBotBlock, FoldedTranscript, ReadBoundary } from "@rakazo/core";
import {
  continuedSenderMessageIds,
  expandPeerReplies,
  groupVoiceChats,
  isPeerReceiptBlocks,
  liveActivityLine,
  liveMessageComposing,
  peerExchangeLines,
  projectBotMentions,
  projectMessageReactions,
  resolveFoldedMessageId,
  separateAskAnswers,
  timeSeparatorIds,
  unreadDividerMessageId,
  voiceChatHoldsMessage,
  withResolvedFirstUnread,
} from "@rakazo/core";
import { modelRetryLabel } from "@rakazo/i18n/run-error";
import { workingFallback } from "@rakazo/i18n/working-label";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import { Button, Spinner } from "@rakazo/ui-web";
import { ArrowDown, Reply } from "lucide-react";
import type { CSSProperties, RefObject } from "react";
import {
  Fragment,
  memo,
  startTransition,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActiveBotGlyph } from "../../../components/ai/CollaborationMarker";
import { LazyVoiceChatCard } from "../../../components/call/LazyVoiceChatCard";
import { messageHasVisibleBlocks } from "../../../lib/chat/tool-activity-view";
import { TRANSCRIPT_CONTENT_PADDING } from "../../../lib/chat/transcript-layout";
import {
  firstReplyRow,
  replyStartScrollTop,
  transcriptIsNearEnd,
  transcriptMovedDown,
} from "../../../lib/chat/transcript-scroll";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { projectPageCards } from "../../../lib/pages/page-cards";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import type { ImportSetupTarget } from "../bots/import-setup-card";
import { PointPanelContext } from "../point-ask/point-panel-context";
import { TimeSeparator, UnreadDivider } from "./chat-context";
import type { GalleryImage } from "./image-gallery";
import { galleryImageKey, ImageGalleryProvider } from "./image-gallery";
import { MessageReactionChips } from "./message-reaction-chips";
import { MessageView } from "./message-view";
import { QuoteSelectionButton } from "./quote-selection-button";
import { UnreadJumpPill } from "./unread-jump-pill";
import type { LandedJump } from "./use-message-jump";
import { useQuoteSelection } from "./use-quote-selection";
import { useReplyAnnouncement } from "./use-reply-announcement";
import { useReplySwipe } from "./use-reply-swipe";
import type { UnreadJumpHandler } from "./use-unread-jump";
import { useUnreadJump } from "./use-unread-jump";

/** Bubbles stop at a readable line length instead of stretching with wide windows. */
export function bubbleFrameWidth(role: ThreadMessage["role"]) {
  return role === "user"
    ? "max-w-[min(84%,calc(100%_-_8rem),39rem)] [@media(hover:none)]:max-w-[min(84%,39rem)]"
    : "max-w-[min(88%,calc(100%_-_8rem),39rem)] [@media(hover:none)]:max-w-[min(88%,39rem)]";
}

/** Rows drawn in the frame a chat opens; the rest mount right after without blocking input. */
const FIRST_FRAME_ROWS = 20;
const PAGE_PREVIEW_SCROLL = "[data-page-preview-scroll]";

export const Transcript = memo(function Transcript({
  scrollRef,
  scrollRequest,
  onScrollRequestHandled,
  landedJump,
  followRequest,
  artifactTarget,
  transcript,
  meId,
  showToolActivity,
  olderCursor,
  viewingCachedSnapshot = false,
  pendingJump = false,
  unreadAfterSeq,
  readBoundary,
  readVisit,
  loadingOlder,
  answerableAskIds,
  dismissableAskIds,
  running,
  workingBots,
  workingRoutine,
  workingStartedAt,
  userBubble,
  onCallBack,
  onLoadOlder,
  onLoadNewer,
  onShowLatest,
  onJumpToUnread,
  onOpenBot,
  onAnswer,
  onReply,
  onMarkUnread,
  markedUnreadMessageId,
  onQuote,
  onQuoteShortcutChange,
  onReact,
  onJumpToMessage,
  onOpenPeerMessages,
  memberName,
  peerBot,
  onRefresh,
  onBotChanged,
  onAddRoutine,
  voiceReady,
  speakingMessageId,
  callHoldsSpeaker,
  onSpeak,
  onOpenComputer,
  onReleaseComputer,
  onOpenImportSetup,
  onOpenAgentImport,
  onOpenApprovalSettings,
  rpc,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  scrollRequest: { messageId: string; nonce: number } | null;
  onScrollRequestHandled: () => void;
  landedJump?: LandedJump | null;
  /** Changes when you send: the view moves to the end and follows the reply. */
  followRequest: number;
  artifactTarget: ArtifactTarget;
  transcript: FoldedTranscript<ThreadMessage>;
  meId?: string;
  showToolActivity: boolean;
  olderCursor: number | null;
  /** Whether the transcript is currently painted from a stale cached snapshot. */
  viewingCachedSnapshot?: boolean;
  /** Whether a `?m=` deep link is loading for this chat. */
  pendingJump?: boolean;
  /** The seq read up to when this chat opened; null when nothing was unread. */
  unreadAfterSeq: number | null;
  readBoundary?: ReadBoundary | null;
  readVisit?: number;
  loadingOlder: boolean;
  answerableAskIds: Set<string>;
  dismissableAskIds: Set<string>;
  running: boolean;
  workingBots: GroupAvatarMember[];
  workingRoutine?: string;
  workingStartedAt?: string | null;
  /** Your bubbles take the bot's color in its own chat. */
  userBubble?: { background: string; foreground: string };
  /** Calls the bot back from a missed call in the transcript. */
  onCallBack?: () => void;
  onLoadNewer?: () => Promise<void>;
  onShowLatest?: () => readonly ThreadMessage[] | undefined;
  onLoadOlder: () => void | Promise<void>;
  onJumpToUnread?: UnreadJumpHandler;
  onOpenBot: (botId: string) => void;
  onAnswer: (
    message: ThreadMessage,
    text: string,
    fields?: LoginFieldInput[],
    dismiss?: boolean,
    remember?: false,
  ) => Promise<void>;
  onReply: (message: ThreadMessage) => void;
  onMarkUnread: (message: ThreadMessage) => void;
  markedUnreadMessageId?: string;
  onQuote: (message: ThreadMessage, quote: string) => void;
  onQuoteShortcutChange?: (handler: (() => boolean) | null) => void;
  onReact: (message: ThreadMessage, reaction: MessageReaction) => Promise<void>;
  onJumpToMessage: (messageId: string) => void;
  onOpenPeerMessages: (peer: { peerBotId: string; peerBotName: string }) => void;
  memberName?: (botId: string | undefined) => string | undefined;
  peerBot: (
    botId: string,
  ) => { name?: string; color: string; status?: string; avatarSet?: BotAvatarSet } | undefined;
  onRefresh: () => Promise<void>;
  onBotChanged: () => Promise<void>;
  onAddRoutine: (name: string, prompt: string) => void;
  voiceReady: boolean;
  speakingMessageId: string | null;
  callHoldsSpeaker: boolean;
  onSpeak: (message: ThreadMessage) => void;
  onOpenComputer: (botId?: string, takeControl?: boolean) => void;
  onReleaseComputer: (
    botId: string,
    runId: string | undefined,
    reason: ComputerReleaseReason,
  ) => Promise<void>;
  onOpenImportSetup?: (target: ImportSetupTarget) => void;
  onOpenAgentImport?: () => void;
  onOpenApprovalSettings?: () => void;
  rpc: ReturnType<typeof createSpaceRpc>;
}) {
  const { t } = useLingui();
  const replySwipe = useReplySwipe(scrollRef, onReply);
  const [nearLatest, setAtEnd] = useState(true);
  const atEnd = nearLatest && !onLoadNewer;
  const following = useRef(true);
  // The messages loaded when the reader last sent: following stops at the first reply row after them.
  const messagesBeforeReply = useRef<ReadonlySet<string> | null>(null);
  // Where a reply's start is held. Its own scroll may land near the end and must not re-follow.
  const heldAt = useRef<number | null>(null);
  const jumpScrolling = useRef(false);
  const autoScrolling = useRef(false);
  const touchScrollTop = useRef<number | null>(null);
  const lastScrollTop = useRef<number | null>(null);
  // Where the chat stood when an upward wheel started over a Page preview, until we know which
  // of the two it scrolled.
  const previewWheelTop = useRef<number | null>(null);
  // The fallback that ends a smooth jump to the latest message when no scroll reaches the end.
  const [autoScrollFallback, setAutoScrollFallback] = useState<{ ms: number } | null>(null);
  const jumpButtonRef = useRef<HTMLButtonElement>(null);
  const [expandedPeerMarkers, setExpandedPeerMarkers] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // A jump to a folded reply expands its marker; the scroll effect below then finds the row.
  useLayoutEffect(() => {
    const markerId = scrollRequest && transcript.markerOf.get(scrollRequest.messageId);
    if (!markerId) return;
    setExpandedPeerMarkers((expanded) =>
      expanded.has(markerId) ? expanded : new Set(expanded).add(markerId),
    );
  }, [scrollRequest, transcript]);
  const messages = useMemo(
    () => expandPeerReplies(transcript, expandedPeerMarkers),
    [transcript, expandedPeerMarkers],
  );
  const announcement = useReplyAnnouncement(
    messages,
    (message) =>
      (message.botId ? (peerBot(message.botId)?.name ?? memberName?.(message.botId)) : undefined) ??
      t`Bot`,
  );
  const messageById = useMemo(
    () => new Map(messages.map((message) => [message.id, message])),
    [messages],
  );
  // One entry per picture, in message order, so the lightbox can walk the chat's images.
  const galleryImages = useMemo(() => {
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
  }, [messages, artifactTarget]);
  const committedMentions = useRef(new Map<string, ChildBotBlock[]>());
  const mentionView = useMemo(() => {
    const view = projectBotMentions(messages);
    for (const [id, mentions] of view.mentions) {
      const previous = committedMentions.current.get(id);
      if (
        previous?.length === mentions.length &&
        mentions.every((block, index) => block === previous[index])
      ) {
        view.mentions.set(id, previous);
      }
    }
    return view;
  }, [messages]);
  const committedPages = useRef<ReturnType<typeof projectPageCards> | null>(null);
  const pageView = useMemo(() => {
    const view = projectPageCards(mentionView.visibleMessages);
    const committed = committedPages.current;
    if (!committed) return view;
    for (const [id, pages] of view.pages) {
      const previous = committed.pages.get(id);
      if (
        previous?.length === pages.length &&
        pages.every((block, index) => block === previous[index])
      ) {
        view.pages.set(id, previous);
      }
    }
    if (committed.cardsKey === view.cardsKey) view.isSuperseded = committed.isSuperseded;
    return view;
  }, [mentionView]);
  // A progress tick rebuilds these views. The jump still reads the latest folds, without a new
  // callback that would rerender every memoized message.
  const foldViews = useRef({ mentionView, pageView });
  useLayoutEffect(() => {
    foldViews.current = { mentionView, pageView };
    committedMentions.current = mentionView.mentions;
    committedPages.current = pageView;
  }, [mentionView, pageView]);
  const jumpToMessage = useCallback(
    (messageId: string) => {
      const views = foldViews.current;
      const target = views.mentionView.foldedInto.get(messageId) ?? messageId;
      onJumpToMessage(views.pageView.foldedInto.get(target) ?? target);
    },
    [onJumpToMessage],
  );
  const reactionView = useMemo(() => projectMessageReactions(pageView.visibleMessages), [pageView]);
  const committedSeparateAnswers = useRef<ReturnType<typeof separateAskAnswers>>(new Map());
  const separateAnswers = useMemo(() => {
    const next = separateAskAnswers(reactionView.visibleMessages);
    const prev = committedSeparateAnswers.current;
    for (const [id, blocks] of next) {
      const prior = prev.get(id);
      if (prior && prior.size === blocks.size && [...blocks].every((b) => prior.has(b))) {
        next.set(id, prior);
      }
    }
    return next;
  }, [reactionView.visibleMessages]);
  useLayoutEffect(() => {
    committedSeparateAnswers.current = separateAnswers;
  }, [separateAnswers]);
  const { visibleReceipts, items } = useMemo(() => {
    // A reply made only of quotes has no blocks of its own to show.
    const shown = (message: ThreadMessage) =>
      messageHasVisibleBlocks(message.blocks, showToolActivity) || Boolean(message.replyQuotes);
    const visibleReceipts = reactionView.visibleMessages.filter(shown);
    const items = groupVoiceChats(reactionView.visibleMessages).filter(
      (item) => item.kind === "voiceChat" || shown(item.message),
    );
    return { visibleReceipts, items };
  }, [reactionView.visibleMessages, showToolActivity]);
  const exchanges = peerExchangeLines({ ...transcript, messages: visibleReceipts });
  const shownMessages = visibleReceipts.filter(
    (message) => !exchanges.lineOf.has(message.id) || exchanges.lines.has(message.id),
  );
  const resolvedScrollTargetId = useMemo(
    () =>
      resolveFoldedMessageId(
        scrollRequest?.messageId,
        mentionView.foldedInto,
        pageView.foldedInto,
        exchanges.lineOf,
      ),
    [exchanges.lineOf, mentionView.foldedInto, pageView.foldedInto, scrollRequest?.messageId],
  );
  const pointPanel = use(PointPanelContext);
  const separatorIds = pointPanel ? new Set<string>() : timeSeparatorIds(shownMessages);
  const effectiveReadBoundary: ReadBoundary | null =
    readBoundary !== undefined
      ? readBoundary
      : unreadAfterSeq !== null
        ? { visit: 0, seq: unreadAfterSeq }
        : null;
  const resolvedReadBoundary = useMemo(
    () =>
      withResolvedFirstUnread(
        effectiveReadBoundary,
        mentionView.foldedInto,
        pageView.foldedInto,
        exchanges.lineOf,
      ),
    [effectiveReadBoundary, exchanges.lineOf, mentionView.foldedInto, pageView.foldedInto],
  );
  const unreadDividerId = pointPanel
    ? null
    : unreadDividerMessageId(
        shownMessages,
        resolvedReadBoundary?.seq ?? null,
        olderCursor,
        meId,
        resolvedReadBoundary?.firstUnreadMessageId,
      );
  // Remounted per chat, so each opened chat paints its latest rows before the full history.
  const [tailOnly, setTailOnly] = useState(true);
  useEffect(() => startTransition(() => setTailOnly(false)), []);
  // A jump needs older rows, and must keep them after it clears its request.
  if (tailOnly && scrollRequest) setTailOnly(false);
  const showTail = tailOnly && !scrollRequest;
  const exchangeItems = pointPanel
    ? items.filter((item) =>
        (item.kind === "voiceChat" ? item.messages : [item.message]).some((message) =>
          pointPanel.inExchange(message, pointPanel.since),
        ),
      )
    : items;
  const shownItems = showTail ? exchangeItems.slice(-FIRST_FRAME_ROWS) : exchangeItems;
  const continuedSenderIds = continuedSenderMessageIds(shownItems, separatorIds, unreadDividerId);
  const activity = liveActivityLine(messages);
  const retrying = activity?.modelRetry;
  const activityLine = retrying ? modelRetryLabel() : activity?.text.trim() || undefined;
  const workingLabel = activityLine ?? workingFallback(messages, workingRoutine);

  // A click, selection or small nudge that ends near the end leaves the reader at the
  // latest message, so new messages keep following; scrolling away beyond it does not.
  const followIfNearEnd = useCallback(() => {
    const element = scrollRef.current;
    if (
      element &&
      !onLoadNewer &&
      !jumpScrolling.current &&
      !isHeld(element, heldAt.current) &&
      transcriptIsNearEnd(element)
    ) {
      following.current = true;
    }
  }, [scrollRef, onLoadNewer]);
  const { quoteDraft, applyQuote } = useQuoteSelection({
    messages,
    messageById,
    onQuote,
    onQuoteShortcutChange,
    onMouseUp: followIfNearEnd,
  });
  const snapToEnd = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    previewWheelTop.current = null;
    following.current = true;
    autoScrolling.current = false;
    setAtEnd(true);
    element.scrollTo({ top: element.scrollHeight, behavior: "auto" });
  }, [scrollRef]);

  const jumpToLatest = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    onShowLatest?.();
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    previewWheelTop.current = null;
    following.current = true;
    messagesBeforeReply.current = null;
    heldAt.current = null;
    autoScrolling.current = !reducedMotion;
    setAtEnd(true);
    element.scrollTo({
      top: element.scrollHeight,
      behavior: reducedMotion ? "auto" : "smooth",
    });
    // Fallback only: onScroll clears autoScrolling once near-end is reached.
    setAutoScrollFallback({ ms: reducedMotion ? 0 : 2_000 });
  }, [scrollRef, onShowLatest]);
  useTimeout(
    () => {
      autoScrolling.current = false;
    },
    autoScrollFallback?.ms ?? null,
    autoScrollFallback,
  );

  const scrolledJump = useRef<number | null>(null);
  const [jumpScroll, setJumpScroll] = useState<number | null>(null);
  const endJumpScroll = useCallback(() => {
    jumpScrolling.current = false;
    setJumpScroll(null);
  }, []);
  useTimeout(endJumpScroll, jumpScroll === null ? null : 2_000, jumpScroll);
  // A jump scroll must win over follow-the-tail: unfollow inside the commit
  // that mounts the row so a live commit cannot cancel the animation, keep
  // retrying while the pinned window is still rendering, and suppress the
  // near-end follow re-arm only for the jump's own scroll events — scrollend
  // (or user input interrupting it, which also fires scrollend) ends the
  // suppression, with the timeout as fallback when no scroll happens.
  const scrollToRequestedMessage = useCallback(() => {
    if (!scrollRequest || !resolvedScrollTargetId || scrolledJump.current === scrollRequest.nonce)
      return;
    const element = scrollRef.current;
    const row = element?.querySelector(`[data-message-id="${CSS.escape(resolvedScrollTargetId)}"]`);
    if (!element || !row) return;
    scrolledJump.current = scrollRequest.nonce;
    previewWheelTop.current = null;
    following.current = false;
    messagesBeforeReply.current = null;
    autoScrolling.current = false;
    jumpScrolling.current = true;
    setJumpScroll(scrollRequest.nonce);
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // Streaming layout updates can interrupt a smooth jump before it reaches the row.
    const scrollTarget =
      unreadDividerId === resolvedScrollTargetId
        ? (element.querySelector<HTMLElement>('[data-testid="unread-divider"]') ?? row)
        : row;
    scrollTarget.scrollIntoView({ behavior: "auto", block: "center" });
    row.animate(
      reducedMotion
        ? [{ backgroundColor: "var(--muted)" }, { backgroundColor: "var(--muted)" }]
        : [
            { backgroundColor: "transparent" },
            { backgroundColor: "var(--muted)" },
            { backgroundColor: "transparent" },
          ],
      { duration: 1200 },
    );
    onScrollRequestHandled();
  }, [scrollRequest, resolvedScrollTargetId, scrollRef, onScrollRequestHandled, unreadDividerId]);
  useLayoutEffect(scrollToRequestedMessage, [messages, scrollToRequestedMessage]);

  const pageNearEnd = useCallback(() => {
    const element = scrollRef.current;
    if (!element || !onLoadNewer || jumpScrolling.current || scrollRequest) return;
    if (element.scrollHeight - element.scrollTop < 2 * element.clientHeight) {
      following.current = false;
      void onLoadNewer();
    }
  }, [scrollRef, onLoadNewer, scrollRequest]);
  useEffect(() => {
    if (jumpScroll === null) pageNearEnd();
  }, [jumpScroll, pageNearEnd]);

  const followedRequest = useRef(followRequest);
  useLayoutEffect(() => {
    if (followedRequest.current === followRequest) return;
    followedRequest.current = followRequest;
    const before = onShowLatest?.() ?? messages;
    messagesBeforeReply.current = new Set(before.map((message) => message.id));
    heldAt.current = null;
    snapToEnd();
  }, [followRequest, messages, snapToEnd, onShowLatest]);

  const scrollPaddingTopRef = useRef<{
    element: HTMLDivElement;
    width: number;
    value: number;
  } | null>(null);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    const replyRow =
      element && following.current
        ? firstReplyRow(element, messages, messagesBeforeReply.current)
        : null;
    let scrollPaddingTop = 0;
    if (element && replyRow) {
      const width = element.clientWidth;
      if (
        scrollPaddingTopRef.current?.element === element &&
        scrollPaddingTopRef.current.width === width
      ) {
        scrollPaddingTop = scrollPaddingTopRef.current.value;
      } else {
        scrollPaddingTop = Number.parseFloat(getComputedStyle(element).scrollPaddingTop) || 0;
        scrollPaddingTopRef.current = { element, width, value: scrollPaddingTop };
      }
    }
    const replyTop =
      element && replyRow ? replyStartScrollTop(element, replyRow, scrollPaddingTop) : null;
    if (element && replyTop !== null) {
      // The reply no longer fits: hold its first line at the top and let the reader scroll on.
      following.current = false;
      messagesBeforeReply.current = null;
      autoScrolling.current = false;
      setAtEnd(false);
      element.scrollTo({ top: replyTop, behavior: "auto" });
      heldAt.current = element.scrollTop;
    } else if (following.current) {
      snapToEnd();
      // A finished reply that fit leaves later messages to follow to the end as before.
      if (replyRow && !running) messagesBeforeReply.current = null;
    }
    // Content can grow below a reader who is not following without any scroll event.
    else if (element) {
      setAtEnd(transcriptIsNearEnd(element) && !isHeld(element, heldAt.current));
    }
  }, [messages, running, showTail, scrollRef, snapToEnd]);

  const resolvedLandedJump = useMemo(() => {
    if (!landedJump) return null;
    const ids = new Set(landedJump.ids);
    for (const id of landedJump.ids) {
      const folded = resolveFoldedMessageId(
        id,
        mentionView.foldedInto,
        pageView.foldedInto,
        exchanges.lineOf,
      );
      if (folded) ids.add(folded);
    }
    return { ids: [...ids], nonce: landedJump.nonce };
  }, [exchanges.lineOf, landedJump, mentionView.foldedInto, pageView.foldedInto]);

  // Measure divider visibility only AFTER snapToEnd() settles initial scrollTop.
  const unreadJump = useUnreadJump({
    scrollRef,
    readBoundary: pointPanel ? null : resolvedReadBoundary,
    readVisit: pointPanel ? null : readVisit,
    rawFirstUnreadMessageId: pointPanel ? null : effectiveReadBoundary?.firstUnreadMessageId,
    landedJump: pointPanel ? null : resolvedLandedJump,
    visibleMessages: shownMessages,
    olderCursor,
    unreadDividerId,
    viewingJumpedWindow: Boolean(onLoadNewer) || Boolean(pendingJump),
    viewingCachedSnapshot,
    showTail,
    scrollRequestActive: Boolean(scrollRequest),
    meId,
    onJumpToUnread,
  });

  useLayoutEffect(() => {
    const button = jumpButtonRef.current;
    if (atEnd && button && document.activeElement === button) {
      button.blur();
    }
  }, [atEnd]);

  const loadOlder = useCallback(() => {
    const wasFollowing = following.current;
    // Prepend must not race the messages-driven snap-to-end follow path.
    following.current = false;
    autoScrolling.current = false;
    const pending = onLoadOlder();
    if (!pending) return;
    return Promise.resolve(pending).catch((error) => {
      const element = scrollRef.current;
      if (wasFollowing && element && transcriptIsNearEnd(element)) {
        following.current = true;
        setAtEnd(true);
      }
      throw error;
    });
  }, [onLoadOlder, scrollRef]);

  function pauseFollowing(scrollTop: number) {
    previewWheelTop.current = null;
    lastScrollTop.current = scrollTop;
    autoScrolling.current = false;
    following.current = false;
    messagesBeforeReply.current = null;
    heldAt.current = null;
  }

  return (
    <div className="relative flex min-h-0 flex-1">
      <ImageGalleryProvider images={galleryImages}>
        <div
          ref={scrollRef}
          data-testid="transcript"
          onPointerDown={(event) => {
            // A native scrollbar drag on a Page preview scrolls only the preview.
            if (event.target instanceof Element && event.target.matches(PAGE_PREVIEW_SCROLL))
              return;
            pauseFollowing(event.currentTarget.scrollTop);
          }}
          onTouchStart={(event) => {
            touchScrollTop.current = event.currentTarget.scrollTop;
            pauseFollowing(event.currentTarget.scrollTop);
          }}
          onTouchEnd={(event) => {
            // Reply swipes have no scrollend. Leave scrolling to the element that consumed it.
            if (
              event.touches.length === 0 &&
              touchScrollTop.current === event.currentTarget.scrollTop
            )
              followIfNearEnd();
          }}
          onScrollEnd={() => {
            previewWheelTop.current = null;
            followIfNearEnd();
            if (jumpScrolling.current) endJumpScroll();
          }}
          onWheel={(event) => {
            previewWheelTop.current = null;
            if (event.deltaY >= 0) return;
            const top = event.currentTarget.scrollTop;
            if (event.target instanceof Element && event.target.closest(PAGE_PREVIEW_SCROLL)) {
              // The preview may take this wheel, and a passive wheel event can arrive after the
              // browser has moved either one. Pause only once the chat itself moves up.
              previewWheelTop.current = lastScrollTop.current ?? top;
              return;
            }
            pauseFollowing(top);
          }}
          onScrollCapture={(event) => {
            touchScrollTop.current = null;
            const wheelTop = previewWheelTop.current;
            if (
              wheelTop !== null &&
              event.currentTarget.scrollTop >= wheelTop &&
              event.target instanceof Element &&
              event.target.matches(PAGE_PREVIEW_SCROLL)
            ) {
              // The preview took the wheel, so a later layout shift in the chat is not the reader.
              previewWheelTop.current = null;
            }
          }}
          onScroll={(event) => {
            const top = event.currentTarget.scrollTop;
            const scrolledDown = transcriptMovedDown(lastScrollTop.current, top);
            const wheelTop = previewWheelTop.current;
            if (wheelTop !== null && top < wheelTop) pauseFollowing(top);
            else {
              lastScrollTop.current = top;
              previewWheelTop.current = null;
            }
            const nearEnd = transcriptIsNearEnd(event.currentTarget);
            const held = isHeld(event.currentTarget, heldAt.current);
            setAtEnd(nearEnd && !held);
            // A jump scroll owns the viewport until its animation settles; its
            // own near-end crossings must not re-arm tail-following.
            if (jumpScrolling.current || held) return;
            if (onLoadNewer) {
              pageNearEnd();
              return;
            }
            if (nearEnd) {
              if (scrolledDown) following.current = true;
              if (autoScrolling.current) {
                autoScrolling.current = false;
                setAutoScrollFallback(null);
              }
            } else if (!autoScrolling.current) {
              following.current = false;
            }
          }}
          className={`rk-scroll isolate flex min-h-0 flex-1 flex-col gap-2 overflow-x-hidden overflow-y-auto scroll-pt-(--chat-top-clearance) scroll-pb-7 pt-(--chat-top-clearance) pb-12 md:pb-13 ${TRANSCRIPT_CONTENT_PADDING}`}
          style={
            userBubble
              ? ({
                  "--chat-user": userBubble.background,
                  "--chat-user-foreground": userBubble.foreground,
                } as CSSProperties)
              : undefined
          }
        >
          {!pointPanel && olderCursor != null && !showTail ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
              aria-label={t`Load earlier messages`}
              className="self-center text-muted-foreground"
            >
              {loadingOlder ? <Spinner aria-label={t`Loading…`} /> : null}
              {t`Load earlier messages`}
            </Button>
          ) : null}
          {shownItems.map((item) => {
            if (item.kind === "voiceChat") {
              return (
                <div key={item.key}>
                  {item.messages[0] && separatorIds.has(item.messages[0].id) ? (
                    <TimeSeparator
                      createdAt={item.messages[0].createdAt}
                      locale={i18n.locale || "en"}
                    />
                  ) : null}
                  {voiceChatHoldsMessage(item, unreadDividerId) ? (
                    <UnreadDivider
                      afterSeparator={Boolean(
                        item.messages[0] && separatorIds.has(item.messages[0].id),
                      )}
                    />
                  ) : null}
                  <LazyVoiceChatCard
                    group={item}
                    revealMessageId={scrollRequest?.messageId}
                    onReveal={scrollToRequestedMessage}
                    onCallBack={onCallBack}
                  />
                </div>
              );
            }
            const message = item.message;
            const peerReceipt = isPeerReceiptBlocks(message.blocks);
            const swipe = peerReceipt ? undefined : replySwipe(message);
            const messageReactions = reactionView.reactions.get(message.id);
            return (
              <Fragment key={message.id}>
                {separatorIds.has(message.id) ? (
                  <TimeSeparator createdAt={message.createdAt} locale={i18n.locale || "en"} />
                ) : null}
                {message.id === unreadDividerId ? (
                  <UnreadDivider afterSeparator={separatorIds.has(message.id)} />
                ) : null}
                <div
                  data-message-id={message.id}
                  className={peerReceipt ? "relative" : "group/message relative hover:z-[1]"}
                >
                  <div
                    className={
                      peerReceipt
                        ? undefined
                        : `relative flex ${message.role === "user" ? "justify-end" : "justify-start"}`
                    }
                  >
                    <div
                      {...swipe}
                      data-testid={peerReceipt ? undefined : "message-bubble-frame"}
                      className={
                        peerReceipt
                          ? undefined
                          : message.blocks.some(
                                (block) =>
                                  block.kind === "ask" ||
                                  block.kind === "mcp_approval" ||
                                  block.kind === "tool_question",
                              )
                            ? "relative w-full min-w-0 max-w-[min(calc(100%_-_8rem),36rem)] [@media(hover:none)]:max-w-xl"
                            : // Product cards scroll across the transcript, wider than a bubble, but
                              // still leave room for the actions beside them.
                              message.blocks.some((block) => block.kind === "products")
                              ? "relative w-full min-w-0 max-w-[calc(100%_-_8rem)] [@media(hover:none)]:max-w-none"
                              : `relative ${
                                  message.blocks.some(
                                    (block) =>
                                      block.kind === "app_connect" ||
                                      block.kind === "page" ||
                                      block.kind === "computer" ||
                                      block.kind === "phone_call" ||
                                      block.kind === "routine_event",
                                  ) || pageView.pages.has(message.id)
                                    ? "w-full"
                                    : "w-fit"
                                } min-w-0 ${bubbleFrameWidth(message.role)}`
                      }
                    >
                      {swipe ? (
                        <Reply
                          aria-hidden
                          size={18}
                          className="pointer-events-none absolute -left-8 top-2.5 hidden text-muted-foreground [[data-reply-ready]>&]:block"
                        />
                      ) : null}
                      <MessageView
                        artifactTarget={artifactTarget}
                        message={message}
                        separateAnswers={separateAnswers.get(message.id)}
                        meId={meId}
                        markedUnread={message.id === markedUnreadMessageId}
                        mentions={mentionView.mentions.get(message.id)}
                        pages={pageView.pages.get(message.id)}
                        isPageSuperseded={pageView.isSuperseded}
                        canAnswer={answerableAskIds.has(message.id)}
                        canDismiss={dismissableAskIds.has(message.id)}
                        onOpenBot={onOpenBot}
                        onOpenPeerMessages={onOpenPeerMessages}
                        peerExchange={exchanges.lines.get(message.id)}
                        hideSenderLabel={continuedSenderIds.has(message.id)}
                        onAnswer={onAnswer}
                        speakerName={
                          peerReceipt
                            ? undefined
                            : message.role === "bot"
                              ? memberName?.(message.botId)
                              : undefined
                        }
                        memberName={memberName}
                        peerBot={peerBot}
                        replyParent={
                          message.replyToMessageId
                            ? messageById.get(message.replyToMessageId)
                            : undefined
                        }
                        onJumpToMessage={jumpToMessage}
                        onRefresh={onRefresh}
                        onBotChanged={onBotChanged}
                        onAddRoutine={onAddRoutine}
                        voiceReady={voiceReady}
                        speaking={speakingMessageId === message.id}
                        callHoldsSpeaker={callHoldsSpeaker}
                        onSpeak={onSpeak}
                        onOpenComputer={onOpenComputer}
                        onReleaseComputer={onReleaseComputer}
                        onOpenImportSetup={onOpenImportSetup}
                        onOpenAgentImport={onOpenAgentImport}
                        onOpenApprovalSettings={onOpenApprovalSettings}
                        rpc={rpc}
                        showToolActivity={showToolActivity}
                        onReply={onReply}
                        onMarkUnread={onMarkUnread}
                        onReact={onReact}
                      />
                    </div>
                  </div>
                  {!peerReceipt ? (
                    <MessageReactionChips
                      reactions={messageReactions}
                      align={message.role === "user" ? "end" : "start"}
                    />
                  ) : null}
                </div>
              </Fragment>
            );
          })}
          {running &&
          (retrying ||
            !messages.some(
              (message) =>
                message.id.startsWith("progress:") && liveMessageComposing(message.blocks),
            )) ? (
            pointPanel ? (
              <pointPanel.Working
                bots={workingBots}
                activity={activityLine}
                retrying={retrying}
                messages={messages}
              />
            ) : (
              <ActiveBotGlyph
                bots={workingBots}
                label={workingLabel}
                startedAt={workingStartedAt}
              />
            )
          ) : null}
        </div>
      </ImageGalleryProvider>
      {!pointPanel ? (
        <UnreadJumpPill
          pill={unreadJump.pill}
          disabled={unreadJump.jumping}
          onClick={unreadJump.jump}
        />
      ) : null}
      <span role="status" data-testid="reply-announcement" className="sr-only">
        {announcement}
      </span>
      {quoteDraft ? <QuoteSelectionButton range={quoteDraft.range} onQuote={applyQuote} /> : null}
      <Button
        ref={jumpButtonRef}
        variant="floating"
        size="icon-lg"
        aria-label={t`Jump to latest`}
        aria-hidden={atEnd}
        tabIndex={atEnd ? -1 : 0}
        onClick={jumpToLatest}
        className={`absolute bottom-11 left-1/2 z-20 -translate-x-1/2 shadow-md transition-[opacity,transform,background-color] duration-200 ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none ${
          atEnd ? "pointer-events-none translate-y-2 opacity-0" : "translate-y-0 opacity-100"
        }`}
      >
        <ArrowDown strokeWidth={1.8} className="size-[17px]" />
      </Button>
    </div>
  );
});

function isHeld(element: HTMLElement, heldAt: number | null): boolean {
  return heldAt !== null && Math.abs(element.scrollTop - heldAt) < 1;
}
