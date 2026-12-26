import { LifecycleEmailKind } from "@rakazo/contracts";
import { z } from "zod";
import type { DevSandboxTemplateTarget, UnreferencedMachine } from "./computers.js";
import type { TransactionalEmail } from "./notifications.js";

// Persisted by the seat_sync_backup migration. Existing jobs and leases must keep these keys.
export const SEAT_SYNC_TASK = "billing.sync-seats" as const;
export const SEAT_JOB_PREFIX = `${SEAT_SYNC_TASK}:`;
export const SEAT_LEASE_PREFIX = "billing-seats:";

export interface BackgroundJobPayloads {
  [SEAT_SYNC_TASK]: { organizationId: string };
  "run.continue": { runId: string };
  "page.revise": { requestId: string };
  /** Removes an installed page app whose token was never used: its install never finished. */
  "page.app-unused": { appId: string };
  "routine.wakeup": { routineId: string; scheduledFor: string };
  /** Run a failed routine run once more; the payload names the failed run. */
  "routine.retry": { runId: string };
  "computer.checkpoint": { computerId: string; target: string };
  "computer.sleep": { computerId: string; renewHold?: boolean };
  /** Tell an API caller's callback address that its task settled; rechecks until it does. */
  "task.callback": { taskId: string };
  "computer.update": { updateId: string };
  "computer.control-expire": { computerId: string; leaseId: string };
  "skill.teaching-expire": { skillId: string };
  /** Drop the run-only logins and codes of a run still waiting on someone after the expiry. */
  "run.forget-secrets": { runId: string };
  "approval.expire": { runId: string; effectId: string };
  /** A paired device did not answer an invocation by its deadline. */
  "device.invocation-expire": { invocationId: string };
  /** Expire a call which rang out or a pickup which was never confirmed. */
  "call.expire": { threadId: string; callId: string; releaseAnswerKey?: string };
  /**
   * A placed phone call whose process stopped renewing its lease: point its audio at a live
   * process, or settle it when the call already ended.
   */
  "phone_call.recover": { callId: string };
  /** Retry termination independently of the media lease, which postpones recovery. */
  "phone_call.hangup": { callId: string };
  /** Wake the thread once the media holder finishes writing the final transcript. */
  "phone_call.wake": { callId: string; threadId: string };
  "history.compact": { threadId: string; userId?: string };
  /** Retry a failed post-clear purge without relying on deleted thread/run rows. */
  "memory.purge-history": z.infer<typeof memoryPurge>;
  /**
   * `messageIds`: what the person sent while the run worked, which the run also answered.
   * `pending`: cleanup captured before submission. `unconfirmed` keeps checking through the
   * cleanup window if the submission response was lost; otherwise poll the provider token until
   * settled, or just retry the purge when no token is needed. Purge the captured generation if
   * the chat was cleared. `checks` bounds the window. Captured source identifiers survive group
   * deletion; connectionIdentity prevents a replacement from handling the old operation.
   */
  "memory.retain-turn": {
    runId: string;
    messageIds?: string[];
    pending?: {
      token?: string;
      /** Submission may have started but its response was not durably handed off. */
      unconfirmed?: true;
      generation: number;
      checks: number;
      connectionIdentity: string;
      source: { spaceId: string; userId: string; botId: string; threadId: string };
    };
  };
  /** A separate task keeps older workers from dropping the destination check during a deploy. */
  "memory.submit-turn": z.infer<typeof memorySubmission>;
  /** Backup for one recorded outgoing chat message, and the conversation queued behind it. */
  "messaging.send": { outboundId: string };
  /**
   * Backup for one direct message answered before its files were in: posts it with what was
   * stored and the rest marked, and tells the sender. It carries the file names and what the
   * person wrote, sealed under their Space's key as message content is; never a link, a token or
   * a provider's media id.
   */
  "messaging.inbound_settle": {
    provider: string;
    handle: string;
    identityId: string;
    /** The Space and bot it was sent to; a sender who re-linked since has it dropped. */
    spaceId: string;
    botId: string;
    /** When it arrived (epoch ms): an owner's "stop" after this keeps it from starting a turn. */
    receivedAt: number;
    text: string;
    /** Every file of the message in order, with the size its chat app reported when it did. */
    attachments: { name: string; mimeType: string; size?: number }[];
    /**
     * Due late only to settle after the sender's jobs ahead of it: whichever path settles the one
     * ahead makes it due now.
     */
    follower?: boolean;
  };
  /**
   * Backup for checking one sender's Space events against routines' descriptions. `key` is the
   * first event's delivery key; `text` holds the events, sealed under their Space's key.
   */
  "space_event.check": { spaceId: string; userId: string; key: string; text: string };
  /** Backup for recording and sending what an ended run said where its turn came from. */
  "messaging.reply": { runId: string };
  /**
   * The previous release's outbox drain, drained by the new path.
   * Jobs under this name can stay queued across releases, so it goes only once none are left.
   */
  "messaging.deliver": { runId?: string };
  /**
   * The previous release's interim-message mirror.
   * Jobs under this name can stay queued across releases, so it goes only once none are left.
   */
  "messaging.progress": { runId: string };
  /**
   * Backup for deleting one secret-store entry that nothing refers to any more. `kind` names what
   * held the reference and `recordId` its record, so the job can confirm the entry is still
   * unreferenced. `ref` is the store's reference to a remote entry, never a value.
   */
  "secret.cleanup": { kind: SecretCleanupKind; recordId: string; ref: string };
  /**
   * The previous release's `secret.cleanup` for a messaging install.
   * Jobs under this name can stay queued across releases, so it goes only once none are left.
   */
  "messaging.credential-cleanup": { installationId: string; ref: string };
  /**
   * Backup for removing an authorization a connection flow left at the provider with no local
   * row. `ref` names one authorization request or account; without it, the app's accounts that
   * no local row references.
   */
  "connection.cleanup": {
    spaceId: string;
    userId: string;
    connectorId: string;
    provider: string;
    ref?: string;
  };
  "connection.hosted-sign-in-cleanup": {
    organizationId: string;
    spaceId: string;
    userId: string;
    connectorId: string;
    provider: string;
    connectionId: string;
    removeUnreferenced?: true;
    legacyIssuedAt?: string;
  };
  /** Separate task so previous workers cannot treat an organization's account as personal. */
  "connection.organization-cleanup": {
    organizationId: string;
    spaceId: string;
    userId: string;
    connectorId: string;
    provider: string;
    ref?: string;
  };
  /** Deletes a provider machine once no stored computer points at it and none may still keep it. */
  "computer.machine-cleanup": UnreferencedMachine;
  /** Deletes a retired member computer with its machine and home; `userId` is its member. */
  "computer.member-cleanup": { spaceId: string; userId: string; computerId: string };
  /** Deletes an expired, failed, or deleting ephemeral dev sandbox. */
  "dev-sandbox.cleanup": { sandboxId: string };
  /** Deletes an ephemeral dev sandbox's provider machine after its row is gone (e.g. Space/Bot delete). */
  "dev-sandbox.machine-delete": {
    kind: string;
    providerRef: string;
    ownConnection: boolean;
    connectionUserId: string | null;
  };
  /** Deletes a replaced or removed dev sandbox template snapshot at its provider. */
  "dev-sandbox.template-delete": DevSandboxTemplateTarget;
  /** Backup for answering one inbound team-chat message, and the end of its routine routing. */
  "team_chat.engage": { externalMessageId: string };
  /** Decide whether a conversation's unanswered team-chat messages need the bot. */
  "team_chat.ambient": { conversationId: string };
  /** Reconcile durable remote-agent intent; scope is loaded from the database. */
  "cloud_agent.poll": { agentId: string };
  "meeting.calendar-sync": { connectionId: string };
  "meeting.work": {
    sessionId: string;
    action:
      | "join"
      | "leave"
      | "expire"
      | "reconcile"
      | "transcript"
      | "transcript-check"
      | "cleanup";
    detached?: { provider: string; scheduled?: boolean; externalId?: string; recordingId?: string };
  };
  "purchase.poll": { purchaseId: string };
  /** Check a submitted video and post it when ready; the ID is the bot-visible job ID. */
  "media.poll": { jobId: string };
  /** Read an Expo push receipt; the token is identified by its digest, never stored. */
  "push.receipt": { userId: string; ticketId: string; tokenDigest: string };
  /**
   * One lifecycle mail to an organization's owner, re-checked when it fires. The API writes the
   * message when it schedules: only it holds the templates and the key that signs the
   * unsubscribe link. The address is read when the mail is sent.
   */
  "email.lifecycle": {
    kind: LifecycleEmailKind;
    organizationId: string;
    userId: string;
    message: Pick<TransactionalEmail, "subject" | "text" | "html" | "headers">;
  };
}

/**
 * What held a secret-store reference before it was replaced or dropped. `store_write` is an entry
 * written before any record held it, which every record that can hold a reference may claim.
 */
export type SecretCleanupKind =
  | "secret_row"
  | "secret_tables"
  | "messaging_installation"
  | "deployment_computer_provider"
  | "deployment_model"
  | "purchase_request"
  | "purchase_card"
  | "purchase_token"
  | "payment_wallet"
  | "store_write";

export type BackgroundJobName = keyof BackgroundJobPayloads;

export type BackgroundJob = {
  [Name in BackgroundJobName]: {
    name: Name;
    payload: BackgroundJobPayloads[Name];
    availableAt?: Date;
    replaceKey?: string;
    /**
     * Leave an existing job with `replaceKey` alone while it still has attempts
     * left, including one waiting out backoff. An exhausted or missing job is
     * replaced. Omit to replace, which is what an explicit continue does.
     */
    keepExisting?: boolean;
    /**
     * With `keepExisting`, still replace a job a worker locked at or before this
     * time. A worker that died never unlocks its job, so it would never run again.
     */
    replaceLockedBefore?: Date;
    /** Cap retried executions; omit to use the job queue's default. */
    maxAttempts?: number;
    /** Jobs sharing a queue run one at a time, in order. */
    queueName?: string;
  };
}[BackgroundJobName];

export interface BackgroundJobExecution {
  /** Release the dispatch slot only after durable run ownership and heartbeat setup. */
  onRunStarted(): void;
}

/** Which try this is, for a handler that settles its work differently on the last one. */
export interface BackgroundJobAttempt {
  number: number;
  max: number;
}

type JobHandlers = {
  [Name in BackgroundJobName]: (
    payload: BackgroundJobPayloads[Name],
    execution?: BackgroundJobExecution,
    attempt?: BackgroundJobAttempt,
  ) => Promise<void>;
};

// Only the API has billing credentials. General workers must not claim seat updates.
export type BackgroundJobHandlers = Omit<JobHandlers, "billing.sync-seats"> &
  Partial<Pick<JobHandlers, "billing.sync-seats">>;

/**
 * Files one direct message's backup settle lists by name, those past the attachment cap
 * included, so its message and the sender's notice account for each; more are left out.
 */
export const MESSAGING_INBOUND_SETTLE_MAX_ATTACHMENTS = 20;

const lifecycleEmailPayload = z.object({
  kind: LifecycleEmailKind,
  organizationId: z.string().min(1),
  userId: z.string().min(1),
  message: z.object({
    subject: z.string().min(1),
    text: z.string().min(1),
    html: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
  }),
});

const memorySubmission = z.object({
  runId: z.string().min(1),
  messageIds: z.array(z.string().min(1)).optional(),
  target: z.object({
    connectionIdentity: z.string().min(1),
    generation: z.number().int().min(0),
    scope: z.enum(["isolated", "shared"]),
    storage: z.enum(["turn", "session"]).optional(),
  }),
});

const memoryPurge = z.object({
  spaceId: z.string().min(1),
  userId: z.string().min(1),
  botId: z.string().min(1),
  threadId: z.string().min(1),
  generations: z.array(z.number().int().min(0)).min(1),
  connectionIdentity: z.string().min(1),
  recheck: z.literal(true).optional(),
});

const payloadSchemas = {
  [SEAT_SYNC_TASK]: z.object({ organizationId: z.string().min(1) }),
  "page.revise": z.object({ requestId: z.string().min(1) }),
  "page.app-unused": z.object({ appId: z.string().min(1) }),
  "run.continue": z.object({ runId: z.string().min(1) }),
  "routine.wakeup": z.object({
    routineId: z.string().min(1),
    scheduledFor: z.string().datetime({ offset: true }),
  }),
  "routine.retry": z.object({ runId: z.string().min(1) }),
  "computer.update": z.object({ updateId: z.string().min(1) }),
  "computer.checkpoint": z.object({
    computerId: z.string().min(1),
    target: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  "computer.sleep": z.object({ computerId: z.string().min(1), renewHold: z.boolean().optional() }),
  "task.callback": z.object({ taskId: z.string().min(1) }),
  "computer.control-expire": z.object({
    computerId: z.string().min(1),
    leaseId: z.string().min(1),
  }),
  "skill.teaching-expire": z.object({ skillId: z.string().min(1) }),
  "run.forget-secrets": z.object({ runId: z.string().min(1) }),
  "approval.expire": z.object({ runId: z.string().min(1), effectId: z.string().min(1) }),
  "device.invocation-expire": z.object({ invocationId: z.string().min(1) }),
  "call.expire": z.object({
    threadId: z.string().min(1),
    callId: z.string().min(1),
    releaseAnswerKey: z.uuid().optional(),
  }),
  "phone_call.recover": z.object({ callId: z.uuid() }),
  "phone_call.hangup": z.object({ callId: z.uuid() }),
  "phone_call.wake": z.object({ callId: z.uuid(), threadId: z.string().min(1) }),
  // The member whose turn asked for it, who pays; older jobs name only the thread.
  "history.compact": z.object({
    threadId: z.string().min(1),
    userId: z.string().min(1).optional(),
  }),
  "memory.purge-history": memoryPurge,
  "memory.submit-turn": memorySubmission,
  "memory.retain-turn": z.object({
    runId: z.string().min(1),
    messageIds: z.array(z.string().min(1)).optional(),
    pending: z
      .object({
        token: z.string().min(1).optional(),
        unconfirmed: z.literal(true).optional(),
        generation: z.number().int().min(0),
        checks: z.number().int().min(0),
        connectionIdentity: z.string().min(1),
        source: z.object({
          spaceId: z.string().min(1),
          userId: z.string().min(1),
          botId: z.string().min(1),
          threadId: z.string().min(1),
        }),
      })
      .optional(),
  }),
  "messaging.send": z.object({ outboundId: z.string().min(1) }),
  "messaging.inbound_settle": z.object({
    provider: z.string().min(1),
    handle: z.string().min(1),
    identityId: z.string().min(1),
    spaceId: z.string().min(1),
    botId: z.string().min(1),
    receivedAt: z.number().int().nonnegative(),
    text: z.string(),
    attachments: z
      .array(
        z.object({
          name: z.string(),
          mimeType: z.string(),
          size: z.number().int().nonnegative().optional(),
        }),
      )
      .max(MESSAGING_INBOUND_SETTLE_MAX_ATTACHMENTS),
    follower: z.boolean().optional(),
  }),
  "space_event.check": z.object({
    spaceId: z.string().min(1),
    userId: z.string().min(1),
    key: z.string().min(1),
    text: z.string().min(1),
  }),
  "messaging.reply": z.object({ runId: z.string().min(1) }),
  "messaging.deliver": z.object({ runId: z.string().min(1).optional() }),
  "messaging.progress": z.object({ runId: z.string().min(1) }),
  "secret.cleanup": z.object({
    kind: z.enum([
      "secret_row",
      "secret_tables",
      "messaging_installation",
      "deployment_computer_provider",
      "deployment_model",
      "purchase_request",
      "purchase_card",
      "purchase_token",
      "payment_wallet",
      "store_write",
    ]),
    recordId: z.string().min(1),
    ref: z.string().min(1),
  }),
  "messaging.credential-cleanup": z.object({
    installationId: z.string().min(1),
    ref: z.string().min(1),
  }),
  "connection.cleanup": z.object({
    spaceId: z.string().min(1),
    userId: z.string().min(1),
    connectorId: z.string().min(1),
    provider: z.string().min(1),
    ref: z.string().min(1).optional(),
  }),
  "connection.hosted-sign-in-cleanup": z.object({
    organizationId: z.string().min(1),
    spaceId: z.string().min(1),
    userId: z.string().min(1),
    connectorId: z.string().min(1),
    provider: z.string().min(1),
    connectionId: z.string().min(1),
    removeUnreferenced: z.literal(true).optional(),
    legacyIssuedAt: z.iso.datetime().optional(),
  }),
  "connection.organization-cleanup": z.object({
    organizationId: z.string().min(1),
    spaceId: z.string().min(1),
    userId: z.string().min(1),
    connectorId: z.string().min(1),
    provider: z.string().min(1),
    ref: z.string().min(1).optional(),
  }),
  "computer.machine-cleanup": z.object({
    provider: z.string().min(1),
    machineId: z.string().min(1),
    homeKey: z.string().min(1).optional(),
  }),
  "computer.member-cleanup": z.object({
    spaceId: z.string().min(1),
    userId: z.string().min(1),
    computerId: z.string().min(1),
  }),
  "dev-sandbox.cleanup": z.object({
    sandboxId: z.string().min(1),
  }),
  "dev-sandbox.machine-delete": z.object({
    kind: z.string().min(1),
    providerRef: z.string().min(1),
    ownConnection: z.boolean(),
    connectionUserId: z.string().min(1).nullable(),
  }),
  "dev-sandbox.template-delete": z.object({
    kind: z.string().min(1),
    templateRef: z.string().min(1),
    ownConnection: z.boolean(),
    connectionUserId: z.string().min(1).nullable(),
  }),
  "team_chat.engage": z.object({ externalMessageId: z.string().min(1) }),
  "team_chat.ambient": z.object({ conversationId: z.string().min(1) }),
  "cloud_agent.poll": z.object({ agentId: z.string().min(1) }),
  "meeting.calendar-sync": z.object({
    connectionId: z.string().min(1),
  }),
  "meeting.work": z.object({
    sessionId: z.string().min(1),
    action: z.enum([
      "join",
      "leave",
      "expire",
      "reconcile",
      "transcript",
      "transcript-check",
      "cleanup",
    ]),
    detached: z
      .object({
        scheduled: z.boolean().optional(),
        provider: z.string().min(1),
        externalId: z.string().min(1).optional(),
        recordingId: z.string().min(1).optional(),
      })
      .optional(),
  }),
  "purchase.poll": z.object({ purchaseId: z.string().min(1) }),
  "media.poll": z.object({ jobId: z.string().min(1) }),
  "push.receipt": z.object({
    userId: z.string().min(1),
    ticketId: z.string().min(1),
    tokenDigest: z.string().min(1),
  }),
  "email.lifecycle": lifecycleEmailPayload,
} satisfies { [Name in BackgroundJobName]: z.ZodType<BackgroundJobPayloads[Name]> };

export function parseBackgroundJob(name: string, payload: unknown): BackgroundJob {
  if (!(name in payloadSchemas)) throw new Error(`Unknown background job: ${name}`);
  const typedName = name as BackgroundJobName;
  const parsed = payloadSchemas[typedName].parse(payload);
  return { name: typedName, payload: parsed } as BackgroundJob;
}

export async function dispatchBackgroundJob(
  handlers: Partial<BackgroundJobHandlers>,
  name: string,
  payload: unknown,
  execution?: BackgroundJobExecution,
  attempt?: BackgroundJobAttempt,
): Promise<void> {
  const job = parseBackgroundJob(name, payload);
  const handler = handlers[job.name] as (
    payload: typeof job.payload,
    execution?: BackgroundJobExecution,
    attempt?: BackgroundJobAttempt,
  ) => Promise<void>;
  if (!handler) throw new Error(`No handler registered for ${name}`);
  if (attempt) await handler(job.payload, execution, attempt);
  else if (execution) await handler(job.payload, execution);
  else await handler(job.payload);
}

/**
 * Thrown by a job to be tried again no sooner than `delayMs`, such as a provider's retry-after.
 * A `held` job did not run at all, so the wait uses up none of its attempts.
 */
export class RetryJobLaterError extends Error {
  override readonly name = "RetryJobLaterError";
  readonly held: boolean;
  constructor(
    readonly delayMs: number,
    options?: { cause?: unknown; held?: boolean },
  ) {
    super(`Retry no sooner than ${delayMs}ms`, options);
    this.held = options?.held === true;
  }
}

export function jobDeferral(error: unknown): "held" | "deferred" | undefined {
  if (!(error instanceof RetryJobLaterError)) return undefined;
  return error.held ? "held" : "deferred";
}

/** Failed deliveries back off between these attempts; the task is rechecked by a new job. */
export const TASK_CALLBACK_MAX_ATTEMPTS = 8;

/**
 * A task's callback check. A prompt replaces the pending prompt; the slow recheck has its own key,
 * so scheduling it never pushes back a prompt that is due now.
 */
export function taskCallbackJob(
  taskId: string,
  availableAt: Date,
  kind: "prompt" | "recheck" = "prompt",
): BackgroundJob {
  return {
    name: "task.callback",
    payload: { taskId },
    availableAt,
    replaceKey: `task.callback:${taskId}${kind === "recheck" ? ":recheck" : ""}`,
    // One task's checks run one at a time, so a slower one never posts an older state last.
    queueName: `task.callback:${taskId}`,
    maxAttempts: TASK_CALLBACK_MAX_ATTEMPTS,
  };
}

export function runJobKey(runId: string): string {
  return `run:${runId}`;
}

export function routineJobKey(routineId: string): string {
  return `routine:${routineId}`;
}

export function computerSleepJobKey(computerId: string): string {
  return `computer.sleep:${computerId}`;
}

export function computerControlExpireJobKey(computerId: string, leaseId?: string): string {
  return leaseId
    ? `computer.control-expire:${computerId}:${leaseId}`
    : `computer.control-expire:${computerId}`;
}

export function skillTeachingExpireJobKey(skillId: string): string {
  return `skill.teaching-expire:${skillId}`;
}

export function runContinueJob(runId: string): BackgroundJob {
  return {
    name: "run.continue",
    payload: { runId },
    replaceKey: runJobKey(runId),
  };
}

export function routineWakeupJob(routineId: string, scheduledFor: Date): BackgroundJob {
  return {
    name: "routine.wakeup",
    payload: { routineId, scheduledFor: scheduledFor.toISOString() },
    availableAt: scheduledFor,
    replaceKey: routineJobKey(routineId),
  };
}

/** Keyed to the failed run, so a repeated enqueue keeps a single retry. */
export function routineRetryJob(runId: string, availableAt: Date): BackgroundJob {
  return {
    name: "routine.retry",
    payload: { runId },
    availableAt,
    replaceKey: `routine.retry:${runId}`,
  };
}

export function computerSleepJob(computerId: string, availableAt: Date): BackgroundJob {
  return {
    name: "computer.sleep",
    payload: { computerId },
    availableAt,
    replaceKey: computerSleepJobKey(computerId),
  };
}

export function computerControlExpireJob(
  computerId: string,
  leaseId: string,
  availableAt: Date,
): BackgroundJob {
  return {
    name: "computer.control-expire",
    payload: { computerId, leaseId },
    availableAt,
    replaceKey: computerControlExpireJobKey(computerId, leaseId),
  };
}

export function skillTeachingExpireJob(skillId: string, availableAt: Date): BackgroundJob {
  return {
    name: "skill.teaching-expire",
    payload: { skillId },
    availableAt,
    replaceKey: skillTeachingExpireJobKey(skillId),
  };
}

/** Keyed to the run, so each new pause moves the one pending cleanup. */
export function runForgetSecretsJob(runId: string, availableAt: Date): BackgroundJob {
  return {
    name: "run.forget-secrets",
    payload: { runId },
    availableAt,
    replaceKey: `run.forget-secrets:${runId}`,
  };
}

/** Ends an unattended run's approval card that is still unanswered at `availableAt`. */
export function approvalExpireJob(
  runId: string,
  effectId: string,
  availableAt: Date,
): BackgroundJob {
  return {
    name: "approval.expire",
    payload: { runId, effectId },
    availableAt,
    replaceKey: `approval.expire:${effectId}`,
  };
}

/** The backup that settles a device invocation nobody settled by its deadline. */
export const deviceInvocationExpiryJobKey = (invocationId: string) =>
  `device.invocation-expire:${invocationId}`;

export function deviceInvocationExpiryJob(invocationId: string, availableAt: Date): BackgroundJob {
  return {
    name: "device.invocation-expire",
    payload: { invocationId },
    availableAt,
    replaceKey: deviceInvocationExpiryJobKey(invocationId),
  };
}

export function callPickupBackupKey(callId: string, answerKey: string): string {
  return `call.expire:${callId}:${answerKey}`;
}

export function callExpireJob(
  threadId: string,
  callId: string,
  availableAt: Date,
  releaseAnswerKey?: string,
): BackgroundJob {
  return {
    name: "call.expire",
    payload: { threadId, callId, ...(releaseAnswerKey ? { releaseAnswerKey } : {}) },
    availableAt,
    replaceKey: releaseAnswerKey
      ? callPickupBackupKey(callId, releaseAnswerKey)
      : `call.expire:${callId}`,
  };
}

export function historyCompactJobKey(threadId: string): string {
  return `history.compact:${threadId}`;
}

/**
 * Each attempt runs a summarizer completion that can take up to the summarizer
 * timeout, so the job queue's default attempt count turns one permanently
 * failing thread into hours of paid retries. A few tries ride out transient
 * provider errors without storming.
 */
export const HISTORY_COMPACT_MAX_ATTEMPTS = 4;

export function messagingSendJobKey(outboundId: string): string {
  return `messaging.send:${outboundId}`;
}

/** Tries of one outgoing chat message's backup job before the message is declared lost. */
export const MESSAGING_SEND_MAX_ATTEMPTS = 5;

/**
 * Backup for one outgoing chat message, due once the send that recorded it has had its time.
 * A clean failure moves it up; the job's retries carry on from there.
 */
export function messagingSendJob(outboundId: string, availableAt: Date): BackgroundJob {
  return {
    name: "messaging.send",
    payload: { outboundId },
    availableAt,
    replaceKey: messagingSendJobKey(outboundId),
    maxAttempts: MESSAGING_SEND_MAX_ATTEMPTS,
  };
}

export function spaceEventCheckJobKey(key: string): string {
  return `space_event.check:${key}`;
}

export function spaceEventCheckJob(
  payload: BackgroundJobPayloads["space_event.check"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "space_event.check",
    payload,
    availableAt,
    replaceKey: spaceEventCheckJobKey(payload.key),
    maxAttempts: 5,
  };
}

export function messagingInboundSettleJobKey(provider: string, handle: string): string {
  return `messaging.inbound_settle:${JSON.stringify([provider, handle])}`;
}

/**
 * Tries of one direct message's backup settle. Its work is a few keyed writes, so a handful rides
 * out a brief outage, and a job that cannot settle is given up within minutes, not days.
 */
export const MESSAGING_INBOUND_SETTLE_MAX_ATTEMPTS = 5;

/** The queue one sender's direct-message settles share, so their jobs run one at a time. */
export function messagingInboundSettleQueue(identityId: string): string {
  return `messaging.inbound:${identityId}`;
}

/**
 * Backup for settling one direct message whose files download after its webhook was answered.
 * One sender's jobs share a queue, so after a restart they still settle in the order they came.
 */
export function messagingInboundSettleJob(
  payload: BackgroundJobPayloads["messaging.inbound_settle"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "messaging.inbound_settle",
    payload,
    availableAt,
    replaceKey: messagingInboundSettleJobKey(payload.provider, payload.handle),
    queueName: messagingInboundSettleQueue(payload.identityId),
    maxAttempts: MESSAGING_INBOUND_SETTLE_MAX_ATTEMPTS,
  };
}

export function messagingReplyJobKey(runId: string): string {
  return `messaging.reply:${runId}`;
}

export function messagingReplyJob(runId: string, availableAt?: Date): BackgroundJob {
  return {
    name: "messaging.reply",
    payload: { runId },
    replaceKey: messagingReplyJobKey(runId),
    ...(availableAt ? { availableAt } : {}),
  };
}

export function teamChatEngageJobKey(externalMessageId: string): string {
  return `team_chat.engage:${externalMessageId}`;
}

/** Backup for answering an inbound team-chat message, or the end of its routine routing. */
export function teamChatEngageJob(externalMessageId: string, availableAt: Date): BackgroundJob {
  return {
    name: "team_chat.engage",
    payload: { externalMessageId },
    availableAt,
    replaceKey: teamChatEngageJobKey(externalMessageId),
  };
}

/**
 * One conversation's ambient decision, due once it has been quiet. Each new message moves it
 * later, and the queue keeps two decisions for one conversation from running at once.
 */
export function teamChatAmbientJob(conversationId: string, availableAt: Date): BackgroundJob {
  return {
    name: "team_chat.ambient",
    payload: { conversationId },
    availableAt,
    replaceKey: `team_chat.ambient:${conversationId}`,
    queueName: `team_chat.ambient:${conversationId}`,
  };
}

export function historyCompactJob(threadId: string, userId?: string): BackgroundJob {
  return {
    name: "history.compact",
    payload: userId ? { threadId, userId } : { threadId },
    replaceKey: historyCompactJobKey(threadId),
    maxAttempts: HISTORY_COMPACT_MAX_ATTEMPTS,
  };
}

export function memoryPurgeHistoryJob(
  payload: BackgroundJobPayloads["memory.purge-history"],
): BackgroundJob {
  return {
    name: "memory.purge-history",
    payload,
    ...(payload.recheck && { availableAt: new Date(Date.now() + 120_000) }),
    replaceKey: `memory.purge-history:${payload.recheck ? "recheck:" : ""}${JSON.stringify([payload.spaceId, payload.botId, payload.threadId, payload.generations, payload.connectionIdentity])}`,
    maxAttempts: 12,
  };
}

type ConnectionCleanupPayload = BackgroundJobPayloads["connection.cleanup"] & {
  organizationId?: string;
};

export function connectionCleanupJobKey(payload: ConnectionCleanupPayload): string {
  if (payload.organizationId)
    return `connection.organization-cleanup:${JSON.stringify([payload.organizationId, payload.connectorId, payload.provider, payload.ref ?? null])}`;
  return `connection.cleanup:${JSON.stringify([payload.spaceId, payload.userId, payload.connectorId, payload.provider, payload.ref ?? null])}`;
}

/**
 * Tries of one cleanup before it is given up and reported. An authorization nobody removes
 * stays active at the provider, so the job has to outlast a long provider outage: the queue's
 * backoff grows to about six hours between tries, which makes this many span about a month.
 */
export const CONNECTION_CLEANUP_MAX_ATTEMPTS = 125;

/** Without `availableAt` it runs now, which is how a failed direct attempt hands over. */
export function connectionCleanupJob(
  payload: ConnectionCleanupPayload,
  availableAt?: Date,
): BackgroundJob {
  const options = {
    ...(availableAt ? { availableAt } : {}),
    replaceKey: connectionCleanupJobKey(payload),
    maxAttempts: CONNECTION_CLEANUP_MAX_ATTEMPTS,
  };
  return payload.organizationId
    ? {
        ...options,
        name: "connection.organization-cleanup",
        payload: { ...payload, organizationId: payload.organizationId },
      }
    : { ...options, name: "connection.cleanup", payload };
}

export function machineCleanupJobKey(provider: string, machineId: string): string {
  return `computer.machine-cleanup:${JSON.stringify([provider, machineId])}`;
}

/**
 * The queue's backoff spreads these tries over almost three days, which outlasts a long provider
 * outage; the last one to fail reports the machine.
 */
export const MACHINE_CLEANUP_MAX_ATTEMPTS = 20;

/** The record of one machine no stored computer points at: its delete, due at `availableAt`. */
export function machineCleanupJob(machine: UnreferencedMachine, availableAt: Date): BackgroundJob {
  return {
    name: "computer.machine-cleanup",
    payload: machine,
    availableAt,
    replaceKey: machineCleanupJobKey(machine.provider, machine.machineId),
    maxAttempts: MACHINE_CLEANUP_MAX_ATTEMPTS,
  };
}

export function memberComputerCleanupJobKey(computerId: string): string {
  return `computer.member-cleanup:${computerId}`;
}

/**
 * Deletes a retired member computer with its machine and home: due at `availableAt` as the
 * backup to the cleanup right after the retirement commits, or now after that cleanup failed.
 */
export function memberComputerCleanupJob(
  payload: BackgroundJobPayloads["computer.member-cleanup"],
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "computer.member-cleanup",
    payload,
    ...(availableAt ? { availableAt } : {}),
    replaceKey: memberComputerCleanupJobKey(payload.computerId),
    maxAttempts: MACHINE_CLEANUP_MAX_ATTEMPTS,
  };
}

export function memoryRetainTurnRecoveryJobKey(runId: string): string {
  return `memory.retain-turn:${runId}:recover`;
}

/** Retries reuse the run's operation id, so the memory service never stores a turn twice. */
export function memoryRetainTurnJob(
  runId: string,
  messageIds: string[] = [],
  options: {
    pending?: BackgroundJobPayloads["memory.retain-turn"]["pending"];
    availableAt?: Date;
  } = {},
): BackgroundJob {
  return {
    name: "memory.retain-turn",
    payload: {
      runId,
      ...(messageIds.length ? { messageIds } : {}),
      ...(options.pending ? { pending: options.pending } : {}),
    },
    // A slow recovery check must not overwrite a subsequently confirmed operation token.
    replaceKey: options.pending?.unconfirmed
      ? memoryRetainTurnRecoveryJobKey(runId)
      : `memory.retain-turn:${runId}${options.pending ? ":settle" : ""}`,
    ...(options.availableAt ? { availableAt: options.availableAt } : {}),
    maxAttempts: 4,
  };
}

/** A few tries ride out an Expo outage well inside the day it keeps receipts. */
export function pushReceiptJob(
  payload: BackgroundJobPayloads["push.receipt"],
  availableAt: Date,
): BackgroundJob {
  return { name: "push.receipt", payload, availableAt, maxAttempts: 8 };
}

export function cloudAgentPollJobKey(agentId: string): string {
  return `cloud_agent.poll:${agentId}`;
}

export function cloudAgentPollJob(
  payload: BackgroundJobPayloads["cloud_agent.poll"],
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "cloud_agent.poll",
    payload,
    replaceKey: cloudAgentPollJobKey(payload.agentId),
    ...(availableAt ? { availableAt } : {}),
  };
}

export function purchasePollJob(purchaseId: string, availableAt?: Date): BackgroundJob {
  return {
    name: "purchase.poll",
    payload: { purchaseId },
    replaceKey: `purchase.poll:${purchaseId}`,
    ...(availableAt ? { availableAt } : {}),
  };
}

export function mediaPollJob(jobId: string, availableAt?: Date): BackgroundJob {
  return {
    name: "media.poll",
    payload: { jobId },
    replaceKey: `media.poll:${jobId}`,
    ...(availableAt ? { availableAt } : {}),
  };
}

/** A few tries ride out a database or queue blip; a send that was claimed is never repeated. */
const LIFECYCLE_EMAIL_MAX_ATTEMPTS = 5;

/**
 * One lifecycle mail for one owner of one organization, due at `availableAt`. Keyed by kind,
 * person and organization, so scheduling it again moves the one job, and a person's mails share
 * a queue, so two that are due together run one after the other.
 */
export function lifecycleEmailJob(
  payload: BackgroundJobPayloads["email.lifecycle"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "email.lifecycle",
    payload,
    availableAt,
    replaceKey: `email.lifecycle:${payload.kind}:${payload.userId}:${payload.organizationId}`,
    queueName: `email.lifecycle:${payload.userId}`,
    maxAttempts: LIFECYCLE_EMAIL_MAX_ATTEMPTS,
  };
}
