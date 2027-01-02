import { useLingui } from "@lingui/react/macro";
import type {
  Bot,
  CardAnswer,
  ComputerStatus,
  LoginFieldInput,
  Me,
  MessageReaction,
  ThreadMessage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import {
  attachmentMaxBytes,
  attachmentMaxCount,
  attachmentSizeLabel,
  isAttachmentImageMimeType,
  MAX_REPLY_QUOTES,
  THREAD_MESSAGE_TEXT_MAX_LENGTH,
} from "@rakazo/contracts";
import type { ComposerMention } from "@rakazo/core";
import {
  applyThreadSendReceipt,
  attachmentsForThread,
  canRetryRun,
  chatThreadKey,
  foldPeerReplies,
  inferAttachmentMimeType,
  isImageInputConfirmation,
  isTimeoutError,
  newClientId,
  prepareSendReply,
  resolveComposerSendPlan,
  sendAfterSeq,
  sendDestination,
  shownBotThreadId,
  transitionSend,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readSeenRunErrorIds, rememberSeenRunErrorId } from "../../../lib/chat/run-error-storage";
import {
  chatWasDeleted,
  setComposerUnsavedWork,
  syncDraftDeletions,
} from "../../../lib/composer/composer-draft";
import { scheduleFocusPrompt } from "../../../lib/composer/focus-prompt";
import {
  revokePendingAttachmentPreviews,
  usePendingAttachmentPreviewCleanup,
} from "../../../lib/composer/pending-attachments";
import type { PendingSend } from "../../../lib/composer/pending-send";
import {
  sendBaseline,
  withoutDeliveredSends,
  withPendingSends,
} from "../../../lib/composer/pending-send";
import { canPrepareImage, prepareImage } from "../../../lib/composer/prepare-image";
import { uploadArtifactFile } from "../../../lib/pages/artifact-open";
import type { PageSession } from "../../../lib/pages/pages";
import { requestBrowserNotificationPermission } from "../../../lib/platform/browser-notifications";
import { foregroundMacAppsDeviceKey } from "../../../lib/platform/desktop-mac-apps";
import { trackSend } from "../../../lib/platform/reply-timing";
import type { SpaceQueries } from "../../../lib/query/query";
import { useSave } from "../../../lib/query/query";
import type { RpcClient } from "../../../lib/query/rpc";
import { clearActiveThreadRuns, threadRunError } from "../../../lib/query/thread-events";
import { errorText } from "../../../lib/query/user-error";
import { takeFocusPrompt } from "../bots/create-bot-in-space";
import type { PendingAttachment } from "../chat/chat-shared";
import type { usePointAsk } from "../point-ask/use-point-ask";
import type { useShellNavigation } from "../use-shell-navigation";

import type { ComposerTranscriptProps, RetryTarget } from "./composer-transcript-props";

type ThreadRefresh = RefObject<(id: string) => Promise<ThreadSnapshot>>;

/** A passage picked to quote in the next reply, with the comment written on it. */
export type ArmedQuote = { message: ThreadMessage; text: string; comment?: string };
const NO_QUOTES: readonly ArmedQuote[] = [];
const NO_SENDS: ReadonlyMap<string, readonly string[]> = new Map();
const NO_IDS: ReadonlySet<string> = new Set();

/**
 * What the composer sends and the chat actions beside it: attachments, replies, send, stop,
 * answers, reactions, and the errors they leave.
 */
export function useComposerActions({
  chainReplyId,
  sideThreadId,
  rpc,
  queries,
  spaceId,
  pageSession,
  activeId,
  inGroup,
  groupId,
  activeBotId,
  activeGroupId,
  botsRef,
  bootstrapMe,
  pointAsk,
  activeSnapshot,
  viewMessages,
  navigate,
  refreshBots,
  refreshThreadRef,
  refreshGroupThreadRef,
  updateSnapshot,
  terminalRunReceipts,
  computerRef,
  commitComputer,
  clearReadBoundary,
  flushPendingBrowserNotifications,
}: {
  chainReplyId?: string;
  sideThreadId?: string;
  rpc: RpcClient;
  queries: SpaceQueries;
  spaceId: string | null;
  /** The chat's open page, whose card a message sent from it replies to. */
  pageSession: PageSession;
  activeId: string | undefined;
  inGroup: boolean;
  groupId: string | undefined;
  activeBotId: RefObject<string | undefined>;
  activeGroupId: RefObject<string | undefined>;
  botsRef: RefObject<Bot[]>;
  bootstrapMe: Me | null | undefined;
  pointAsk: ReturnType<typeof usePointAsk>;
  activeSnapshot: ThreadSnapshot | null;
  viewMessages: ThreadMessage[] | undefined;
  navigate: ReturnType<typeof useShellNavigation>["navigate"];
  refreshBots: () => Promise<void>;
  refreshThreadRef: ThreadRefresh;
  refreshGroupThreadRef: ThreadRefresh;
  updateSnapshot: (update: (prev: ThreadSnapshot | null) => ThreadSnapshot | null) => void;
  terminalRunReceipts: RefObject<Set<string>>;
  computerRef: RefObject<ComputerStatus | null>;
  commitComputer: (next: ComputerStatus | null) => void;
  clearReadBoundary: () => void;
  flushPendingBrowserNotifications: () => void;
}) {
  const { t, i18n } = useLingui();
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  usePendingAttachmentPreviewCleanup(pendingAttachments);
  const [replyTarget, setReplyTarget] = useState<ThreadMessage | null>(null);
  const [replyQuotes, setReplyQuotes] = useState<readonly ArmedQuote[]>(NO_QUOTES);
  // Each chat with a send under way, and the ids of the files that send carries.
  const [sendingThreads, setSendingThreads] =
    useState<ReadonlyMap<string, readonly string[]>>(NO_SENDS);
  const [stoppingThreads, setStoppingThreads] = useState<ReadonlySet<string>>(NO_IDS);
  const [pendingSends, setPendingSends] = useState<PendingSend[]>([]);
  const activeThreadKey = inGroup ? groupId : activeId;
  const sendingAttachmentIds = activeThreadKey ? sendingThreads.get(activeThreadKey) : undefined;
  const sending = sendingAttachmentIds !== undefined;
  const stopping = activeThreadKey !== undefined && stoppingThreads.has(activeThreadKey);
  // Updated before each state change, so a second request in the same tick sees the first.
  const sendingThreadsRef = useRef(sendingThreads);
  const stoppingThreadsRef = useRef(stoppingThreads);
  // Files wait in the thread on screen, so a bot that moves this person between its shared and
  // private chats never carries them into the other one.
  const attachmentKey = inGroup
    ? groupId
    : activeId &&
      chatThreadKey(
        activeId,
        shownBotThreadId(
          activeId,
          activeSnapshot,
          botsRef.current.find((bot) => bot.id === activeId)?.threadId,
        ),
      );
  const attachmentTarget = useRef({ botId: activeId, key: attachmentKey });
  attachmentTarget.current = { botId: inGroup ? undefined : activeId, key: attachmentKey };
  /** The thread a bot chat's files wait in while that bot is still the one on screen. */
  const botAttachmentKey = (botId: string | undefined) =>
    botId && attachmentTarget.current.botId === botId ? attachmentTarget.current.key : botId;
  // Reselecting the same chat starts a new selection.
  const chatSelection = useRef({ threadKey: activeThreadKey, inGroup });
  if (
    chatSelection.current.threadKey !== activeThreadKey ||
    chatSelection.current.inGroup !== inGroup
  )
    chatSelection.current = { threadKey: activeThreadKey, inGroup };
  const activeMessages = activeSnapshot?.messages;
  // A send stays shown until the chat holds its stored message, whichever update brings it;
  // a seq that lands after its message arrived is checked against the messages already here.
  useEffect(() => {
    if (activeMessages)
      setPendingSends((current) => withoutDeliveredSends(current, activeMessages, activeThreadKey));
  }, [activeMessages, activeThreadKey, pendingSends]);
  // The open chat's transcript with its unconfirmed text sends shown last, or null with none.
  const meId = bootstrapMe?.userId;
  const pendingTranscript = useMemo(() => {
    if (!pendingSends.length || !activeSnapshot || !viewMessages) return null;
    const { threadId } = activeSnapshot;
    const shown = withPendingSends(viewMessages, pendingSends, activeThreadKey, threadId, meId);
    return shown === viewMessages ? null : foldPeerReplies(shown, { includePeerReceipts: true });
  }, [activeSnapshot, activeThreadKey, meId, pendingSends, viewMessages]);
  const [sentCount, setSentCount] = useState(0);
  useEffect(() => {
    setComposerUnsavedWork({
      sending: sendingThreads.size > 0,
      attachments: pendingAttachments.length > 0,
    });
    return () => setComposerUnsavedWork({ sending: false, attachments: false });
  }, [sendingThreads.size, pendingAttachments.length]);
  const sentRunIds = useRef(new Set<string>());
  // Bots whose send request is out, for read-aloud to wait on that send's reply.
  const [pendingSendBots, setPendingSendBots] = useState<ReadonlySet<string>>(NO_IDS);
  const pendingSendBotId =
    !inGroup && activeId && pendingSendBots.has(activeId) ? activeId : undefined;
  const [sendFailure, setSendFailure] = useState<{
    message: string;
    imageConfirmation: boolean;
  } | null>(null);
  // Counts real composer edits so a late rejection cannot confirm a newer draft.
  const draftEdits = useRef(0);
  const clearImageConfirmation = useCallback(() => {
    draftEdits.current += 1;
    setSendFailure((current) => (current?.imageConfirmation ? null : current));
  }, []);
  const imageConfirmation = sendFailure?.imageConfirmation === true;
  const sendError = sendFailure?.message ?? null;
  const setSendError = useCallback((message: string | null) => {
    setSendFailure(message === null ? null : { message, imageConfirmation: false });
  }, []);
  const uploadedSendArtifacts = useRef(new Map<string, WeakMap<File, string>>());
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dismissedRunErrorIds, setDismissedRunErrorIds] =
    useState<ReadonlySet<string>>(readSeenRunErrorIds);
  const focusPromptAbortRef = useRef<AbortController | null>(null);
  const focusPromptBotIdRef = useRef<string | null>(null);

  const activePendingAttachments = useMemo(
    () =>
      attachmentsForThread(pendingAttachments, attachmentKey).map((attachment) =>
        sendingAttachmentIds?.includes(attachment.id)
          ? { ...attachment, sending: true as const }
          : attachment,
      ),
    [attachmentKey, pendingAttachments, sendingAttachmentIds],
  );
  // Keep the armed reply even when its parent leaves the loaded page: the
  // server resolves a paged-out target and degrades a deleted one to a plain
  // reply instead of failing the send.
  const activeReplyTarget = replyTarget;
  const activeReplyQuotes = replyTarget ? replyQuotes : NO_QUOTES;
  // The armed reply as one value: any pick or comment since is a newer reply.
  const armedReply = useRef({ target: activeReplyTarget, quotes: activeReplyQuotes });
  armedReply.current = { target: activeReplyTarget, quotes: activeReplyQuotes };
  /** Arms these quotes; the first one's message is the reply target. */
  const armQuotes = useCallback((quotes: readonly ArmedQuote[]) => {
    setReplyTarget(quotes[0]?.message ?? null);
    setReplyQuotes(quotes.length ? quotes : NO_QUOTES);
  }, []);
  const clearReply = useCallback(() => armQuotes(NO_QUOTES), [armQuotes]);
  /** A reply to a whole message quotes nothing, so it takes the place of any quotes. */
  const replyToMessage = useCallback((message: ThreadMessage) => {
    setReplyTarget(message);
    setReplyQuotes(NO_QUOTES);
  }, []);
  const addQuote = useCallback(
    (message: ThreadMessage, text: string) => {
      // Quotes armed in another chat cannot travel with this one.
      const quotes = armedReply.current.quotes.filter(
        (quote) => quote.message.threadId === message.threadId,
      );
      if (quotes.some((quote) => quote.message.id === message.id && quote.text === text)) return;
      if (quotes.length >= MAX_REPLY_QUOTES) {
        setSendError(t`A reply can quote up to ${MAX_REPLY_QUOTES} passages.`);
        return;
      }
      armQuotes([...quotes, { message, text }]);
    },
    [armQuotes, setSendError, t],
  );
  const removeQuote = useCallback(
    (index: number) => armQuotes(armedReply.current.quotes.filter((_, place) => place !== index)),
    [armQuotes],
  );
  const setQuoteComment = useCallback(
    (index: number, comment: string) =>
      armQuotes(
        armedReply.current.quotes.map((quote, place) =>
          place === index
            ? { message: quote.message, text: quote.text, comment: comment || undefined }
            : quote,
        ),
      ),
    [armQuotes],
  );
  /** Clears the reply a send carried; quotes picked or edited while it was in flight stay armed. */
  const clearSentReply = useCallback(
    (sent: ThreadMessage | null, sentQuotes: readonly ArmedQuote[]) => {
      const armed = armedReply.current;
      if (!sentQuotes.length) {
        if (armed.target === sent && !armed.quotes.length) clearReply();
        return;
      }
      const kept = armed.quotes.filter((quote) => !sentQuotes.includes(quote));
      if (kept.length !== armed.quotes.length) armQuotes(kept);
    },
    [armQuotes, clearReply],
  );
  const runError = threadRunError(activeSnapshot, dismissedRunErrorIds);
  const displayedRunError = !sendError ? runError : null;
  const displayedRunErrorId = displayedRunError ? (activeSnapshot?.run?.id ?? null) : null;
  const runRetryable =
    Boolean(displayedRunErrorId) && canRetryRun(activeSnapshot?.run, bootstrapMe?.userId);
  const displayedRunErrorIdRef = useRef(displayedRunErrorId);
  displayedRunErrorIdRef.current = displayedRunErrorId;
  const isActiveTarget = (target: RetryTarget) =>
    target.groupId !== undefined
      ? activeGroupId.current === target.groupId
      : activeBotId.current === target.botId;
  const retrySave = useSave({
    save: (target: RetryTarget) => rpc.threads.retry({ ...target, sideThreadId }),
    stale: (target) => [
      queries.threads.get.queryKey({
        input: target.groupId !== undefined ? { groupId: target.groupId } : { botId: target.botId },
      }),
    ],
    onSaved: (_, target) => {
      // Hide the old failure while the live retry signal refreshes the thread.
      setDismissedRunErrorIds((current) => new Set(current).add(target.runId));
    },
    onFailed: (error, target) => {
      if (isActiveTarget(target) && displayedRunErrorIdRef.current === target.runId) {
        setSendError(errorText(error, t`Could not try again`));
      }
    },
  });
  const handleRunErrorPresented = useCallback((runId: string) => {
    rememberSeenRunErrorId(runId);
  }, []);

  function cancelFocusPrompt() {
    focusPromptAbortRef.current?.abort();
    focusPromptAbortRef.current = null;
    focusPromptBotIdRef.current = null;
  }

  /** Starts a new bot's onboarding, then offers its focus card unless the user engages first. */
  async function startFocusPrompt(botId: string) {
    // Register cancellation before awaiting start so leaving the bot during
    // startup cannot miss the abort and still schedule a late focus card.
    cancelFocusPrompt();
    const controller = new AbortController();
    focusPromptAbortRef.current = controller;
    focusPromptBotIdRef.current = botId;
    const started = await bestEffort("start bot onboarding", rpc.onboarding.start({ botId }));
    if (!started || controller.signal.aborted || focusPromptBotIdRef.current !== botId) {
      if (focusPromptAbortRef.current === controller) {
        focusPromptAbortRef.current = null;
        focusPromptBotIdRef.current = null;
      }
      return;
    }
    void scheduleFocusPrompt({
      immediate: started.firstBot,
      signal: controller.signal,
      shouldSkip: () =>
        sendingThreadsRef.current.has(botId) || stoppingThreadsRef.current.has(botId),
      prompt: async () => {
        if (focusPromptBotIdRef.current !== botId || activeBotId.current !== botId) return;
        await rpc.onboarding.promptFocus({ botId }).catch(() => undefined);
      },
    }).finally(() => {
      if (focusPromptAbortRef.current === controller) {
        focusPromptAbortRef.current = null;
        focusPromptBotIdRef.current = null;
      }
    });
  }

  useEffect(() => {
    if (focusPromptBotIdRef.current && focusPromptBotIdRef.current !== activeId) {
      cancelFocusPrompt();
    }
  }, [activeId]);

  useEffect(() => {
    if (activeId && takeFocusPrompt(activeId)) void startFocusPrompt(activeId);
  }, [activeId]);

  useEffect(() => () => cancelFocusPrompt(), []);

  const inChain = Boolean(chainReplyId);
  // Switching chats keeps other chats' pending attachments with their previews;
  // only the open chat's files are shown and sent (activePendingAttachments). A bot moving
  // this person between its shared and private chats switches chats too.
  useEffect(() => {
    clearReply();
    setAttachmentNotice(null);
    setSendError(null);
  }, [activeId, attachmentKey, clearReply, groupId, inChain, inGroup]);

  const answerMessage = useCallback(
    async (
      message: ThreadMessage,
      text: CardAnswer["answer"],
      fields?: LoginFieldInput[],
      dismiss?: boolean,
      remember?: false,
    ) => {
      const botId = activeBotId.current;
      const groupId = activeGroupId.current;
      if (!botId && !groupId) return;
      clearReadBoundary();
      await rpc.threads.answer({
        sideThreadId,
        ...(groupId ? { groupId } : { botId: botId! }),
        runId: message.runId ?? "",
        messageId: message.id,
        answer: text,
        ...(fields ? { fields } : {}),
        ...(remember === false ? { remember } : {}),
        ...(dismiss ? { dismiss: true as const } : {}),
      });
      // The answer is saved; live events can reconcile a failed refresh.
      try {
        if (groupId && activeGroupId.current === groupId) {
          await refreshGroupThreadRef.current(groupId);
        } else if (botId && activeBotId.current === botId) {
          await refreshThreadRef.current(botId);
        }
      } catch {}
    },
    [],
  );
  const reactToMessage = useCallback(
    async (message: ThreadMessage, reaction: MessageReaction) => {
      const botId = activeBotId.current;
      const groupId = activeGroupId.current;
      if (!botId && !groupId) return;
      try {
        const result = await rpc.threads.react({
          sideThreadId,
          ...(groupId ? { groupId } : { botId: botId! }),
          messageId: message.id,
          reaction,
          clientNonce: newClientId(),
        });
        if (result.runIds?.length) {
          // The reaction is saved; a failed refresh is caught up by live events.
          try {
            if (groupId && activeGroupId.current === groupId) {
              await refreshGroupThreadRef.current(groupId);
            } else if (botId && activeBotId.current === botId) {
              await refreshThreadRef.current(botId);
            }
          } catch {}
        }
      } catch (error) {
        const stillHere = groupId
          ? activeGroupId.current === groupId
          : activeBotId.current === botId;
        if (!stillHere) return;
        setSendError(errorText(error, t`Could not update reaction`));
      }
    },
    [t],
  );
  const onAttachmentPick = useCallback(
    (files: FileList | readonly File[] | null) => {
      const threadKey = activeGroupId.current ?? botAttachmentKey(activeBotId.current);
      if (!threadKey || !files?.length) return false;
      if (chatWasDeleted(activeGroupId.current ? `group:${threadKey}` : `bot:${threadKey}`))
        return false;
      const ATTACHMENT_MAX_COUNT = attachmentMaxCount(bootstrapMe);
      const existing = attachmentsForThread(pendingAttachments, threadKey);
      const next: PendingAttachment[] = [];
      const skipped: string[] = [];
      for (const file of Array.from(files)) {
        if (existing.length + next.length >= ATTACHMENT_MAX_COUNT) {
          skipped.push(t`${file.name} (max ${ATTACHMENT_MAX_COUNT} attachments)`);
          continue;
        }
        // Raster photos get a chance to shrink before server-side size validation.
        if (file.size > attachmentMaxBytes(bootstrapMe) && !canPrepareImage(file)) {
          skipped.push(
            t`${file.name} (over ${attachmentSizeLabel(attachmentMaxBytes(bootstrapMe))})`,
          );
          continue;
        }
        const mimeType = inferAttachmentMimeType(file.name, file.type);
        if (!mimeType) {
          skipped.push(file.name);
          continue;
        }
        next.push({
          // A client id, not file metadata: two picks of equal metadata are separate attachments.
          id: newClientId(),
          threadKey,
          file,
          // Only types a browser shows inline get a preview; a HEIC photo would be a broken image.
          previewUrl: isAttachmentImageMimeType(mimeType) ? URL.createObjectURL(file) : undefined,
        });
      }
      if (next.length) setPendingAttachments((current) => [...current, ...next]);
      setAttachmentNotice(skipped.length ? t`Skipped ${skipped.join(", ")}` : null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return next.length > 0;
    },
    [pendingAttachments, bootstrapMe, t],
  );
  useEffect(() => {
    if (!pendingAttachments.length) uploadedSendArtifacts.current.clear();
  }, [pendingAttachments]);
  const removeAttachment = useCallback((attachment: PendingAttachment) => {
    revokePendingAttachmentPreviews([attachment]);
    setPendingAttachments((current) => current.filter((item) => item.id !== attachment.id));
  }, []);
  /** A deleted chat's files can never be sent: drop them and release their previews. */
  const discardThreadAttachments = useCallback((threadKey: string) => {
    setPendingAttachments((current) => {
      const discarded = current.filter(
        (attachment) =>
          attachment.threadKey === threadKey || attachment.threadKey.startsWith(`${threadKey}:`),
      );
      if (!discarded.length) return current;
      revokePendingAttachmentPreviews(discarded);
      return current.filter((attachment) => !discarded.includes(attachment));
    });
  }, []);
  useEffect(() => syncDraftDeletions(discardThreadAttachments), [discardThreadAttachments]);
  const sendMessage = useCallback(
    async (
      draft: string,
      mentions: ComposerMention[],
      clientNonce: string,
      imageHandling?: "file",
    ) => {
      const initialBotTarget = activeBotId.current;
      const initialGroupTarget = activeGroupId.current;
      const sendStarted = performance.now();
      const originThreadKey = initialGroupTarget ?? initialBotTarget;
      const busy = (key: string) =>
        sendingThreadsRef.current.has(key) || stoppingThreadsRef.current.has(key);
      if (!originThreadKey || busy(originThreadKey)) return false;
      const selectionAtSend = chatSelection.current;
      const originStillOpen = () => chatSelection.current === selectionAtSend;
      const editsAtSend = draftEdits.current;
      // The reply this send carries, read from the ref so a callback that outlived
      // a re-pick of the same message still carries the armed one; a reply picked
      // after this point is for the next message.
      const { target: replyAtSend, quotes: quotesAtSend } = armedReply.current;
      const pointSend = pointAsk ? pointAsk.send() : null;
      if (pointSend === false) return false;
      const pointPicks = pointSend?.picks ? pointSend : null;
      const attachments = attachmentsForThread(
        pendingAttachments,
        initialGroupTarget ?? botAttachmentKey(initialBotTarget),
      );
      const plan = resolveComposerSendPlan({
        text: draft,
        mentions,
        // Quotes are a message of their own.
        hasAttachments: attachments.length > 0 || quotesAtSend.length > 0 || Boolean(pointPicks),
      });
      if (plan.isNoOp) return false;
      const { reroutedToGroup, groupTarget, botTarget } = sendDestination(
        initialBotTarget,
        initialGroupTarget,
        plan.rerouteGroupId,
      );
      if (sideThreadId && (reroutedToGroup || plan.shouldRunRoutines)) {
        setSendError(t`Open the main chat to send to a group or run a routine.`);
        return false;
      }
      // A send rerouted to a group holds that group too, so a send there cannot overtake it;
      // a bare mention only opens the group.
      const destination =
        reroutedToGroup && (plan.shouldSend || plan.shouldRunRoutines) ? groupTarget : undefined;
      if (destination && busy(destination)) {
        setSendError(t`That group is busy. Try again in a moment.`);
        return false;
      }
      // The chat on screen: a bot that has since switched between shared and private chats refuses it.
      const expectedThreadId = shownBotThreadId(
        botTarget,
        activeSnapshot,
        botsRef.current.find((bot) => bot.id === botTarget)?.threadId,
      );
      const stillCurrent = () =>
        !pointSend ||
        (originStillOpen() &&
          pointSend.current(
            groupTarget ? undefined : botTarget,
            expectedThreadId,
            botsRef.current,
          ));
      const refusal = pointSend?.refusal(
        stillCurrent(),
        attachmentMaxCount(bootstrapMe) - attachments.length,
      );
      if (refusal) {
        setSendError(refusal);
        return false;
      }
      if (
        plan.shouldSend &&
        (groupTarget || botsRef.current.find((bot) => bot.id === botTarget)?.notifyOnFinish)
      ) {
        const permissionRequest = requestBrowserNotificationPermission();
        if (permissionRequest) void permissionRequest.then(flushPendingBrowserNotifications);
      }
      // The open page rides only on text this chat sends, never on a group or routine-only send.
      const fromPage =
        plan.shouldSend && !reroutedToGroup && !sideThreadId
          ? pageSession.send(plan.trimmed, viewMessages ?? [], replyAtSend?.id)
          : { text: plan.trimmed, replyToMessageId: undefined };
      const trimmed = fromPage.text.trim();
      const replyToMessageId = fromPage.replyToMessageId;
      const { sentQuotes, pendingText, fits, reply } = prepareSendReply({
        text: trimmed,
        reroutedToGroup,
        pageCardId: replyToMessageId,
        chainReplyId,
        target: replyAtSend,
        quotes: quotesAtSend,
      });
      // Its files stay on screen until it settles, so their chips cannot be removed meanwhile.
      const reserved = new Map(sendingThreadsRef.current);
      if (destination) reserved.set(destination, []);
      sendingThreadsRef.current = reserved.set(
        originThreadKey,
        attachments.map((attachment) => attachment.id),
      );
      setSendingThreads(reserved);
      setSendError(null);
      clearReadBoundary();
      setSentCount((count) => count + 1);
      // Plain text shows in the chat at once; the stored message replaces it when it arrives.
      if (
        plan.shouldSend &&
        !reroutedToGroup &&
        attachments.length === 0 &&
        !pointPicks &&
        (pendingText || sentQuotes.length) &&
        fits
      ) {
        const baseline = sendBaseline(activeSnapshot?.messages ?? []);
        setPendingSends((current) => {
          const send: PendingSend = {
            ...transitionSend({ state: "queued" }, { type: "dispatch" }),
            threadKey: originThreadKey,
            ...(groupTarget ? {} : { threadId: expectedThreadId }),
            clientNonce,
            text: pendingText,
            afterSeq: sendAfterSeq(
              [baseline],
              current.filter(
                (other) =>
                  other.threadKey === originThreadKey &&
                  other.threadId === (groupTarget ? undefined : expectedThreadId),
              ),
            ),
            replyToMessageId: reply.replyToMessageId,
            replyQuote: sentQuotes[0]?.text,
            ...(sentQuotes.length
              ? { replyQuotes: sentQuotes.map(({ text, ...quote }) => ({ ...quote, quote: text })) }
              : {}),
          };
          return [...current.filter((pending) => pending.clientNonce !== clientNonce), send];
        });
      }
      // Without a seq the stored message cannot be told apart, so the refresh shows it instead.
      const settlePendingSend = (acceptedSeq?: number) =>
        setPendingSends((current) =>
          current.flatMap((pending) => {
            if (pending.clientNonce !== clientNonce) return [pending];
            const next = transitionSend(
              pending,
              acceptedSeq === undefined ? { type: "fail" } : { type: "accept", seq: acceptedSeq },
            );
            return next.state === "accepted" ? [{ ...pending, ...next }] : [];
          }),
        );
      const dropDelayedSetup = () => {
        // Only after successful engagement so a failed upload/send keeps the setup card.
        if (initialBotTarget && focusPromptBotIdRef.current === initialBotTarget) {
          cancelFocusPrompt();
        }
      };
      // Keep the draft cleared once the submission is confirmed accepted.
      let accepted = false;
      try {
        if (!plan.shouldSend) {
          if (plan.shouldRunRoutines) {
            await rpc.threads.sendWithRoutines({
              ...(groupTarget ? { groupId: groupTarget } : { botId: botTarget! }),
              clientNonce,
              routineIds: plan.routineIds,
            });
            accepted = true;
          }
          dropDelayedSetup();
          clearSentReply(replyAtSend, quotesAtSend);
          revokePendingAttachmentPreviews(attachments);
          setPendingAttachments((current) =>
            current.filter((attachment) => !attachments.includes(attachment)),
          );
          setAttachmentNotice(null);
          if (reroutedToGroup && groupTarget) {
            if (originStillOpen()) navigate(`/app/g/${groupTarget}`);
            return true;
          }
          // The routine is saved; live events reconcile a failed refresh.
          if (groupTarget && activeGroupId.current === groupTarget) {
            void refreshGroupThreadRef.current(groupTarget).catch(() => undefined);
          } else if (botTarget && activeBotId.current === botTarget) {
            void refreshThreadRef.current(botTarget).catch(() => undefined);
          }
          return true;
        }
        if (!fits) {
          const limit = new Intl.NumberFormat(i18n.locale).format(THREAD_MESSAGE_TEXT_MAX_LENGTH);
          throw new Error(t`Messages can be up to ${limit} characters.`);
        }
        const uploaded =
          uploadedSendArtifacts.current.get(clientNonce) ?? new WeakMap<File, string>();
        uploadedSendArtifacts.current.set(clientNonce, uploaded);
        const mimeTypes = attachments.map((pending) => {
          if (uploaded.has(pending.file)) return null;
          const mimeType = inferAttachmentMimeType(pending.file.name, pending.file.type);
          if (!mimeType) throw new Error(t`Unsupported file type: ${pending.file.name}`);
          return mimeType;
        });
        const artifactIds = attachments.length
          ? await Promise.all(
              attachments.map(async (pending, index) => {
                const existing = uploaded.get(pending.file);
                if (existing) return existing;
                const file = await prepareImage(pending.file);
                // Stable per pending attachment, so a retry under a new send nonce
                // (an edited draft) gets back the artifact this upload already made.
                // Scoped to the target: a retry rerouted to a group uploads afresh
                // rather than replaying another chat's artifact.
                const artifact = await uploadArtifactFile(
                  groupTarget ? { groupId: groupTarget } : { botId: botTarget! },
                  file,
                  {
                    name: pending.file.name,
                    mimeType: mimeTypes[index]!,
                    clientNonce: `attachment:${groupTarget ?? botTarget}:${pending.id}`,
                    ...(groupTarget || !expectedThreadId ? {} : { expectedThreadId }),
                  },
                  spaceId,
                );
                uploaded.set(pending.file, artifact.id);
                return artifact.id;
              }),
            )
          : [];
        const pointSources =
          pointPicks && botTarget && expectedThreadId
            ? await pointPicks.input(botTarget, expectedThreadId, spaceId, stillCurrent, {
                upload: uploadArtifactFile,
                remove: (input) => rpc.artifacts.remove(input),
              })
            : undefined;
        if (!stillCurrent() || (pointPicks && !pointSources)) return false;
        for (const source of pointSources ?? [])
          if (source.imageArtifactId) artifactIds.push(source.imageArtifactId);
        const payload = {
          sideThreadId,
          ...(groupTarget ? { groupId: groupTarget } : { botId: botTarget! }),
          clientNonce,
          imageHandling: imageHandling ?? "confirm",
          text: trimmed || undefined,
          mentions: plan.mentionPayload.length ? plan.mentionPayload : undefined,
          artifactIds: artifactIds.length ? artifactIds : undefined,
          pointSources,
          ...reply,
          replyQuotes: sentQuotes.length ? sentQuotes : undefined,
          expectedThreadId,
          nativeCalendarDeviceKey: groupTarget ? undefined : foregroundMacAppsDeviceKey(),
        } as const;
        // The routines run in the same server operation as the message: both or neither.
        if (botTarget) setPendingSendBots((current) => new Set(current).add(botTarget));
        const sent = plan.shouldRunRoutines
          ? (await rpc.threads.sendWithRoutines({ ...payload, routineIds: plan.routineIds })).send
          : await rpc.threads.send(payload);
        if (sent?.runId && botTarget) {
          trackSend(sent.runId, sendStarted);
          const ids = sentRunIds.current;
          ids.add(sent.runId);
          if (ids.size > 100) {
            const oldest = ids.values().next().value;
            if (oldest !== undefined) ids.delete(oldest);
          }
        }
        accepted = true;
        if (pointSend && sent) pointSend.sent(sent.seq);
        settlePendingSend(sent?.seq);
        if (sent?.runId && sent.taskId && botTarget && activeBotId.current === botTarget) {
          const receipt = { botId: botTarget, runId: sent.runId, taskId: sent.taskId };
          updateSnapshot((current) =>
            applyThreadSendReceipt(current, receipt, terminalRunReceipts.current),
          );
        }
        uploadedSendArtifacts.current.delete(clientNonce);
        dropDelayedSetup();
        clearSentReply(replyAtSend, quotesAtSend);
        revokePendingAttachmentPreviews(attachments);
        // Keep files picked while this send was in flight.
        setPendingAttachments((current) =>
          current.filter((attachment) => !attachments.includes(attachment)),
        );
        // Refresh sidebar status even when a bot→group reroute navigates away below.
        void refreshBots().catch(() => undefined);
        if (reroutedToGroup && groupTarget) {
          if (originStillOpen()) navigate(`/app/g/${groupTarget}`);
          return true;
        }
        if (groupTarget && activeGroupId.current === groupTarget) setAttachmentNotice(null);
        if (botTarget && activeBotId.current === botTarget) setAttachmentNotice(null);
        if (groupTarget) void refreshGroupThreadRef.current(groupTarget).catch(() => undefined);
        else if (botTarget) void refreshThreadRef.current(botTarget).catch(() => undefined);
        return true;
      } catch (error) {
        settlePendingSend();
        const isConfirmation = isImageInputConfirmation(error);
        // Offer the file resend only for the unchanged draft this send carried.
        const confirmation = isConfirmation && draftEdits.current === editsAtSend;
        const failure = {
          message: isTimeoutError(error)
            ? t`Sending timed out. Check your connection and try again.`
            : errorText(error, t`Failed to send message`),
          imageConfirmation: confirmation,
        };
        if (reroutedToGroup && originStillOpen()) {
          setSendFailure(failure);
        } else if (groupTarget && activeGroupId.current === groupTarget) {
          setSendFailure(failure);
        } else if (botTarget && activeBotId.current === botTarget) {
          setSendFailure(failure);
        }
        return isConfirmation ? false : accepted;
      } finally {
        if (botTarget)
          setPendingSendBots((current) => {
            const next = new Set(current);
            next.delete(botTarget);
            return next;
          });
        const next = new Map(sendingThreadsRef.current);
        next.delete(originThreadKey);
        if (destination) next.delete(destination);
        sendingThreadsRef.current = next;
        setSendingThreads(next);
      }
    },
    [
      chainReplyId,
      viewMessages,
      activeSnapshot?.messages,
      activeSnapshot?.botId,
      activeSnapshot?.threadId,
      pageSession,
      clearSentReply,
      flushPendingBrowserNotifications,
      navigate,
      pendingAttachments,
      pointAsk,
      bootstrapMe,
      setSendError,
      t,
      i18n.locale,
    ],
  );
  const stopRun = useCallback(async () => {
    const botTarget = activeBotId.current;
    const groupTarget = activeGroupId.current;
    const threadKey = groupTarget ?? botTarget;
    if (!threadKey || stoppingThreadsRef.current.has(threadKey)) return;
    stoppingThreadsRef.current = new Set(stoppingThreadsRef.current).add(threadKey);
    setStoppingThreads(stoppingThreadsRef.current);
    try {
      if (groupTarget) {
        setSendError(null);
        try {
          await rpc.threads.stop({ groupId: groupTarget });
        } catch (error) {
          if (activeGroupId.current === groupTarget) {
            setSendError(errorText(error, t`Failed to stop`));
          }
          return;
        }
        // Clear run UI ahead of the run.cancelled event so refresh races with in-flight gets.
        if (activeGroupId.current === groupTarget) {
          updateSnapshot((prev) =>
            prev && prev.groupId === groupTarget ? clearActiveThreadRuns(prev) : prev,
          );
        }
        await refreshGroupThreadRef.current(groupTarget).catch(() => undefined);
        return;
      }
      if (!botTarget) return;
      setSendError(null);
      try {
        await rpc.threads.stop({ botId: botTarget, sideThreadId });
      } catch (error) {
        if (activeBotId.current === botTarget) {
          setSendError(errorText(error, t`Failed to stop`));
        }
        return;
      }
      // Clear local run/busy immediately rather than waiting for run.cancelled so a
      // superseded in-flight refresh (older cursor) cannot leave Stop enabled / Take control
      // blocked while the API is already idle.
      if (activeBotId.current === botTarget) {
        updateSnapshot((prev) =>
          !prev || (prev.botId !== botTarget && prev.botId) ? prev : clearActiveThreadRuns(prev),
        );
        const currentComputer = computerRef.current;
        if (currentComputer?.busyBotName) {
          commitComputer({ ...currentComputer, busyBotName: null });
        }
      }
      await refreshThreadRef.current(botTarget).catch(() => undefined);
    } finally {
      const next = new Set(stoppingThreadsRef.current);
      next.delete(threadKey);
      stoppingThreadsRef.current = next;
      setStoppingThreads(next);
    }
  }, [t]);

  function dismissComposerError() {
    // The strip shows one message at a time, so only dismiss the run failure when it is the
    // one on screen; otherwise a live run would be silenced before it has even failed.
    const failedRunId = displayedRunErrorId;
    setSendError(null);
    if (failedRunId) {
      rememberSeenRunErrorId(failedRunId);
      setDismissedRunErrorIds((current) => new Set(current).add(failedRunId));
    }
  }

  function retryRun() {
    const runId = displayedRunErrorId;
    const botId = activeBotId.current;
    const groupId = activeGroupId.current;
    if (!runId || sending || stopping) return;
    if (groupId) retrySave.run({ groupId, runId });
    else if (botId) retrySave.run({ botId, runId });
  }

  return {
    pointAsk: pointAsk && { ...pointAsk, sending },
    activePendingAttachments,
    attachmentNotice,
    fileInputRef,
    onAttachmentPick,
    removeAttachment,
    discardThreadAttachments,
    replyTarget: activeReplyTarget,
    replyQuotes: activeReplyQuotes,
    replyToMessage,
    addQuote,
    removeQuote,
    setQuoteComment,
    clearReply,
    sending,
    stopping,
    sentRunIds,
    pendingSendBotId,
    pendingSends,
    sentCount,
    /** Laid over the transcript's own props: scroll on send, and the sends not stored yet. */
    sideThreadId,
    transcriptProps: {
      onAnswer: answerMessage,
      onReact: reactToMessage,
      meId,
      rpc,
      followRequest: sentCount,
      ...(pendingTranscript ? { transcript: pendingTranscript } : {}),
    } as ComposerTranscriptProps,
    sendMessage,
    stopRun,
    answerMessage,
    reactToMessage,
    sendError,
    setSendError,
    imageConfirmation,
    clearImageConfirmation,
    dismissedRunErrorIds,
    displayedRunError,
    displayedRunErrorId,
    handleRunErrorPresented,
    dismissComposerError,
    retryRun: runRetryable && !retrySave.pending && !sending && !stopping ? retryRun : undefined,
    startFocusPrompt,
  };
}
