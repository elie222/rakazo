import { useReplyChain } from "@rakazo/chat-ui/hooks";
import type { Bot, Group, ThreadSnapshot } from "@rakazo/contracts";
import {
  activeThreadRuns,
  answerableAskMessageIds,
  dismissableAskMessageIds,
  foldPeerReplies,
  isActive,
  isRunWorking,
  projectMessageReactions,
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

/** What the open chat's transcript shows: its snapshot, the runs working in it, and who is who. */
export function useTranscriptView({
  snapshot,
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
  snapshot: ThreadSnapshot | null;
  inGroup: boolean;
  groupId: string | undefined;
  active: Bot | undefined;
  activeGroup: Group | undefined;
  bots: Bot[];
  archivedBots: Bot[];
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
  const answerableAskIds = useMemo(
    () => answerableAskMessageIds(activeSnapshot, meId),
    [activeSnapshot, meId],
  );
  const dismissableAskIds = useMemo(
    () => dismissableAskMessageIds(activeSnapshot, meId),
    [activeSnapshot, meId],
  );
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
  const chain = useReplyChain(messageId, activeSnapshot?.messages, query);
  const replyMessages = chain?.messages;
  const chainReplyId = useMemo(
    () =>
      replyMessages
        ? (projectMessageReactions(replyMessages).visibleMessages.at(-1)?.id ?? messageId)
        : undefined,
    [replyMessages, messageId],
  );
  const messages = replyMessages ?? activeSnapshot?.messages;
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
    chainReplyId,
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
      memberName: resolveMemberName,
      peerBot: resolveBot,
      mentionTargets,
    },
  };
}
