import type { JobPublisher } from "@rakazo/adapter-kit";
import { SpaceEventTopicSchema } from "@rakazo/contracts";
import { eventPassesFilter, INBOUND_ROUTINE_MAX, jsonRoutineEvent } from "@rakazo/core";
import type { PrismaClient, Run } from "@rakazo/db";
import { accountDeactivated, assertSpaceNotPaused, isPrivateBot, Prisma } from "@rakazo/db";
import { ownerChatThreadId } from "../threads/linked-chat-thread.js";
import type { InboundEvents } from "../webhooks/inbound-delivery.js";
import { deliverInboundEvent, inboundRoutineOwnerWhere } from "../webhooks/inbound-delivery.js";
import { botEventPrompt } from "./bot-events.prompt.js";
import { routineTimerScheduledFor } from "./routine-coalescing.js";
import { storedBotEvents } from "./routine-triggers.js";

export function canEmitBotEvent(
  run: Pick<Run, "trigger" | "userId" | "routineId" | "clientNonce">,
  ownerId: string,
  groupId: string | null,
) {
  return (
    run.userId === ownerId &&
    !groupId &&
    (run.trigger === "user" ||
      Boolean(
        run.trigger === "routine" &&
          run.routineId &&
          routineTimerScheduledFor(run.routineId, run.clientNonce),
      ))
  );
}

export async function emitSpaceEvent(
  deps: { prisma: PrismaClient; events: InboundEvents; jobs: Pick<JobPublisher, "enqueue"> },
  run: Pick<Run, "id" | "spaceId" | "botId" | "userId" | "routineId" | "trigger">,
  input: { topic: unknown; data: unknown; effectKey: string; privateChat: boolean },
) {
  const topic = SpaceEventTopicSchema.safeParse(input.topic);
  if (!topic.success) return { error: "Use a dotted topic like server.disk.measured." };
  const data = input.data === undefined ? {} : input.data;
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    Buffer.byteLength(JSON.stringify(data)) > 16384
  )
    return { error: "Send a JSON object up to 16 KB." };
  const { prisma } = deps;
  const { spaceId, userId, botId } = run;
  const owned = { spaceId, userId, archivedAt: null };
  const source = await prisma.bot.findFirst({
    where: {
      ...owned,
      id: botId,
      ...(run.trigger === "routine"
        ? {
            routines: {
              some: {
                id: run.routineId ?? "",
                spaceId,
                userId,
                active: true,
                watch: { equals: Prisma.DbNull },
              },
            },
          }
        : {}),
    },
    select: { name: true, conversationMode: true },
  });
  if (
    !source ||
    isPrivateBot(source) !== input.privateChat ||
    (await accountDeactivated(prisma, userId))
  )
    return { error: "The sending bot is unavailable." };
  await assertSpaceNotPaused(prisma, spaceId);
  const listening = {
    spaceId,
    userId,
    active: true,
    spaceEvents: { array_contains: [{ botId, topic: topic.data }] },
  };
  const bots = await prisma.bot.findMany({
    where: {
      ...owned,
      id: { not: botId },
      conversationMode: source.conversationMode,
      routines: { some: listening },
    },
    select: {
      id: true,
      userId: true,
      spaceId: true,
      conversationMode: true,
      thread: { select: { id: true } },
    },
  });
  const read = jsonRoutineEvent(data);
  const prompt = botEventPrompt(source.name, topic.data, data);
  // One unavailable chat must not strand other listeners. Replays reuse each bot's nonce.
  const results = await Promise.allSettled(
    bots.map(async (bot) => {
      if (!bot.thread) return false;
      const threadId = await ownerChatThreadId(prisma, { ...bot, thread: bot.thread });
      const candidates = await prisma.routine.findMany({
        where: { ...listening, botId: bot.id, ...inboundRoutineOwnerWhere(userId, threadId) },
        select: {
          id: true,
          name: true,
          prompt: true,
          modelProvider: true,
          modelId: true,
          thinkingLevel: true,
          memberUserId: true,
          spaceEvents: true,
        },
        orderBy: { updatedAt: "desc" },
      });
      const routines = candidates
        .filter((row) =>
          storedBotEvents(row).some(
            (event) =>
              event.botId === botId &&
              event.topic === topic.data &&
              eventPassesFilter(event.where ? { where: event.where } : undefined, read),
          ),
        )
        .slice(0, INBOUND_ROUTINE_MAX);
      if (!routines.length) return false;
      await deliverInboundEvent(
        deps,
        { bot, threadId, memberUserId: input.privateChat ? userId : null },
        {
          source: "event",
          ownerChat: true,
          privateOnly: input.privateChat,
          prompt,
          routines,
          idempotencyKey: JSON.stringify([run.id, input.effectKey]),
        },
      );
      return true;
    }),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  return {
    ok: true,
    delivered: results.filter((result) => result.status === "fulfilled" && result.value).length,
  };
}
