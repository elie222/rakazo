import { useLingui } from "@lingui/react/macro";
import type { LoginFieldInput, MessageReaction } from "@rakazo/contracts";
import {
  FEEDBACK_ISSUE_URL,
  MAX_REPLY_QUOTES,
  messageTextFits,
  THREAD_MESSAGE_TEXT_MAX_LENGTH,
} from "@rakazo/contracts";
import type { SlashActionId } from "@rakazo/core";
import {
  applyThreadSendReceipt,
  attachmentsForThread,
  isDiagnoseCommand,
  isRunningHelperCard,
  newClientId,
  pageReply,
  replyTextWithComments,
  resolveComposerSendPlan,
  sideChatQuestion,
} from "@rakazo/core";
import { useNavigation, useRouter } from "expo-router";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import type { ThreadComposerHandle } from "../../../components/composer/thread-composer";
import { currentApiBase, rpc, selectedSpaceId } from "../../api/api";
import type { MobileBot, MobileMessage, MobileSnapshot } from "../../api/mobile-types";
import { currentSessionGeneration, loadSessionToken } from "../../api/session";
import { errorText } from "../../api/user-error";
import { findSwitchTarget } from "../../calls/bot-switch";
import { cartComposer } from "../../composer/cart-composer";
import { subscribeComposerOffer } from "../../composer/composer-offer";
import { dateLocaleForUi } from "../../i18n/i18n";
import { hapticImpact, hapticSuccess } from "../../native/haptics";
import { chatSettingsRoute } from "../../navigation/chat-settings-route";
import { cancelFocusPrompt } from "../../notifications/focus-prompt";
import { resumeLiveNotifications } from "../../notifications/live-notifications";
import { startWorkActivity } from "../../notifications/work-activity";
import { takePageReply } from "../../pages/pages";
import { openExternalUrl } from "../../platform/open-url";
import type { ThreadListScroll } from "../scroll/thread-list-scroll";
import { answerThreadMessage } from "../thread-answer";
import type { ThreadHistory } from "../thread-history";
import { previewMessageText } from "../thread-message-text";
import type { useThreadAttachments } from "./thread-attachments";
import type { SendAttempt, useThreadFeedback } from "./thread-feedback";
import { subscribeDelivered } from "./thread-feedback";
import { prepareUnsentSends } from "./unsent-sends";

/** A passage picked to quote in the next reply, with the comment written on it. */
export type ArmedQuote = { message: MobileMessage; text: string; comment?: string };
const NO_QUOTES: readonly ArmedQuote[] = [];

/**
 * What the chat sends: composer messages with their reply and attachments, retries, ask
 * answers and reactions, and slash actions.
 */
export function useThreadSend({
  botId,
  sideThreadId,
  startSideChat,
  groupId,
  readOnly,
  threadKey,
  history,
  scroll,
  feedback,
  attachments,
  mentionBotsRef,
  activeBotId,
  activeGroupId,
  isCurrentTarget,
  refresh,
  showLatest,
  markCaughtUp,
  openBotChat,
  shownThreadIdRef,
}: {
  botId?: string;
  sideThreadId?: string;
  startSideChat?: (question: string, onSent?: () => void) => void;
  groupId?: string;
  readOnly: boolean;
  threadKey: string | undefined;
  history: ThreadHistory;
  scroll: ThreadListScroll;
  feedback: ReturnType<typeof useThreadFeedback>;
  attachments: ReturnType<typeof useThreadAttachments>;
  mentionBotsRef: RefObject<MobileBot[]>;
  activeBotId: RefObject<string | undefined>;
  activeGroupId: RefObject<string | undefined>;
  isCurrentTarget: (botId: string | undefined, groupId: string | undefined) => boolean;
  refresh: () => Promise<MobileSnapshot | undefined>;
  showLatest: () => void;
  /** Clears the "New" divider: the user has caught up. */
  markCaughtUp: () => void;
  openBotChat: (target: MobileBot, ring: boolean) => void;
  /** The bot's chat on screen before its snapshot loads. */
  shownThreadIdRef: RefObject<string | undefined>;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const navigation = useNavigation();
  const {
    attachmentKey,
    pendingAttachments,
    setPendingAttachments,
    setAttachmentNotice,
    importingShare,
  } = attachments;
  const { setError } = feedback;
  const composerRef = useRef<ThreadComposerHandle>(null);
  const [replyTarget, setReplyTarget] = useState<MobileMessage | null>(null);
  const [replyQuotes, setReplyQuotes] = useState<readonly ArmedQuote[]>(NO_QUOTES);
  const [quoteTarget, setQuoteTarget] = useState<MobileMessage | null>(null);
  const replyPage = useRef<{ id: string; title: string } | null>(null);
  const preparingSend = useRef(false);

  // attachmentKey tells a bot's shared and private chats apart, so a quote never crosses them.
  useEffect(() => {
    setPendingAttachments((current) => attachmentsForThread(current, attachmentKey));
    setReplyTarget(null);
    setReplyQuotes(NO_QUOTES);
    setQuoteTarget(null);
    replyPage.current = null;
    setAttachmentNotice(null);
    setError(null);
  }, [threadKey, attachmentKey]);

  /** A reply tapped on one of this chat's pages lands in the composer unsent, about that page. */
  const receivePageReply = useCallback(() => {
    const handle = composerRef.current;
    const reply = handle ? takePageReply(threadKey) : null;
    if (!handle || !reply) return;
    handle.addReply(reply.text);
    // The page is what it answers now, not a message picked before the page opened.
    setReplyTarget(null);
    setReplyQuotes(NO_QUOTES);
    replyPage.current = reply.page;
  }, [threadKey]);

  /** Arms these quotes; the first one's message is the reply target. */
  function armQuotes(quotes: readonly ArmedQuote[]) {
    setReplyTarget(quotes[0]?.message ?? null);
    setReplyQuotes(quotes.length ? quotes : NO_QUOTES);
  }
  /** A reply to a whole message quotes nothing, so it takes the place of any quotes. */
  function replyToMessage(message: MobileMessage | null) {
    setReplyTarget(message);
    setReplyQuotes(NO_QUOTES);
    if (message) composerRef.current?.focus();
  }
  function addQuote(message: MobileMessage, text: string, comment = "") {
    const quotes = replyTarget ? replyQuotes : NO_QUOTES;
    const existing = quotes.findIndex(
      (quote) => quote.message.id === message.id && quote.text === text,
    );
    if (existing !== -1) {
      setQuoteComment(existing, comment);
      return;
    }
    if (quotes.length >= MAX_REPLY_QUOTES) {
      setError(t`A reply can quote up to ${MAX_REPLY_QUOTES} passages.`);
      return;
    }
    armQuotes([...quotes, { message, text, comment: comment || undefined }]);
  }
  function removeQuote(index: number) {
    armQuotes(replyQuotes.filter((_, place) => place !== index));
  }
  function setQuoteComment(index: number, comment: string) {
    armQuotes(
      replyQuotes.map((quote, place) =>
        place === index
          ? { message: quote.message, text: quote.text, comment: comment || undefined }
          : quote,
      ),
    );
  }
  // An app card in this chat offers its text straight into the open composer.
  useEffect(() => {
    if (!threadKey) return;
    return subscribeComposerOffer(threadKey, (text) => {
      const handle = composerRef.current;
      if (handle?.dictationPending) {
        Alert.alert(t`Finish dictation before adding to the draft.`);
        return;
      }
      handle?.addReply(text);
    });
  }, [threadKey, t]);
  const composerEmptied = useCallback(() => {
    replyPage.current = null;
  }, []);

  async function diagnose() {
    const origin = currentSessionGeneration();
    const space = selectedSpaceId();
    const stillInChat = () =>
      origin === currentSessionGeneration() &&
      space === selectedSpaceId() &&
      isCurrentTarget(botId, groupId);
    try {
      const report = await rpc("threads/diagnose", {
        ...(groupId ? { groupId } : { botId, sideThreadId }),
        expectedThreadId: sideThreadId ?? history.snapRef.current?.threadId,
        messageId: replyTarget?.id,
      });
      if (!stillInChat()) return;
      if (!report) {
        Alert.alert(t`No reply to diagnose`);
        return;
      }
      Alert.alert(t`Reply diagnostics`, report, [
        { text: t`Close`, style: "cancel" },
        {
          text: t`Copy report`,
          onPress: async () => {
            try {
              const clipboard = await import("expo-clipboard");
              if (await clipboard.setStringAsync(report)) {
                Alert.alert(t`Copied`, undefined, [
                  { text: t`Close`, style: "cancel" },
                  {
                    text: t`Open a GitHub issue`,
                    onPress: () => void openExternalUrl(FEEDBACK_ISSUE_URL),
                  },
                ]);
                return;
              }
            } catch {
              // The OS may refuse clipboard access.
            }
            Alert.alert(t`Copy failed`);
          },
        },
      ]);
    } catch (error) {
      if (stillInChat()) Alert.alert(errorText(error, t`Could not load diagnostics`));
    }
  }

  function runSlashAction(action: SlashActionId) {
    if (action === "diagnose") {
      void diagnose();
      return;
    }
    if (action === "side-chat") {
      void startSideChat?.("");
      return;
    }
    if (action === "chat-settings") {
      const settings = chatSettingsRoute({ groupId, botId });
      if (settings) router.push(settings);
      return;
    }
    router.push({
      pathname: "/account",
      params: action === "settings-usage" ? { focus: "usage" } : undefined,
    });
  }

  function followOwnSend() {
    // Writing in the chat means the user has caught up, so the "New" divider goes.
    markCaughtUp();
    if (history.pinnedAroundRef.current || history.jumpScrollTarget.current) showLatest();
    scroll.follow(scroll.behavior.current.onOwnSend());
  }

  async function send() {
    if (readOnly || importingShare.current) return;
    const initialBotTarget = botId;
    const initialGroupTarget = groupId;
    if ((!initialBotTarget && !initialGroupTarget) || preparingSend.current) return;
    const originThreadKey = sideThreadId ?? initialGroupTarget ?? initialBotTarget;
    const submitted = composerRef.current?.snapshot();
    if (!submitted) return;
    // The chat on screen when the person pressed send; a switch between shared and private
    // chats while the send is prepared stops it rather than sending into the other chat.
    const shownThreadId = () =>
      initialBotTarget && history.snapRef.current?.botId === initialBotTarget
        ? history.snapRef.current.threadId
        : initialBotTarget
          ? shownThreadIdRef.current
          : undefined;
    const initialThreadId = shownThreadId();
    // The chat the attachments were picked for, never another chat of the same bot.
    const attachments = attachmentsForThread(pendingAttachments, attachmentKey);
    if (isDiagnoseCommand(submitted.promptText) && !attachments.length) {
      composerRef.current?.reset();
      void diagnose();
      return;
    }
    const question =
      initialBotTarget && !sideThreadId ? sideChatQuestion(submitted.promptText) : null;
    if (question !== null) {
      if (!startSideChat) {
        setError(t`Send a message before starting a side chat.`);
        return;
      }
      if (attachments.length || replyTarget || replyQuotes.length) {
        setError(t`Open Side chat first to attach files or reply.`);
        return;
      }
      startSideChat(question, () => {
        if (JSON.stringify(submitted) === JSON.stringify(composerRef.current?.snapshot()))
          composerRef.current?.reset();
      });
      return;
    }
    const plan = resolveComposerSendPlan({
      text: submitted.promptText,
      mentions: submitted.mentions,
      // Quotes are a message of their own.
      hasAttachments: attachments.length > 0 || replyQuotes.length > 0,
    });
    if (plan.isNoOp) return;
    if (sideThreadId && (plan.rerouteGroupId || plan.shouldRunRoutines)) {
      setError(t`Open the main chat to send to a group or run a routine.`);
      return;
    }
    const typedSwitch =
      initialBotTarget && attachments.length === 0 && replyQuotes.length === 0
        ? findSwitchTarget(plan.trimmed, mentionBotsRef.current)
        : undefined;
    if (typedSwitch && typedSwitch.id !== initialBotTarget) {
      openBotChat(typedSwitch, false);
      return;
    }
    preparingSend.current = true;
    hapticImpact();
    try {
      await prepareUnsentSends();
    } catch (error) {
      Alert.alert(t`Failed to send message`, errorText(error));
      return;
    } finally {
      preparingSend.current = false;
    }
    if (
      !isCurrentTarget(initialBotTarget, initialGroupTarget) ||
      shownThreadId() !== initialThreadId ||
      JSON.stringify(submitted) !== JSON.stringify(composerRef.current?.snapshot())
    )
      return;
    const reroutedToGroup = Boolean(
      plan.rerouteGroupId && plan.rerouteGroupId !== initialGroupTarget,
    );
    const groupTarget = plan.rerouteGroupId ?? initialGroupTarget;
    const botTarget = reroutedToGroup ? undefined : initialBotTarget;
    // As on the web: a page's reply goes to its card here, or names the page when none is loaded.
    const messages = history.snapRef.current?.messages ?? [];
    const fromPage =
      plan.shouldSend && !reroutedToGroup
        ? pageReply(plan.trimmed, messages, replyPage.current, replyTarget?.id)
        : { text: plan.trimmed };
    const pageCard = messages.find((message) => message.id === fromPage.replyToMessageId);
    const sentQuotes = (pageCard || reroutedToGroup ? NO_QUOTES : replyQuotes).map(
      ({ message, text, comment }) => ({
        messageId: message.id,
        text,
        ...(comment?.trim() ? { comment: comment.trim() } : {}),
      }),
    );
    if (
      plan.shouldSend &&
      !messageTextFits(
        replyTextWithComments(
          sentQuotes.map((quote) => quote.comment),
          fromPage.text,
        ),
      )
    ) {
      const limit = new Intl.NumberFormat(dateLocaleForUi()).format(THREAD_MESSAGE_TEXT_MAX_LENGTH);
      Alert.alert(t`Failed to send message`, t`Messages can be up to ${limit} characters.`);
      return;
    }
    const typedText = fromPage.text === plan.trimmed ? submitted.promptText : fromPage.text;
    let attempt: SendAttempt;
    try {
      attempt = feedback.sendAttempt({
        originThreadKey: originThreadKey!,
        sideThreadId,
        displayText: sentQuotes.length
          ? replyTextWithComments(
              sentQuotes.map((quote) => quote.comment),
              typedText,
            )
          : typedText,
        replyPreview: pageCard
          ? previewMessageText(pageCard)
          : (sentQuotes[0]?.text ?? (replyTarget ? previewMessageText(replyTarget) : null)),
        initialBotTarget,
        botTarget,
        groupTarget,
        reroutedToGroup,
        plan: { ...plan, trimmed: fromPage.text },
        attachments,
        helperReply:
          !pageCard && !sentQuotes.length && isRunningHelperCard(replyTarget) ? true : undefined,
        replyTargetId: pageCard?.id ?? (sentQuotes.length ? undefined : replyTarget?.id),
        ...(sentQuotes.length ? { replyQuotes: sentQuotes } : {}),
        fromPage: pageCard ? true : undefined,
        expectedThreadId: botTarget ? initialThreadId : undefined,
      });
    } catch (error) {
      Alert.alert(t`Failed to send message`, errorText(error));
      return;
    }
    composerRef.current?.reset();
    setPendingAttachments((current) =>
      current.filter((attachment) => !submitted.attachmentIds.includes(attachment.id)),
    );
    setReplyTarget(null);
    setReplyQuotes(NO_QUOTES);
    replyPage.current = null;
    setAttachmentNotice(null);
    followOwnSend();
    await deliver(attempt);
  }

  async function deliver(attempt: SendAttempt, force = false) {
    if (!readOnly) await feedback.send(attempt, force);
  }

  function retry(attempt: SendAttempt) {
    followOwnSend();
    void deliver(attempt, true);
  }

  function afterDelivered(attempt: SendAttempt) {
    const { initialBotTarget, botTarget, groupTarget, reroutedToGroup, plan } = attempt.payload;
    if (attempt.payload.sideThreadId !== sideThreadId) return;
    if (initialBotTarget) cancelFocusPrompt(initialBotTarget);
    const target = groupTarget ? { groupId: groupTarget } : botTarget ? { botId: botTarget } : null;
    if (!sideThreadId && attempt.acceptedRun && target && attempt.spaceId) {
      startWorkActivity({
        title: mentionBotsRef.current?.find((bot) => bot.id === botTarget)?.name ?? "",
        spaceId: attempt.spaceId,
        target,
      });
    }
    const generation = currentSessionGeneration();
    const apiBase = currentApiBase();
    const spaceId = selectedSpaceId();
    void loadSessionToken()
      .then((token) => {
        if (
          generation === currentSessionGeneration() &&
          apiBase === currentApiBase() &&
          spaceId === selectedSpaceId()
        )
          return resumeLiveNotifications(apiBase, token, spaceId ?? "");
      })
      .catch(() => undefined);
    if (
      attempt.payload.originThreadKey !==
        (sideThreadId ?? activeGroupId.current ?? activeBotId.current) ||
      !navigation.isFocused()
    )
      return;
    hapticSuccess();
    if (reroutedToGroup && groupTarget) {
      router.push({
        pathname: "/group-thread",
        params: { groupId: groupTarget, name: plan.rerouteGroupName ?? t`Group` },
      });
      return;
    }
    if (isCurrentTarget(botTarget, groupTarget)) {
      // Show the accepted run right away, but only where a refresh follows: if the run already
      // finished and its terminal event was missed, that refresh drops the queued run shown here.
      if (botTarget && attempt.acceptedRun) {
        const shown = history.snapRef.current;
        const receipt = { botId: botTarget, ...attempt.acceptedRun };
        const next = applyThreadSendReceipt(shown, receipt, history.terminalRunIds.current);
        if (next !== shown) history.commitSnap(next);
      }
      if (history.pinnedAroundRef.current) showLatest();
      void refresh().catch(() => undefined);
    }
  }

  const afterDeliveredRef = useRef(afterDelivered);
  afterDeliveredRef.current = afterDelivered;
  useEffect(() => subscribeDelivered((attempt) => afterDeliveredRef.current(attempt)), []);

  const answer = useCallback(
    (
      message: MobileMessage,
      answer: string,
      fields?: readonly LoginFieldInput[],
      dismiss?: boolean,
      remember?: false,
    ) =>
      answerThreadMessage(
        {
          botId,
          sideThreadId,
          groupId,
          readOnly,
          rpc,
          isCurrentTarget,
          isFocused: () => navigation.isFocused(),
          refresh,
          markRead: markCaughtUp,
        },
        message,
        answer,
        fields,
        dismiss,
        remember,
      ),
    [botId, groupId, readOnly, navigation],
  );

  async function react(message: MobileMessage, reaction: MessageReaction) {
    if (readOnly) return false;
    const targetBotId = botId;
    const targetGroupId = groupId;
    if (!targetBotId && !targetGroupId) return false;
    try {
      const result = await rpc("threads/react", {
        ...(targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId!, sideThreadId }),
        messageId: message.id,
        reaction,
        clientNonce: newClientId(),
      });
      if (result.runIds?.length && isCurrentTarget(targetBotId, targetGroupId)) {
        // The reaction is saved; a failed refresh is caught up by live events.
        await refresh().catch(() => {});
      }
      return true;
    } catch (err) {
      if (!isCurrentTarget(targetBotId, targetGroupId)) return false;
      Alert.alert(t`Could not update reaction`, errorText(err, t`Try again.`));
      return false;
    }
  }

  return {
    composerRef,
    checkoutComposer(threadId: string) {
      const handle = composerRef.current;
      const snap = history.snapRef.current;
      if (!handle || snap?.threadId !== threadId || preparingSend.current || importingShare.current)
        return undefined;
      if (
        handle.dictationPending ||
        replyTarget ||
        replyPage.current ||
        handle.snapshot().skills.length > 0
      )
        throw new Error(t`Finish the current draft before checking out.`);
      return cartComposer(handle, groupId ? (snap.members ?? []) : undefined);
    },
    replyTarget,
    replyToMessage,
    replyQuotes: replyTarget ? replyQuotes : NO_QUOTES,
    addQuote,
    removeQuote,
    setQuoteComment,
    quoteTarget,
    setQuoteTarget,
    receivePageReply,
    composerEmptied,
    send,
    retry,
    answer,
    react,
    runSlashAction,
  };
}
