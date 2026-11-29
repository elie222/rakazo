import type { Bot, Group, ThreadSnapshot } from "@rakazo/contracts";
import {
  activeThreadRuns,
  answerableAskMessageIds,
  dismissableAskMessageIds,
  foldPeerReplies,
  isActive,
  isRunWorking,
  workingRoutineName,
} from "@rakazo/core";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { FALLBACK_BOT_COLOR } from "./chat-shared";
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
  meId,
  phoneCallsEnabled,
  callBot,
}: {
  snapshot: ThreadSnapshot | null;
  inGroup: boolean;
  groupId: string | undefined;
  active: Bot | undefined;
  activeGroup: Group | undefined;
  bots: Bot[];
  archivedBots: Bot[];
  meId: string | undefined;
  phoneCallsEnabled: boolean;
  callBot: (bot: Bot) => void;
}) {
  const activeSnapshot = inGroup
    ? snapshot?.groupId === groupId
      ? snapshot
      : null
    : snapshot?.botId === active?.id
      ? snapshot
      : null;
  const currentRuns = useMemo(() => activeThreadRuns(activeSnapshot), [activeSnapshot]);
  const answerableAskIds = useMemo(
    () => answerableAskMessageIds(activeSnapshot, meId),
    [activeSnapshot, meId],
  );
  const dismissableAskIds = useMemo(
    () => dismissableAskMessageIds(activeSnapshot, meId),
    [activeSnapshot, meId],
  );
  const workingRuns = useMemo(
    () => currentRuns.filter((run) => isRunWorking(run.status)),
    [currentRuns],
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
  // A stable identity keeps Transcript memoized; unrelated Shell state (search, sidebar)
  // must not rebuild the array and rerender the whole transcript.
  const workingBots = useMemo<GroupAvatarMember[]>(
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
  // Transcript is memoized: an inline arrow here would rerender every row on each unrelated
  // Shell tick, so the latest call action hides behind a ref under a memoized prop. The
  // layout effect, not a render write, keeps an uncommitted callBot out of the ref when a
  // suspended transition rerenders before the new voice state commits.
  const callBotRef = useRef(callBot);
  useLayoutEffect(() => {
    callBotRef.current = callBot;
  }, [callBot]);
  const onCallBack = useMemo(
    () => (phoneCallsEnabled && !inGroup && active ? () => callBotRef.current(active) : undefined),
    [phoneCallsEnabled, inGroup, active],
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
      answerableAskIds,
      dismissableAskIds,
      running: workingRuns.length > 0,
      onCallBack,
      workingBots,
      workingRoutine: workingRoutineName(workingRuns),
      memberName: resolveMemberName,
      peerBot: resolveBot,
    },
  };
}
