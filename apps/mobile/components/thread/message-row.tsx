import { useLingui } from "@lingui/react/macro";
import { markdownCodeBlocks } from "@rakazo/chat-ui/native";
import { canSwipeToReply } from "@rakazo/chat-ui/reply-swipe";
import { UserMarkdownContext, useUserMarkdown } from "@rakazo/chat-ui/user-markdown";
import type {
  BotAvatarSet,
  CardAnswer,
  LoginFieldInput,
  MessageBlock,
  MessageReaction,
} from "@rakazo/contracts";
import { canReactToThreadMessage, MESSAGE_REACTIONS } from "@rakazo/contracts";
import type { ChildBotBlock, PeerExchange } from "@rakazo/core";
import {
  blocksWithoutQuoteComments,
  canMarkMessageUnread,
  canPinMessage,
  copyableMessageText,
  formatMessageTime,
  isMidTurnCardMessage,
  isPeerReceiptBlocks,
  liveMessageComposing,
  replyPageBlocks,
  selectableMessageText,
  skippableMessageImages,
  speechFromBlocks,
} from "@rakazo/core";
import { imageSkipActionLabel, skippedImageLabel } from "@rakazo/i18n/image-skip";
import { bestEffort } from "@rakazo/logging/best-effort";
import { typeScale } from "@rakazo/ui-tokens";
import * as Clipboard from "expo-clipboard";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GestureResponderEvent, LayoutChangeEvent } from "react-native";
import { Platform, Pressable, Text, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, { useReducedMotion, ZoomIn } from "react-native-reanimated";
import type { MobileBot, MobileMessage, MobileSnapshot } from "../../lib/api/mobile-types";
import { blockText } from "../../lib/api/mobile-types";
import type { ImageArtifactPreviewTarget } from "../../lib/artifacts/artifact-gallery";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { useDateLocale, useUiLocale } from "../../lib/i18n/i18n";
import { canDoubleTapReact } from "../../lib/messages/double-tap";
import { presentMessageActionSheet } from "../../lib/messages/message-action-sheet";
import {
  buildMessageContextMenu,
  messageMenuReaction,
} from "../../lib/messages/message-context-menu";
import {
  hasQuotableText,
  isCenteredAgentEvent,
  messageHasInlineControls,
} from "../../lib/messages/message-presentation";
import { messageRowLayout } from "../../lib/messages/message-row-layout";
import { canSelectMessage } from "../../lib/messages/message-selection";
import { selectableTextFromMarkdown } from "../../lib/messages/selectable-text";
import type { UserBubble } from "../../lib/messages/user-bubble";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { previewMessageText } from "../../lib/thread/thread-message-text";
import { ThreadReadOnlyContext } from "../../lib/thread/thread-read-only";
import { BotAvatar } from "../bots/bot-avatar";
import { presentMessageMenu } from "../messages/message-action-menu";
import { MessageContextMenu } from "../messages/message-context-menu";
import { NativeSymbol } from "../native/native-symbol";
import type { MessageActionProps } from "./message-bubble";
import { MessageBubble } from "./message-bubble";
import { QuoteLines, ReplyLine } from "./reply-line";
import { TimeSeparator } from "./time-separator";
import { UnreadDivider } from "./unread-divider";
import { CHAT_BUBBLE_NATIVE_ID, useReplySwipe } from "./use-reply-swipe";

export type MessageRowActions = {
  helperToggle: (
    measure: (done: (y: number, cardBottom: number) => void) => void,
    toggle: () => void,
    opening: boolean,
  ) => void;
  reply: (message: MobileMessage) => void;
  quote: (message: MobileMessage) => void;
  select: (text: string) => void;
  startSelection: (message: MobileMessage) => void;
  toggleSelection: (message: MobileMessage) => void;
  speak: (message: MobileMessage) => void;
  react: (message: MobileMessage, reaction: MessageReaction) => Promise<boolean>;
  markUnread: (message: MobileMessage) => void;
  sharePage: (messageId: string, hasChart: boolean) => void;
  skipImage: (input: { messageId: string; artifactId: string }) => void;
  setPin: (input: { messageId: string; pinned: boolean }) => void;
  answer: (
    message: MobileMessage,
    answer: CardAnswer["answer"],
    fields?: readonly LoginFieldInput[],
    dismiss?: boolean,
    remember?: false,
  ) => Promise<void>;
  openBot: (id: string, name: string) => void;
  openComputer: (id: string, name: string) => void;
  previewFile: (artifactId: string) => void;
  previewImage: (
    target: ImageArtifactPreviewTarget,
    gallery?: readonly ImageArtifactPreviewTarget[],
    /** The message the picture is shown in, which a markup of it replies to. */
    messageId?: string,
  ) => void;
  jump: (messageId: string) => void;
  dismissChoice: (messageId: string, question: string) => void;
  openPeerChat: (peer: { peerBotId: string; peerBotName: string }) => void;
  layout: (messageId: string, y: number, index: number) => void;
};

type MessageRowProps = {
  message: MobileMessage;
  actions: MessageRowActions;
  botId?: string;
  bubbleBotId: string;
  groupId?: string;
  botName?: string;
  hideSenderLabel?: boolean;
  showBotSenderName: boolean;
  bots: MobileBot[];
  members?: MobileSnapshot["members"];
  readOnly: boolean;
  canSkipImage?: boolean;
  onCall: boolean;
  canAnswer: boolean;
  separateAnswers?: ReadonlySet<MessageBlock>;
  canDismiss: boolean;
  highlighted: boolean;
  separator: boolean;
  headerAdjacent: boolean;
  unreadDivider: boolean;
  markedUnread: boolean;
  pinned?: boolean;
  /** Someone else in a shared space wrote this message. */
  authorName?: string;
  replyAuthor: string;
  replyFallbackText?: string;
  waitingForUser: boolean;
  messageReactions?: ReadonlyMap<MessageReaction, number>;
  mentions?: readonly ChildBotBlock[];
  /** The adjacent receipts represented by this peer line. */
  peerExchange?: PeerExchange;
  activityBotId?: string;
  activityColor?: string;
  activityAvatarSet?: BotAvatarSet;
  activityStatus?: MobileBot["status"];
  userBubble?: UserBubble;
  inGroup: boolean;
  columnWidth: number;
  enableJump: boolean;
  index: number;
  /** Messages are being chosen to copy together. */
  selecting: boolean;
  selected: boolean;
};

export const MessageRow = memo(function MessageRow({
  message,
  actions,
  botId,
  bubbleBotId,
  groupId,
  botName,
  hideSenderLabel,
  showBotSenderName,
  bots,
  members,
  readOnly,
  canSkipImage,
  onCall,
  canAnswer,
  separateAnswers,
  canDismiss,
  highlighted,
  separator,
  headerAdjacent,
  unreadDivider,
  markedUnread,
  pinned,
  authorName,
  replyAuthor,
  replyFallbackText,
  messageReactions,
  mentions,
  waitingForUser,
  peerExchange,
  activityBotId,
  activityColor,
  activityAvatarSet,
  activityStatus,
  userBubble,
  inGroup,
  columnWidth,
  enableJump,
  index,
  selecting,
  selected,
}: MessageRowProps) {
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const { t } = useLingui();
  const locale = useUiLocale();
  const dateLocale = useDateLocale();
  const artifactTarget = useMemo<MobileArtifactTarget | undefined>(
    () => (groupId ? { groupId } : botId ? { botId } : undefined),
    [botId, groupId],
  );
  const onChoiceDismissed = useCallback(
    (question: string) => actions.dismissChoice(message.id, question),
    [actions, message.id],
  );
  const onPreviewImage = useCallback<MessageRowActions["previewImage"]>(
    (target, gallery) => actions.previewImage(target, gallery, message.id),
    [actions, message.id],
  );
  const onLayout = useMemo(
    () =>
      enableJump
        ? (event: LayoutChangeEvent) =>
            actions.layout(message.id, event.nativeEvent.layout.y, index)
        : undefined,
    [actions, message.id, enableJump, index],
  );
  const [optimisticLike, setOptimisticLike] = useState(false);
  const likeInFlight = useRef(false);
  const reducedMotion = useReducedMotion();
  const hasLike = messageReactions?.has("👍") ?? false;
  useEffect(() => {
    if (hasLike) setOptimisticLike(false);
  }, [hasLike]);
  const displayedReactions = new Map(messageReactions);
  if (optimisticLike && !hasLike) displayedReactions.set("👍", 1);
  // A reply's quote comments show under its quotes, not again in its text.
  const ownMessage = useMemo(
    () =>
      message.replyQuotes?.length
        ? { ...message, blocks: blocksWithoutQuoteComments(message.blocks, message.replyQuotes) }
        : message,
    [message],
  );

  const markdown = useUserMarkdown(message.role === "user" ? ownMessage.blocks : undefined);
  const { actionProps, menu, onMenuAction, likeMessage } = useMemo<{
    actionProps: MessageActionProps;
    menu: ReturnType<typeof buildMessageContextMenu>;
    onMenuAction: (id: string) => void;
    likeMessage?: () => void;
  }>(() => {
    const messageText = selectableMessageText(message);
    const formatAction = markdown
      ? {
          name: "format",
          text: markdown.original ? t`Show formatted` : t`Show original`,
          icon: "code-outline" as const,
          onPress: markdown.toggle,
        }
      : undefined;
    const includeQuote =
      !readOnly &&
      !message.id.startsWith("progress:") &&
      hasQuotableText(message.role, message.blocks);
    const includeReact = !readOnly && canReactToThreadMessage(message);
    // The call already reads replies aloud; a second voice would talk over it.
    const includeSpeak =
      message.role === "bot" && !onCall && Boolean(speechFromBlocks(message.blocks));
    const includeSelect = messageText.trim().length > 0;
    const includeSelectMessages = canSelectMessage(message);
    const includeCopyId = canMarkMessageUnread(message);
    // Any sent message can be marked unread; the next open starts New at the first reply from it.
    const includeUnread = !readOnly && !markedUnread && canMarkMessageUnread(message);
    const reply = () => actions.reply(message);
    const quote = () => actions.quote(message);
    const speakMessage = () => actions.speak(message);
    const select = () =>
      actions.select(
        message.role === "user" || isMidTurnCardMessage(message.blocks)
          ? messageText
          : selectableTextFromMarkdown(messageText),
      );
    const selectMessages = () => actions.startSelection(message);
    const copy = () => {
      const text = copyableMessageText(message);
      if (text) void Clipboard.setStringAsync(text).catch(() => undefined);
    };
    const copyId = () => void bestEffort("copy message id", Clipboard.setStringAsync(message.id));
    const react = (reaction: MessageReaction) => actions.react(message, reaction);
    const markUnread = () => actions.markUnread(message);
    // VoiceOver reads the bubble as one element and can't reach a code block's copy button.
    // Skip JS markdown parsing on streaming progress messages to keep token updates off the JS thread.
    const codeBlocks =
      message.role === "user" || message.id.startsWith("progress:")
        ? []
        : markdownCodeBlocks(blockText(message));
    const copyCode = () => {
      if (codeBlocks[0]) void Clipboard.setStringAsync(codeBlocks[0]).catch(() => undefined);
    };
    const pinAction =
      pinned !== undefined && (pinned || canPinMessage(message))
        ? {
            name: pinned ? ("unpin" as const) : ("pin" as const),
            text: pinned ? t`Unpin message` : t`Pin message`,
            icon: pinned ? ("pin-outline" as const) : ("pin" as const),
            onPress: () => actions.setPin({ messageId: message.id, pinned: !pinned }),
          }
        : undefined;
    const imageActions = skippableMessageImages(message, !readOnly && canSkipImage === true).map(
      (image) => ({
        name: `skipImage:${image.artifactId}`,
        text: imageSkipActionLabel(image.name),
        onPress: () => actions.skipImage({ messageId: message.id, artifactId: image.artifactId }),
      }),
    );
    const sharePage =
      !readOnly && replyPageBlocks(message).length
        ? {
            name: "sharePage",
            text: t`Share as page`,
            icon: "document-outline" as const,
            onPress: () =>
              actions.sharePage(
                message.id,
                message.blocks.some((block) => block.kind === "chart"),
              ),
          }
        : undefined;
    const menuActions = [
      ...(!readOnly ? [{ name: "reply", text: t`Reply`, onPress: reply }] : []),
      ...(includeUnread ? [{ name: "unread", text: t`Mark as unread`, onPress: markUnread }] : []),
      ...(pinAction ? [pinAction] : []),
      ...(includeQuote ? [{ name: "quote", text: t`Cite`, onPress: quote }] : []),
      ...(includeReact
        ? [
            {
              name: "react",
              text: t`React`,
              onPress: () =>
                presentMessageActionSheet({
                  cancel: t`Cancel`,
                  more: t`More`,
                  colorScheme,
                  actions: MESSAGE_REACTIONS.map((emoji) => ({
                    text: emoji,
                    onPress: () => react(emoji),
                  })),
                }),
            },
          ]
        : []),
      ...(includeSpeak ? [{ name: "speak", text: t`Speak message`, onPress: speakMessage }] : []),
      ...(includeSelect ? [{ name: "select", text: t`Select text`, onPress: select }] : []),
      ...(sharePage ? [sharePage] : []),
      ...(formatAction ? [formatAction] : []),
      { name: "copy", text: t`Copy`, onPress: copy },
      ...(includeSelectMessages
        ? [{ name: "selectMessages", text: t`Select messages`, onPress: selectMessages }]
        : []),
      ...(includeCopyId ? [{ name: "copyId", text: t`Copy id`, onPress: copyId }] : []),
      ...(codeBlocks.length === 1
        ? [{ name: "copyCode", text: t`Copy code`, onPress: copyCode }]
        : []),
      ...imageActions,
    ];
    const menu = buildMessageContextMenu({
      labels: {
        reply: t`Reply`,
        copy: t`Copy`,
        react: t`React`,
        quote: t`Cite`,
        speak: t`Speak message`,
        select: t`Select text`,
        selectMessages: t`Select messages`,
        unread: t`Mark as unread`,
        copyId: t`Copy id`,
      },
      pin: pinAction,
      reactions: MESSAGE_REACTIONS,
      include: {
        reply: !readOnly,
        quote: includeQuote,
        react: includeReact,
        speak: includeSpeak,
        select: includeSelect,
        selectMessages: includeSelectMessages,
        unread: includeUnread,
        copyId: includeCopyId,
      },
    });
    if (formatAction) menu.push({ id: formatAction.name, title: formatAction.text });
    if (sharePage) menu.push({ id: sharePage.name, title: sharePage.text });
    menu.push(...imageActions.map(({ name, text }) => ({ id: name, title: text })));
    const openSheet = (event: GestureResponderEvent) =>
      presentMessageMenu({
        anchor: { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY },
        reactions: includeReact
          ? MESSAGE_REACTIONS.map((emoji) => ({ emoji, onPress: () => react(emoji) }))
          : [],
        groups: [
          [
            ...(!readOnly
              ? [
                  {
                    name: "reply",
                    text: t`Reply`,
                    icon: "arrow-undo-outline" as const,
                    onPress: reply,
                  },
                ]
              : []),
            ...(includeUnread
              ? [
                  {
                    name: "unread",
                    text: t`Mark as unread`,
                    icon: "mail-unread-outline" as const,
                    onPress: markUnread,
                  },
                ]
              : []),
            ...(pinAction ? [pinAction] : []),
            ...(includeQuote
              ? [
                  {
                    name: "quote",
                    text: t`Cite`,
                    icon: "chatbox-ellipses-outline" as const,
                    onPress: quote,
                  },
                ]
              : []),
          ],
          [
            ...(sharePage ? [sharePage] : []),
            ...(formatAction ? [formatAction] : []),
            { name: "copy", text: t`Copy`, icon: "copy-outline" as const, onPress: copy },
            ...imageActions.map((action) => ({ ...action, icon: "image-outline" as const })),
            ...(includeSelectMessages
              ? [
                  {
                    name: "selectMessages",
                    text: t`Select messages`,
                    icon: "checkmark-circle-outline" as const,
                    onPress: selectMessages,
                  },
                ]
              : []),
            ...(includeSelect
              ? [
                  {
                    name: "select",
                    text: t`Select text`,
                    icon: "text-outline" as const,
                    onPress: select,
                  },
                ]
              : []),
            ...(includeSpeak
              ? [
                  {
                    name: "speak",
                    text: t`Speak message`,
                    icon: "volume-high-outline" as const,
                    onPress: speakMessage,
                  },
                ]
              : []),
            ...(includeCopyId
              ? [
                  {
                    name: "copyId",
                    text: t`Copy id`,
                    icon: "finger-print-outline" as const,
                    onPress: copyId,
                  },
                ]
              : []),
          ],
        ],
      });
    return {
      menu,
      likeMessage: canDoubleTapReact(includeReact, message.blocks, waitingForUser)
        ? () => {
            if (hasLike || optimisticLike || likeInFlight.current) return;
            likeInFlight.current = true;
            setOptimisticLike(true);
            void react("👍")
              .then((success) => {
                if (!success) setOptimisticLike(false);
              })
              .finally(() => {
                likeInFlight.current = false;
              });
          }
        : undefined,
      onMenuAction: (id) => {
        imageActions.find((action) => action.name === id)?.onPress();
        const reaction = messageMenuReaction(id);
        if (reaction && (MESSAGE_REACTIONS as readonly string[]).includes(reaction)) {
          react(reaction as MessageReaction);
          return;
        }
        if (id === "reply") reply();
        if (id === sharePage?.name) sharePage.onPress();
        if (id === formatAction?.name) formatAction.onPress();
        if (id === "copy") copy();
        if (id === "copyId") copyId();
        if (id === "quote") quote();
        if (id === "speak") speakMessage();
        if (id === "select") select();
        if (id === "selectMessages") selectMessages();
        if (id === "unread") markUnread();
        if (id === pinAction?.name) pinAction.onPress();
      },
      actionProps: {
        onLongPress: Platform.OS === "ios" ? undefined : openSheet,
        accessibilityActions: menuActions.map((action) => ({
          name: action.name,
          label: action.text,
        })),
        onAccessibilityAction: (event) => {
          menuActions.find((action) => action.name === event.nativeEvent.actionName)?.onPress();
        },
      },
    };
  }, [
    message,
    markdown,
    actions,
    markedUnread,
    pinned,
    readOnly,
    canSkipImage,
    onCall,
    colorScheme,
    t,
    locale,
    waitingForUser,
    hasLike,
    optimisticLike,
  ]);
  const layout = messageRowLayout(message.blocks, { activityBotId, inGroup, columnWidth });
  const choosable = selecting && canSelectMessage(message);
  const inlineControls = messageHasInlineControls(message.blocks);
  const centered = isCenteredAgentEvent(message.blocks);
  const outgoing = message.role === "user" && !authorName;
  const hasHorizontalContent = message.blocks.some(
    (block) => block.kind === "products" || block.kind === "app",
  );
  const timestampText = useMemo(
    () => (message.createdAt ? formatMessageTime(message.createdAt, dateLocale) : ""),
    [message.createdAt, dateLocale],
  );
  const canReply = !readOnly && !selecting && !inlineControls && canSwipeToReply(message);
  const canPeekTime =
    !selecting && !inlineControls && !centered && !hasHorizontalContent && Boolean(timestampText);
  const guardBackGesture = !selecting && !centered;
  const handleReply = useCallback(() => actions.reply(message), [actions, message]);
  const swipe = useReplySwipe({
    canReply,
    canPeekTime,
    timePeekDistance: outgoing || layout.width === "100%" || activityBotId ? 64 : 36,
    reducedMotion,
    onReply: handleReply,
  });
  const selectionInset = choosable ? 30 : 0;
  return (
    <View
      key={message.id}
      onLayout={onLayout}
      style={{
        backgroundColor: highlighted || selected ? tokens.muted : undefined,
        marginTop: headerAdjacent ? 0 : 12,
        width: "100%",
      }}
    >
      {separator ? <TimeSeparator createdAt={message.createdAt} /> : null}
      {unreadDivider ? <UnreadDivider afterSeparator={separator} /> : null}
      <View
        style={{
          width: "100%",
          // Room for the check mark, so it never sits on the bubble.
          paddingStart: selectionInset,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          justifyContent: outgoing ? "flex-end" : "flex-start",
        }}
      >
        {activityBotId ? (
          <View style={{ paddingTop: 22 }}>
            <BotAvatar
              color={activityColor ?? tokens.mutedForeground}
              avatarSet={activityAvatarSet}
              identity={activityBotId}
              size={inGroup ? 20 : 28}
              status={activityStatus}
              motion="running"
              composing={liveMessageComposing(message.blocks)}
              pokeable
            />
          </View>
        ) : null}
        <GestureDetector gesture={swipe.gesture}>
          <Animated.View
            nativeID={guardBackGesture ? CHAT_BUBBLE_NATIVE_ID : undefined}
            // Taps belong to the selection while messages are being chosen, not to links and buttons in them.
            pointerEvents={selecting ? "none" : undefined}
            importantForAccessibility={choosable ? "no-hide-descendants" : undefined}
            accessibilityElementsHidden={choosable}
            style={[
              swipe.style,
              {
                width: layout.width,
                maxWidth: layout.maxWidth,
                flex: activityBotId ? 1 : undefined,
                flexShrink: 1,
              },
            ]}
          >
            {canReply ? (
              <Animated.View
                pointerEvents="none"
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={[swipe.replyIconStyle, { position: "absolute", left: -32, top: 10 }]}
              >
                <NativeSymbol
                  ios="arrowshape.turn.up.left"
                  android="arrow-undo-outline"
                  color={tokens.mutedForeground}
                />
              </Animated.View>
            ) : null}
            {message.replyQuotes?.length || isPeerReceiptBlocks(message.blocks) ? null : (
              <ReplyLine
                threadTarget={artifactTarget}
                targetId={message.replyToMessageId}
                quote={message.replyQuote}
                preview={message.replyPreview}
                author={replyAuthor}
                fallbackText={replyFallbackText}
                onJump={actions.jump}
              />
            )}
            <MessageContextMenu
              actions={menu}
              fullWidth={layout.menuFullWidth}
              maxWidth={layout.menuMaxWidth}
              colorScheme={colorScheme}
              onAction={onMenuAction}
              onLongPress={actionProps.onLongPress}
              onDoubleTap={inlineControls ? undefined : likeMessage}
            >
              <ThreadReadOnlyContext.Provider value={readOnly}>
                <UserMarkdownContext.Provider value={markdown}>
                  <MessageBubble
                    quoteLines={
                      message.replyQuotes?.length ? (
                        <QuoteLines
                          quotes={message.replyQuotes}
                          color={
                            authorName || message.role !== "user"
                              ? tokens.foreground
                              : (userBubble?.foreground ?? tokens.chatUserForeground)
                          }
                          onJump={actions.jump}
                          actionProps={actionProps}
                          hasBody={Boolean(blockText(ownMessage))}
                        />
                      ) : undefined
                    }
                    mentions={mentions}
                    botId={bubbleBotId}
                    groupId={groupId}
                    message={ownMessage}
                    authorName={authorName}
                    botName={botName}
                    hideSenderLabel={hideSenderLabel}
                    showBotSenderName={showBotSenderName}
                    bots={bots}
                    members={members}
                    canAnswer={canAnswer}
                    separateAnswers={separateAnswers}
                    canDismiss={canDismiss}
                    onAnswer={actions.answer}
                    onOpenBot={actions.openBot}
                    onOpenComputer={actions.openComputer}
                    onChoiceDismissed={onChoiceDismissed}
                    onPreviewFile={actions.previewFile}
                    onPreviewImage={onPreviewImage}
                    imageStackMaxWidth={layout.menuMaxWidth - selectionInset}
                    peerExchange={peerExchange}
                    onOpenPeerChat={actions.openPeerChat}
                    actionProps={actionProps}
                    surfaceGestures={Boolean(likeMessage || swipe.enabled)}
                    onHelperToggle={actions.helperToggle}
                    userBubble={userBubble}
                  />
                </UserMarkdownContext.Provider>
              </ThreadReadOnlyContext.Provider>
            </MessageContextMenu>
            {message.blocks.map((block) =>
              block.kind === "image" && block.skipModel ? (
                <Text
                  key={block.artifactId}
                  style={{ color: tokens.mutedForeground, ...typeScale.footnote, marginTop: 4 }}
                >
                  {skippedImageLabel(block.name)}
                </Text>
              ) : null,
            )}
            {displayedReactions.size > 0 ? (
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: 4,
                  marginTop: 4,
                  justifyContent: outgoing ? "flex-end" : "flex-start",
                }}
              >
                {[...displayedReactions].map(([emoji, count]) => (
                  <Animated.Text
                    entering={
                      emoji === "👍" && optimisticLike && !reducedMotion
                        ? ZoomIn.duration(150).withInitialValues({ transform: [{ scale: 0.9 }] })
                        : undefined
                    }
                    key={emoji}
                    style={{
                      color: tokens.foreground,
                      backgroundColor: tokens.muted,
                      borderRadius: 16,
                      paddingHorizontal: 8,
                      paddingVertical: 2,
                      fontSize: 13,
                    }}
                  >
                    {emoji}
                    {count > 1 ? ` ${count}` : ""}
                  </Animated.Text>
                ))}
              </View>
            ) : null}
          </Animated.View>
        </GestureDetector>
        {canPeekTime ? (
          <Animated.View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={[
              swipe.timeStyle,
              {
                position: "absolute",
                right: 0,
                top: 0,
                bottom: 0,
                justifyContent: "flex-end",
                paddingBottom: displayedReactions.size > 0 ? 34 : 12,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              selectable={false}
              style={{
                color: tokens.mutedForeground,
                ...typeScale.caption,
                fontVariant: ["tabular-nums"],
              }}
            >
              {timestampText}
            </Text>
          </Animated.View>
        ) : null}
        {choosable ? (
          <Pressable
            accessibilityRole="checkbox"
            accessibilityLabel={previewMessageText(message)}
            accessibilityState={{ checked: selected }}
            onPress={() => actions.toggleSelection(message)}
            style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }}
          >
            <View style={{ position: "absolute", top: 4, start: 0 }}>
              <NativeSymbol
                ios={selected ? "checkmark.circle.fill" : "circle"}
                android={selected ? "checkmark-circle" : "ellipse-outline"}
                size={22}
                color={selected ? tokens.primary : tokens.mutedForeground}
              />
            </View>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});
