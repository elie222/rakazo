import { createHash } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { groupByRoutineModel, inboundRoutineBlock } from "@rakazo/core";
import type { Prisma, PrismaClient, SendUserMessageInput } from "@rakazo/db";
import { ChatMovedError } from "@rakazo/db";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import {
  isLinkedChat,
  isOwnerChat,
  linkedChatThread,
  OwnerChatMovedError,
} from "../threads/linked-chat-thread.js";

type InboundSource = "webhook" | "github" | "messaging" | "email" | "event";

/** Idempotency key of a messaging wake: one per provider message. */
export function messagingWakeIdempotencyKey(provider: string, handle: string): string {
  return `${provider}:${handle}`;
}

export function inboundDeliveryClientNonce(
  source: InboundSource,
  botId: string,
  idempotencyKey: string,
): string {
  return `${source}:${botId}:${createHash("sha256").update(idempotencyKey).digest("base64url")}`;
}

export type InboundEvents = {
  sendUserMessage(input: SendUserMessageInput & { trigger: "webhook" }): Promise<{
    messageId: string;
    runId: string | null;
    seq: number;
    additionalRunIds?: string[];
  }>;
};

type InboundTarget = {
  bot: { id: string; spaceId: string; userId: string };
  threadId: string;
  memberUserId?: string | null;
};

export function inboundRoutineOwnerWhere(
  userId: string,
  threadId: string,
): Prisma.RoutineWhereInput {
  return {
    userId,
    OR: [
      { memberUserId: null },
      {
        memberUserId: userId,
        bot: {
          conversationMode: "private",
          memberThreads: { some: { id: threadId, memberUserId: userId } },
        },
      },
    ],
  };
}

export async function deliverInboundEvent(
  deps: { events: InboundEvents; jobs: Pick<JobPublisher, "enqueue">; prisma?: PrismaClient },
  target: InboundTarget,
  input: {
    prompt: string;
    attachmentBlocks?: Extract<MessageBlock, { kind: "file" | "image" }>[];
    routines: Array<{
      memberUserId: string | null;
      name: string;
      prompt: string;
      modelProvider: string | null;
      modelId: string | null;
      thinkingLevel: string | null;
    }>;
    source: InboundSource;
    idempotencyKey?: string;
    /** Messaging wakes share the live chat thread; keep a separate webhook run. */
    allowParallelRun?: boolean;
    /** Claims what the wake answers in the transaction that starts its run. */
    claim?: SendUserMessageInput["claim"];
    /** The target is the owner's own chat, checked again as the delivery commits. */
    ownerChat?: boolean;
    /** The words came from a private chat, so they may only land in one. */
    privateOnly?: boolean;
  },
) {
  const owner = { botId: target.bot.id, spaceId: target.bot.spaceId, userId: target.bot.userId };
  const send = async (threadId: string, memberUserId?: string | null) => {
    const routines = input.routines.filter(
      (routine) =>
        routine.memberUserId == null ||
        (routine.memberUserId === memberUserId && memberUserId === owner.userId),
    );
    if (input.routines.length && !routines.length) return null;
    const groups = routines.length ? groupByRoutineModel(routines) : [[]];
    const turns = groups.map(
      (group): Pick<SendUserMessageInput, "blocks" | "prompt" | "modelPin"> => {
        const first = group[0];
        const prompt = first
          ? [
              ...group.map(inboundRoutineBlock),
              "",
              input.source === "github"
                ? "Inbound GitHub event metadata:"
                : input.source === "messaging"
                  ? "Inbound messaging event:"
                  : input.source === "email"
                    ? "Inbound email:"
                    : input.source === "event"
                      ? "Inbound bot event:"
                      : "Inbound webhook payload:",
              input.prompt,
            ].join("\n")
          : input.prompt;
        return {
          blocks: [
            { kind: "delivery" },
            { kind: "text", text: prompt },
            ...(input.attachmentBlocks ?? []),
          ],
          prompt,
          ...(first?.modelProvider && first.modelId
            ? {
                modelPin: {
                  modelProvider: first.modelProvider,
                  modelId: first.modelId,
                  thinkingLevel: first.thinkingLevel ?? null,
                },
              }
            : {}),
        };
      },
    );
    const clientNonce = input.idempotencyKey
      ? inboundDeliveryClientNonce(input.source, target.bot.id, input.idempotencyKey)
      : undefined;
    const privateOnly =
      input.privateOnly || routines.some((routine) => routine.memberUserId != null);
    const claim: SendUserMessageInput["claim"] =
      input.ownerChat || privateOnly
        ? async (tx, sent) => {
            const matches = input.ownerChat ? isOwnerChat : isLinkedChat;
            if (!(await matches(tx, { ...owner, threadId, privateOnly })))
              throw new OwnerChatMovedError();
            return input.claim ? input.claim(tx, sent) : true;
          }
        : input.claim;
    return deps.events.sendUserMessage({
      ...owner,
      threadId,
      trigger: "webhook",
      clientNonce,
      ...turns[0]!,
      ...(turns.length > 1 ? { additionalDeliveries: turns.slice(1) } : {}),
      ...(input.allowParallelRun ? { allowParallelRun: true } : {}),
      ...(claim ? { claim } : {}),
    });
  };
  // A retry after a mode switch reaches the owner's other chat, where its nonce is new.
  if (input.idempotencyKey && deps.prisma) {
    const landed = await deps.prisma.message.findFirst({
      where: {
        clientNonce: inboundDeliveryClientNonce(input.source, owner.botId, input.idempotencyKey),
        NOT: { threadId: target.threadId },
        thread: {
          OR: [{ botId: owner.botId }, { memberBotId: owner.botId, memberUserId: owner.userId }],
        },
      },
      select: { id: true },
    });
    if (landed) return { ok: true as const, ignored: true as const };
  }
  // A mode switch committed after the target was read moves the owner's chat: deliver once more
  // to where it is now, and fail if it moved again so the sender retries.
  const sent = await send(target.threadId, target.memberUserId).catch(async (error: unknown) => {
    const movedError = error instanceof OwnerChatMovedError || error instanceof ChatMovedError;
    if (!movedError || !deps.prisma || input.source === "event") throw error;
    // Files were stored for the old chat's audience, so they never follow it to another chat.
    if (input.attachmentBlocks?.length) throw error;
    const moved = await linkedChatThread(deps.prisma, owner);
    if (!moved || moved.id === target.threadId) throw error;
    return send(moved.id, moved.memberUserId);
  });

  if (!sent) return { ok: true as const, ignored: true as const };
  if (sent.runId) {
    // A retry can be scheduled between replay lookup and enqueue.
    await Promise.all(
      [sent.runId, ...(sent.additionalRunIds ?? [])].map((id) =>
        wakeRun(deps.jobs, id, { keepExisting: true }),
      ),
    );
  }

  return { ok: true as const, messageId: sent.messageId, runId: sent.runId, seq: sent.seq };
}
