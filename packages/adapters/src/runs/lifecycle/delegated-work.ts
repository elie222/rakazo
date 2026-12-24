import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  botMessageContext,
  HELPER_RESULT_TRIGGER,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { GROUP_HANDOFF_KEY_PREFIX } from "../../bots/group-handoff.js";
import { cloudAgentOfWakeRun } from "../../cloud-agents/cloud-agent-service.js";

type Db = Pick<Prisma.TransactionClient, "run" | "message" | "cloudAgent">;

/** Whose work to follow, and the runs it must come from: a chat's before a time, or named ones. */
export type DelegationSource = { spaceId: string; userId: string } & (
  | { threadId: string; before: Date }
  | { runIds: string[] }
);

const runSelect = {
  id: true,
  botId: true,
  threadId: true,
  createdAt: true,
  trigger: true,
  clientNonce: true,
  delegatedFromRunId: true,
  sourceMessage: {
    select: {
      id: true,
      threadId: true,
      role: true,
      blocks: true,
      clientNonce: true,
      replyTo: { select: { runId: true } },
    },
  },
} satisfies Prisma.RunSelect;
type LinkedRun = Prisma.RunGetPayload<{ select: typeof runSelect }>;

/** This person's unfinished runs and coding agents that the source's runs handed on, at any depth. */
export async function findDelegatedWork(db: Db, source: DelegationSource) {
  const mine = { spaceId: source.spaceId, userId: source.userId };

  const runOfMessage = async (id: string | null | undefined) =>
    id ? (await db.message.findUnique({ where: { id }, select: { runId: true } }))?.runId : null;

  /** The run that handed this one its work. */
  const handedOnBy = async (run: LinkedRun): Promise<string | null | undefined> => {
    if (run.delegatedFromRunId) return run.delegatedFromRunId;
    // A new bot's task is keyed `spawn:<the run that created the bot>:...`.
    if (run.trigger === "spawn") return run.clientNonce?.split(":")[1];
    if (run.trigger === "cloud_agent") {
      const agent = await db.cloudAgent.findFirst({
        where: { ...mine, id: cloudAgentOfWakeRun(run.clientNonce) ?? "" },
        select: { messageId: true },
      });
      return runOfMessage(agent?.messageId);
    }
    const message = run.sourceMessage;
    if (message?.role === "bot" && message.clientNonce?.startsWith(GROUP_HANDOFF_KEY_PREFIX))
      return message.clientNonce.slice(GROUP_HANDOFF_KEY_PREFIX.length).split(":")[0];
    const received = message && botMessageContext(storedMessageBlocks(message));
    if (!received) return null;
    // An answer continues the work of the bot that asked, not of the bot that answered.
    return !received.intent || received.intent === "request" || received.intent === "question"
      ? runOfMessage(received.returnToMessageId)
      : message.replyTo?.runId;
  };

  const comesFromSource = async (runId: string | null | undefined): Promise<boolean> => {
    const run =
      runId && (await db.run.findFirst({ where: { ...mine, id: runId }, select: runSelect }));
    if (!run) return false;
    const isSource =
      "runIds" in source
        ? source.runIds.includes(run.id)
        : run.threadId === source.threadId && run.createdAt < source.before;
    return isSource || comesFromSource(await handedOnBy(run));
  };

  const runs: LinkedRun[] = [];
  for (const run of await db.run.findMany({
    where: {
      ...mine,
      status: { in: [...ACTIVE_RUN_STATUSES] },
      OR: [
        {
          trigger: {
            in: [
              "bot_message",
              "cloud_agent",
              "spawn",
              BACKGROUND_HELPER_TRIGGER,
              HELPER_RESULT_TRIGGER,
            ],
          },
        },
        {
          trigger: "follow_up",
          sourceMessage: { role: "bot", clientNonce: { startsWith: GROUP_HANDOFF_KEY_PREFIX } },
        },
      ],
    },
    select: runSelect,
  }))
    if (await comesFromSource(await handedOnBy(run))) runs.push(run);

  const agents: Array<{ id: string; generation: number }> = [];
  // One that Stop already reached has given up its wake.
  for (const { messageId, wakeGeneration, ...agent } of await db.cloudAgent.findMany({
    where: { ...mine, status: "running" },
    select: { id: true, messageId: true, generation: true, wakeGeneration: true },
  }))
    if (wakeGeneration < agent.generation && (await comesFromSource(await runOfMessage(messageId))))
      agents.push(agent);

  return { runs, agents };
}

/** Whether Stop in this chat still has work elsewhere to reach. Its own helpers have their cards. */
export async function hasDelegatedWork(
  db: Db,
  { spaceId, userId }: { spaceId: string; userId: string },
  threadId: string,
): Promise<boolean> {
  const work = await findDelegatedWork(db, { spaceId, userId, threadId, before: new Date() });
  return (
    work.agents.length > 0 ||
    work.runs.some(
      (run) =>
        run.trigger !== BACKGROUND_HELPER_TRIGGER || run.sourceMessage?.threadId !== threadId,
    )
  );
}
