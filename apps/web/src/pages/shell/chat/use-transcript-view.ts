import { useReplyChain } from "@rakazo/chat-ui/hooks";
import type { Bot, Group } from "@rakazo/contracts";
import {
  activeThreadRuns,
  answerableAskMessageIds,
  dismissableAskMessageIds,
  foldPeerReplies,
  isActive,
  isRunWorking,
  shownBotThreadId,
  userMentionTargets,
  workingRoutineName,
} from "@rakazo/core";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { useSpaceQueries } from "../../../lib/query/query";
import { FALLBACK_BOT_COLOR } from "./chat-shared";
import { resolveTranscriptMemberName as groupTranscriptMemberName } from "./transcript-member-name";
import type { ThreadState } from "./use-thread-state";

/** What the open chat's transcript shows: its snapshot, the runs working in it, and who is who. */
export function useTranscriptView({
  thread,
  sideThreadId,
  inGroup,
  groupId,
  active,
  activeGroup,
  bots,
  archivedBots,
  meId,
}: {
  sideThreadId?: string;
  thread: Pick<ThreadState, "snapshot" | "loadedSnapshot">;
  inGroup: boolean;
  groupId: string | undefined;
  active: Bot | undefined;
  activeGroup: Group | undefined;
  bots: Bot[];
  archivedBots: Bot[];
  meId: string | undefined;
}) {
  const { snapshot, loadedSnapshot } = thread;
  const activeSnapshot = inGroup
    ? snapshot?.groupId === groupId
      ? snapshot
      : null
    : snapshot?.botId === active?.id
      ? snapshot
      : null;
  // A reply thread shows messages that an open history window hides.
  const loaded = activeSnapshot ? loadedSnapshot : null;
  const currentRuns = useMemo(() => activeThreadRuns(activeSnapshot), [activeSnapshot]);
  const artifactTarget = useMemo<ArtifactTarget>(
    () => (inGroup ? { groupId: groupId ?? "" } : { botId: active?.id ?? "" }),
    [active?.id, groupId, inGroup],
  );
  const [focus, setFocus] = useState<{ threadId: string; messageId: string }>();
  const threadId = activeSnapshot?.threadId;
  const messageId = focus?.threadId === threadId ? focus?.messageId : undefined;
  const openReplies = useCallback(
    (id: string) => {
      if (threadId) setFocus({ threadId, messageId: id });
    },
    [threadId],
  );
  const queries = useSpaceQueries();
  const query = useInfiniteQuery(
    queries.threads.replies.infiniteOptions({
      input: (before: number | undefined) => ({
        ...artifactTarget,
        sideThreadId,
        messageId: messageId ?? "",
        before,
      }),
      initialPageParam: undefined as number | undefined,
      getNextPageParam: (page) => page.nextCursor,
      enabled: Boolean(messageId),
      staleTime: 0,
      gcTime: 0,
    }),
  );
  const chain = useReplyChain(messageId, loaded?.messages, query);
  const messages = chain?.messages ?? activeSnapshot?.messages;
  const shown = useMemo(
    () => activeSnapshot && { ...activeSnapshot, messages: messages ?? [] },
    [activeSnapshot, messages],
  );
  const answerableAskIds = useMemo(() => answerableAskMessageIds(shown, meId), [shown, meId]);
  const dismissableAskIds = useMemo(() => dismissableAskMessageIds(shown, meId), [shown, meId]);
  const transcript = useMemo(
    () => foldPeerReplies(messages ?? [], { includePeerReceipts: true }),
    [messages],
  );
  const transcriptMembers = activeSnapshot?.members ?? activeGroup?.members;
  const mentionTargets = useCallback(
    (text: string) => userMentionTargets(transcriptMembers ?? [], text, bots),
    [transcriptMembers, bots],
  );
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
  return {
    activeSnapshot,
    /** What the composer reads to send from this view and to show what is not stored yet. */
    composerOptions: {
      chainReplyId: chain?.replyId,
      activeSnapshot: loaded,
      viewMessages: messages,
    },
    back: chain ? () => setFocus(undefined) : undefined,
    chainPaging: chain
      ? {
          loadingOlder: chain.loadingOlder,
          onLoadOlder: chain.onLoadOlder,
          onLoadNewer: undefined,
          onShowLatest: undefined,
        }
      : undefined,
    shownThreadId: inGroup
      ? activeSnapshot?.threadId
      : shownBotThreadId(active?.id, activeSnapshot, active?.threadId),
    transcript,
    artifactTarget,
    composerRunning: currentRuns.some((run) => isActive(run.status)),
    resolveBot,
    resolveMemberName,
    /** What the transcript draws from the open chat's snapshot. */
    transcriptProps: {
      transcript,
      artifactTarget,
      onViewReplies: !chain && threadId ? openReplies : undefined,
      olderCursor: (chain ?? activeSnapshot)?.olderCursor ?? null,
      answerableAskIds,
      dismissableAskIds,
      running: workingRuns.length > 0,
      workingBots,
      workingRoutine: workingRoutineName(workingRuns),
      pendingVideos: chain ? undefined : activeSnapshot?.pendingVideos,
      memberName: resolveMemberName,
      peerBot: resolveBot,
      mentionTargets,
    },
  };
}
