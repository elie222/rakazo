import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  botMessageContext,
  HELPER_RESULT_TRIGGER,
  isQuietPeerUpdate,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { readJsonColumn, storedMessageBlocks } from "@rakazo/db";
import { z } from "zod";
import { GROUP_HANDOFF_KEY_PREFIX } from "../../bots/group-handoff.js";

type Db = Pick<Prisma.TransactionClient, "run" | "message" | "cloudAgent">;

/** Whose work to follow, and the chat and time (epoch ms) before which it was handed on. */
export type DelegationSource = {
  spaceId: string;
  userId: string;
  threadId: string;
  before: number;
};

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
export type LinkedRun = Prisma.RunGetPayload<{ select: typeof runSelect }>;

/** The run that last put a coding agent to work: a follow-up's, or the one its key starts with. */
const askedBy = (agent: { id: string; operationKey: string; launchRequest: Prisma.JsonValue }) =>
  readJsonColumn(
    z.object({ followUpRunId: z.string().optional() }),
    agent.launchRequest,
    { table: "cloud_agents", column: "launchRequest", id: agent.id },
    { fallback: {} },
  ).followUpRunId ?? agent.operationKey.split(":")[0];

/** This person's unfinished runs and coding agents that the chat's runs handed on, at any depth. */
export async function findDelegatedWork(db: Db, source: DelegationSource) {
  const mine = { spaceId: source.spaceId, userId: source.userId };

  const linkedRun = async (id: string | null | undefined) =>
    id ? db.run.findFirst({ where: { ...mine, id }, select: runSelect }) : null;

  /** The run that handed this one its work. It is always an older one, so following it ends. */
  const handedOnBy = async (run: LinkedRun): Promise<string | null | undefined> => {
    if (run.delegatedFromRunId) return run.delegatedFromRunId;
    // A new bot's task is keyed `spawn:<the run that created the bot>:...`.
    if (run.trigger === "spawn") return run.clientNonce?.split(":")[1];
    if (run.trigger === "cloud_agent") {
      // The wake is keyed `cloud-agent-wake-run:<agent>:...`. It counts for the launch: the
      // follow-up may be its own.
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
    const update = isQuietPeerUpdate(received.intent);
    if (update && message.replyTo) return message.replyTo.runId;
    const id = received.returnToMessageId;
    if (!id) return null;
    const sent = (await db.message.findUnique({ where: { id }, select: { runId: true } }))?.runId;
    if (!sent || !update) return sent;
    // An answer continues the work of the bot that asked, not of the bot that answered.
    for (let by = await linkedRun(sent); by; by = await linkedRun(await handedOnBy(by))) {
      const asked = by.sourceMessage && botMessageContext(storedMessageBlocks(by.sourceMessage));
      if (asked?.fromBotId === run.botId) return handedOnBy(by);
    }
    return sent;
  };

  const comesFromSource = async (runId: string | null | undefined): Promise<boolean> => {
    const run = await linkedRun(runId);
    if (!run) return false;
    if (run.threadId === source.threadId && run.createdAt.getTime() < source.before) return true;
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
  // One that Stop already reached has given up its wake.
  for (const agent of await db.cloudAgent.findMany({
    where: { ...mine, status: "running" },
    select: {
      id: true,
      generation: true,
      wakeGeneration: true,
      operationKey: true,
      launchRequest: true,
    },
  }))
    if (agent.wakeGeneration < agent.generation && (await comesFromSource(askedBy(agent))))
      agents.push(agent);

  return { runs, agents };
}

/** Whether Stop in this chat still has work elsewhere to reach. */
export async function hasDelegatedWork(
  db: Db,
  { spaceId, userId }: { spaceId: string; userId: string },
  threadId: string,
): Promise<boolean> {
  const work = await findDelegatedWork(db, { spaceId, userId, threadId, before: Date.now() });
  return work.runs.length > 0 || work.agents.length > 0;
}
