import type { AdapterContext, ArtifactStore, JobPublisher } from "@rakazo/adapter-kit";
import { cloudAgentPollJob } from "@rakazo/adapter-kit";
import { cloudAgentBlockFromPayload } from "@rakazo/core";
import type { CloudAgent, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  cloudAgentFollowupClientNonce,
  createThreadMessageInTransaction,
  messageAttachments,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import type {
  CloudAgentActor,
  CloudAgentConnection,
  UserCloudAgents,
} from "./cloud-agent-factory.js";
import { cloudAgentsEnabled, USER_CLOUD_AGENT_KEY_PREFIX } from "./cloud-agent-factory.js";
import { cloudAgentLaunchSchema, cloudAgentReplySchema } from "./cloud-agent-tools.js";

export interface CloudAgentDeps {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "notify" | "publishSpaceChange">;
  artifacts?: ArtifactStore;
  maxUploadSizeBytes?: number;
  cloudAgent: CloudAgentConnection | null | undefined;
  userCloudAgents?: UserCloudAgents;
  runLease?: ExecutorDeps["runLease"];
}

type Connections = Partial<Pick<CloudAgentDeps, "cloudAgent" | "userCloudAgents">>;

/** Launch on the first permitted connection. Replies stay on the original agent's connection. */
export function cloudAgentAccess(connections: CloudAgentConnection[]) {
  const launch = connections.find((c) => c.provider.describe().capabilities.launch);
  const reply = connections.find((c) => c.provider.describe().capabilities.reply);
  return {
    cloudAgent: launch ?? reply ?? null,
    cloudAgentEnabled: launch ? (reply ? true : "launch") : reply ? "reply" : false,
  } as const;
}

/** Everywhere the actor's agents may send work: each environment they connected, and the deployment's. */
export async function cloudAgentsForActor(
  deps: Connections,
  actor: CloudAgentActor & { botIds?: string[] },
) {
  const own =
    (await deps.userCloudAgents?.listForActor(actor).catch((error: unknown) => {
      getLogger().warn("cloud_agent.user_connections_unavailable", { error });
      return null;
    })) ?? [];
  return cloudAgentsEnabled(deps.cloudAgent, actor.spaceId) ? [...own, deps.cloudAgent!] : own;
}

/** The connection an agent was launched on, while it may still be used for it. */
export async function cloudAgentFor(
  deps: Connections,
  agent: Pick<CloudAgent, "providerKey"> & CloudAgentActor,
) {
  if (deps.cloudAgent?.key === agent.providerKey)
    return cloudAgentsEnabled(deps.cloudAgent, agent.spaceId) ? deps.cloudAgent : null;
  const { spaceId, userId } = agent;
  return (await deps.userCloudAgents?.forKey(agent.providerKey, { spaceId, userId })) ?? null;
}

export function cloudAgentBlock(agent: CloudAgent) {
  return cloudAgentBlockFromPayload({ ...agent, agentId: agent.id });
}

/** Queue an intent only after scope and owner checks. The worker owns remote I/O. */
export async function executeCloudAgentTool(
  /** `deployment`: the deployment's connection when the run's own is the user's environment. */
  deps: CloudAgentDeps & { deployment?: CloudAgentConnection | null },
  context: AdapterContext & { botId: string },
  run: { id: string; threadId: string },
  name: string,
  args: Record<string, unknown>,
) {
  const connection = cloudAgentsEnabled(deps.cloudAgent, context.spaceId) ? deps.cloudAgent : null;
  const unavailable = { error: "Cloud agents are not configured for this space." };
  if (!connection && name === "cloud_agent_reply") return unavailable;
  let agent: CloudAgent;
  if (name === "cloud_agent_launch") {
    const result = await deps.prisma.$transaction(async (tx) => {
      // Serialize with clearThread before creating either the intent or its card.
      await tx.thread.update({
        where: { id: run.threadId, spaceId: context.spaceId },
        data: { nextMessageSeq: { increment: 0 } },
      });
      const existing = await tx.cloudAgent.findUnique({
        where: { operationKey: context.operationId },
      });
      if (existing) {
        if (existing.spaceId !== context.spaceId || existing.userId !== context.userId) {
          throw new Error("Cloud agent operation scope changed");
        }
        // A retry returns the agent it started even when new agents now go elsewhere, as after a
        // T3 Code grant lapsed; the agent's poll reaches it through its own provider key.
        return { agent: existing };
      }
      if (!connection?.provider.describe().capabilities.launch) return null;
      const request = cloudAgentLaunchSchema.parse(args);
      const created = await tx.cloudAgent.create({
        data: {
          operationKey: context.operationId,
          providerKey: connection.key,
          spaceId: context.spaceId,
          userId: context.userId,
          botId: context.botId,
          threadId: run.threadId,
          title: request.prompt.split(/\r?\n/, 1)[0]!.slice(0, 80),
          launchRequest: request,
        },
      });
      const blocks = [cloudAgentBlock(created)];
      const message = await createThreadMessageInTransaction(tx, {
        threadId: run.threadId,
        botId: context.botId,
        runId: run.id,
        role: "bot",
        blocks,
        lease: runLeaseFor(deps, run.id),
      });
      const saved = await tx.cloudAgent.update({
        where: { id: created.id },
        data: { messageId: message.id },
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: context.spaceId,
        threadId: run.threadId,
        botId: context.botId,
        runId: run.id,
        lease: runLeaseFor(deps, run.id),
        type: "thread.message.created",
        payload: { messageId: message.id, role: "bot", blocks },
      });
      return {
        agent: saved,
        seq: event.seq,
        firstResponseRunId: event.firstResponse ? run.id : undefined,
      };
    }, THREAD_LOCK_TRANSACTION_OPTIONS);
    if (!result) return unavailable;
    agent = result.agent;
    if (result.seq !== undefined)
      await deps.events
        .notify(run.threadId, result.seq, result.firstResponseRunId)
        .catch(() => undefined);
  } else {
    const owned = await deps.prisma.cloudAgent.findFirst({
      where: {
        id: String(args.id).trim(),
        // The actor's agents wherever they run, not only where new agents go.
        OR: [
          ...(connection ? [{ providerKey: connection.key }] : []),
          { providerKey: { startsWith: USER_CLOUD_AGENT_KEY_PREFIX } },
          ...(deps.deployment && cloudAgentsEnabled(deps.deployment, context.spaceId)
            ? [{ providerKey: deps.deployment.key }]
            : []),
        ],
        spaceId: context.spaceId,
        userId: context.userId,
      },
    });
    if (!owned) return { error: "Unknown cloud agent." };
    agent = owned;
    if (name === "cloud_agent_reply") {
      if (agent.providerKey.startsWith(USER_CLOUD_AGENT_KEY_PREFIX)) {
        // A follow-up stays with the bot whose identity the worker will reauthorize.
        if (
          agent.botId !== context.botId ||
          !(await deps.userCloudAgents?.forKey(agent.providerKey, {
            spaceId: context.spaceId,
            userId: context.userId,
            botIds: [context.botId],
          }))
        )
          return { error: "Unknown cloud agent." };
      }

      if (
        agent.status === "running" ||
        agent.followup ||
        agent.cancelRequested ||
        !agent.remoteId
      ) {
        return { error: "Wait for the current cloud agent operation to finish." };
      }
      const { id: _id, ...followup } = cloudAgentReplySchema.parse(args);
      const updated = await deps.prisma.cloudAgent.updateMany({
        where: { id: agent.id, version: agent.version },
        data: {
          followup,
          followupDispatchedAt: null,
          status: "running",
          generation: { increment: 1 },
          version: { increment: 1 },
          nextPollAt: new Date(),
          errorCount: 0,
        },
      });
      if (!updated.count) return { error: "Cloud agent changed; check its status and try again." };
    } else if (name === "cloud_agent_cancel") {
      await deps.prisma.cloudAgent.update({
        where: { id: agent.id },
        data: { cancelRequested: true, version: { increment: 1 }, nextPollAt: new Date() },
      });
    }
    agent = await deps.prisma.cloudAgent.findUniqueOrThrow({ where: { id: agent.id } });
  }
  // A status read only reports the row; queueing here would cut a backoff or Retry-After short
  // and could move back a poll that a cancel or follow-up just queued.
  if (agent.nextPollAt && name !== "cloud_agent_status") await enqueueCloudAgent(deps, agent.id);
  const { kind: _kind, agentId, ...snapshot } = cloudAgentBlock(agent);
  // Only the chat its cards are in may list them, since the person may ask from another one.
  const cards =
    name === "cloud_agent_status" &&
    agent.threadId === run.threadId &&
    agent.botId === context.botId;
  return {
    id: agentId,
    ...snapshot,
    ...(cards ? await cloudAgentCardFiles(deps.prisma, agent) : {}),
    ...(agent.cancelRequested ? { cancellationPending: true } : {}),
    ...(agent.followupDispatchedAt ? { followupPending: true } : {}),
  };
}

/** What the person sees on an agent's cards, oldest first: its launch card and one per follow-up. */
async function cloudAgentCardFiles(prisma: PrismaClient, agent: CloudAgent) {
  const cards = await prisma.message.findMany({
    where: {
      threadId: agent.threadId,
      OR: [
        { id: agent.messageId ?? "" },
        { clientNonce: { startsWith: cloudAgentFollowupClientNonce(`${agent.id}:`) } },
      ],
    },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true },
  });
  const files = [...(await messageAttachments(prisma, agent, cards)).values()].flat();
  const missing = cards
    .flatMap((card) => storedMessageBlocks(card))
    .flatMap((block) => (block.kind === "cloud_agent" ? (block.missingFiles ?? []) : []));
  return {
    ...(files.length ? { files } : {}),
    ...(missing.length
      ? {
          filesNotCopied: missing.some(({ count }) => count === undefined)
            ? ("unknown" as const)
            : missing.reduce((sum, { count = 0 }) => sum + count, 0),
        }
      : {}),
  };
}

/** The row is the outbox; queue failure leaves recoverable intent for the reconciler. */
export async function enqueueCloudAgent(
  deps: Pick<CloudAgentDeps, "jobs">,
  agentId: string,
  availableAt?: Date,
) {
  await deps.jobs.enqueue(cloudAgentPollJob({ agentId }, availableAt)).catch(() => {
    getLogger().warn("cloud agent scheduling deferred to reconciliation");
  });
}

export async function reconcileCloudAgents(
  deps: Pick<CloudAgentDeps, "prisma" | "jobs" | "cloudAgent" | "userCloudAgents">,
) {
  const keys = [
    ...(deps.cloudAgent
      ? [
          {
            providerKey: deps.cloudAgent.key,
            ...(deps.cloudAgent.spaceId ? { spaceId: deps.cloudAgent.spaceId } : {}),
          },
        ]
      : []),
    ...(deps.userCloudAgents ? [{ providerKey: { startsWith: USER_CLOUD_AGENT_KEY_PREFIX } }] : []),
  ];
  if (!keys.length) return;
  const due = await deps.prisma.cloudAgent.findMany({
    where: { OR: keys, nextPollAt: { lte: new Date() } },
    orderBy: [{ nextPollAt: "asc" }, { id: "asc" }],
    take: 100,
    select: { id: true },
  });
  for (const agent of due) await enqueueCloudAgent(deps, agent.id);
}
