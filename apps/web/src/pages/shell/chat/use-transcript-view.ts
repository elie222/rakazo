import { useReplyChain } from "@rakazo/chat-ui/hooks";
import type { Bot, Group, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import {
  activeThreadRuns,
  answerableAskMessageIds,
  dismissableAskMessageIds,
  foldPeerReplies,
  groupVoiceChats,
  isActive,
  isRunWorking,
  pendingAskRequests,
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

/** The open requests that have a card to jump to. A voice call's row shows only what was said. */
export function shownAskRequests(
  snapshot: ThreadSnapshot | null,
  messages: ThreadMessage[],
  meId: string | undefined,
) {
  if (!snapshot) return [];
  // The server also sends requests outside the loaded messages; a jump loads their page.
  const loaded = new Set(snapshot.messages.map((message) => message.id));
  const unloaded = (snapshot.openRequests ?? []).filter((message) => !loaded.has(message.id));
  // From the snapshot: the transcript folds a peer's messages away, and a jump unfolds them.
  const all = [...unloaded, ...snapshot.messages];
  const requests = pendingAskRequests({ ...snapshot, messages: all }, meId);
  if (requests.length === 0) return [];
  const seqs = new Map(all.map((message) => [message.id, message.seq]));
  const inCall = new Set(
    groupVoiceChats([...unloaded, ...messages]).flatMap((item) =>
      item.kind === "voiceChat" ? item.messages.map((message) => message.id) : [],
    ),
  );
  return requests
    .flatMap((request) => {
      const seq = seqs.get(request.messageId);
      return seq === undefined || inCall.has(request.messageId) ? [] : [{ ...request, seq }];
    })
    .sort((a, b) => a.seq - b.seq);
}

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
  const messages = chain?.messages ?? activeSnapshot?.messages;
  const transcript = useMemo(
    () => foldPeerReplies(messages ?? [], { includePeerReceipts: true }),
    [messages],
  );
  const pendingAsks = useMemo(
    () => shownAskRequests(activeSnapshot, transcript.messages, meId),
    [activeSnapshot, meId, transcript],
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
    chainReplyId: chain?.replyId,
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
    /** Requests this person can answer, for the pill above the composer. */
    pendingAsks,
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
