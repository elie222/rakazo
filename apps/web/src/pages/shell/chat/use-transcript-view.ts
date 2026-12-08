import type { Bot, Group } from "@rakazo/contracts";
import {
  activeThreadRuns,
  allThreadViewMessages,
  answerableAskMessageIds,
  dismissableAskMessageIds,
  foldPeerReplies,
  isActive,
  isRunWorking,
  visibleThreadMessages,
  visibleThreadOlderCursor,
  workingRoutineName,
} from "@rakazo/core";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import { useCallback, useMemo } from "react";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { FALLBACK_BOT_COLOR } from "./chat-shared";
import { resolveTranscriptMemberName as groupTranscriptMemberName } from "./transcript-member-name";
import type { ThreadState } from "./use-thread-state";

/** What the open chat's transcript shows: its view, the runs working in it, and who is who. */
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
  thread: Pick<ThreadState, "view" | "leaveHistory">;
  inGroup: boolean;
  groupId: string | undefined;
  active: Bot | undefined;
  activeGroup: Group | undefined;
  bots: Bot[];
  archivedBots: Bot[];
  meId: string | undefined;
}) {
  const { view, leaveHistory } = thread;
  const activeView = inGroup
    ? view?.live.groupId === groupId
      ? view
      : null
    : view?.live.botId === active?.id
      ? view
      : null;
  const activeSnapshot = activeView?.live ?? null;
  const viewingHistory = Boolean(activeView?.jumpedWindow);
  const currentRuns = activeThreadRuns(activeSnapshot);
  const displayedMessages = useMemo(() => visibleThreadMessages(activeView), [activeView]);
  const allMessages = useMemo(() => allThreadViewMessages(activeView), [activeView]);
  const askSnapshot = useMemo(
    () =>
      activeSnapshot && viewingHistory
        ? { ...activeSnapshot, messages: [...allMessages] }
        : activeSnapshot,
    [activeSnapshot, allMessages, viewingHistory],
  );
  const answerableAskIds = useMemo(
    () => answerableAskMessageIds(askSnapshot, meId),
    [askSnapshot, meId],
  );
  const dismissableAskIds = useMemo(
    () => dismissableAskMessageIds(askSnapshot, meId),
    [askSnapshot, meId],
  );
  const workingRuns = currentRuns.filter((run) => isRunWorking(run.status));
  const transcript = useMemo(
    () => foldPeerReplies(displayedMessages, { includePeerReceipts: true }),
    [displayedMessages],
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
    activeView,
    activeSnapshot,
    transcript,
    artifactTarget,
    composerRunning: currentRuns.some((run) => isActive(run.status)),
    resolveBot,
    resolveMemberName,
    /** What the transcript draws from the open chat's view. */
    transcriptProps: {
      transcript,
      artifactTarget,
      olderCursor: visibleThreadOlderCursor(activeView),
      viewingHistory,
      viewingCachedSnapshot: activeView?.source === "cached",
      newerMessages: viewingHistory ? activeView?.live.messages : undefined,
      onLeaveHistory: leaveHistory,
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
