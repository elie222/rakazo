import type {
  AgentHomeStore,
  AgentRuntime,
  ArtifactStore,
  BackgroundJobAttempt,
  BackgroundJobExecution,
  BackgroundJobHandlers,
  BackgroundJobPayloads,
  JobPublisher,
  JobQueueOrder,
  MediaGenerationProvider,
  PaymentWalletProvider,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import {
  memoryRetainTurnJob,
  memoryRetainTurnRecoveryJobKey,
  RetryJobLaterError,
  SandboxRateLimitError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  currentDbContext,
  runAsSystem,
  runAsTenant,
  SpacePausedError,
  spacePaused,
} from "@rakazo/db";
import { enrichLogContext, getLogger } from "@rakazo/logging";
import { expireApprovalCard } from "../../approvals/approval-expiry.js";
import { expireTaughtSkillTeaching } from "../../bots/teaching-session.js";
import { settleCallRequest } from "../../calls/call-request.js";
import {
  removeOwnerCliAccounts,
  removeOwnerCliProfile,
} from "../../cli-models/personal-cli-connections.js";
import type {
  CloudAgentConnection,
  UserCloudAgents,
} from "../../cloud-agents/cloud-agent-factory.js";
import { pollCloudAgent } from "../../cloud-agents/cloud-agent-poll.js";
import {
  rateLimitEnds,
  scheduleComputerSleep,
  sleepComputerIfIdle,
} from "../../computers/computer-idle.js";
import { performComputerUpdate } from "../../computers/computer-update.js";
import { checkpointRunComputerWorkspace } from "../../computers/computer-workspace.js";
import {
  cleanupDevSandbox,
  deleteDevSandboxMachine,
  deleteDevSandboxTemplateSnapshot,
} from "../../computers/dev-sandboxes/dev-sandbox-cleanup.js";
import { retryMachineCleanup } from "../../computers/machine-cleanup.js";
import { deleteRetiredMemberComputer } from "../../computers/member-computers.js";
import {
  expireComputerControl,
  scheduleComputerControlExpiry,
} from "../../computers/screens/computer-control.js";
import {
  deviceInvocationDue,
  expireDeviceInvocation,
} from "../../devices/execution/device-invocations.js";
import { retryConnectionCleanup } from "../../integrations/connection-cleanup.js";
import type { ConnectorRegistry } from "../../integrations/connector-registry.js";
import { pollMediaVideo } from "../../media/media-video-poll.js";
import {
  abandonRetainedConversation,
  retainRunConversation,
  settleRetainedConversation,
} from "../../memory/conversation-memory.js";
import { retryConversationMemoryPurge } from "../../memory/conversation-memory-cleanup.js";
import type { MemoryProviderResolver } from "../../memory/memory-provider-factory.js";
import { settleInboundMessage } from "../../messaging/intake/settle-inbound.js";
import type { MessagingDelivery } from "../../messaging/messaging-delivery.js";
import type { TeamChat } from "../../messaging/team-chat/team-chat.js";
import { profileFromRecordId, savedCliProfileId } from "../../models/model-secret.js";
import type { ExpoPushProvider } from "../../notifications/expo-push.js";
import { pollPurchase } from "../../payments/purchase-poll.js";
import type { PhoneCallService } from "../../phone-calls/phone-call-service.js";
import { compactHistory } from "../../runtime/context/history-compaction.js";
import { expireRunSecrets } from "../../secrets/run-secrets-expiry.js";
import { retrySecretCleanup } from "../../secrets/secret-cleanup.js";
import { deliverTaskCallback } from "../../tasks/task-callbacks.js";
import {
  replySaveTimeout,
  runningComputerForSave,
  workspaceSaveTarget,
} from "../assembly/run-computer.js";
import type { createRunExecutor } from "../executor/executor.js";

type Tenant = { spaceId: string; userId: string };

/**
 * A job that acts for one run, routine, computer, skill, thread, cloud agent or purchase runs
 * as that row's tenant, so row-level security keeps it, and every tool it runs, in
 * the owner's Space even where a query forgets to filter. Normally the owner comes from one
 * narrow system read. Server-created cleanup intent can capture that tenant before deletion.
 */
function asOwner<Key, P extends Key>(
  owner: (payload: Key) => Promise<Tenant | null>,
  handler: (
    payload: P,
    execution: BackgroundJobExecution | undefined,
    tenant: Tenant,
  ) => Promise<void>,
): (payload: P, execution?: BackgroundJobExecution) => Promise<void> {
  return async (payload, execution) => {
    const tenant = await runAsSystem("find the tenant a background job acts for", () =>
      owner(payload),
    );
    if (tenant) await runAsTenant(tenant, () => handler(payload, execution, tenant));
  };
}

const OWNER = { spaceId: true, userId: true } as const;
const CONTROL_EXPIRE_RETRY_MS = 30_000;
const PAUSED_SPACE_RECHECK_MS = 10 * 60_000;
const MEETING_EXITS = new Set(["leave", "expire", "cleanup"]);
/**
 * How long to wait before asking again whether the memory provider stored a turn: 5 s, doubling
 * up to 10 min. 150 checks wait about 24 h in all, long enough for a backed-up provider.
 */
const RETAIN_TURN_FIRST_CHECK_MS = 5_000;
const RETAIN_TURN_MAX_CHECK_MS = 10 * 60_000;
const MAX_RETAIN_TURN_CHECKS = 150;

export function createBackgroundJobHandlers(deps: {
  executor: ReturnType<typeof createRunExecutor>;
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  dataDir?: string;
  artifacts: ArtifactStore;
  jobs: JobPublisher & JobQueueOrder;
  events: ThreadEvents;
  workerId: string;
  runtime: AgentRuntime;
  secretStore: SecretStore;
  memoryProviders: MemoryProviderResolver;
  deploymentModelKey?: string;
  deploymentModelConfigured?: boolean;
  messagingDelivery?: MessagingDelivery;
  teamChat?: TeamChat;
  connectors?: Pick<ConnectorRegistry, "managed">;
  cloudAgent?: CloudAgentConnection | null;
  userCloudAgents?: UserCloudAgents;
  paymentWallet?: PaymentWalletProvider | null;
  notifications?: ExpoPushProvider;
  mediaGeneration?: MediaGenerationProvider;
  /** Absent where telephony is not configured; a call's recovery job is then dropped. */
  phoneCalls?: PhoneCallService;
  maxUploadSizeBytes?: number;
  /** Sends a lifecycle mail; absent where account mail is not configured, and the job is dropped. */
  meetingCalendarSync?: (job: BackgroundJobPayloads["meeting.calendar-sync"]) => Promise<void>;
  pageRevisionWork?: (requestId: string, attempt?: BackgroundJobAttempt) => Promise<void>;
  meetingWork?: (job: BackgroundJobPayloads["meeting.work"]) => Promise<unknown>;
  lifecycleEmail?: (job: BackgroundJobPayloads["email.lifecycle"]) => Promise<void>;
  /** Derives each task callback's signing secret; see `taskCallbackRootKey`. Absent sends none. */
  taskCallbackRootKey?: string;
}): BackgroundJobHandlers {
  const delivery = deps.messagingDelivery;
  const cleanupDeps = { prisma: deps.prisma, secrets: deps.secretStore };
  const run = ({ runId }: { runId: string }) =>
    deps.prisma.run.findUnique({ where: { id: runId }, select: OWNER });
  const routine = ({ routineId }: { routineId: string }) =>
    deps.prisma.routine.findUnique({ where: { id: routineId }, select: OWNER });
  const computer = ({ computerId }: { computerId: string }) =>
    deps.prisma.computer.findUnique({ where: { id: computerId }, select: OWNER });
  const thread = ({ threadId }: { threadId: string }) =>
    deps.prisma.thread.findUnique({ where: { id: threadId }, select: OWNER });
  const taskCallback = ({ taskId }: { taskId: string }) =>
    deps.prisma.taskCallback.findUnique({ where: { taskId }, select: OWNER });
  const skill = ({ skillId }: { skillId: string }) =>
    deps.prisma.taughtSkill.findUnique({ where: { id: skillId }, select: OWNER });
  const cloudAgent = ({ agentId }: { agentId: string }) =>
    deps.prisma.cloudAgent.findUnique({ where: { id: agentId }, select: OWNER });
  const purchase = ({ purchaseId }: { purchaseId: string }) =>
    deps.prisma.purchase.findUnique({ where: { id: purchaseId }, select: OWNER });
  const messagingIdentity = ({ identityId }: { identityId: string }) =>
    deps.prisma.messagingIdentity.findUnique({ where: { id: identityId }, select: OWNER });
  const mediaJob = async ({ jobId }: { jobId: string }) =>
    (
      await deps.prisma.externalEffect.findUnique({
        where: { id: jobId },
        select: { run: { select: OWNER } },
      })
    )?.run ?? null;
  /**
   * A job for a paused Space waits without running, and without using up its attempts, until the
   * Space resumes. Cleanups of what was already removed or expired, and `run.continue`, which
   * stops a run that slipped in, still run.
   */
  const spaceWork = <Key, P extends Key>(
    owner: (payload: Key) => Promise<Tenant | null>,
    handler: (
      payload: P,
      execution: BackgroundJobExecution | undefined,
      tenant: Tenant,
    ) => Promise<void>,
  ) =>
    asOwner(owner, async (payload: P, execution, tenant) => {
      await holdWhilePaused(tenant.spaceId);
      await handler(payload, execution, tenant);
    });
  const holdWhilePaused = async (spaceId: string | null | undefined) => {
    if (!spaceId || !(await spacePaused(deps.prisma, spaceId))) return;
    enrichLogContext({ "space.id": spaceId });
    throw new RetryJobLaterError(PAUSED_SPACE_RECHECK_MS, { held: true });
  };
  const holdForSpaceOf = (find: () => Promise<{ spaceId: string | null } | null>) =>
    runAsSystem("find the Space a background job acts for", async () =>
      holdWhilePaused((await find())?.spaceId),
    );
  const runSpace = (runId: string) => () =>
    deps.prisma.run.findUnique({ where: { id: runId }, select: { spaceId: true } });
  const updatedComputer = async ({ updateId }: { updateId: string }) =>
    (
      await deps.prisma.computerUpdate.findUnique({
        where: { id: updateId },
        select: { computer: { select: OWNER } },
      })
    )?.computer ?? null;

  const phoneCalls = () => {
    if (!deps.phoneCalls) throw new Error("Phone calls are not configured in this process");
    return deps.phoneCalls;
  };

  return {
    "cli.profile.cleanup": async (payload) => {
      try {
        if ("deletedUserId" in payload) {
          const user = await runAsSystem("check that the CLI owner was deleted", () =>
            deps.prisma.user.findUnique({
              where: { id: payload.deletedUserId },
              select: { id: true },
            }),
          );
          // A slow deletion may still be committing. Use the job's bounded retry policy.
          if (user) throw new RetryJobLaterError(60_000);
          await removeOwnerCliAccounts(payload.deletedUserId);
        } else {
          // A profile can reconnect after the cleanup was claimed.
          const { userId, provider, profileId } = payload;
          const saved = await runAsSystem(
            "check whether the CLI profile is still connected",
            async () => {
              const credentials = await deps.prisma.userModelCredential.findMany({
                where: { userId, provider },
                select: { secretId: true },
              });
              const legacy: string[] = [];
              for (const { secretId } of credentials) {
                const recorded = profileFromRecordId(secretId);
                if (recorded === profileId) return true;
                if (!recorded) legacy.push(secretId);
              }
              if (!legacy.length) return false;
              // A rolled-back disconnect can leave the only locator in the encrypted catalog.
              const catalogs = await deps.prisma.secret.findMany({
                where: { userId, spaceId: null, id: { in: legacy } },
                select: { id: true, ciphertext: true },
              });
              for (const { id, ciphertext } of catalogs) {
                if ((await savedCliProfileId(deps.secretStore, ciphertext, id)) === profileId)
                  return true;
              }
              return false;
            },
          );
          if (!saved) await removeOwnerCliProfile(provider, userId, profileId);
        }
      } catch (cause) {
        if (cause instanceof RetryJobLaterError) throw cause;
        // This job may be the only remaining reference to a retired login.
        throw new RetryJobLaterError(10 * 60_000, { held: true, cause });
      }
    },
    "page.revise": async ({ requestId }, _execution, attempt) => {
      // The page's Space and the requester's both have to be running.
      const holdRevision = () =>
        runAsSystem("find the Spaces a page revision acts for", async () => {
          const request = await deps.prisma.pageRevisionRequest.findUnique({
            where: { id: requestId },
            select: {
              consentSpaceId: true,
              comment: { select: { page: { select: { spaceId: true } } } },
            },
          });
          await holdWhilePaused(request?.consentSpaceId);
          await holdWhilePaused(request?.comment.page.spaceId);
        });
      await holdRevision();
      try {
        await deps.pageRevisionWork?.(requestId, attempt);
      } catch (error) {
        // A pause that landed mid-attempt holds the job like one that came first.
        if (error instanceof SpacePausedError) await holdRevision();
        throw error;
      }
    },
    "page.app-unused": async ({ appId }) => {
      await runAsSystem("remove an unused page app", () =>
        deps.prisma.pageApp.deleteMany({ where: { id: appId, lastUsedAt: null } }),
      );
    },
    "run.continue": async (payload, execution) => {
      const continueAsTenant = async ({ spaceId }: { spaceId: string }) => {
        try {
          if (execution)
            await deps.executor.continueRun(payload.runId, deps.workerId, execution.onRunStarted);
          else await deps.executor.continueRun(payload.runId, deps.workerId);
        } finally {
          // Whatever this turn did to its run (waited, paused, requeued, ended), apps read it again.
          await deps.events.publishSpaceChange?.(spaceId, "runs");
        }
        // The process that ran the turn sends what it said straight away. An ended run's reply
        // job, scheduled with its status, covers a failure here; it never fails the run.
        await delivery?.deliverRun(payload.runId).catch((error) => {
          delivery.reportFailure("messaging reply delivery error", error);
        });
      };
      const current = currentDbContext();
      if (current?.kind === "tenant") {
        await continueAsTenant(current);
        return;
      }
      const tenant = await runAsSystem("find the tenant a background job acts for", () =>
        run(payload),
      );
      if (tenant) await runAsTenant(tenant, () => continueAsTenant(tenant));
    },
    "messaging.send": async ({ outboundId }, _execution, attempt) => {
      await holdForSpaceOf(async () => {
        const outbound = await deps.prisma.messagingOutbound.findUnique({
          where: { id: outboundId },
          select: { threadId: true, identityId: true },
        });
        if (outbound?.threadId)
          return deps.prisma.thread.findUnique({
            where: { id: outbound.threadId },
            select: { spaceId: true },
          });
        return outbound?.identityId
          ? deps.prisma.messagingIdentity.findUnique({
              where: { id: outbound.identityId },
              select: { spaceId: true },
            })
          : null;
      });
      await delivery?.sendJob(outboundId, attempt);
    },
    "messaging.reply": async ({ runId }) => {
      await holdForSpaceOf(runSpace(runId));
      await delivery?.deliverRun(runId);
    },
    "messaging.inbound_settle": spaceWork(messagingIdentity, async (payload) => {
      // Fail rather than finish, so the queue keeps the job for a process that can reply.
      if (!delivery) throw new Error("inbound message settling has no messaging delivery");
      await settleInboundMessage({ ...deps, delivery }, payload);
    }),
    "secret.cleanup": async (cleanup) => {
      await retrySecretCleanup(cleanupDeps, cleanup);
    },
    "connection.cleanup": asOwner(
      async (payload: BackgroundJobPayloads["connection.cleanup"]) => payload,
      async (payload) => {
        // Fail rather than finish, so the queue keeps the job for a process that has connectors.
        if (!deps.connectors) throw new Error("connection cleanup has no connector registry");
        await retryConnectionCleanup(
          { prisma: deps.prisma, connectors: deps.connectors, jobs: deps.jobs },
          payload,
        );
      },
    ),
    "connection.hosted-sign-in-cleanup": async (payload) => {
      const connectors = deps.connectors;
      if (!connectors) throw new Error("connection cleanup has no connector registry");
      await runAsSystem("remove a cancelled hosted sign-in", () =>
        retryConnectionCleanup({ prisma: deps.prisma, connectors, jobs: deps.jobs }, payload),
      );
    },
    "connection.organization-cleanup": async (payload) => {
      const connectors = deps.connectors;
      if (!connectors) throw new Error("connection cleanup has no connector registry");
      // The admin or Space that started this authorization can be gone by the time it is retried.
      await runAsSystem("remove an unused organization authorization", () =>
        retryConnectionCleanup({ prisma: deps.prisma, connectors, jobs: deps.jobs }, payload),
      );
    },
    // The machine belongs to no Space: nothing stores it.
    "computer.machine-cleanup": async (machine, _execution, attempt) => {
      await retryMachineCleanup(deps, machine, attempt);
    },
    "dev-sandbox.cleanup": async ({ sandboxId }) => {
      await cleanupDevSandbox(deps, sandboxId);
    },
    "dev-sandbox.machine-delete": async (payload) => {
      await deleteDevSandboxMachine(deps, payload);
    },
    "dev-sandbox.template-delete": async (payload) => {
      await deleteDevSandboxTemplateSnapshot(deps, payload);
    },
    // As the computer's member, who may have left its Space.
    "computer.member-cleanup": asOwner(
      async (payload: BackgroundJobPayloads["computer.member-cleanup"]) => payload,
      async ({ spaceId, userId, computerId }) => {
        await deleteRetiredMemberComputer(deps, computerId, {
          operationId: `member-computer-cleanup:${computerId}`,
          traceId: `member-computer-cleanup:${computerId}`,
          spaceId,
          userId,
          signal: new AbortController().signal,
        });
      },
    ),
    // The previous release's jobs, drained by this one. Jobs under this name can stay queued
    // across releases, so it goes only once none are left.
    "messaging.credential-cleanup": async ({ installationId, ref }) => {
      await retrySecretCleanup(cleanupDeps, {
        kind: "messaging_installation",
        recordId: installationId,
        ref,
      });
    },
    "messaging.deliver": async ({ runId }) => {
      if (runId) await delivery?.deliverRun(runId);
      await delivery?.drainAll();
    },
    "messaging.progress": async ({ runId }) => {
      await delivery?.deliverRun(runId, { progress: true });
    },
    "team_chat.engage": async ({ externalMessageId }) => {
      await holdForSpaceOf(
        async () =>
          (
            await deps.prisma.externalMessage.findUnique({
              where: { id: externalMessageId },
              select: { externalConversation: { select: { spaceId: true } } },
            })
          )?.externalConversation ?? null,
      );
      await deps.teamChat?.engageJob(externalMessageId);
    },
    "team_chat.ambient": async ({ conversationId }) => {
      await holdForSpaceOf(() =>
        deps.prisma.externalConversation.findUnique({
          where: { id: conversationId },
          select: { spaceId: true },
        }),
      );
      await deps.teamChat?.ambientJob(conversationId);
    },
    "routine.wakeup": asOwner(routine, async (payload, _execution, { spaceId }) => {
      // nextRunAt stays due. Reconciliation republishes it on resume, without a pause
      // delay that could be mistaken for backoff from an earlier failed attempt.
      if (await spacePaused(deps.prisma, spaceId)) return;
      try {
        await deps.executor.wakeRoutine(payload.routineId, payload.scheduledFor);
      } finally {
        // A wake moves the routine's next run, or pauses it, and may queue or coalesce runs.
        await deps.events.publishSpaceChange?.(spaceId, "routines");
        await deps.events.publishSpaceChange?.(spaceId, "runs");
      }
    }),
    "routine.retry": spaceWork(run, async (payload, _execution, { spaceId }) => {
      try {
        await deps.executor.retryRoutineRun(payload.runId);
      } finally {
        await deps.events.publishSpaceChange?.(spaceId, "runs");
      }
    }),
    "computer.update": spaceWork(updatedComputer, async ({ updateId }) => {
      await performComputerUpdate(deps, updateId);
    }),
    "task.callback": spaceWork(taskCallback, async ({ taskId }) => {
      if (!deps.taskCallbackRootKey) return;
      await deliverTaskCallback(
        { prisma: deps.prisma, jobs: deps.jobs, rootKey: deps.taskCallbackRootKey },
        taskId,
      );
    }),
    "computer.checkpoint": asOwner(computer, async ({ computerId, target }, _execution, tenant) => {
      const ref = await runningComputerForSave(deps.prisma, computerId);
      if (!ref || workspaceSaveTarget(computerId, ref) !== target) return;
      const record = await deps.prisma.computer.findUnique({
        where: { id: computerId },
        select: { id: true, homeKey: true, scope: true, spaceId: true },
      });
      if (!record) return;
      await checkpointRunComputerWorkspace(
        deps,
        record,
        ref,
        {
          ...tenant,
          operationId: "computer.checkpoint",
          traceId: "computer.checkpoint",
          signal: deadlineSignal(replySaveTimeout(deps.home)),
        },
        { resumedSave: true },
      );
    }),
    "computer.sleep": asOwner(computer, async (payload) => {
      await sleepComputerIfIdle(deps, payload.computerId, payload.renewHold ? "renew" : "idle");
    }),
    "computer.control-expire": asOwner(computer, async ({ computerId, leaseId }) => {
      try {
        if (await expireComputerControl(deps, computerId, leaseId)) {
          scheduleComputerSleep(deps.jobs, computerId);
        }
      } catch (error) {
        // Input is already denied and the lease kept, so a provider outage only delays the release.
        if (
          !(error instanceof SandboxUnresponsiveError) &&
          !(error instanceof SandboxUnavailableError) &&
          !(error instanceof SandboxRateLimitError)
        )
          throw error;
        getLogger().warn("computer.control_expire_deferred", { "computer.id": computerId, error });
        await scheduleComputerControlExpiry(
          deps.jobs,
          computerId,
          leaseId,
          rateLimitEnds(error) ?? new Date(Date.now() + CONTROL_EXPIRE_RETRY_MS),
        );
      }
    }),
    "skill.teaching-expire": spaceWork(skill, async (payload) => {
      await expireTaughtSkillTeaching(deps, payload.skillId);
    }),
    "run.forget-secrets": asOwner(run, async ({ runId }) => {
      await expireRunSecrets({ ...deps, now: new Date() }, runId);
    }),
    "approval.expire": spaceWork(run, async (payload) => {
      await expireApprovalCard(deps, payload);
    }),
    // A settlement, never new work, so a paused Space does not hold it.
    "device.invocation-expire": asOwner(
      ({ invocationId }: { invocationId: string }) =>
        deps.prisma.deviceInvocation.findUnique({ where: { id: invocationId }, select: OWNER }),
      async ({ invocationId }) => {
        const due = await deviceInvocationDue(deps.prisma, invocationId);
        if (!due) return;
        if (due.getTime() > Date.now()) throw new RetryJobLaterError(due.getTime() - Date.now());
        await expireDeviceInvocation(deps, invocationId, { cancelBackup: false });
      },
    ),
    // A paused Space still settles a call already on the line.
    "phone_call.wake": async ({ callId, threadId }) => {
      await phoneCalls().wakeAfterMedia(callId, threadId);
    },
    "phone_call.recover": async ({ callId }) => phoneCalls().recover(callId, "recover"),
    "phone_call.hangup": async ({ callId }) => phoneCalls().recover(callId, "hangup"),
    "call.expire": asOwner(
      thread,
      async (payload: BackgroundJobPayloads["call.expire"], _execution, tenant) => {
        if (!payload.releaseAnswerKey) await holdWhilePaused(tenant.spaceId);
        await settleCallRequest(deps, {
          ...payload,
          from: [payload.releaseAnswerKey ? "answered" : "ringing"],
          status: "missed",
        });
      },
    ),
    "cloud_agent.poll": spaceWork(cloudAgent, async (payload) => {
      await pollCloudAgent(
        {
          prisma: deps.prisma,
          jobs: deps.jobs,
          events: deps.events,
          cloudAgent: deps.cloudAgent,
          userCloudAgents: deps.userCloudAgents,
        },
        payload,
      );
    }),
    "meeting.calendar-sync": async (payload) => {
      await holdForSpaceOf(() =>
        deps.prisma.meetingCalendarConnection.findUnique({
          where: { id: payload.connectionId },
          select: { spaceId: true },
        }),
      );
      if (!deps.meetingCalendarSync) throw new RetryJobLaterError(60_000, { held: true });
      await deps.meetingCalendarSync(payload);
    },
    "meeting.work": async (payload) => {
      // Leaving a call still runs, so a paused Space's bot does not sit in someone's meeting.
      if (!MEETING_EXITS.has(payload.action))
        await holdForSpaceOf(() =>
          deps.prisma.meetingSession.findUnique({
            where: { id: payload.sessionId },
            select: { spaceId: true },
          }),
        );
      if (!deps.meetingWork) throw new RetryJobLaterError(60_000);
      await deps.meetingWork(payload);
    },
    "purchase.poll": spaceWork(purchase, async (payload) => {
      await pollPurchase(
        {
          prisma: deps.prisma,
          secretStore: deps.secretStore,
          jobs: deps.jobs,
          paymentWallet: deps.paymentWallet,
        },
        payload,
      );
    }),
    "media.poll": spaceWork(mediaJob, async (payload) => {
      await pollMediaVideo(deps, payload);
    }),
    // A receipt belongs to a device's push token, not to a Space.
    "push.receipt": async (payload) => {
      await runAsSystem("check a push receipt", () => deps.notifications?.checkReceipt(payload));
    },
    // The mail belongs to an account, not to a Space.
    "email.lifecycle": async (payload) => {
      await runAsSystem("send a lifecycle email", async () => deps.lifecycleEmail?.(payload));
    },
    "history.compact": spaceWork(thread, async (payload) => {
      // Retrieval policies use stored context without paid message-count compaction.
      // Skip legacy backlog work after a policy change.
      if (deps.executor.contextStrategy && deps.executor.contextStrategy !== "current") return;
      await compactHistory(
        {
          prisma: deps.prisma,
          runtime: deps.runtime,
          jobs: deps.jobs,
          memoryProviders: deps.memoryProviders,
          deploymentModelKey: deps.deploymentModelKey,
          deploymentModelConfigured: deps.deploymentModelConfigured,
          ...(deps.executor.resolveModel ? { resolveModel: deps.executor.resolveModel } : {}),
        },
        payload.threadId,
        payload.userId,
        payload.sourceRunId,
      );
    }),
    "memory.purge-history": asOwner(
      async (payload: BackgroundJobPayloads["memory.purge-history"]) => payload,
      async (payload) => retryConversationMemoryPurge(deps, payload),
    ),
    "memory.retain-turn": spaceWork(
      async (payload: BackgroundJobPayloads["memory.retain-turn"]) =>
        // Source was captured from the run before submission; group deletion may remove that row.
        payload.pending ? payload.pending.source : run(payload),
      async (payload) => {
        const memory = {
          prisma: deps.prisma,
          memoryProviders: deps.memoryProviders,
          jobs: deps.jobs,
        };
        let next: NonNullable<BackgroundJobPayloads["memory.retain-turn"]["pending"]>;
        if (!payload.pending) {
          const { pending } = await retainRunConversation(
            memory,
            payload.runId,
            payload.messageIds,
          );
          if (!pending) return;
          next = { ...pending, checks: 0 };
        } else {
          // Never rebuild the turn: a clear may have deleted its messages meanwhile.
          const { settled } = await settleRetainedConversation(
            memory,
            payload.runId,
            payload.pending,
          ).catch((error) => {
            // A failed status check or post-clear purge uses the same bounded backoff.
            getLogger().error("memory.retain-turn settlement failed", error);
            return { settled: false };
          });
          if (settled) return;
          next = { ...payload.pending, checks: payload.pending.checks + 1 };
          if (next.checks >= MAX_RETAIN_TURN_CHECKS) {
            getLogger().warn(
              "memory.retain-turn gave up waiting for the provider to store the turn",
              {
                "run.id": payload.runId,
              },
            );
            await abandonRetainedConversation(memory, payload.runId, next);
            return;
          }
        }
        // Not settled yet: check again later instead of holding a worker.
        await deps.jobs.enqueue(
          memoryRetainTurnJob(payload.runId, payload.messageIds, {
            pending: next,
            availableAt: new Date(
              Date.now() +
                Math.min(RETAIN_TURN_FIRST_CHECK_MS * 2 ** next.checks, RETAIN_TURN_MAX_CHECK_MS),
            ),
          }),
        );
        if (!payload.pending) {
          // Cancel only after the confirmed handoff is durable. An already running recovery
          // may requeue itself, but its separate key cannot erase the token and its budget ends.
          await deps.jobs.cancel(memoryRetainTurnRecoveryJobKey(payload.runId)).catch((error) => {
            getLogger().error("memory.retain-turn recovery cancellation failed", error);
          });
        }
      },
    ),
  };
}
