import type { JobPublisher } from "@rakazo/adapter-kit";
import {
  messagingReplyJob,
  teamChatAmbientJob,
  teamChatEngageJob,
  teamChatEngageJobKey,
} from "@rakazo/adapter-kit";
import type { AutomatedSenderPolicies } from "@rakazo/contracts";
import { ATTACHMENT_MAX_COUNT, AutomatedSenderPoliciesSchema } from "@rakazo/contracts";
import {
  messageBlockForArtifact,
  promptTextForAttachments,
  teamChatAmbientPrompt,
  teamChatPrompt,
} from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  assertLeaseHeld,
  heldLeases,
  readJsonColumn,
  runAsSystem,
  SendClaimLostError,
  SpaceDeletionInProgressError,
  storedMessageBlocks,
  teamChatRunClientNonce,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { wakeRun } from "../../runs/wakeups/wake-run.js";
import {
  inboundDeliveryClientNonce,
  messagingWakeIdempotencyKey,
} from "../../webhooks/inbound-delivery.js";
import { unavailableFileLine } from "../intake/settle-inbound.js";
import type { TeamChatEngagementJudge } from "./team-chat-judge.js";

/** A received message's run starts at once; its backup job takes over after this. */
export const TEAM_CHAT_ENGAGE_BACKUP_MS = 60_000;

/**
 * How long routine routing owns a message. Past it, with no routine woken, the message's job
 * answers it with the agent. A routine and the agent can never both take it: each claims the
 * message in the transaction that starts its run.
 */
export const TEAM_CHAT_ROUTING_MS = 2 * 60_000;

/** Ambient messages wait for this much quiet in their conversation before the judge reads them. */
const DEFAULT_AMBIENT_DEBOUNCE_MS = 15_000;
const AMBIENT_BATCH_SIZE = 100;
const AMBIENT_CONTEXT_MESSAGES = 20;
/** Messages stuck this long in a waiting state have lost the job that moves them on. */
const STALLED_MESSAGE_MS = 5 * 60_000;
const SWEEP_BATCH = 100;

export interface TeamChatDeps {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "sendUserMessage">;
  jobs: Pick<JobPublisher, "enqueue" | "enqueueIn" | "cancel" | "cancelIn">;
  judge?: TeamChatEngagementJudge;
  /** Whether a connected workspace still has the bot installed; unknown ids count as gone. */
  isInstallationActive?: (installationId: string) => Promise<boolean>;
  ambientDebounceMs?: number;
}

type Conversation = {
  id: string;
  provider: string;
  conversationId: string;
  displayName: string | null;
  spaceId: string;
  botId: string;
  userId: string;
  teamChatRules?: string | null;
  thread: { id: string } | null;
};

type TeamChatMessage = {
  id: string;
  providerEventId: string;
  kind: string;
  senderId: string;
  senderName: string;
  content: string;
  voiceTranscripts: Prisma.JsonValue | null;
  status: string;
  batchContext: string | null;
  engagementReason?: string | null;
  threadMessageId: string | null;
  externalConversation: Conversation;
};

const VoiceTranscriptsSchema = z.array(
  z.object({
    artifactId: z.string(),
    name: z.string(),
    mimeType: z.string(),
    size: z.number(),
    transcript: z.string(),
  }),
);
type VoiceTranscripts = z.infer<typeof VoiceTranscriptsSchema>;

type WithVoiceTranscripts = { id: string; voiceTranscripts: Prisma.JsonValue | null };

function voiceTranscriptsOf(message: WithVoiceTranscripts): VoiceTranscripts {
  if (message.voiceTranscripts === null) return [];
  return readJsonColumn(
    VoiceTranscriptsSchema,
    message.voiceTranscripts,
    { table: "external_messages", column: "voiceTranscripts", id: message.id },
    { fallback: [] },
  );
}

/** What a message said, for the bot to read: its voice notes' words too, when it had any. */
function said(message: WithVoiceTranscripts & { content: string }): string {
  const transcripts = voiceTranscriptsOf(message);
  return transcripts.length
    ? promptTextForAttachments(message.content, transcripts)
    : message.content;
}

/** The voice note words kept for a message, from the files it was mirrored with. */
export function voiceTranscriptsFor(files: TranscriptFiles): VoiceTranscripts {
  return files.artifacts.flatMap(({ id, name, mimeType, size, transcript }) =>
    transcript ? [{ artifactId: id, name, mimeType, size, transcript }] : [],
  );
}

/** Files kept from a message, and the names of the ones that could not be. */
export interface TranscriptFiles {
  artifacts: Array<{
    id: string;
    name: string;
    mimeType: string;
    size: number;
    /** Words transcribed from a voice note. */
    transcript?: string;
  }>;
  unavailable: string[];
}

const CONVERSATION = {
  id: true,
  provider: true,
  conversationId: true,
  displayName: true,
  spaceId: true,
  botId: true,
  userId: true,
  teamChatRules: true,
  thread: { select: { id: true } },
} as const;

const AMBIENT_CONVERSATION = {
  ...CONVERSATION,
  teamChatAmbientEnabled: true,
  teamChatRules: true,
  automatedSenderPolicies: true,
} as const;

type AmbientConversation = Prisma.ExternalConversationGetPayload<{
  select: typeof AMBIENT_CONVERSATION;
}>;

type AmbientMessage = Prisma.ExternalMessageGetPayload<{
  include: { externalConversation: { select: typeof CONVERSATION } };
}>;

type AmbientBot = {
  id: string;
  spaceId: string;
  userId: string;
  name: string;
  modelProvider: string | null;
  modelId: string | null;
  teamChatAmbientEnabled: boolean;
  teamChatRules: string;
};

/** Digest senders whose period has not passed, and when the first of them falls due. */
type WaitingDigests = { senders: string[]; nextDueAt: number };

const NO_WAITING_DIGESTS: WaitingDigests = { senders: [], nextDueAt: Number.POSITIVE_INFINITY };

/** Unanswered messages an ambient pass can decide now: all but waiting digests. */
function decidable(digests: WaitingDigests): Prisma.ExternalMessageWhereInput {
  return {
    status: "observed",
    ...(digests.senders.length > 0
      ? { NOT: { senderIsBot: true, senderId: { in: digests.senders } } }
      : {}),
  };
}

/** Serializes everyone who schedules one conversation's ambient decision. */
async function lockAmbientSchedule(
  tx: Prisma.TransactionClient,
  conversationId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`team_chat.ambient:${conversationId}`}, 0))`;
}

/**
 * Held by the process storing, transcribing and mirroring a live message, so a redelivery to
 * another process and the conversation's ambient decision wait for its voice note words.
 */
export function teamChatMirrorLeaseKey(externalMessageId: string): string {
  return `teamchat-mirror:${externalMessageId}`;
}

/** A send claim that commits only while `lease` is still held. */
function claimUnderLease(lease: HeldLease) {
  return async (tx: Prisma.TransactionClient) => {
    await assertLeaseHeld(tx, lease);
    return true;
  };
}

/** Updates a message, only while `lease` is still held when one is given. */
export async function updateUnderLease(
  prisma: PrismaClient,
  lease: HeldLease | undefined,
  externalMessageId: string,
  data: Prisma.ExternalMessageUncheckedUpdateInput,
): Promise<void> {
  if (!lease) {
    await prisma.externalMessage.update({ where: { id: externalMessageId }, data });
    return;
  }
  lease.signal.throwIfAborted();
  await prisma.$transaction(async (tx) => {
    await assertLeaseHeld(tx, lease);
    await tx.externalMessage.update({ where: { id: externalMessageId }, data });
  });
}

/** The transcript-file nonce for one of a team-chat message's attachments. */
export function teamChatAttachmentNonce(externalMessageId: string, index: number): string {
  return `teamchat-attachment:${externalMessageId}:${index}`;
}

/**
 * Answers inbound team-chat messages. The API process that receives a message records it with a
 * backup job, then mirrors and answers it at once; ambient messages wait for one scheduled
 * decision per conversation. The jobs here run only when that process could not finish, when
 * routine routing ran out of time, and when a quiet conversation is due for its decision.
 */
export class TeamChat {
  constructor(private readonly deps: TeamChatDeps) {}

  /**
   * Copies a message into the bot's Rakazo thread before anything answers it. With `files`, the
   * receiving process stored its attachments; without, uploads an earlier attempt finished are
   * reused, since attachment fetchers do not survive a restart.
   */
  async mirrorTranscript(
    message: TeamChatMessage,
    files?: TranscriptFiles,
    options: {
      /** Keep the words found, none included, so later deliveries know it was transcribed. */
      recordVoiceTranscripts?: boolean;
      /** The mirror lease the caller holds; a holder that lost it writes nothing. */
      lease?: HeldLease;
    } = {},
  ): Promise<void> {
    if (message.threadMessageId) return;
    const conversation = message.externalConversation;
    if (!conversation.thread) throw new Error("Team chat conversation has no Rakazo thread");
    const stored = files ?? (await this.storedFiles(message));
    const text =
      [message.content.trim(), ...stored.unavailable].filter(Boolean).join("\n") ||
      (stored.artifacts.length ? "" : "[file (unavailable)]");
    const prompt = promptTextForAttachments(text, stored.artifacts);
    options.lease?.signal.throwIfAborted();
    const visible = await this.deps.events.sendUserMessage({
      spaceId: conversation.spaceId,
      threadId: conversation.thread.id,
      botId: conversation.botId,
      userId: conversation.userId,
      blocks: [
        ...(text ? [{ kind: "text" as const, text }] : []),
        ...stored.artifacts.map((artifact) => messageBlockForArtifact(artifact)),
      ],
      prompt,
      trigger: "messaging",
      clientNonce: `teamchat-transcript:${conversation.provider}:${message.providerEventId}`,
      createRun: false,
      // A holder that lost the lease commits no transcript.
      ...(options.lease ? { claim: claimUnderLease(options.lease) } : {}),
    });
    // Its transcript was mirrored once and has since aged out of the chat; there is nothing to link.
    if (visible.pruned) return;
    // Only the process that transcribed a voice note has its words; the thread copy keeps none,
    // so they are kept here for the run, the ambient decision and routines that read it later.
    const transcripts = voiceTranscriptsFor(stored);
    const record = options.recordVoiceTranscripts || transcripts.length > 0;
    await updateUnderLease(this.deps.prisma, options.lease, message.id, {
      threadMessageId: visible.messageId,
      ...(record ? { voiceTranscripts: transcripts } : {}),
    });
    message.threadMessageId = visible.messageId;
    if (record) message.voiceTranscripts = transcripts;
  }

  /**
   * The files an earlier delivery stored for a message, with their kept voice note words, and
   * which of `attachments` it could not keep.
   */
  async storedFiles(
    message: WithVoiceTranscripts & {
      externalConversation: Pick<Conversation, "spaceId" | "userId" | "botId">;
    },
    attachments: ReadonlyArray<{ name: string }> = [],
  ): Promise<TranscriptFiles> {
    const conversation = message.externalConversation;
    const nonces = Array.from({ length: ATTACHMENT_MAX_COUNT }, (_, index) =>
      teamChatAttachmentNonce(message.id, index),
    );
    const rows = await this.deps.prisma.artifact.findMany({
      where: {
        spaceId: conversation.spaceId,
        userId: conversation.userId,
        botId: conversation.botId,
        groupId: null,
        clientNonce: { in: nonces },
      },
      select: { id: true, name: true, mimeType: true, size: true, clientNonce: true },
      orderBy: { clientNonce: "asc" },
    });
    const transcripts = new Map(
      voiceTranscriptsOf(message).map(({ artifactId, transcript }) => [artifactId, transcript]),
    );
    const kept = new Set(rows.map(({ clientNonce }) => clientNonce));
    return {
      artifacts: rows.map(({ id, name, mimeType, size }) => {
        const transcript = transcripts.get(id);
        return { id, name, mimeType, size, ...(transcript ? { transcript } : {}) };
      }),
      unavailable: attachments.flatMap(({ name }, index) =>
        kept.has(teamChatAttachmentNonce(message.id, index)) ? [] : [unavailableFileLine(name)],
      ),
    };
  }

  /**
   * Starts the agent run that answers a message, claiming it from one of `from` in the run's own
   * transaction, so a routine wake that claims it first rolls this back and the other way round.
   * A Space being deleted takes no run: the message is dropped and its transcript stays.
   */
  async startAgentRun(
    externalMessageId: string,
    from: string[],
    options?: { prompt?: string },
  ): Promise<void> {
    const message = await this.load(externalMessageId);
    if (!message || !from.includes(message.status)) return;
    const conversation = message.externalConversation;
    const thread = conversation.thread;
    if (!thread) throw new Error("Team chat conversation has no Rakazo thread");
    // A routine the previous release woke without claiming the message already answers it. Rows
    // it left stay in the database, so this goes only with a migration that settles them.
    if (await this.routineWoken(message)) {
      await this.settle(message.id, from, {
        status: "ignored",
        engagementReason: "message_routine_wake",
      });
      return;
    }
    await this.mirrorTranscript(message);
    const batch = readBatchContext(message.batchContext);
    const prompt = options?.prompt ?? (await this.promptFor(message, batch));
    const transcripts = await this.deps.prisma.message.findMany({
      where: {
        threadId: thread.id,
        externalTranscriptFor: {
          id: { in: batch?.messageIds.length ? batch.messageIds : [message.id] },
        },
      },
      select: { id: true, blocks: true },
      orderBy: { seq: "asc" },
    });
    const fileBlocks = transcripts
      .flatMap((transcript) =>
        storedMessageBlocks(transcript).filter(
          (block) => block.kind === "file" || block.kind === "image",
        ),
      )
      .slice(-ATTACHMENT_MAX_COUNT);
    const link = (runId: string) => ({ status: "running", runId });
    let sent: Awaited<ReturnType<TeamChatDeps["events"]["sendUserMessage"]>>;
    try {
      sent = await this.deps.events.sendUserMessage({
        spaceId: conversation.spaceId,
        threadId: thread.id,
        botId: conversation.botId,
        userId: conversation.userId,
        blocks: [{ kind: "text", text: prompt }, ...fileBlocks],
        prompt,
        trigger: "messaging",
        clientNonce: teamChatRunClientNonce(conversation.provider, message.providerEventId),
        linkMessageToRun: true,
        allowParallelRun: true,
        claim: async (tx, { runId }) => {
          if (!runId) return false;
          const claimed = await tx.externalMessage.updateMany({
            where: { id: message.id, status: { in: from } },
            data: link(runId),
          });
          if (claimed.count !== 1) return false;
          await this.deps.jobs.cancelIn(tx, teamChatEngageJobKey(message.id));
          return true;
        },
      });
    } catch (error) {
      if (error instanceof SendClaimLostError) return;
      if (error instanceof SpaceDeletionInProgressError) {
        await this.settle(message.id, from, { status: "ignored" });
        getLogger().info("messaging inbound dropped", { reason: "space being deleted" });
        return;
      }
      throw error;
    }
    // Its run started long ago and history retention has since removed it; nothing is left to do.
    if (sent.pruned) {
      await this.settle(message.id, from, {
        status: "ignored",
        engagementReason: "history_pruned",
      });
      return;
    }
    if (!sent.runId) throw new Error("Team chat message did not create an agent run");
    // A replayed send skipped its claim; one that committed without the link is linked now.
    await this.settle(message.id, from, link(sent.runId), { runId: null });
    await wakeRun(this.deps.jobs, sent.runId);
  }

  /**
   * Routine routing found no routine to wake: the agent answers, or for an ambient message, the
   * conversation's next decision includes it. A message already settled is left alone.
   */
  async routeToAgent(externalMessageId: string, kind: string): Promise<void> {
    if (kind !== "ambient") {
      await this.startAgentRun(externalMessageId, ["deferred"]);
      return;
    }
    const message = await this.load(externalMessageId);
    if (!message) return;
    await this.deps.prisma.$transaction(async (tx) => {
      const observed = await tx.externalMessage.updateMany({
        // The kind read before an edit made the message a mention may be stale.
        where: { id: message.id, status: "deferred", kind: "ambient" },
        data: { status: "observed" },
      });
      if (observed.count !== 1) return;
      await this.scheduleAmbientIn(tx, message.externalConversation.id);
      await this.deps.jobs.cancelIn(tx, teamChatEngageJobKey(message.id));
    });
  }

  /** Nobody answers the message, such as one for a Space being deleted; its transcript stays. */
  async drop(externalMessageId: string, from: string[]): Promise<void> {
    await this.settle(externalMessageId, from, { status: "ignored" });
  }

  /**
   * Schedules the conversation's ambient decision once it has been quiet, as part of `tx`; a
   * message whose voice notes may still be transcribed adds that time with `extraMs`.
   */
  async scheduleAmbientIn(
    tx: Prisma.TransactionClient,
    conversationId: string,
    extraMs = 0,
  ): Promise<void> {
    await lockAmbientSchedule(tx, conversationId);
    await this.deps.jobs.enqueueIn(
      tx,
      teamChatAmbientJob(conversationId, new Date(Date.now() + this.debounceMs + extraMs)),
    );
  }

  /**
   * A message's backup job: the process that received it could not finish, or routine routing
   * ran out of time without waking a routine.
   */
  async engageJob(externalMessageId: string): Promise<void> {
    await runAsSystem("answer a team-chat message", async () => {
      const message = await this.load(externalMessageId);
      if (!message) return;
      // A workspace that removed the bot gets no answer.
      if (!(await this.available(message.externalConversation))) {
        await this.drop(message.id, ["received", "queueing", "deferred"]);
        return;
      }
      // The process mirroring it answers it; this job is back for when that process stops.
      const mirroredBy = await this.mirroredBy([message.id]);
      if (mirroredBy) {
        await this.deps.prisma.$transaction((tx) =>
          this.deps.jobs.enqueueIn(tx, teamChatEngageJob(message.id, mirroredBy)),
        );
        return;
      }
      await this.mirrorTranscript(message);
      if (message.status === "received") await this.startAgentRun(message.id, ["received"]);
      // The previous release's queueing claim, left by a process that stopped mid-way. Rows in this
      // status stay in the database, so this goes only with a migration that settles them.
      else if (message.status === "queueing") await this.startAgentRun(message.id, ["queueing"]);
      else if (message.status === "deferred") await this.routeToAgent(message.id, message.kind);
    });
  }

  /**
   * One conversation's ambient decision over its unanswered messages, a batch at a time. A digest
   * sender's messages stay out of the batch until its period passes, so they never hold up anything
   * behind them. Where the bot no longer answers, every waiting message is ignored, digests too.
   */
  async ambientJob(conversationId: string): Promise<void> {
    await runAsSystem("decide on ambient team-chat messages", async () => {
      const conversation = await this.deps.prisma.externalConversation.findUnique({
        where: { id: conversationId },
        select: AMBIENT_CONVERSATION,
      });
      if (!conversation) return;
      const now = new Date();
      const available = await this.available(conversation);
      // An archived bot answers nothing more.
      const bot = available
        ? await this.deps.prisma.bot.findFirst({
            where: { id: conversation.botId, archivedAt: null },
            select: {
              id: true,
              spaceId: true,
              userId: true,
              name: true,
              modelProvider: true,
              modelId: true,
              modelCredentialId: true,
              teamChatAmbientEnabled: true,
              teamChatRules: true,
            },
          })
        : null;
      const policy =
        bot && (conversation.teamChatAmbientEnabled ?? bot.teamChatAmbientEnabled) ? bot : null;
      const parsedPolicies = AutomatedSenderPoliciesSchema.safeParse(
        conversation.automatedSenderPolicies,
      );
      const senderPolicies = parsedPolicies.success ? parsedPolicies.data : {};
      const digests = policy
        ? await this.waitingDigests(conversation.id, senderPolicies, now)
        : NO_WAITING_DIGESTS;
      const observed = await this.deps.prisma.externalMessage.findMany({
        where: { externalConversationId: conversation.id, ...decidable(digests) },
        include: { externalConversation: { select: CONVERSATION } },
        orderBy: { createdAt: "asc" },
        take: AMBIENT_BATCH_SIZE,
      });
      if (observed.length > 0) {
        // A message still being stored and transcribed elsewhere would be judged without its
        // voice notes' words. Its mirror schedules the decision when it finishes; this one runs
        // only if that process stops and its lease lapses.
        const mirroredBy = await this.mirroredBy(observed.map(({ id }) => id));
        if (mirroredBy) {
          await this.deps.prisma.$transaction(async (tx) => {
            await lockAmbientSchedule(tx, conversation.id);
            await this.deps.jobs.enqueueIn(tx, teamChatAmbientJob(conversation.id, mirroredBy));
          });
          return;
        }
        await this.refreshMirrorState(observed);
        if (available) for (const message of observed) await this.mirrorTranscript(message);
        if (policy) await this.decideAmbient(conversation, policy, senderPolicies, observed, now);
        else await this.markIgnored(observed, now);
      }
      await this.scheduleNextAmbient(conversation.id, digests);
    });
  }

  /**
   * Queues the conversation's next ambient decision: once it has been quiet while messages it can
   * decide remain, a batch's backlog included, else when the first waiting digest falls due. Under
   * the lock every scheduler takes, so a message recorded during this pass is either seen here or
   * schedules its own decision after, and a later time never replaces a sooner one.
   */
  private async scheduleNextAmbient(
    conversationId: string,
    digests: WaitingDigests,
  ): Promise<void> {
    await this.deps.prisma.$transaction(async (tx) => {
      await lockAmbientSchedule(tx, conversationId);
      const newest = await tx.externalMessage.findFirst({
        where: { externalConversationId: conversationId, ...decidable(digests) },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      });
      const quietAt = newest
        ? Math.max(Date.now(), newest.createdAt.getTime() + this.debounceMs)
        : Number.POSITIVE_INFINITY;
      const nextAt = Math.min(quietAt, digests.nextDueAt);
      if (Number.isFinite(nextAt))
        await this.deps.jobs.enqueueIn(tx, teamChatAmbientJob(conversationId, new Date(nextAt)));
    });
  }

  /**
   * When the last mirror lease held on any of these messages lapses unless renewed, or nothing
   * when no process is mirroring them.
   */
  private async mirroredBy(externalMessageIds: string[]): Promise<Date | undefined> {
    const held = await heldLeases(this.deps.prisma, externalMessageIds.map(teamChatMirrorLeaseKey));
    if (held.size === 0) return undefined;
    return new Date(
      Math.max(...[...held.values()].map((expiresAt) => expiresAt.getTime()), Date.now() + 1_000),
    );
  }

  /**
   * Brings in what mirrors committed since the batch was read. Called once no mirror lease is held,
   * so every mirror that finished before is seen, its voice note words included.
   */
  private async refreshMirrorState(observed: AmbientMessage[]): Promise<void> {
    const stale = observed.filter(
      (message) => !message.threadMessageId || message.voiceTranscripts === null,
    );
    if (stale.length === 0) return;
    const current = new Map(
      (
        await this.deps.prisma.externalMessage.findMany({
          where: { id: { in: stale.map(({ id }) => id) } },
          select: { id: true, threadMessageId: true, voiceTranscripts: true },
        })
      ).map((row) => [row.id, row]),
    );
    for (const message of stale) {
      const row = current.get(message.id);
      if (!row) continue;
      message.threadMessageId = row.threadMessageId;
      message.voiceTranscripts = row.voiceTranscripts;
    }
  }

  /**
   * Decides one batch, once the conversation has been quiet: ignores it, or starts one run for the
   * message that needs the bot, with the others as context.
   */
  private async decideAmbient(
    conversation: AmbientConversation,
    policy: AmbientBot,
    senderPolicies: AutomatedSenderPolicies,
    observed: AmbientMessage[],
    now: Date,
  ): Promise<void> {
    // Blank room instructions follow the bot, as the settings screens show them.
    const rules = conversation.teamChatRules || policy.teamChatRules;
    const ignored = observed.filter(
      (message) =>
        message.senderIsBot && (senderPolicies[message.senderId]?.mode ?? "ignore") === "ignore",
    );
    await this.markIgnored(ignored, now);
    const evaluated = observed.filter((message) => !ignored.includes(message));
    const latest = evaluated.at(-1);
    if (!latest || latest.createdAt.getTime() + this.debounceMs > now.getTime()) return;
    const judged = evaluated.slice(-AMBIENT_CONTEXT_MESSAGES);
    const actionable = [...judged]
      .reverse()
      .find(
        (message) => message.senderIsBot && senderPolicies[message.senderId]?.mode === "action",
      );
    const decision = actionable
      ? {
          act: true,
          reason: `${actionable.senderName} is configured as actionable.`,
          askedByEventId: actionable.providerEventId,
        }
      : this.deps.judge
        ? await this.deps.judge.decide({
            bot: policy,
            channelId: conversation.conversationId,
            channelName: conversation.displayName ?? undefined,
            rules,
            messages: judged.map((message) => ({
              eventId: message.providerEventId,
              senderId: message.senderId,
              senderName: message.senderName,
              content: said(message),
            })),
          })
        : { act: false, reason: "Ambient engagement judge is unavailable." };
    if (!decision.act) {
      await this.markIgnored(evaluated, now);
      return;
    }
    const trigger =
      judged.find((message) => message.providerEventId === decision.askedByEventId) ?? latest;
    const batchPrompt = (read: (message: AmbientMessage) => string, reason?: string) =>
      teamChatAmbientPrompt({
        provider: conversation.provider,
        channelId: conversation.conversationId,
        channelName: conversation.displayName,
        rules,
        reason,
        messages: judged.map((message) => ({
          senderId: message.senderId,
          senderName: message.senderName,
          content: read(message),
        })),
      });
    // Voice note words stay out of the saved batch and reason; the live run gets the
    // spoken prompt in memory, and recovery rebuilds it from `batchContext.messageIds` + encrypted
    // `voiceTranscripts`. A configured sender's reason never quotes message words.
    const heard = judged.some((message) => voiceTranscriptsOf(message).length > 0);
    const plainReason = heard && !actionable ? undefined : decision.reason;
    const promoted = await this.deps.prisma.$transaction(async (tx) => {
      const claimed = await tx.externalMessage.updateMany({
        where: { id: trigger.id, status: "observed" },
        data: {
          status: "received",
          judgedAt: now,
          engagementReason: plainReason ?? null,
          batchContext: JSON.stringify({
            messageIds: judged.map(({ id }) => id),
            prompt: batchPrompt((message) => message.content, plainReason),
          }),
        },
      });
      if (claimed.count !== 1) return false;
      await this.deps.jobs.enqueueIn(
        tx,
        teamChatEngageJob(trigger.id, new Date(Date.now() + TEAM_CHAT_ENGAGE_BACKUP_MS)),
      );
      await tx.externalMessage.updateMany({
        where: {
          id: { in: evaluated.filter(({ id }) => id !== trigger.id).map(({ id }) => id) },
          status: "observed",
        },
        data: { status: "ignored", judgedAt: now },
      });
      return true;
    });
    if (promoted)
      await this.startAgentRun(trigger.id, ["received"], {
        prompt: heard ? batchPrompt(said, decision.reason) : undefined,
      });
  }

  /**
   * Safety sweep for messages whose job is gone, such as ones the previous release recorded, or
   * held by a worker that died: waiting messages get their job back, and a run that ended
   * without its answer recorded gets its reply job. A job that is still waiting is left alone.
   */
  async sweepStalled(now = new Date()): Promise<void> {
    const before = new Date(now.getTime() - STALLED_MESSAGE_MS);
    const cursor = this.sweepCursor;
    const stalled = await this.deps.prisma.externalMessage.findMany({
      where: {
        updatedAt: { lt: before },
        OR: [
          { status: { in: ["received", "deferred", "queueing", "observed"] } },
          { status: "running", run: { status: { in: ["completed", "failed", "cancelled"] } } },
        ],
        // One page per pass, so messages that stay stalled cannot hide the ones behind them.
        ...(cursor
          ? {
              AND: [
                {
                  OR: [
                    { updatedAt: { gt: cursor.at } },
                    { updatedAt: cursor.at, id: { gt: cursor.id } },
                  ],
                },
              ],
            }
          : {}),
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: SWEEP_BATCH,
      select: {
        id: true,
        status: true,
        runId: true,
        externalConversationId: true,
        updatedAt: true,
      },
    });
    const last = stalled.at(-1);
    this.sweepCursor =
      stalled.length === SWEEP_BATCH && last ? { at: last.updatedAt, id: last.id } : undefined;
    const recover = { keepExisting: true, replaceLockedBefore: before } as const;
    for (const message of stalled) {
      if (message.status === "running") {
        if (message.runId)
          await this.deps.jobs.enqueue({ ...messagingReplyJob(message.runId, now), ...recover });
      } else if (message.status === "observed") {
        await this.deps.jobs.enqueue({
          ...teamChatAmbientJob(message.externalConversationId, now),
          ...recover,
        });
      } else {
        await this.deps.jobs.enqueue({ ...teamChatEngageJob(message.id, now), ...recover });
      }
    }
  }

  private sweepCursor: { at: Date; id: string } | undefined;

  private get debounceMs(): number {
    return this.deps.ambientDebounceMs ?? DEFAULT_AMBIENT_DEBOUNCE_MS;
  }

  /**
   * Builds the prompt for a run: direct messages from `said(message)`, and ambient batches from
   * `batchContext`, rebuilding with encrypted `voiceTranscripts` when a recovered batch held audio.
   */
  private async promptFor(
    message: TeamChatMessage,
    batch: { prompt: string; messageIds: string[] } | undefined,
  ): Promise<string> {
    const conversation = message.externalConversation;
    if (!batch) return teamChatPrompt(conversation.provider, message.senderName, said(message));
    if (batch.messageIds.length === 0) return batch.prompt;
    const rows = await this.deps.prisma.externalMessage.findMany({
      where: { id: { in: batch.messageIds } },
      select: { id: true, senderId: true, senderName: true, content: true, voiceTranscripts: true },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered = batch.messageIds.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
    if (!ordered.some((row) => voiceTranscriptsOf(row).length > 0)) return batch.prompt;
    const rules =
      conversation.teamChatRules ||
      (
        await this.deps.prisma.bot.findFirst({
          where: { id: conversation.botId },
          select: { teamChatRules: true },
        })
      )?.teamChatRules ||
      "";
    return teamChatAmbientPrompt({
      provider: conversation.provider,
      channelId: conversation.conversationId,
      channelName: conversation.displayName,
      rules,
      reason: message.engagementReason ?? undefined,
      messages: ordered.map((row) => ({
        senderId: row.senderId,
        senderName: row.senderName,
        content: said(row),
      })),
    });
  }

  private load(externalMessageId: string): Promise<TeamChatMessage | null> {
    return this.deps.prisma.externalMessage.findUnique({
      where: { id: externalMessageId },
      select: {
        id: true,
        providerEventId: true,
        kind: true,
        senderId: true,
        senderName: true,
        content: true,
        voiceTranscripts: true,
        status: true,
        batchContext: true,
        engagementReason: true,
        threadMessageId: true,
        externalConversation: { select: CONVERSATION },
      },
    });
  }

  /** A workspace that removed the bot gets no more answers; the static workspace always does. */
  private async available(conversation: { conversationId: string }): Promise<boolean> {
    const installationId = /^[^~:]+~([^:]+):/.exec(conversation.conversationId)?.[1];
    if (!installationId) return true;
    return (await this.deps.isInstallationActive?.(installationId)) ?? false;
  }

  private async routineWoken(message: TeamChatMessage): Promise<boolean> {
    const threadId = message.externalConversation.thread?.id;
    if (!threadId) return false;
    const wake = await this.deps.prisma.message.findUnique({
      where: {
        threadId_clientNonce: {
          threadId,
          clientNonce: inboundDeliveryClientNonce(
            "messaging",
            message.externalConversation.botId,
            messagingWakeIdempotencyKey(
              message.externalConversation.provider,
              message.providerEventId,
            ),
          ),
        },
      },
      select: { id: true },
    });
    return wake !== null;
  }

  /** Moves a message on from one of `from`, and removes its backup job once it has. */
  private async settle(
    id: string,
    from: string[],
    data: Prisma.ExternalMessageUpdateManyMutationInput,
    where: Prisma.ExternalMessageWhereInput = {},
  ): Promise<void> {
    await this.deps.prisma.$transaction(async (tx) => {
      const settled = await tx.externalMessage.updateMany({
        where: { ...where, id, status: { in: from } },
        data,
      });
      if (settled.count === 1) await this.deps.jobs.cancelIn(tx, teamChatEngageJobKey(id));
    });
  }

  private async markIgnored(messages: Array<{ id: string }>, judgedAt: Date): Promise<void> {
    if (messages.length === 0) return;
    await this.deps.prisma.externalMessage.updateMany({
      where: { id: { in: messages.map(({ id }) => id) }, status: "observed" },
      data: { status: "ignored", judgedAt },
    });
  }

  /**
   * Digest senders with messages waiting here whose period has not passed, and when the first of
   * them falls due. A sender's period runs from the last time its messages were decided.
   */
  private async waitingDigests(
    conversationId: string,
    policies: AutomatedSenderPolicies,
    now: Date,
  ): Promise<WaitingDigests> {
    const digestSenders = Object.entries(policies)
      .filter(([, policy]) => policy.mode === "rollup")
      .map(([senderId]) => senderId);
    if (digestSenders.length === 0) return NO_WAITING_DIGESTS;
    const pending = await this.deps.prisma.externalMessage.groupBy({
      by: ["senderId"],
      where: {
        externalConversationId: conversationId,
        status: "observed",
        senderIsBot: true,
        senderId: { in: digestSenders },
      },
    });
    if (pending.length === 0) return NO_WAITING_DIGESTS;
    // Each sender's latest decision, one index lookup apiece, however long its history.
    const decided = await this.deps.prisma.$queryRaw<
      Array<{ senderId: string; judgedAt: Date | null }>
    >`
      SELECT s."senderId", last."judgedAt"
      FROM unnest(${pending.map(({ senderId }) => senderId)}::text[]) AS s("senderId")
      LEFT JOIN LATERAL (
        SELECT "judgedAt" FROM external_messages
        WHERE "externalConversationId" = ${conversationId} AND "senderId" = s."senderId"
          AND "senderIsBot" AND "judgedAt" IS NOT NULL
        ORDER BY "judgedAt" DESC
        LIMIT 1
      ) AS last ON true`;
    const waiting: WaitingDigests = { senders: [], nextDueAt: Number.POSITIVE_INFINITY };
    for (const { senderId } of pending) {
      const last = decided.find((row) => row.senderId === senderId)?.judgedAt;
      const dueAt =
        (last?.getTime() ?? 0) + (policies[senderId]?.rollupHours ?? 0) * 60 * 60 * 1000;
      if (dueAt <= now.getTime()) continue;
      waiting.senders.push(senderId);
      waiting.nextDueAt = Math.min(waiting.nextDueAt, dueAt);
    }
    return waiting;
  }
}

function readBatchContext(
  value: string | null,
): { prompt: string; messageIds: string[] } | undefined {
  if (!value) return undefined;
  try {
    const batch: unknown = JSON.parse(value);
    if (
      batch !== null &&
      typeof batch === "object" &&
      "prompt" in batch &&
      typeof batch.prompt === "string" &&
      "messageIds" in batch &&
      Array.isArray(batch.messageIds) &&
      batch.messageIds.every((id): id is string => typeof id === "string")
    )
      return { prompt: batch.prompt, messageIds: batch.messageIds };
  } catch {
    // Previously persisted batches contain only the plain prompt.
  }
  return { prompt: value, messageIds: [] };
}
