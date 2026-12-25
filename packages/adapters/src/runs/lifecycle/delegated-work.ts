import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  botMessageContext,
  HELPER_RESULT_TRIGGER,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { GROUP_HANDOFF_KEY_PREFIX } from "../../bots/group-handoff.js";

type Db = Pick<Prisma.TransactionClient, "run" | "message" | "cloudAgent">;

/** Whose work to follow, and the chat and time before which it was handed on. */
export type DelegationSource = { spaceId: string; userId: string; threadId: string; before: Date };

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
      role: true,
      blocks: true,
      clientNonce: true,
      replyTo: { select: { runId: true } },
    },
  },
} satisfies Prisma.RunSelect;
type LinkedRun = Prisma.RunGetPayload<{ select: typeof runSelect }>;

/** This person's unfinished runs and coding agents that the chat's runs handed on, at any depth. */
export async function findDelegatedWork(db: Db, source: DelegationSource) {
  const mine = { spaceId: source.spaceId, userId: source.userId };

  /** The run that handed this one its work. */
  const handedOnBy = async (run: LinkedRun): Promise<string | null | undefined> => {
    if (run.delegatedFromRunId) return run.delegatedFromRunId;
    // A new bot's task is keyed `spawn:<the run that created the bot>:...`.
    if (run.trigger === "spawn") return run.clientNonce?.split(":")[1];
    if (run.trigger === "cloud_agent") {
      // The wake is keyed `cloud-agent-wake-run:<agent>:...`, the agent `<the run that launched it>:...`.
      const agent = await db.cloudAgent.findFirst({
        where: { ...mine, id: run.clientNonce?.split(":")[1] ?? "" },
        select: { operationKey: true },
      });
      return agent?.operationKey.split(":")[0];
    }
    const message = run.sourceMessage;
    if (message?.role === "bot" && message.clientNonce?.startsWith(GROUP_HANDOFF_KEY_PREFIX))
      return message.clientNonce.slice(GROUP_HANDOFF_KEY_PREFIX.length).split(":")[0];
    const received = message && botMessageContext(storedMessageBlocks(message));
    if (!received) return null;
    // An answer continues the work of the bot that asked, not of the bot that answered.
    if (received.intent && received.intent !== "request" && received.intent !== "question")
      return message.replyTo?.runId;
    const id = received.returnToMessageId;
    return id && (await db.message.findUnique({ where: { id }, select: { runId: true } }))?.runId;
  };

  const comesFromSource = async (runId: string | null | undefined): Promise<boolean> => {
    const run =
      runId && (await db.run.findFirst({ where: { ...mine, id: runId }, select: runSelect }));
    if (!run) return false;
    if (run.threadId === source.threadId && run.createdAt < source.before) return true;
    return comesFromSource(await handedOnBy(run));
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
  for (const { operationKey, ...agent } of await db.cloudAgent.findMany({
    where: { ...mine, status: "running", cancelRequested: false },
    select: { id: true, generation: true, operationKey: true },
  }))
    if (await comesFromSource(operationKey.split(":")[0])) agents.push(agent);

  return { runs, agents };
}

/** Whether Stop in this chat still has work elsewhere to reach. */
export async function hasDelegatedWork(
  db: Db,
  { spaceId, userId }: { spaceId: string; userId: string },
  threadId: string,
): Promise<boolean> {
  const work = await findDelegatedWork(db, { spaceId, userId, threadId, before: new Date() });
  return work.runs.length > 0 || work.agents.length > 0;
}
