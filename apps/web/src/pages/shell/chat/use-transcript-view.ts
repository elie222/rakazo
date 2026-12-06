import type { Bot, Group, ThreadMessage } from "@rakazo/contracts";
import {
  activeThreadRuns,
  answerableAskMessageIds,
  dismissableAskMessageIds,
  foldPeerReplies,
  isActive,
  isRunWorking,
  peerExchangeLines,
  projectBotMentions,
  projectMessageReactions,
  threadWindowMessages,
  workingRoutineName,
} from "@rakazo/core";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import { useCallback, useMemo } from "react";
import { messageHasVisibleBlocks } from "../../../lib/chat/tool-activity-view";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { projectPageCards } from "../../../lib/pages/page-cards";
import { FALLBACK_BOT_COLOR } from "./chat-shared";
import { resolveTranscriptMemberName as groupTranscriptMemberName } from "./transcript-member-name";
import type { ThreadState } from "./use-thread-state";

/** Projects stored messages to the visible rows drawn on web (matching Transcript's pipeline). */
export function projectVisibleWebMessages(
  messages: readonly ThreadMessage[],
  showToolActivity: boolean,
): ThreadMessage[] {
  const peerTranscript = foldPeerReplies(messages, { includePeerReceipts: true });
  const mentionView = projectBotMentions(peerTranscript.messages);
  const pageView = projectPageCards(mentionView.visibleMessages);
  const reactionView = projectMessageReactions(pageView.visibleMessages);
  const visibleReceipts = reactionView.visibleMessages.filter(
    (message) =>
      messageHasVisibleBlocks(message.blocks, showToolActivity) || Boolean(message.replyQuotes),
  );
  const exchanges = peerExchangeLines({ ...peerTranscript, messages: visibleReceipts });
  return visibleReceipts.filter(
    (message) => !exchanges.lineOf.has(message.id) || exchanges.lines.has(message.id),
  );
}

/** What the open chat's transcript shows: its snapshot, the runs working in it, and who is who. */
export function useTranscriptView({
  thread,
  inGroup,
  groupId,
  active,
  activeGroup,
  bots,
  archivedBots,
  meId,
}: {
  thread: Pick<ThreadState, "snapshot" | "newerCursor" | "showingCached">;
  inGroup: boolean;
  groupId: string | undefined;
  active: Bot | undefined;
  activeGroup: Group | undefined;
  bots: Bot[];
  archivedBots: Bot[];
  meId: string | undefined;
}) {
  const { snapshot, newerCursor, showingCached } = thread;
  const activeSnapshot = inGroup
    ? snapshot?.groupId === groupId
      ? snapshot
      : null
    : snapshot?.botId === active?.id
      ? snapshot
      : null;
  const currentRuns = activeThreadRuns(activeSnapshot);
  const answerableAskIds = useMemo(
    () => answerableAskMessageIds(activeSnapshot, meId),
    [activeSnapshot, meId],
  );
  const dismissableAskIds = useMemo(
    () => dismissableAskMessageIds(activeSnapshot, meId),
    [activeSnapshot, meId],
  );
  const workingRuns = currentRuns.filter((run) => isRunWorking(run.status));
  const windowedMessages = useMemo(
    () => threadWindowMessages(activeSnapshot?.messages ?? [], newerCursor),
    [activeSnapshot?.messages, newerCursor],
  );
  const transcript = useMemo(
    () => foldPeerReplies(windowedMessages, { includePeerReceipts: true }),
    [windowedMessages],
  );
  const artifactTarget = useMemo<ArtifactTarget>(
    () => (inGroup ? { groupId: groupId ?? "" } : { botId: active?.id ?? "" }),
    [active?.id, groupId, inGroup],
  );
  const transcriptMembers = activeSnapshot?.members ?? activeGroup?.members;
  const resolveBot = useCallback(
    (botId: string) => {
      const bot = bots.find((candidate) => candidate.id === botId);
      if (bot) return bot;
      return transcriptMembers?.find((member) => member.botId === botId);
    },
    [bots, transcriptMembers],
  );
  const workingBots: GroupAvatarMember[] = workingRuns.map((run) => {
    const bot = resolveBot(run.botId);
    return {
      botId: run.botId,
      color: bot?.color ?? FALLBACK_BOT_COLOR,
      avatarSet: bot?.avatarSet,
      name: bot?.name,
      status: run.status,
    };
  });
  const resolveMemberName = useCallback(
    (botId: string | undefined) =>
      groupTranscriptMemberName({
        botId,
        members: transcriptMembers,
        bots,
        archivedBots,
      }),
    [archivedBots, bots, transcriptMembers],
  );
  return {
    activeSnapshot,
    transcript,
    artifactTarget,
    composerRunning: currentRuns.some((run) => isActive(run.status)),
    resolveBot,
    resolveMemberName,
    /** What the transcript draws from the open chat's snapshot. */
    transcriptProps: {
      transcript,
      artifactTarget,
      olderCursor: activeSnapshot?.olderCursor ?? null,
      newerCursor,
      showingCached,
      answerableAskIds,
      dismissableAskIds,
      running: workingRuns.length > 0,
      workingBots,
      workingRoutine: workingRoutineName(workingRuns),
      memberName: resolveMemberName,
      peerBot: resolveBot,
    },
  };
}
