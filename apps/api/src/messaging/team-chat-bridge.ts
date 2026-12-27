import type {
  JobPublisher,
  MessagingInboundAttachment,
  TeamChatInboundMessage,
} from "@rakazo/adapter-kit";
import { teamChatEngageJob } from "@rakazo/adapter-kit";
import type { TeamChat, TranscriptFiles } from "@rakazo/adapters";
import {
  mentionEditFileKey,
  TEAM_CHAT_ENGAGE_BACKUP_MS,
  TEAM_CHAT_ROUTING_MS,
  teamChatAttachmentNonce,
  teamChatMirrorLeaseKey,
  updateUnderLease,
  voiceTranscriptsFor,
} from "@rakazo/adapters";
import { ATTACHMENT_MAX_COUNT, isAttachmentAudioMimeType } from "@rakazo/contracts";
import { deadlineSignal, withAbort } from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient } from "@rakazo/db";
import {
  businessChatMember,
  isUniqueViolation,
  LeaseHeldError,
  spacePaused,
  withLease,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { InboundAttachmentStore, InboundVoiceTranscriber } from "./inbound-attachments.js";
import {
  storeInboundAttachments,
  transcribeStoredAttachments,
  VOICE_TRANSCRIBE_BUDGET_MS,
} from "./inbound-attachments.js";
import type { MessagingReceipts } from "./messaging-receipts.js";

function messageFields(externalConversationId: string, message: TeamChatInboundMessage) {
  return {
    externalConversationId,
    providerEventId: message.eventId,
    kind: message.kind,
    senderId: message.senderId,
    senderName: message.senderName,
    senderIsBot: message.senderIsBot ?? false,
    content: message.content,
    replyThreadId: message.replyThreadId,
  };
}

export interface TeamChatBridgeDeps {
  prisma: PrismaClient;
  teamChat: Pick<
    TeamChat,
    "mirrorTranscript" | "startAgentRun" | "scheduleAmbientIn" | "storedFiles"
  >;
  jobs: Pick<JobPublisher, "enqueueIn">;
  fetchThreadHistory?: (message: TeamChatInboundMessage) => Promise<TeamChatInboundMessage[]>;
  storeAttachment?: InboundAttachmentStore;
  /** Transcribes the voice notes of live messages; thread history is never transcribed. */
  transcribe?: InboundVoiceTranscriber;
  /** A stored file's bytes, to transcribe a voice note thread history kept without its words. */
  readAttachmentBytes?: (input: {
    spaceId: string;
    userId: string;
    botId: string;
    artifactId: string;
    signal?: AbortSignal;
  }) => Promise<Uint8Array | null>;
  providerId: string;
  botId: string;
  workspaceId?: string;
  isAvailable?: () => Promise<boolean>;
  acknowledge?: MessagingReceipts["acknowledge"];
}

type TargetBot = { id: string; spaceId: string; userId: string };

type LiveMessage = Parameters<TeamChatBridgeDeps["teamChat"]["mirrorTranscript"]>[0] & {
  externalConversation: { workspaceId: string };
};

/** Outlasts storing a message's files and transcribing them, with room for the mirror after. */
const MIRROR_LEASE_MS = VOICE_TRANSCRIBE_BUDGET_MS + 15_000;

type TeamChatInboundTarget = {
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  externalMessageId: string;
  /** Routine routing owns the message until it settles or its time runs out. */
  deferred: boolean;
  /** The files this delivery stored for the message, with their transcripts. */
  files?: TranscriptFiles;
};

/**
 * One workspace's team chat for one bot, as seen by the API process its webhooks reach. Each
 * message is recorded with the job that backs it up, mirrored into the bot's Rakazo thread, and
 * answered at once: a direct message or mention starts its agent run here, an ambient one waits
 * for its conversation's scheduled decision, and a deferred one goes to routine routing first.
 */
export class TeamChatBridge {
  private readonly threadBackfills = new Map<string, Promise<void>>();
  private target: Promise<TargetBot> | undefined;

  constructor(private readonly deps: TeamChatBridgeDeps) {}

  /** Provider used for ExternalConversation rows and routine wake nonces. */
  get providerId(): string {
    return this.deps.providerId;
  }

  /** Whether the bot's Space is paused, so its workspace's messages are dropped unrecorded. */
  async paused(): Promise<boolean> {
    const bot = await this.deps.prisma.bot.findUnique({
      where: { id: this.deps.botId },
      select: { spaceId: true },
    });
    return Boolean(bot && (await spacePaused(this.deps.prisma, bot.spaceId)));
  }

  async receive(
    message: TeamChatInboundMessage,
    options: { defer?: boolean } = {},
  ): Promise<TeamChatInboundTarget> {
    if (this.deps.workspaceId && message.workspaceId !== this.deps.workspaceId)
      throw new Error("Messaging workspace mismatch");
    if (this.deps.isAvailable && !(await this.deps.isAvailable()))
      throw new Error("Messaging workspace unavailable");
    await this.backfillThreadHistory(message);
    const conversation = await this.upsertConversation(message);
    const status = options.defer
      ? "deferred"
      : message.kind === "ambient"
        ? "observed"
        : "received";
    const { recorded, editFiles, accepted } = await this.record(conversation, message, status);
    if (message.kind !== "ambient") {
      const externalMessageId = recorded.id;
      this.deps.acknowledge?.(message.conversationId, message.eventId, () =>
        this.handled(externalMessageId),
      );
    }
    const target = {
      spaceId: conversation.spaceId,
      userId: conversation.userId,
      botId: conversation.botId,
      threadId: conversation.thread.id,
      externalMessageId: recorded.id,
    };
    // Only the delivery that promoted the message may route the edited text.
    if (
      recorded.kind !== message.kind ||
      (!accepted && (message.editId || mentionEditFileKey(recorded)))
    )
      return { ...target, deferred: false };
    const live = { ...recorded, externalConversation: conversation };
    // A voice note mirrored without its words, by thread history or a backup job, still needs them.
    const needsWords = recorded.voiceTranscripts === null && this.hearsVoice(message);
    let files = editFiles;
    if (!files && (!recorded.threadMessageId || needsWords)) {
      try {
        files = await withLease(
          this.deps.prisma,
          teamChatMirrorLeaseKey(recorded.id),
          { ttlMs: MIRROR_LEASE_MS },
          (lease) => this.mirrorLive(live, message, lease),
        );
      } catch (error) {
        if (!(error instanceof LeaseHeldError)) throw error;
        // Another process is storing, transcribing and mirroring this message, and answers it
        // after; its backup job takes over if that process stops.
        return { ...target, deferred: false };
      }
      // The decision waits while a mirror lease is held, and runs once the mirror is done.
      if (recorded.status === "observed")
        await this.deps.prisma.$transaction((tx) =>
          this.deps.teamChat.scheduleAmbientIn(tx, conversation.id),
        );
    }
    // Routine routing reads the message's files, which an earlier delivery may have kept.
    if (!files && recorded.status === "deferred")
      files = await this.deps.teamChat.storedFiles(live, message.attachments ?? []);
    if (recorded.status === "received")
      await this.deps.teamChat.startAgentRun(recorded.id, ["received"]);
    return {
      ...target,
      deferred: recorded.status === "deferred",
      ...(files?.artifacts.length || files?.unavailable.length ? { files } : {}),
    };
  }

  /** Whether the message carries audio that this bridge can transcribe. */
  private hearsVoice(message: TeamChatInboundMessage): boolean {
    return Boolean(
      this.deps.transcribe &&
        message.attachments?.some((attachment) => isAttachmentAudioMimeType(attachment.mimeType)),
    );
  }

  /**
   * Stores, transcribes and mirrors a live message under its mirror lease, as of what the lease's
   * earlier holders committed: an unmirrored message is mirrored, and a voice note mirrored
   * without its words gets them from the files kept for it. `live` takes the committed state, so
   * a caller that finds nothing left to do reads the words another process kept.
   */
  private async mirrorLive(
    live: LiveMessage & { voiceTranscripts: Prisma.JsonValue | null },
    message: TeamChatInboundMessage,
    lease: HeldLease,
  ): Promise<TranscriptFiles | undefined> {
    const current = await this.deps.prisma.externalMessage.findUnique({
      where: { id: live.id },
      select: { threadMessageId: true, voiceTranscripts: true },
    });
    if (!current) return undefined;
    live.threadMessageId = current.threadMessageId;
    live.voiceTranscripts = current.voiceTranscripts;
    if (!current.threadMessageId) {
      const files = await this.storeFiles(
        live.id,
        live.externalConversation,
        message.attachments ?? [],
        { transcribe: true, signal: lease.signal },
      );
      await this.deps.teamChat.mirrorTranscript(live, files, {
        recordVoiceTranscripts: this.hearsVoice(message),
        lease,
      });
      return files;
    }
    if (current.voiceTranscripts !== null || !this.hearsVoice(message)) return undefined;
    return this.transcribeKept(live, message, lease);
  }

  /** Transcribes the voice notes already stored for a message and keeps their words. */
  private async transcribeKept(
    live: LiveMessage & { voiceTranscripts: Prisma.JsonValue | null },
    message: TeamChatInboundMessage,
    lease: HeldLease,
  ): Promise<TranscriptFiles> {
    const conversation = live.externalConversation;
    const kept = await this.deps.teamChat.storedFiles(live, message.attachments ?? []);
    const stored = await this.withKeptAudio(
      conversation,
      kept.artifacts.map((artifact) => ({ artifact, bytes: undefined })),
      lease.signal,
    );
    const artifacts = await transcribeStoredAttachments(
      this.deps.transcribe,
      conversation,
      stored,
      lease.signal,
    );
    const files = { artifacts, unavailable: kept.unavailable };
    // Kept even when empty, so a later redelivery does not transcribe it again.
    await updateUnderLease(
      this.deps.prisma,
      lease,
      live.id,
      {
        voiceTranscripts: voiceTranscriptsFor(files),
      },
      live.kind,
    );
    live.voiceTranscripts = voiceTranscriptsFor(files);
    return files;
  }

  /**
   * Reads the stored bytes of audio a delivery has no download for: a file kept by thread history,
   * or by a delivery that stopped before mirroring, which the store hands back without them. Each
   * read gets the transcription budget and stops with `signal`; one that does not finish in time
   * leaves its file untranscribed.
   */
  private withKeptAudio<T extends { id: string; mimeType: string }>(
    conversation: { spaceId: string; userId: string; botId: string },
    stored: ReadonlyArray<{ artifact: T; bytes: Uint8Array | undefined }>,
    signal?: AbortSignal,
  ): Promise<Array<{ artifact: T; bytes: Uint8Array | undefined }>> {
    const read = this.deps.readAttachmentBytes;
    const readKept = async (artifactId: string) => {
      if (!read) return undefined;
      const bounded = deadlineSignal(VOICE_TRANSCRIBE_BUDGET_MS, signal);
      const bytes = await bestEffort(
        "read a kept voice note to transcribe",
        withAbort(
          read({
            spaceId: conversation.spaceId,
            userId: conversation.userId,
            botId: conversation.botId,
            artifactId,
            signal: bounded,
          }),
          bounded,
        ),
      );
      return bytes ?? undefined;
    };
    return Promise.all(
      stored.map(async ({ artifact, bytes }) => ({
        artifact,
        bytes:
          bytes ??
          (isAttachmentAudioMimeType(artifact.mimeType) ? await readKept(artifact.id) : undefined),
      })),
    );
  }

  /**
   * Records a live message and its backup job together. A redelivered message keeps its row; a
   * message an earlier thread backfill recorded as history becomes live, and an unanswered
   * ambient message that an edit makes mention the bot becomes that mention.
   */
  private async record(
    conversation: {
      id: string;
      workspaceId: string;
      spaceId: string;
      userId: string;
      botId: string;
    },
    message: TeamChatInboundMessage,
    status: "received" | "observed" | "deferred",
  ) {
    const write = async () => {
      const existing = await this.deps.prisma.externalMessage.findUnique({
        where: {
          externalConversationId_providerEventId: {
            externalConversationId: conversation.id,
            providerEventId: message.eventId,
          },
        },
      });
      const history = existing?.engagementReason === "thread_history";
      const unanswered = {
        kind: "ambient",
        status: { in: ["observed", "ignored", "deferred"] },
        engagementReason: null,
      };
      if (
        existing &&
        !history &&
        !(
          message.editId &&
          existing.kind === "ambient" &&
          unanswered.status.in.includes(existing.status) &&
          existing.engagementReason === null
        )
      )
        return { recorded: existing, accepted: false, editFiles: undefined };

      // Concurrent edits may both store files before one claims the row. Commit only
      // the winning file key with its text, so recovery cannot pick up another edit's files.
      const editKey =
        existing && message.editId ? `mention_edit:${existing.id}:${message.editId}` : null;
      const editFiles = editKey
        ? await this.storeFiles(editKey, conversation, message.attachments ?? [], {
            transcribe: true,
          })
        : undefined;
      return this.deps.prisma.$transaction(async (tx) => {
        const live = {
          kind: message.kind,
          status,
          content: message.content,
          judgedAt: null,
          engagementReason: editKey,
          ...(editFiles ? { voiceTranscripts: voiceTranscriptsFor(editFiles) } : {}),
        };
        if (existing) {
          const claimed = await tx.externalMessage.updateMany({
            where: {
              id: existing.id,
              ...(history ? { engagementReason: "thread_history" } : unanswered),
            },
            data: live,
          });
          if (!claimed.count) return { recorded: existing, accepted: false, editFiles: undefined };
        }
        const recorded = existing
          ? { ...existing, ...live }
          : await tx.externalMessage.create({
              data: { ...messageFields(conversation.id, message), status },
            });
        await this.scheduleIn(tx, recorded.id, conversation.id, status, message);
        return { recorded, accepted: true, editFiles };
      });
    };
    // Two deliveries of one event can both miss the row; the second then finds the first's.
    return write().catch((error: unknown) => {
      if (isUniqueViolation(error)) return write();
      throw error;
    });
  }

  private async scheduleIn(
    tx: Prisma.TransactionClient,
    externalMessageId: string,
    conversationId: string,
    status: "received" | "observed" | "deferred",
    message: TeamChatInboundMessage,
  ): Promise<void> {
    if (status === "observed") {
      // A voice note is judged by its words, so the decision waits while it may be transcribed.
      await this.deps.teamChat.scheduleAmbientIn(
        tx,
        conversationId,
        this.hearsVoice(message) ? MIRROR_LEASE_MS : 0,
      );
      return;
    }
    const due = status === "deferred" ? TEAM_CHAT_ROUTING_MS : TEAM_CHAT_ENGAGE_BACKUP_MS;
    await this.deps.jobs.enqueueIn(
      tx,
      teamChatEngageJob(externalMessageId, new Date(Date.now() + due)),
    );
  }

  /** Whether the message's answer has gone out, or nobody will answer it. */
  private async handled(externalMessageId: string): Promise<boolean> {
    const row = await this.deps.prisma.externalMessage.findUnique({
      where: { id: externalMessageId },
      select: { status: true },
    });
    if (row?.status === "ignored" || row?.status === "cancelled") return true;
    if (row?.status !== "delivered") return false;
    const unsent = await this.deps.prisma.messagingOutbound.count({
      where: {
        // Every part of the answer, including a failure notice. Not out yet: waiting, or
        // claimed (sent with no handle yet). A failed send is over.
        OR: [
          {
            idempotencyKey: `external-message:${externalMessageId}`,
            status: { in: ["pending", "retry"] },
          },
          {
            idempotencyKey: `external-message:${externalMessageId}`,
            status: "sent",
            providerHandle: null,
          },
          {
            idempotencyKey: { startsWith: `external-message:${externalMessageId}:` },
            status: { in: ["pending", "retry"] },
          },
          {
            idempotencyKey: { startsWith: `external-message:${externalMessageId}:` },
            status: "sent",
            providerHandle: null,
          },
        ],
      },
    });
    return unsent === 0;
  }

  private async storeFiles(
    externalMessageId: string,
    conversation: { workspaceId: string; spaceId: string; userId: string; botId: string },
    attachments: MessagingInboundAttachment[],
    options: {
      limit?: number;
      downloadDeadline?: number;
      transcribe?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<TranscriptFiles> {
    const { stored, unavailable } = await storeInboundAttachments(
      this.deps.storeAttachment,
      conversation,
      attachments,
      {
        clientNonce: (index) => teamChatAttachmentNonce(externalMessageId, index),
        limit: options.limit ?? ATTACHMENT_MAX_COUNT,
        downloadDeadline: options.downloadDeadline,
        memberUserId: businessChatMember(conversation) ?? undefined,
      },
    );
    const artifacts = options.transcribe
      ? await transcribeStoredAttachments(
          this.deps.transcribe,
          conversation,
          await this.withKeptAudio(conversation, stored, options.signal),
          options.signal,
        )
      : stored.map(({ artifact }) => artifact);
    return { artifacts, unavailable };
  }

  private async backfillThreadHistory(message: TeamChatInboundMessage): Promise<void> {
    if (!message.replyThreadId) return;
    const key = JSON.stringify([
      this.deps.providerId,
      message.workspaceId,
      message.conversationKey,
      message.replyThreadId,
    ]);
    const pending = this.threadBackfills.get(key);
    if (pending) return pending;
    const fetchThreadHistory = this.deps.fetchThreadHistory;
    if (!fetchThreadHistory || message.kind === "ambient") return;
    const backfill = (async () => {
      if (await this.knowsReplyThread(message)) return;
      const downloadDeadline = Date.now() + 2_000;
      try {
        await this.receiveHistory(await fetchThreadHistory(message), downloadDeadline);
      } catch (error) {
        getLogger().warn("team chat thread history was not loaded", {
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    this.threadBackfills.set(key, backfill);
    try {
      await backfill;
    } finally {
      this.threadBackfills.delete(key);
    }
  }

  private async knowsReplyThread(message: TeamChatInboundMessage): Promise<boolean> {
    const replyThreadId = message.replyThreadId;
    if (!replyThreadId || replyThreadId === message.eventId) return true;
    const known = await this.deps.prisma.externalMessage.findFirst({
      where: {
        OR: [{ providerEventId: replyThreadId }, { replyThreadId }],
        externalConversation: {
          provider: this.deps.providerId,
          workspaceId: message.workspaceId,
          externalKey: message.conversationKey,
        },
      },
      select: { id: true },
    });
    return known !== null;
  }

  /** The earlier messages of a thread the bot joins, recorded as transcript-only history. */
  private async receiveHistory(
    messages: TeamChatInboundMessage[],
    downloadDeadline: number,
  ): Promise<void> {
    const first = messages[0];
    if (!first) return;
    const conversation = await this.upsertConversation(first);
    const fileLimits = newestFirstFileLimits(messages, ATTACHMENT_MAX_COUNT);
    // A concurrent live delivery wins its row. Read the whole batch back in one query, then
    // mirror it in provider order, including any earlier attempt that stopped before mirroring.
    await this.deps.prisma.externalMessage.createMany({
      skipDuplicates: true,
      data: messages.map((message) => ({
        ...messageFields(conversation.id, message),
        status: "ignored",
        engagementReason: "thread_history",
        judgedAt: new Date(),
      })),
    });
    const rows = await this.deps.prisma.externalMessage.findMany({
      where: {
        externalConversationId: conversation.id,
        providerEventId: { in: messages.map((message) => message.eventId) },
      },
    });
    const byEvent = new Map(rows.map((row) => [row.providerEventId, row]));
    for (const [index, message] of messages.entries()) {
      const recorded = byEvent.get(message.eventId);
      if (!recorded || recorded.threadMessageId) continue;
      byEvent.delete(message.eventId);
      const files = await this.storeFiles(recorded.id, conversation, message.attachments ?? [], {
        limit: fileLimits[index],
        downloadDeadline,
      });
      await this.deps.teamChat.mirrorTranscript(
        { ...recorded, externalConversation: conversation },
        files,
      );
    }
  }

  private loadTarget(): Promise<TargetBot> {
    this.target ??= this.deps.prisma.bot
      .findFirst({
        where: { id: this.deps.botId, archivedAt: null },
        select: { id: true, spaceId: true, userId: true },
      })
      .then((bot) => {
        if (!bot) throw new Error(`Team chat target bot ${this.deps.botId} was not found`);
        return bot;
      });
    // A failed lookup is tried again by the next message.
    this.target.catch(() => {
      this.target = undefined;
    });
    return this.target;
  }

  private async upsertConversation(message: TeamChatInboundMessage) {
    const target = await this.loadTarget();
    const conversation = await this.deps.prisma.externalConversation.upsert({
      where: {
        spaceId: target.spaceId,
        botId: target.id,
        provider_workspaceId_externalKey: {
          provider: this.deps.providerId,
          workspaceId: message.workspaceId,
          externalKey: message.conversationKey,
        },
      },
      create: {
        provider: this.deps.providerId,
        workspaceId: message.workspaceId,
        externalKey: message.conversationKey,
        conversationId: message.conversationId,
        displayName: message.conversationName,
        participantNames: message.participantNames ?? [],
        spaceId: target.spaceId,
        botId: target.id,
        userId: target.userId,
        thread: { create: { spaceId: target.spaceId, userId: target.userId } },
      },
      update: {
        conversationId: message.conversationId,
        ...(message.conversationName ? { displayName: message.conversationName } : {}),
        ...(message.participantNames?.length ? { participantNames: message.participantNames } : {}),
      },
      include: { thread: { select: { id: true } } },
    });
    if (
      conversation.botId !== target.id ||
      conversation.spaceId !== target.spaceId ||
      !conversation.thread
    ) {
      throw new Error("Team chat conversation belongs to a different Rakazo target");
    }
    return { ...conversation, thread: conversation.thread };
  }
}

/** Splits a file budget across messages, giving the newest ones their files first. */
function newestFirstFileLimits(
  messages: ReadonlyArray<{ attachments?: readonly unknown[] }>,
  budget: number,
): number[] {
  let remaining = budget;
  return messages
    .toReversed()
    .map((message) => {
      const limit = Math.min(message.attachments?.length ?? 0, remaining);
      remaining -= limit;
      return limit;
    })
    .toReversed();
}
