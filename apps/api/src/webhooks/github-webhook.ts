import { createHmac, timingSafeEqual } from "node:crypto";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  githubPayloadEvent,
  githubWorkflowValues,
  isForkCiRun,
  storedRoutinesStartedBy,
} from "@rakazo/adapters";
import type { EventFieldValue, RoutineEvent } from "@rakazo/core";
import { INBOUND_ROUTINE_MAX } from "@rakazo/core";
import { spacePaused } from "@rakazo/db";
import type { Hono } from "hono";
import { readBoundedBytes } from "../http/http-body.js";
import { githubEventMetadataPrompt } from "../messaging/inbound-delivery.prompt.js";
import type { WebhookDeps, WebhookSecretCache } from "./webhook-inbound.js";
import {
  deliverWebhookEvent,
  findInboundRoutines,
  loadWebhookTarget,
  parseWebhookPayload,
  webhookDeliveryResponse,
  webhookMatchText,
} from "./webhook-inbound.js";

// GitHub workflow_run payloads embed multiple repository copies and commit messages, so 64 KiB
// truncates legitimate squash-merge deliveries. Raw bodies never reach prompts or storage.
export const GITHUB_WEBHOOK_MAX_BODY_BYTES = 512 * 1024;

const GITHUB_SIGNATURE = /^sha256=[0-9a-f]{64}$/;

export function hasValidGithubSignature(
  signature: string | undefined,
  secret: string,
  raw: Uint8Array,
): boolean {
  if (!signature || !GITHUB_SIGNATURE.test(signature)) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

const GITHUB_EVENT_NAMES = new Set([
  "check_run",
  "check_suite",
  "create",
  "delete",
  "deployment",
  "deployment_status",
  "discussion",
  "discussion_comment",
  "issue_comment",
  "issues",
  "merge_group",
  "ping",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "push",
  "release",
  "repository",
  "repository_dispatch",
  "status",
  "workflow_dispatch",
  "workflow_job",
  "workflow_run",
]);

const GITHUB_ACTIONS = new Set([
  "assigned",
  "closed",
  "completed",
  "created",
  "deleted",
  "edited",
  "in_progress",
  "labeled",
  "locked",
  "opened",
  "published",
  "queued",
  "ready_for_review",
  "reopened",
  "requested",
  "review_requested",
  "synchronize",
  "unassigned",
  "unlabeled",
  "unlocked",
  "unpublished",
]);

const GITHUB_CONCLUSIONS = new Set([
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "startup_failure",
  "success",
  "timed_out",
]);

const GITHUB_WORKFLOW_EVENTS = new Set([
  "check_run",
  "check_suite",
  "create",
  "delete",
  "deployment",
  "deployment_status",
  "discussion",
  "discussion_comment",
  "dynamic",
  "issue_comment",
  "issues",
  "merge_group",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_target",
  "push",
  "release",
  "repository_dispatch",
  "schedule",
  "status",
  "workflow_call",
  "workflow_dispatch",
  "workflow_run",
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function githubEventName(header: string | undefined): string {
  const value = header?.trim() ?? "";
  return GITHUB_EVENT_NAMES.has(value) ? value : "event";
}

function safeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function safeSha(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function githubDeliveryMetadata(
  event: string,
  payload: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const metadata: Record<string, string | number | boolean> = { event };
  const repository = record(payload.repository);
  const sender = record(payload.sender);
  const installation = record(payload.installation);
  const organization = record(payload.organization);
  const pullRequest = record(payload.pull_request);
  const issue = record(payload.issue);
  const comment = record(payload.comment);
  const workflow = record(payload.workflow);
  const workflowRun = record(payload.workflow_run);
  const workflowJob = record(payload.workflow_job);
  const checkSuite = record(payload.check_suite);
  const checkRun = record(payload.check_run);
  const checkRunSuite = record(checkRun?.check_suite);
  const release = record(payload.release);
  const headRepository =
    record(workflowRun?.head_repository) ??
    record(record(pullRequest?.head)?.repo) ??
    record(checkSuite?.head_repository) ??
    record(checkRunSuite?.head_repository);

  const fields: Array<[string, unknown]> = [
    ["repositoryId", repository?.id],
    ["headRepositoryId", headRepository?.id],
    ["senderId", sender?.id],
    ["installationId", installation?.id],
    ["organizationId", organization?.id],
    ["number", payload.number],
    ["pullRequestId", pullRequest?.id],
    ["issueId", issue?.id],
    ["commentId", comment?.id],
    ["workflowId", workflowRun?.workflow_id ?? workflow?.id],
    ["workflowRunId", workflowRun?.id],
    ["workflowRunNumber", workflowRun?.run_number],
    ["workflowRunAttempt", workflowRun?.run_attempt],
    ["workflowJobId", workflowJob?.id],
    ["checkSuiteId", checkSuite?.id ?? workflowRun?.check_suite_id ?? checkRunSuite?.id],
    ["checkRunId", checkRun?.id],
    ["releaseId", release?.id],
  ];
  for (const [key, value] of fields) {
    const integer = safeInteger(value);
    if (integer !== undefined) metadata[key] = integer;
  }

  if (typeof payload.action === "string" && GITHUB_ACTIONS.has(payload.action)) {
    metadata.action = payload.action;
  }
  if (typeof workflowRun?.event === "string" && GITHUB_WORKFLOW_EVENTS.has(workflowRun.event)) {
    metadata.workflowEvent = workflowRun.event;
  }
  const conclusion =
    workflowRun?.conclusion ??
    workflowJob?.conclusion ??
    checkSuite?.conclusion ??
    checkRun?.conclusion;
  if (typeof conclusion === "string" && GITHUB_CONCLUSIONS.has(conclusion)) {
    metadata.conclusion = conclusion;
  }
  for (const [key, value] of [
    ["created", payload.created],
    ["deleted", payload.deleted],
    ["forced", payload.forced],
    ["draft", pullRequest?.draft],
    ["merged", pullRequest?.merged],
    ["releaseDraft", release?.draft],
    ["prerelease", release?.prerelease],
  ] as const) {
    if (typeof value === "boolean") metadata[key] = value;
  }
  for (const [key, value] of [
    ["before", payload.before],
    ["after", payload.after],
    ["headSha", record(pullRequest?.head)?.sha],
    ["baseSha", record(pullRequest?.base)?.sha],
    ["workflowHeadSha", workflowRun?.head_sha],
    ["checkHeadSha", checkSuite?.head_sha ?? checkRun?.head_sha ?? workflowJob?.head_sha],
    ["commitSha", payload.sha],
  ] as const) {
    const sha = safeSha(value);
    if (sha) metadata[key] = sha;
  }

  return metadata;
}

/**
 * Semantic deduplication key for signed CI run deliveries so redeliveries of the same run attempt
 * and terminal state collapse even when peripheral timestamps or encoding differ.
 */
function githubDeliveryIdempotencyKey(payload: Record<string, unknown>, rawText: string): string {
  const repoId = safeInteger(record(payload.repository)?.id);
  const action =
    typeof payload.action === "string" && GITHUB_ACTIONS.has(payload.action)
      ? payload.action
      : undefined;
  if (repoId === undefined || !action) return rawText;

  const workflowRun = record(payload.workflow_run);
  const workflowRunId = safeInteger(workflowRun?.id);
  if (workflowRunId !== undefined) {
    const attempt = safeInteger(workflowRun?.run_attempt) ?? 1;
    const conclusion =
      typeof workflowRun?.conclusion === "string" && GITHUB_CONCLUSIONS.has(workflowRun.conclusion)
        ? workflowRun.conclusion
        : "";
    return `workflow_run:${repoId}:${workflowRunId}:${attempt}:${action}:${conclusion}`;
  }

  const workflowJob = record(payload.workflow_job);
  const workflowJobId = safeInteger(workflowJob?.id);
  if (workflowJobId !== undefined) {
    const attempt = safeInteger(workflowJob?.run_attempt) ?? 1;
    const conclusion =
      typeof workflowJob?.conclusion === "string" && GITHUB_CONCLUSIONS.has(workflowJob.conclusion)
        ? workflowJob.conclusion
        : "";
    return `workflow_job:${repoId}:${workflowJobId}:${attempt}:${action}:${conclusion}`;
  }

  const checkRun = record(payload.check_run);
  const checkRunId = safeInteger(checkRun?.id);
  if (checkRunId !== undefined) {
    const conclusion =
      typeof checkRun?.conclusion === "string" && GITHUB_CONCLUSIONS.has(checkRun.conclusion)
        ? checkRun.conclusion
        : "";
    return `check_run:${repoId}:${checkRunId}:${action}:${conclusion}`;
  }

  const checkSuite = record(payload.check_suite);
  const checkSuiteId = safeInteger(checkSuite?.id);
  if (checkSuiteId !== undefined) {
    const conclusion =
      typeof checkSuite?.conclusion === "string" && GITHUB_CONCLUSIONS.has(checkSuite.conclusion)
        ? checkSuite.conclusion
        : "";
    return `check_suite:${repoId}:${checkSuiteId}:${action}:${conclusion}`;
  }

  return rawText;
}

/**
 * A Git event as a routine's condition reads it, with the fields `ROUTINE_EVENT_FIELDS.git` names:
 * the signed payload kind, action, repository, pull request, sender, branch (excluding fork head
 * branches on CI runs so a fork's `main` cannot spoof the target repo's `main`), workflow name or
 * path, workflow trigger event, and how CI ended.
 */
export function githubRoutineEvent(
  payload: Record<string, unknown>,
  eventText: string,
): RoutineEvent {
  const repository = record(payload.repository);
  const pullRequest = record(payload.pull_request);
  const issue = record(payload.issue);
  const workflowRun = record(payload.workflow_run);
  const workflowJob = record(payload.workflow_job);
  const checkSuite = record(payload.check_suite);
  const checkRun = record(payload.check_run);
  const run = workflowRun ?? workflowJob ?? checkSuite ?? checkRun;
  const runSuite = record(checkRun?.check_suite);
  const forkRun = isForkCiRun(payload);
  const ref = text(payload.ref);
  // A check run's pull requests can be listed on it, on its check suite, or both.
  const runPulls = [run?.pull_requests, runSuite?.pull_requests].flatMap((list) =>
    Array.isArray(list) ? list : [],
  );
  // A commit status names every branch that holds its commit.
  const statusBranches = Array.isArray(payload.branches)
    ? payload.branches.flatMap((branch) => text(record(branch)?.name) ?? [])
    : [];
  const pulls = [
    ...new Set(
      [
        pullRequest?.number,
        issue?.pull_request ? issue.number : undefined,
        ...runPulls.map((pull) => record(pull)?.number),
      ].filter((number): number is number => safeInteger(number) !== undefined),
    ),
  ];
  const workflows = githubWorkflowValues(payload);
  const fields: Record<string, EventFieldValue | EventFieldValue[] | undefined> = {
    event: githubPayloadEvent(payload),
    action: text(payload.action),
    repository: text(repository?.full_name),
    pull_request: pulls.length ? pulls : undefined,
    from: text(record(payload.sender)?.login),
    branch:
      (ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined) ??
      (payload.ref_type === "branch" ? ref : undefined) ??
      text(record(pullRequest?.head)?.ref) ??
      (forkRun ? undefined : (text(run?.head_branch) ?? text(runSuite?.head_branch))) ??
      text(record(payload.deployment)?.ref) ??
      (statusBranches.length ? statusBranches : undefined),
    workflow: workflows.length ? workflows : undefined,
    trigger: text(workflowRun?.event),
    result:
      text(run?.conclusion) ??
      text(record(payload.deployment_status)?.state) ??
      (statusBranches.length || safeSha(payload.sha) ? text(payload.state) : undefined),
  };
  return {
    text: eventText,
    field: (name) => (Object.hasOwn(fields, name) ? fields[name] : undefined),
  };
}

export function formatGithubEventPrompt(event: string, payload: Record<string, unknown>): string {
  return githubEventMetadataPrompt(event, githubDeliveryMetadata(event, payload));
}

export function mountGithubWebhookRoute(
  app: Hono,
  deps: WebhookDeps,
  secretCache: WebhookSecretCache,
) {
  app.post("/api/v1/bots/:botId/github", async (c) => {
    const unauthorized = () => c.json({ error: "Unauthorized" }, 401);

    const signature = c.req.header("x-hub-signature-256");
    if (!signature || !GITHUB_SIGNATURE.test(signature)) return unauthorized();

    // Reject oversized bodies before target lookup so size limits do not reveal active bots.
    // The signature covers the bytes GitHub sent, so keep them: decoding first would let a
    // body that is not valid UTF-8 change between what was signed and what is verified.
    // It runs before authentication, so it must not allocate from an unauthenticated length.
    const raw = await readBoundedBytes(c.req.raw, GITHUB_WEBHOOK_MAX_BODY_BYTES, undefined, {
      preallocateFromContentLength: false,
    });
    if (raw === null) {
      return c.json({ error: "Payload too large" }, 413);
    }

    let target: Awaited<ReturnType<typeof loadWebhookTarget>>;
    try {
      target = await loadWebhookTarget(deps, secretCache, c.req.param("botId"));
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError) {
        return c.json({ error: "Service unavailable" }, 503);
      }
      throw error;
    }
    if (!target) return unauthorized();
    if (!hasValidGithubSignature(signature, target.expected, raw)) {
      return unauthorized();
    }
    // A paused Space drops deliveries: accepted, so the sender does not retry them later.
    if (await spacePaused(deps.prisma, target.bot.spaceId)) {
      return c.json({ ok: true, ignored: true });
    }

    const candidates = await findInboundRoutines(deps.prisma, target, { githubEnabled: true });
    if (candidates.length === 0) {
      return c.json({ ok: true, ignored: true });
    }

    const contentType = c.req.header("content-type");
    // GitHub's default form content type sends the JSON in the `payload` field.
    const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
    const text = new TextDecoder().decode(raw);
    const body =
      mediaType === "application/x-www-form-urlencoded"
        ? (new URLSearchParams(text).get("payload") ?? "")
        : text;
    const payload = parseWebhookPayload(body, contentType);
    const githubEvent =
      githubPayloadEvent(payload) ?? githubEventName(c.req.header("x-github-event"));
    // Narrowed before the cap, so routines this event does not start never crowd out one it does.
    // A form's payload field is already decoded into `body`, so it is read as JSON here.
    const githubRoutines = storedRoutinesStartedBy(
      candidates,
      "git",
      githubRoutineEvent(payload, webhookMatchText(body, payload)),
      INBOUND_ROUTINE_MAX,
    );
    if (githubRoutines.length === 0) {
      return c.json({ ok: true, ignored: true });
    }
    const eventPrompt = formatGithubEventPrompt(githubEvent, payload);

    return webhookDeliveryResponse(
      c,
      deliverWebhookEvent(deps, target, {
        prompt: eventPrompt,
        routines: githubRoutines,
        source: "github",
        // Derived only from the signed body, never unsigned headers, so replays and redeliveries
        // of the same CI run attempt collapse even with a fresh delivery id or updated timestamp.
        idempotencyKey: githubDeliveryIdempotencyKey(payload, text),
        ownerChat: true,
      }),
    );
  });
}
