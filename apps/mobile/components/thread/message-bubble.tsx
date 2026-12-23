import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown, MarkdownLongPressContext, withBlockMentions } from "@rakazo/chat-ui/native";
import type { LoginFieldInput, MessageBlock } from "@rakazo/contracts";
import { isAttachmentAudioMimeType } from "@rakazo/contracts";
import type { ChildBotBlock, PeerExchange } from "@rakazo/core";
import {
  askDetailIsMarkdown,
  emailApprovalContent,
  isApprovalAskBlock,
  isQuestionAskBlock,
  messagingProviderLabel,
  personColors,
  productOffset,
  userMentionTargets,
} from "@rakazo/core";
import { modelChangeLabel } from "@rakazo/i18n/model-provider";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import type { ComponentProps, ReactNode } from "react";
import { memo, useMemo, useState } from "react";
import type { PressableProps, TextProps } from "react-native";
import { Alert, Pressable, Text, View } from "react-native";
import type { MobileBot, MobileMessage, MobileSnapshot } from "../../lib/api/mobile-types";
import { blockText } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { openMobileArtifact } from "../../lib/artifacts/artifact-open";
import { attachmentGroups } from "../../lib/messages/attachment-groups";
import { isInlineImageBlock } from "../../lib/messages/inline-image";
import { UserMentionsContext } from "../../lib/messages/message-mentions";
import {
  askOptions,
  hasMessageSenderContent,
  messagePresentationSegments,
  splitMessageBlocks,
} from "../../lib/messages/message-presentation";
import type { RoutineEventBlock } from "../../lib/messages/routine-event-label";
import type { UserBubble } from "../../lib/messages/user-bubble";
import { withUserBubble } from "../../lib/messages/user-bubble";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { PageCard } from "../../lib/pages/page-card";
import { botDisplayName, speakerColorFor } from "../../lib/thread/thread-message-text";
import { AppConnectCard } from "../cards/AppConnectCard";
import { AskActions } from "../cards/AskActions";
import { AskTitle } from "../cards/AskTitle";
import { AskReceiptView } from "../cards/ask-receipt";
import { ChoiceCard } from "../cards/ChoiceCard";
import { ComputerCard } from "../cards/ComputerCard";
import { ChangeUndo, isUndoableChange } from "../cards/change-undo";
import { FeedbackReceiptCard } from "../cards/feedback-receipt-card";
import { ImportSetupCard } from "../cards/ImportSetupCard";
import { McpApprovalCard } from "../cards/McpApprovalCard";
import { OutgoingDraftCard } from "../cards/OutgoingDraftCard";
import { RoutineApprovalDetail } from "../cards/routine-approval-detail";
import {
  formatApprovalAnswer,
  isSettledApproval,
  SettledApprovalRow,
} from "../cards/SettledApprovalRow";
import { ToolQuestionCard } from "../cards/ToolQuestionCard";
import { AttachmentFile } from "../media/attachment-file";
import { AudioAttachment } from "../media/audio-attachment";
import { ImageAttachmentDeck } from "../media/image-attachment-deck";
import { InlineImageAttachment } from "../media/inline-image-attachment";
import { MessageMentions } from "../messages/bot-mention";
import { MessageCaption } from "../messages/message-caption";
import { MessageTextCard } from "../messages/message-text-card";
import { SpeakerLabel } from "../messages/speaker-label";
import { NativeSymbol } from "../native/native-symbol";
import { AskBlock } from "./ask-block";
import { McpAppCard } from "./mcp-app-card";
import type { MessageRowActions } from "./message-row";
import { PeerReceiptLine } from "./peer-receipt-line";
import { ProductsBlockView } from "./products-block";
import { RoutineEventRows } from "./routine-event-row";
import { isSpecialMessageBlock, SpecialMessageCard } from "./special-message-card";

export type MessageActionProps = Pick<
  TextProps,
  "onLongPress" | "accessibilityActions" | "onAccessibilityAction"
>;

export const MessageBubble = memo(function MessageBubble({
  mentions,
  ...props
}: ComponentProps<typeof MessageBubbleContent> & {
  mentions?: readonly ChildBotBlock[];
}) {
  const { members, bots, onOpenBot } = props;
  const userMentions = useMemo(
    () =>
      props.message.role === "user"
        ? { targets: userMentionTargets(members ?? [], blockText(props.message), bots), onOpenBot }
        : undefined,
    [members, bots, onOpenBot, props.message],
  );
  const body = (
    <MarkdownLongPressContext.Provider value={props.actionProps.onLongPress}>
      <MessageBubbleWithMentions mentions={mentions} {...props} />
    </MarkdownLongPressContext.Provider>
  );
  return userMentions?.targets.length ? (
    <UserMentionsContext.Provider value={userMentions}>{body}</UserMentionsContext.Provider>
  ) : (
    body
  );
});

function MessageBubbleWithMentions({
  mentions,
  ...props
}: ComponentProps<typeof MessageBubbleContent> & {
  mentions?: readonly ChildBotBlock[];
}) {
  if (!mentions?.length) return <MessageBubbleBody {...props} />;
  return (
    <MessageMentions
      mentions={mentions}
      colorOf={(id) =>
        props.bots.find((bot) => bot.id === id)?.color ??
        props.members?.find((member) => member.botId === id)?.color
      }
      onOpenBot={props.onOpenBot}
    >
      <MessageBubbleBody
        {...props}
        message={{
          ...props.message,
          blocks: withBlockMentions(
            props.message.blocks,
            mentions.map((bot) => ({ id: bot.botId, name: bot.name })),
          ),
        }}
      />
    </MessageMentions>
  );
}

/** Blocks drawn as their own card between the message's text pieces. */
function isOwnCardBlock(block: MessageBlock): boolean {
  return (
    isSpecialMessageBlock(block) ||
    block.kind === "page" ||
    block.kind === "products" ||
    block.kind === "app" ||
    block.kind === "feedback_receipt" ||
    block.kind === "tool_question"
  );
}

function pieceShowsSender(blocks: readonly MessageBlock[]): boolean {
  return !blocks.some(isOwnCardBlock) && hasMessageSenderContent(blocks);
}

export function hasSenderLabelContent(message: { blocks: MessageBlock[] }): boolean {
  return splitMessageBlocks(message.blocks, isOwnCardBlock).some(pieceShowsSender);
}

function MessageBubbleBody(props: ComponentProps<typeof MessageBubbleContent>) {
  const { message } = props;
  const target = props.groupId ? { groupId: props.groupId } : { botId: props.botId };
  const pieces = splitMessageBlocks(message.blocks, isOwnCardBlock);
  if (pieces[0] === message.blocks) return <MessageBubbleContent {...props} />;
  const firstContent = pieces.findIndex(pieceShowsSender);
  const content = pieces.map((blocks, index) => {
    const first = blocks[0]!;
    if (first.kind === "page")
      return <PageCard key={`page-${index}`} block={first} messageId={message.id} />;
    if (first.kind === "feedback_receipt")
      return (
        <FeedbackReceiptCard key={first.reportId} block={first} actionProps={props.actionProps} />
      );
    if (first.kind === "tool_question")
      return (
        <ToolQuestionCard
          key={`question-${index}`}
          block={first}
          messageId={message.id}
          target={target}
          canAnswer={props.canAnswer}
        />
      );
    if (first.kind === "products")
      return (
        <ProductsBlockView
          key={`products-${index}`}
          items={first.items}
          actionProps={props.actionProps}
          cart={{
            messageId: message.id,
            offset: productOffset(message.blocks, message.blocks.indexOf(first)),
          }}
        />
      );
    if (first.kind === "app")
      return <McpAppCard key={`app-${index}`} block={first} target={target} />;
    return isSpecialMessageBlock(first) ? (
      <SpecialMessageCard
        key={first.kind === "subagent" ? first.agentId : `${first.kind}-${index}`}
        special={first}
        actionProps={props.actionProps}
        bots={props.bots}
        members={props.members}
        onOpenBot={props.onOpenBot}
        onHelperToggle={props.onHelperToggle}
        userBubble={props.userBubble}
        // A saved running card is a background helper's; a live one belongs to this turn.
        stopHelper={
          first.kind === "subagent" && message.botId && !message.id.startsWith("subagent:")
            ? { botId: message.botId, messageId: message.id }
            : undefined
        }
      />
    ) : (
      <MessageBubbleContent
        {...props}
        key={`content-${index}`}
        quoteLines={index === firstContent ? props.quoteLines : undefined}
        hideSenderLabel={props.hideSenderLabel || index !== firstContent}
        message={{ ...message, blocks }}
        onAnswer={(_, ...answer) => props.onAnswer(message, ...answer)}
      />
    );
  });
  if (props.quoteLines && firstContent === -1) {
    // A standalone card has no caption in which to show the citations.
    content.unshift(
      <MessageBubbleContent {...props} key="quotes" message={{ ...message, blocks: [] }} />,
    );
  }
  return content.length === 1 ? (
    content[0]
  ) : (
    <View style={{ gap: 8, width: "100%" }}>{content}</View>
  );
}

const MessageBubbleContent = memo(function MessageBubbleContent({
  botId,
  authorName,
  botName,
  hideSenderLabel,
  showBotSenderName,
  bots,
  groupId,
  message,
  members,
  canAnswer,
  separateAnswers,
  canDismiss,
  onAnswer,
  onOpenComputer,
  onChoiceDismissed,
  onPreviewFile,
  onPreviewImage,
  imageStackMaxWidth,
  peerExchange,
  onOpenPeerChat,
  actionProps,
  attachmentSwipe,
  surfaceGestures = false,
  userBubble,
  quoteLines,
}: {
  onHelperToggle?: MessageRowActions["helperToggle"];
  botId: string;
  /** Someone else in a shared space wrote this message: named and set apart. */
  authorName?: string;
  botName?: string;
  hideSenderLabel?: boolean;
  showBotSenderName: boolean;
  bots: MobileBot[];
  groupId?: string;
  message: MobileMessage;
  members?: MobileSnapshot["members"];
  canAnswer: boolean;
  separateAnswers?: ReadonlySet<MessageBlock>;
  canDismiss: boolean;
  onAnswer: (
    message: MobileMessage,
    answer: string,
    fields?: readonly LoginFieldInput[],
    dismiss?: boolean,
    remember?: false,
  ) => Promise<void>;
  onOpenBot: (botId: string, name: string) => void;
  onOpenComputer: (botId: string, name: string) => void;
  onChoiceDismissed?: (question: string) => void;
  /** Opens a file the app can show; other types go to the share sheet. */
  onPreviewFile: (artifactId: string) => void;
  onPreviewImage: MessageRowActions["previewImage"];
  imageStackMaxWidth?: number;
  peerExchange?: PeerExchange;
  onOpenPeerChat: (peer: { peerBotId: string; peerBotName: string }) => void;
  actionProps: MessageActionProps;
  attachmentSwipe?: Pick<PressableProps, "onPressIn" | "onMoveShouldSetResponderCapture">;
  surfaceGestures?: boolean;
  userBubble?: UserBubble;
  quoteLines?: ReactNode;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = withUserBubble(mobileTokens(), userBubble);
  const { t } = useLingui();
  const [peerExpanded, setPeerExpanded] = useState(false);
  const outgoing = message.role === "user" && !authorName;
  const tint =
    authorName && message.author ? personColors(message.author.id, tokens).bubble : undefined;
  const speaker =
    message.role === "bot" ? (botDisplayName(members, bots, message.botId) ?? botName) : authorName;
  const showSpeaker = !hideSenderLabel && (showBotSenderName || Boolean(authorName));
  const speakerBot =
    message.role === "bot"
      ? (bots.find((bot) => bot.id === message.botId) ??
        members?.find((member) => member.botId === message.botId))
      : undefined;
  const botMeta =
    message.role === "bot"
      ? {
          id: message.botId,
          color: speakerBot?.color,
          nameColor: speakerColorFor(bots, members, message.botId),
          avatarSet: speakerBot?.avatarSet,
        }
      : undefined;
  const speakerLabel =
    showSpeaker && speaker ? (
      <SpeakerLabel name={speaker} author={authorName ? message.author : undefined} bot={botMeta} />
    ) : null;
  const artifactTarget: MobileArtifactTarget = groupId ? { groupId } : { botId };
  const cardBotId = message.botId ?? botId;
  const computerBotId = message.botId ?? (groupId ? undefined : botId);
  const appConnectBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "app_connect" }> =>
      block.kind === "app_connect",
  );
  const mcpApprovalBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "mcp_approval" }> =>
      block.kind === "mcp_approval",
  );
  const undoBlock = message.blocks.find(isUndoableChange);
  if (undoBlock?.kind === "ask") return <ChangeUndo block={undoBlock} />;
  const ask = message.blocks.find(
    (block): block is Extract<MessageBlock, { kind: "ask" }> =>
      block.kind === "ask" && !isApprovalAskBlock(block) && !block.actions?.length,
  );
  if (ask) {
    return (
      <View style={{ gap: 8, width: "100%" }}>
        <AskBlock
          ask={ask}
          answerIsSeparate={separateAnswers?.has(ask)}
          actionProps={actionProps}
          canAnswer={canAnswer}
          canDismiss={canDismiss}
          onAnswer={(answer, fields, remember) =>
            onAnswer(message, answer, fields, undefined, remember)
          }
          onDismiss={() => onAnswer(message, "", undefined, true)}
        />
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            threadId={message.threadId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
        {mcpApprovalBlocks.map((block) => (
          <McpApprovalCard
            key={block.serverId}
            botId={cardBotId}
            threadId={message.threadId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const handoff = message.blocks.find((block) => block.kind === "handoff");
  if (handoff) {
    const from = botDisplayName(members, bots, handoff.fromBotId) ?? t`bot`;
    const to = botDisplayName(members, bots, handoff.toBotId) ?? t`bot`;
    return (
      <AgentEventLabel
        actionProps={actionProps}
        label={t`${from} messaged ${to}`}
        detail={handoff.text}
        expanded={peerExpanded}
        onToggle={() => setPeerExpanded((expanded) => !expanded)}
      />
    );
  }
  const peerMessage = message.blocks.find(
    (
      block,
    ): block is Extract<MessageBlock, { kind: "bot_message_sent" | "bot_message_received" }> =>
      block.kind === "bot_message_sent" || block.kind === "bot_message_received",
  );
  if (peerMessage) {
    const sent = peerMessage.kind === "bot_message_sent";
    const peer = sent ? peerMessage.toBotName : peerMessage.fromBotName;
    const peerBotId = sent ? peerMessage.toBotId : peerMessage.fromBotId;
    const peerBot = bots.find((bot) => bot.id === peerBotId);
    const peerMember = members?.find((member) => member.botId === peerBotId);
    const peerColor = peerBot?.color ?? peerMember?.color ?? tokens.mutedForeground;
    return (
      <PeerReceiptLine
        peerBotId={peerBotId}
        peerBotName={peerExchange?.peerBotName ?? peer ?? t`Bot`}
        color={peerColor}
        avatarSet={peerBot?.avatarSet ?? peerMember?.avatarSet}
        count={peerExchange?.count ?? 1}
        direction={sent ? "sent" : "received"}
        actionProps={actionProps}
        onPress={
          !groupId && botId && peerBotId !== botId
            ? () => onOpenPeerChat({ peerBotId, peerBotName: peer ?? t`Bot` })
            : undefined
        }
      />
    );
  }
  const channelMessage = message.blocks.find(
    (block): block is Extract<MessageBlock, { kind: "channel_message" }> =>
      block.kind === "channel_message",
  );
  if (channelMessage) {
    const Surface = surfaceGestures ? View : Pressable;
    return (
      <Surface
        {...actionProps}
        accessible
        onLongPress={surfaceGestures ? undefined : actionProps.onLongPress}
        style={{ width: "100%", paddingVertical: 4, alignItems: "center" }}
      >
        <Text style={{ color: tokens.mutedForeground, fontSize: 12, textAlign: "center" }}>
          {messagingProviderLabel(channelMessage.provider, channelMessage.transport)}
        </Text>
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5, textAlign: "center" }}>
          {channelMessage.fromLabel}: {channelMessage.text}
        </Text>
      </Surface>
    );
  }
  const [first] = message.blocks;
  if (first?.kind === "model_change" && message.blocks.length === 1) {
    return (
      <Pressable {...actionProps} style={{ width: "100%", paddingVertical: 4 }}>
        <Text
          style={{
            color: tokens.mutedForeground,
            textAlign: "center",
            ...typeScale.caption,
          }}
        >
          {modelChangeLabel(first.name)}
        </Text>
      </Pressable>
    );
  }
  const routineEvents = message.blocks.filter(
    (block): block is RoutineEventBlock => block.kind === "routine_event",
  );
  if (routineEvents.length > 0 && routineEvents.length === message.blocks.length) {
    return (
      <RoutineEventRows blocks={routineEvents} botId={message.botId} actionProps={actionProps} />
    );
  }
  const inlineCardCount = appConnectBlocks.length + mcpApprovalBlocks.length;
  if (inlineCardCount > 0 && inlineCardCount === message.blocks.length) {
    return (
      <View style={{ gap: 8, width: "100%" }}>
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            threadId={message.threadId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
        {mcpApprovalBlocks.map((block) => (
          <McpApprovalCard
            key={block.serverId}
            botId={cardBotId}
            threadId={message.threadId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const askBlock = message.blocks.find(
    (block) => block.kind === "ask" && Boolean(block.actions?.length),
  );
  if (askBlock?.kind === "ask" && askBlock.actions?.length) {
    const question = isQuestionAskBlock(askBlock);
    const answered = askBlock.status === "answered";
    const answeredQuestion = question && answered;
    const hideAnswerStatus =
      separateAnswers?.has(askBlock) || (answeredQuestion && Boolean(askBlock.answer?.trim()));
    return (
      <View style={{ gap: 8, width: "100%" }}>
        {isSettledApproval(askBlock) ? (
          <SettledApprovalRow
            askBlock={askBlock}
            statusLabel={formatApprovalAnswer(askBlock.answer, askBlock.actions, true)}
            tokens={tokens}
            actionProps={actionProps}
          />
        ) : (
          <View
            style={{
              // No percentage width: the iOS menu host has no definite width to resolve it against.
              maxWidth: 576,
              borderRadius: 18,
              backgroundColor: askBlock.outgoingDraft ? undefined : tokens.card,
              paddingHorizontal: askBlock.outgoingDraft ? 0 : 16,
              paddingVertical: askBlock.outgoingDraft ? 0 : 14,
            }}
          >
            {askBlock.outgoingDraft ? (
              <OutgoingDraftCard
                block={askBlock}
                messageId={message.id}
                runId={message.runId}
                target={artifactTarget}
                canAnswer={canAnswer}
              />
            ) : isUndoableChange(askBlock) ? (
              <ChangeUndo block={askBlock} />
            ) : (
              <>
                {askBlock.text ? (
                  <AskTitle
                    block={askBlock}
                    muted={answeredQuestion}
                    textProps={actionProps}
                    onAnswer={
                      canAnswer && onAnswer ? (answer) => onAnswer(message, answer) : undefined
                    }
                  />
                ) : null}
                {askBlock.emailEnvelope ? (
                  <EmailApprovalDetail block={askBlock} />
                ) : askBlock.routineUpdate ? (
                  <RoutineApprovalDetail review={askBlock.routineUpdate} />
                ) : askBlock.receipt ? (
                  <AskReceiptView receipt={askBlock.receipt} />
                ) : askBlock.detail && askDetailIsMarkdown(askBlock) ? (
                  <View style={{ marginTop: askBlock.text ? 8 : 0 }}>
                    <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
                      {askBlock.detail}
                    </ChatMarkdown>
                  </View>
                ) : askBlock.detail ? (
                  <Text
                    {...(askBlock.text ? {} : actionProps)}
                    style={{
                      color:
                        askBlock.detailFormat === "text" && !answeredQuestion
                          ? tokens.foreground
                          : tokens.mutedForeground,
                      marginTop: askBlock.text ? 8 : 0,
                      // Commands and an approval's tool arguments read as code; a bot's own note
                      // under its question reads at the size of the question and its options.
                      ...(askBlock.detailFormat === "code" ||
                      (!askBlock.detailFormat && askBlock.approvalEffectId)
                        ? { ...typeScale.caption, fontFamily: "Menlo" }
                        : typeScale.body),
                    }}
                  >
                    {askBlock.detail}
                  </Text>
                ) : null}
                {question && (answered || canAnswer) ? (
                  <AskActions
                    actions={askOptions(askBlock)}
                    approval={false}
                    disabled={answered}
                    selectedAnswer={answered ? askBlock.answer : undefined}
                    answerIsSeparate={separateAnswers?.has(askBlock)}
                    accessibilityActions={actionProps.accessibilityActions}
                    onAccessibilityAction={actionProps.onAccessibilityAction}
                    onAnswer={(answer) => onAnswer(message, answer)}
                  />
                ) : null}
                {hideAnswerStatus ? null : answered ? (
                  <Text
                    {...actionProps}
                    style={{
                      color:
                        question || askBlock.answer === "deny"
                          ? tokens.mutedForeground
                          : tokens.success,
                      marginTop: 12,
                      ...typeScale.secondary,
                      fontWeight: fontWeight.medium,
                    }}
                  >
                    {askBlock.expired
                      ? t`Expired`
                      : askBlock.instructionUpdate
                        ? askBlock.answer === "deny"
                          ? t`Dismissed`
                          : t`Allowed once`
                        : formatApprovalAnswer(
                            askBlock.answer,
                            askBlock.actions,
                            isApprovalAskBlock(askBlock),
                          )}
                  </Text>
                ) : question && canAnswer ? null : canAnswer && onAnswer ? (
                  <AskActions
                    actions={askBlock.actions}
                    site={askBlock.site}
                    approval={isApprovalAskBlock(askBlock)}
                    instructions={askBlock.instructionUpdate?.after}
                    routineUpdate={Boolean(askBlock.routineUpdate)}
                    emailEnvelope={Boolean(askBlock.emailEnvelope)}
                    accessibilityActions={actionProps.accessibilityActions}
                    onAccessibilityAction={actionProps.onAccessibilityAction}
                    onAnswer={(answer) => onAnswer(message, answer)}
                  />
                ) : (
                  <Text
                    {...actionProps}
                    style={{ color: tokens.mutedForeground, marginTop: 12, ...typeScale.caption }}
                  >
                    {t`No longer active`}
                  </Text>
                )}
              </>
            )}
          </View>
        )}
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            threadId={message.threadId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
        {mcpApprovalBlocks.map((block) => (
          <McpApprovalCard
            key={block.serverId}
            botId={cardBotId}
            threadId={message.threadId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const attachments = attachmentGroups(message.blocks);
  if (attachments.length > 0) {
    const caption = blockText({
      ...message,
      blocks: message.blocks.filter(
        (block) => block.kind === "text" || block.kind === "point_source",
      ),
    });
    const attachmentActions = { ...actionProps, onPressIn: attachmentSwipe?.onPressIn };
    const hasInlineImages = attachments.some(
      (group) => group.kind === "pictures" || isInlineImageBlock(group.attachment),
    );
    const bubbleStyle = {
      maxWidth: "100%",
      borderRadius: 20,
      backgroundColor: outgoing ? tokens.chatUser : (tint ?? tokens.muted),
      paddingHorizontal: 14,
      paddingVertical: 12,
      gap: 8,
    } as const;
    return (
      <View
        onMoveShouldSetResponderCapture={attachmentSwipe?.onMoveShouldSetResponderCapture}
        style={hasInlineImages ? { maxWidth: "100%", gap: 8 } : bubbleStyle}
      >
        {speakerLabel || caption || quoteLines ? (
          <View style={hasInlineImages ? bubbleStyle : undefined}>
            {speakerLabel}
            {quoteLines}
            {caption ? (
              <MessageCaption
                role={message.role}
                received={!outgoing}
                text={caption}
                tokens={tokens}
                colorScheme={colorScheme}
                streaming={message.id.startsWith("progress:")}
              />
            ) : null}
          </View>
        ) : null}
        {attachments.map((group) =>
          group.kind === "pictures" ? (
            <ImageAttachmentDeck
              key={`stack-${group.index}`}
              threadTarget={artifactTarget}
              images={group.pictures}
              onOpen={onPreviewImage}
              actionProps={attachmentActions}
              maxWidth={imageStackMaxWidth}
            />
          ) : (
            <View
              key={`${group.attachment.artifactId ?? group.attachment.name ?? group.attachment.kind}-${group.index}`}
              style={
                hasInlineImages && !isInlineImageBlock(group.attachment) ? bubbleStyle : undefined
              }
            >
              {group.attachment.kind === "image" ? (
                isInlineImageBlock(group.attachment) ? (
                  <InlineImageAttachment
                    threadTarget={artifactTarget}
                    artifactId={group.attachment.artifactId}
                    name={group.attachment.name ?? t`Image`}
                    mimeType={group.attachment.mimeType ?? "image/png"}
                    labelColor={outgoing ? tokens.chatUserForeground : tokens.foreground}
                    pressableProps={attachmentActions}
                    onOpen={() =>
                      onPreviewImage({
                        artifactId: group.attachment.artifactId!,
                        name: group.attachment.name ?? t`Image`,
                        mimeType: group.attachment.mimeType ?? "image/png",
                      })
                    }
                  />
                ) : (
                  <Pressable
                    {...attachmentActions}
                    onPress={() =>
                      group.attachment.artifactId
                        ? void openMobileArtifact(
                            artifactTarget,
                            group.attachment.artifactId,
                            group.attachment.name ?? t`Image`,
                            group.attachment.mimeType ?? "image/png",
                          ).catch((err) =>
                            Alert.alert(t`Could not open image`, errorText(err, t`Try again.`)),
                          )
                        : undefined
                    }
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <NativeSymbol
                        ios="photo"
                        android="image-outline"
                        size={16}
                        color={outgoing ? tokens.chatUserForeground : tokens.foreground}
                      />
                      <Text
                        style={{
                          color: outgoing ? tokens.chatUserForeground : tokens.foreground,
                          fontSize: 15,
                        }}
                      >
                        {t`Image`}
                      </Text>
                    </View>
                  </Pressable>
                )
              ) : group.attachment.artifactId &&
                isAttachmentAudioMimeType(group.attachment.mimeType ?? "") ? (
                <AudioAttachment
                  pressableProps={attachmentActions}
                  target={artifactTarget}
                  artifactId={group.attachment.artifactId}
                  name={group.attachment.name ?? t`File`}
                  mimeType={group.attachment.mimeType!}
                  labelColor={outgoing ? tokens.chatUserForeground : undefined}
                />
              ) : (
                <AttachmentFile
                  attachment={group.attachment}
                  target={artifactTarget}
                  color={outgoing ? tokens.chatUserForeground : tokens.foreground}
                  secondaryColor={outgoing ? tokens.chatUserForeground : tokens.mutedForeground}
                  pressableProps={attachmentActions}
                  onPreviewFile={onPreviewFile}
                />
              )}
            </View>
          ),
        )}
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            threadId={message.threadId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
        {mcpApprovalBlocks.map((block) => (
          <McpApprovalCard
            key={block.serverId}
            botId={cardBotId}
            threadId={message.threadId}
            messageId={message.id}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const segments = messagePresentationSegments(message.blocks);
  if (quoteLines && !segments.length) segments.push({ kind: "content", blocks: [] });
  const firstContent = segments.findIndex((segment) => segment.kind === "content");
  const choiceBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "choice" }> => block.kind === "choice",
  );
  const computerBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "computer" }> => block.kind === "computer",
  );
  const setupBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "import_setup" }> =>
      block.kind === "import_setup",
  );
  return (
    <View style={{ gap: 8, width: "100%" }}>
      {segments.map((segment, index) => (
        <MessageTextCard
          key={`${message.id}-content-${index}`}
          quoteLines={index === firstContent ? quoteLines : undefined}
          message={{ ...message, blocks: segment.blocks }}
          outgoing={outgoing}
          speaker={index === firstContent ? speakerLabel : undefined}
          tint={tint}
          actionProps={actionProps}
          surfaceGestures={surfaceGestures}
          userBubble={userBubble}
        />
      ))}
      {choiceBlocks.map((block, index) => (
        <ChoiceCard
          key={`choice-${index}`}
          botId={cardBotId}
          block={block}
          onDismissed={onChoiceDismissed ? () => onChoiceDismissed(block.question) : undefined}
          accessibilityActions={actionProps.accessibilityActions}
          onAccessibilityAction={actionProps.onAccessibilityAction}
        />
      ))}
      {computerBlocks.map((block, index) => (
        <ComputerCard
          key={`computer-${index}`}
          block={block}
          botId={computerBotId}
          canRelease={canAnswer}
          runId={message.runId}
          onOpen={
            computerBotId ? () => onOpenComputer(computerBotId, speaker ?? t`Bot`) : undefined
          }
          accessibilityActions={actionProps.accessibilityActions}
          onAccessibilityAction={actionProps.onAccessibilityAction}
        />
      ))}
      {appConnectBlocks.map((block, index) => (
        <AppConnectCard
          key={`${block.provider}-${index}`}
          botId={cardBotId}
          threadId={message.threadId}
          messageId={message.id}
          block={block}
          accessibilityActions={actionProps.accessibilityActions}
          onAccessibilityAction={actionProps.onAccessibilityAction}
        />
      ))}
      {setupBlocks.map((block, index) => (
        <ImportSetupCard
          key={`import-setup-${index}`}
          botId={cardBotId}
          botName={speaker}
          block={block}
          accessibilityActions={actionProps.accessibilityActions}
          onAccessibilityAction={actionProps.onAccessibilityAction}
        />
      ))}
    </View>
  );
});

function AgentEventLabel({
  label,
  detail,
  expanded,
  onToggle,
  actionProps,
}: {
  label: string;
  detail?: string;
  expanded: boolean;
  onToggle: () => void;
  actionProps: MessageActionProps;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const { t } = useLingui();
  return (
    <Pressable
      {...actionProps}
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityLabel={expanded ? t`Hide ${label}` : t`Show ${label}`}
      style={{ width: "100%", paddingVertical: 4, alignItems: "center" }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <NativeSymbol
          ios="arrow.left.arrow.right"
          android="swap-horizontal"
          size={12}
          color={tokens.mutedForeground}
        />
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5, textAlign: "center" }}>
          {label}
        </Text>
      </View>
      {expanded && detail ? (
        <View
          style={{
            width: "100%",
            marginTop: 6,
            borderRadius: 14,
            backgroundColor: tokens.card,
            paddingHorizontal: 14,
            paddingVertical: 10,
          }}
        >
          <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
            {detail}
          </ChatMarkdown>
        </View>
      ) : null}
    </Pressable>
  );
}

function EmailApprovalDetail({ block }: { block: Extract<MessageBlock, { kind: "ask" }> }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [open, setOpen] = useState(false);
  const email = emailApprovalContent(block.detail ?? "", open);
  return (
    <View style={{ gap: 6, marginTop: 8 }}>
      {(["to", "cc"] as const).map((field) =>
        block.emailEnvelope?.[field].length ? (
          <View key={field} style={{ flexDirection: "row", gap: 12 }}>
            <Text style={{ ...typeScale.body, color: tokens.mutedForeground, width: 30 }}>
              {field === "to" ? t`To` : t`Cc`}
            </Text>
            <View style={{ flex: 1 }}>
              {block.emailEnvelope[field].map((address, index) => (
                <Text
                  key={`${address}-${index}`}
                  style={{ ...typeScale.body, color: tokens.foreground }}
                >
                  {address}
                  {block.emailRecipients?.includes(address) ? (
                    <Text style={{ color: tokens.mutedForeground }}> {t`New`}</Text>
                  ) : null}
                </Text>
              ))}
            </View>
          </View>
        ) : null,
      )}
      {email.subject ? (
        <Text
          style={{
            ...typeScale.body,
            color: tokens.foreground,
            fontWeight: fontWeight.medium,
            marginTop: 8,
          }}
        >
          {email.subject}
        </Text>
      ) : null}
      <Text style={{ ...typeScale.body, color: tokens.foreground }}>{email.body}</Text>
      {email.long ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen(!open)}
        >
          <Text style={{ ...typeScale.body, color: tokens.mutedForeground }}>
            {open ? t`Show less` : t`Show more`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
