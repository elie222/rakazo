import { Trans, useLingui } from "@lingui/react/macro";
import { useDismissOnModelChange } from "@rakazo/chat-ui/hooks";
import type {
  AgentSkillCatalogEntry,
  Bot,
  Group,
  ThreadMessage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import type { SlashActionId } from "@rakazo/core";
import {
  activeModelCredential,
  chatThreadKey,
  effectiveBotModelKey,
  isDiagnoseCommand,
  messageAuthorName,
  normalizeRunError,
  promptCacheReplyAt,
  runErrorOffersModelFallback,
  shownBotThreadId,
  sideChatQuestion,
} from "@rakazo/core";
import { Button, toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ErrorBoundary } from "../../../components/ErrorBoundary";
import { forwardComposerOffers } from "../../../lib/composer/composer-draft";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { lazyComponent } from "../../../lib/platform/preload-recovery";
import { useSpaceQueries } from "../../../lib/query/query";
import { useMemberLimits } from "../../../lib/spaces/space-policy";
import type { Panel } from "../right-panel-state";
import type { SettingsSection } from "../shell-overlay-url";
import { Composer } from "./composer";
import { DiagnoseReply } from "./diagnose-reply";
import type { useComposerActions } from "./use-composer-actions";
import { useModelSignInRecovery } from "./use-model-sign-in-recovery";

const ComposerModelPicker = lazyComponent(() =>
  import("./composer-model-picker").then((module) => module.ComposerModelPicker),
);

type ComposerProps = ComponentProps<typeof Composer>;

/** The side chat reads one bot's chat; a group has no single bot to ask yet. */
const GROUP_HIDDEN_SLASH_ACTIONS: readonly SlashActionId[] = ["side-chat"];

/** The open chat's composer, under the transcript, with the teaching notice above it. */
export const ChatComposerArea = memo(function ChatComposerArea({
  composer,
  inGroup,
  groupId,
  active,
  activeGroup,
  activeSnapshot,
  meId,
  memberName,
  recordingSkill,
  spacePaused = false,
  running,
  enterToSend,
  sendColors,
  modelPicker,
  onBotSaved,
  phoneCallsEnabled,
  voiceCall,
  dictationTranscribe,
  artifactTarget,
  mentionTargets,
  agentSkills,
  onMentionOpen,
  onSlashOpen,
  openSettings,
  openChatSettings,
  startSideChat,
  setPanel,
  onDismissPanel,
  setModelFocusRequest,
}: {
  composer: ReturnType<typeof useComposerActions>;
  inGroup: boolean;
  groupId: string | undefined;
  active: Bot | undefined;
  activeGroup: Group | undefined;
  activeSnapshot: ThreadSnapshot | null;
  meId: string | undefined;
  memberName: (botId: string | undefined) => string | undefined;
  recordingSkill: boolean;
  /** The Space the chat belongs to is paused: its bots take no new messages. */
  spacePaused?: boolean;
  running: boolean;
  enterToSend: boolean;
  sendColors: ComposerProps["sendColors"];
  /** The model picker's keyboard state, or null when the composer shows no model. */
  modelPicker: Omit<
    ComponentProps<typeof ComposerModelPicker>,
    "bot" | "disabled" | "lastReplyAt" | "onSaved" | "onConnect" | "onConnectProvider"
  > | null;
  onBotSaved: (bot: Bot) => void;
  phoneCallsEnabled: boolean;
  voiceCall: ComposerProps["voiceCall"];
  dictationTranscribe: boolean | undefined;
  artifactTarget: ArtifactTarget;
  mentionTargets: ComposerProps["mentionTargets"];
  agentSkills: AgentSkillCatalogEntry[];
  onMentionOpen?: () => void;
  onSlashOpen: () => void;
  openSettings: (
    section: SettingsSection,
    spaceId?: string | null,
    provider?: string | null,
  ) => void;
  openChatSettings: (kind: "bot" | "group", id: string) => void;
  startSideChat?: (question: string, clientNonce?: string) => Promise<boolean>;
  setPanel: (panel: Panel) => void;
  onDismissPanel?: ComposerProps["onDismissPanel"];
  setModelFocusRequest: (request: number) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const hasBotError = !inGroup && Boolean(composer.displayedRunError);
  const credentials = useQuery({
    ...queries.models.credentials.queryOptions(),
    enabled: hasBotError,
  }).data;
  const me = useQuery({ ...queries.me.queryOptions(), enabled: hasBotError }).data;
  const [diagnosing, setDiagnosing] = useState(false);
  const lockedModel = useMemberLimits().model;
  const failedRun = activeSnapshot?.run;
  const openModelsProvider = useCallback(
    (provider: string) => openSettings("models", null, provider),
    [openSettings],
  );
  const modelSignIn = useModelSignInRecovery(
    composer.displayedRunError,
    // Only the run's owner can renew the sign-in it used.
    failedRun?.userId === meId ? composer.displayedRunErrorId : null,
    openModelsProvider,
  );
  const activeCredential = useMemo(
    () => (inGroup ? null : activeModelCredential({ bot: active, me, credentials })),
    [inGroup, active, me, credentials],
  );
  const modelConnection = useMemo(
    () =>
      activeCredential
        ? {
            authKind: activeCredential.authKind,
            onOpen: () => openModelsProvider(activeCredential.id),
          }
        : null,
    [activeCredential, openModelsProvider],
  );
  const activeModelKey = inGroup ? "" : effectiveBotModelKey(active, me);
  useDismissOnModelChange({
    botId: inGroup ? undefined : active?.id,
    runId: composer.displayedRunErrorId,
    modelKey: activeModelKey,
    shouldDismiss: Boolean(
      composer.displayedRunError &&
        runErrorOffersModelFallback(normalizeRunError(composer.displayedRunError)),
    ),
    onDismiss: composer.dismissComposerError,
  });
  const showModelPicker = Boolean(
    modelPicker && active && !inGroup && !composer.pointAsk && !lockedModel,
  );
  const modelPickerOnOpenChange = modelPicker?.onOpenChange;
  const openComposerModelPicker = useMemo(
    () => (showModelPicker ? () => modelPickerOnOpenChange?.(true) : undefined),
    [showModelPicker, modelPickerOnOpenChange],
  );
  const failedRunOwned = failedRun?.userId === meId;
  const retryRun = composer.retryRun;
  const modelFallback = useMemo(
    () =>
      showModelPicker && active && failedRunOwned && retryRun
        ? { bot: active, onBotSaved, onRetryRun: retryRun }
        : null,
    [showModelPicker, active, failedRunOwned, onBotSaved, retryRun],
  );
  const chatKey = inGroup ? `group:${groupId}` : `bot:${active?.id}`;
  // A bot that moves this person between its shared and private chats leaves each its own draft.
  const point = composer.pointAsk;
  const draftKey = inGroup
    ? chatKey
    : chatThreadKey(chatKey, shownBotThreadId(active?.id, activeSnapshot, active?.threadId));
  const acceptsOffers = !point && !composer.sideThreadId;
  useEffect(
    () => (acceptsOffers ? forwardComposerOffers(chatKey, draftKey) : undefined),
    [chatKey, draftKey, acceptsOffers],
  );
  const activeNameForAuthor = active?.name;
  const authorOf = useCallback(
    (message: ThreadMessage) =>
      messageAuthorName(message, meId, (botId) => memberName(botId) ?? activeNameForAuthor, {
        you: t`You`,
        bot: t`Bot`,
      }),
    [meId, memberName, activeNameForAuthor, t],
  );
  const failedBotId = inGroup && composer.displayedRunError ? activeSnapshot?.run?.botId : null;
  const openModels = useCallback(() => {
    // A group's failed run belongs to one member; change that bot's model.
    if (active && !inGroup) {
      setPanel("settings");
      setModelFocusRequest(Date.now());
    } else if (failedBotId) {
      openChatSettings("bot", failedBotId);
      setModelFocusRequest(Date.now());
    } else openSettings("models");
  }, [
    active,
    inGroup,
    failedBotId,
    setPanel,
    setModelFocusRequest,
    openChatSettings,
    openSettings,
  ]);
  const openConnections = useCallback(() => openSettings("models"), [openSettings]);
  const openBilling = useCallback(() => openSettings("billing"), [openSettings]);
  const sendStateRef = useRef({
    composer,
    inGroup,
    active,
    startSideChat,
    replyTarget: composer.replyTarget,
    t,
  });
  sendStateRef.current = {
    composer,
    inGroup,
    active,
    startSideChat,
    replyTarget: composer.replyTarget,
    t,
  };
  const sendMessage: ComposerProps["onSend"] = useCallback(async (text, ...rest) => {
    const current = sendStateRef.current;
    if (isDiagnoseCommand(text) && !current.composer.activePendingAttachments.length) {
      setDiagnosing(true);
      return true;
    }
    const question = current.inGroup || !current.active ? null : sideChatQuestion(text);
    if (question === null) return current.composer.sendMessage(text, ...rest);
    if (!current.startSideChat) {
      toast.error(current.t`Send a message before starting a side chat.`);
      return false;
    }
    if (
      current.composer.activePendingAttachments.length ||
      current.replyTarget ||
      current.composer.replyQuotes.length
    ) {
      toast.error(current.t`Open Side chat first to attach files or reply.`);
      return false;
    }
    return current.startSideChat(question, rest[1]);
  }, []);
  const removeQuote = composer.removeQuote;
  const setQuoteComment = composer.setQuoteComment;
  const quoteActions = useMemo(
    () => ({
      authorOf,
      remove: removeQuote,
      comment: setQuoteComment,
    }),
    [authorOf, removeQuote, setQuoteComment],
  );
  const handleSlashAction = useCallback(
    (action: SlashActionId) => {
      if (action === "diagnose") {
        setDiagnosing(true);
        return;
      }
      if (action === "side-chat") {
        void startSideChat?.("");
        return;
      }
      if (action === "chat-settings") {
        setPanel(inGroup ? "group-settings" : "settings");
        return;
      }
      if (action === "settings-general") {
        openSettings("general");
        return;
      }
      if (action === "settings-usage") {
        openSettings("usage");
      }
    },
    [startSideChat, setPanel, inGroup, openSettings],
  );
  const lastReplyAt = useMemo(() => promptCacheReplyAt(activeSnapshot), [activeSnapshot]);
  const modelPickerElement = useMemo(
    () =>
      modelPicker && active && !inGroup && !point && !lockedModel ? (
        <ErrorBoundary
          fallback={
            <Button
              type="button"
              variant="link"
              disabled={recordingSkill}
              onClick={openModels}
              className="h-auto p-0 text-label text-muted-foreground"
            >
              {t`Change model`}
            </Button>
          }
        >
          <Suspense fallback={null}>
            <ComposerModelPicker
              bot={active}
              disabled={recordingSkill}
              lastReplyAt={lastReplyAt}
              {...modelPicker}
              onConnect={openConnections}
              onConnectProvider={openModelsProvider}
              onSaved={onBotSaved}
            />
          </Suspense>
        </ErrorBoundary>
      ) : undefined,
    [
      modelPicker,
      active,
      inGroup,
      point,
      lockedModel,
      recordingSkill,
      lastReplyAt,
      openModels,
      t,
      openConnections,
      openModelsProvider,
      onBotSaved,
    ],
  );
  if (!active && !activeGroup) return null;
  const { replyTarget } = composer;
  const replyTargetName = replyTarget ? authorOf(replyTarget) : undefined;
  const pointProps = point?.composerProps?.(point.state, point.active, active, inGroup);
  return (
    // Let messages continue behind the composer's rounded top corners.
    <div className={point ? "relative" : "pointer-events-none relative z-30 -mt-7"}>
      {diagnosing && (
        <DiagnoseReply
          target={{
            ...(inGroup
              ? { groupId }
              : { botId: active?.id, sideThreadId: composer.sideThreadId ?? undefined }),
            expectedThreadId: composer.sideThreadId ?? activeSnapshot?.threadId,
            messageId: replyTarget?.id,
          }}
          onClose={() => setDiagnosing(false)}
        />
      )}
      {recordingSkill ? (
        <div className="pointer-events-auto bg-background px-6 pb-2 text-center text-body-sm text-destructive">
          <Trans>Teaching in progress. Stop teaching before sending a new message.</Trans>
        </div>
      ) : spacePaused ? (
        <div className="pointer-events-auto bg-background px-6 pb-2 text-center text-body-sm text-muted-foreground">
          <Trans>This space is paused, so its bots take no new messages.</Trans>
        </div>
      ) : null}
      <Composer
        key={draftKey}
        draftKey={point ? "" : draftKey}
        groupMembers={inGroup ? (activeSnapshot?.members ?? activeGroup?.members ?? []) : undefined}
        {...pointProps}
        enterToSend={enterToSend}
        sendColors={sendColors}
        modelPicker={modelPickerElement}
        activeName={inGroup ? (activeGroup?.name ?? activeSnapshot?.groupName) : active?.name}
        running={running}
        disabled={spacePaused || recordingSkill || pointProps?.disabled}
        pendingAttachments={composer.activePendingAttachments}
        attachmentNotice={composer.attachmentNotice}
        sendError={composer.sendError}
        imageConfirmation={composer.imageConfirmation}
        onDraftEdited={composer.clearImageConfirmation}
        onOpenModels={openModels}
        onOpenConnections={openConnections}
        onOpenBilling={openBilling}
        runError={composer.displayedRunError}
        runErrorId={composer.displayedRunErrorId}
        modelSignIn={modelSignIn}
        modelConnection={modelConnection}
        modelFallback={modelFallback}
        onSwitchModel={openComposerModelPicker}
        onRunErrorPresented={composer.handleRunErrorPresented}
        onDismissError={composer.dismissComposerError}
        onRetryRun={composer.retryRun}
        sending={composer.sending || composer.stopping}
        stopping={composer.stopping}
        fileInputRef={composer.fileInputRef}
        onAttachmentPick={composer.onAttachmentPick}
        onRemoveAttachment={composer.removeAttachment}
        onSend={sendMessage}
        onStop={composer.stopRun}
        onDismissPanel={onDismissPanel}
        phoneCallsEnabled={phoneCallsEnabled}
        voiceCall={point ? undefined : voiceCall}
        dictationTranscribe={dictationTranscribe}
        artifactTarget={artifactTarget}
        replyTarget={replyTarget}
        replyQuotes={composer.replyQuotes}
        quoteActions={quoteActions}
        replyTargetName={replyTargetName}
        onClearReply={composer.clearReply}
        mentionTargets={mentionTargets}
        agentSkills={agentSkills}
        onMentionOpen={onMentionOpen}
        onSlashOpen={onSlashOpen}
        hiddenSlashActions={!startSideChat ? GROUP_HIDDEN_SLASH_ACTIONS : undefined}
        onSlashAction={handleSlashAction}
      />
    </div>
  );
});
