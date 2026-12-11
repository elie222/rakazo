import type { Bot, Group, ThreadSnapshot } from "@rakazo/contracts";
import {
  activeThreadRuns,
  answerableAskMessageIds,
  dismissableAskMessageIds,
  foldPeerReplies,
  isActive,
  isRunWorking,
  mergeMessagesById,
  workingRoutineName,
} from "@rakazo/core";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import { useCallback, useMemo } from "react";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import type { useRightPanel } from "../use-right-panel";
import { FALLBACK_BOT_COLOR } from "./chat-shared";
import { useShellTasks } from "./tasks/use-shell-tasks";
import { resolveTranscriptMemberName as groupTranscriptMemberName } from "./transcript-member-name";

/** What the open chat's transcript shows: its snapshot, the runs working in it, and who is who. */
export function useTranscriptView({
  snapshot,
  inGroup,
  groupId,
  active,
  activeGroup,
  bots,
  archivedBots,
  rightPanel,
  meId,
}: {
  snapshot: ThreadSnapshot | null;
  inGroup: boolean;
  groupId: string | undefined;
  active: Bot | undefined;
  activeGroup: Group | undefined;
  bots: Bot[];
  archivedBots: Bot[];
  rightPanel: Pick<ReturnType<typeof useRightPanel>, "panel" | "setPanel">;
  meId: string | undefined;
}) {
  const activeSnapshot = inGroup
    ? snapshot?.groupId === groupId
      ? snapshot
      : null
    : snapshot?.botId === active?.id
      ? snapshot
      : null;
  const currentRuns = activeThreadRuns(activeSnapshot);
  const taskMessages = useMemo(
    () =>
      activeSnapshot?.activeTaskMessages?.length
        ? mergeMessagesById(activeSnapshot.messages, activeSnapshot.activeTaskMessages)
        : activeSnapshot?.messages,
    [activeSnapshot?.messages, activeSnapshot?.activeTaskMessages],
  );
  const answerableAskIds = useMemo(
    () =>
      answerableAskMessageIds(
        activeSnapshot && { ...activeSnapshot, messages: taskMessages ?? [] },
        meId,
      ),
    [activeSnapshot, taskMessages, meId],
  );
  const dismissableAskIds = useMemo(
    () => dismissableAskMessageIds(activeSnapshot, meId),
    [activeSnapshot, meId],
  );
  const transcript = useMemo(
    () => foldPeerReplies(activeSnapshot?.messages ?? [], { includePeerReceipts: true }),
    [activeSnapshot?.messages],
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
  const workingRuns = useMemo(
    () => currentRuns.filter((run) => isRunWorking(run.status)),
    [currentRuns],
  );
  const workingBots: GroupAvatarMember[] = useMemo(
    () =>
      workingRuns.map((run) => {
        const bot = resolveBot(run.botId);
        return {
          botId: run.botId,
          color: bot?.color ?? FALLBACK_BOT_COLOR,
          avatarSet: bot?.avatarSet,
          name: bot?.name,
          status: run.status,
        };
      }),
    [workingRuns, resolveBot],
  );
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
  const chatKey =
    activeSnapshot?.threadId ?? (inGroup ? `group:${groupId ?? ""}` : `bot:${active?.id ?? ""}`);
  const tasks = useShellTasks({
    messages: taskMessages,
    chatKey,
    group: inGroup ? activeGroup : undefined,
    bots,
    archivedBots,
    ...rightPanel,
    transcript,
    userId: meId,
    answerableAskIds,
    legacyTaskRunIds: activeSnapshot?.legacyTaskRunIds,
  });
  return {
    activeSnapshot,
    transcript,
    tasks,
    artifactTarget,
    composerRunning: currentRuns.some((run) => isActive(run.status)),
    resolveBot,
    resolveMemberName,
    /** What the transcript draws from the open chat's snapshot. */
    transcriptProps: {
      transcript: tasks.chatTranscript,
      artifactTarget,
      olderCursor: activeSnapshot?.olderCursor ?? null,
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
