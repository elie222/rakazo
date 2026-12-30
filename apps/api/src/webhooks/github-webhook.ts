import {
  githubNonEmptyText,
  githubPayloadEvent,
  githubSafeInteger,
  githubSafeSha,
  githubWorkflowValues,
  isForkCiRun,
  storedRoutinesStartedBy,
} from "@rakazo/adapters";
import type { EventFieldValue, RoutineEvent } from "@rakazo/core";
import { asRecord, INBOUND_ROUTINE_MAX } from "@rakazo/core";
import { verifyHexHmac } from "@rakazo/core/node/secret-equals";
import type { Hono } from "hono";
import { githubEventMetadataPrompt } from "../messaging/inbound-delivery.prompt.js";
import type { WebhookDeps, WebhookSecretCache } from "./webhook-inbound.js";
import {
  handleBotWebhookDelivery,
  parseWebhookPayload,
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
  return verifyHexHmac(signature, secret, raw, "sha256=");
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

function githubEventName(header: string | undefined): string {
  const value = header?.trim() ?? "";
  return GITHUB_EVENT_NAMES.has(value) ? value : "event";
}

function githubDeliveryMetadata(
  event: string,
  payload: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const metadata: Record<string, string | number | boolean> = { event };
  const repository = asRecord(payload.repository);
  const sender = asRecord(payload.sender);
  const installation = asRecord(payload.installation);
  const organization = asRecord(payload.organization);
  const pullRequest = asRecord(payload.pull_request);
  const issue = asRecord(payload.issue);
  const comment = asRecord(payload.comment);
  const workflow = asRecord(payload.workflow);
  const workflowRun = asRecord(payload.workflow_run);
  const workflowJob = asRecord(payload.workflow_job);
  const checkSuite = asRecord(payload.check_suite);
  const checkRun = asRecord(payload.check_run);
  const checkRunSuite = asRecord(checkRun?.check_suite);
  const release = asRecord(payload.release);
  const headRepository =
    asRecord(workflowRun?.head_repository) ??
    asRecord(asRecord(pullRequest?.head)?.repo) ??
    asRecord(checkSuite?.head_repository) ??
    asRecord(checkRunSuite?.head_repository);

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
    const integer = githubSafeInteger(value);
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
    ["headSha", asRecord(pullRequest?.head)?.sha],
    ["baseSha", asRecord(pullRequest?.base)?.sha],
    ["workflowHeadSha", workflowRun?.head_sha],
    ["checkHeadSha", checkSuite?.head_sha ?? checkRun?.head_sha ?? workflowJob?.head_sha],
    ["commitSha", payload.sha],
  ] as const) {
    const sha = githubSafeSha(value);
    if (sha) metadata[key] = sha;
  }

  return metadata;
}

/**
 * Semantic deduplication key for signed `workflow_run` and `workflow_job` deliveries (which carry
 * an explicit `run_attempt`) so redeliveries of the same attempt collapse even when peripheral
 * timestamps or encoding differ. Payloads without an attempt identifier (`check_suite`,
 * `check_run`, etc.) keep raw-body deduplication so reruns on reused suite ids are never dropped.
 */
function githubDeliveryIdempotencyKey(payload: Record<string, unknown>, rawText: string): string {
  const repoId = githubSafeInteger(asRecord(payload.repository)?.id);
  const action =
    typeof payload.action === "string" && GITHUB_ACTIONS.has(payload.action)
      ? payload.action
      : undefined;
  if (repoId === undefined || !action) return rawText;

  const workflowRun = asRecord(payload.workflow_run);
  const workflowRunId = githubSafeInteger(workflowRun?.id);
  if (workflowRunId !== undefined) {
    const attempt = githubSafeInteger(workflowRun?.run_attempt) ?? 1;
    const conclusion =
      typeof workflowRun?.conclusion === "string" && GITHUB_CONCLUSIONS.has(workflowRun.conclusion)
        ? workflowRun.conclusion
        : "";
    return `workflow_run:${repoId}:${workflowRunId}:${attempt}:${action}:${conclusion}`;
  }

  const workflowJob = asRecord(payload.workflow_job);
  const workflowJobId = githubSafeInteger(workflowJob?.id);
  if (workflowJobId !== undefined) {
    const attempt = githubSafeInteger(workflowJob?.run_attempt) ?? 1;
    const conclusion =
      typeof workflowJob?.conclusion === "string" && GITHUB_CONCLUSIONS.has(workflowJob.conclusion)
        ? workflowJob.conclusion
        : "";
    return `workflow_job:${repoId}:${workflowJobId}:${attempt}:${action}:${conclusion}`;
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
  const repository = asRecord(payload.repository);
  const pullRequest = asRecord(payload.pull_request);
  const issue = asRecord(payload.issue);
  const workflowRun = asRecord(payload.workflow_run);
  const workflowJob = asRecord(payload.workflow_job);
  const checkSuite = asRecord(payload.check_suite);
  const checkRun = asRecord(payload.check_run);
  const run = workflowRun ?? workflowJob ?? checkSuite ?? checkRun;
  const runSuite = asRecord(checkRun?.check_suite);
  const forkRun = isForkCiRun(payload);
  const ref = githubNonEmptyText(payload.ref);
  // A check run's pull requests can be listed on it, on its check suite, or both.
  const runPulls = [run?.pull_requests, runSuite?.pull_requests].flatMap((list) =>
    Array.isArray(list) ? list : [],
  );
  // A commit status names every branch that holds its commit.
  const statusBranches = Array.isArray(payload.branches)
    ? payload.branches.flatMap((branch) => githubNonEmptyText(asRecord(branch)?.name) ?? [])
    : [];
  const pulls = [
    ...new Set(
      [
        pullRequest?.number,
        issue?.pull_request ? issue.number : undefined,
        ...runPulls.map((pull) => asRecord(pull)?.number),
      ].filter((number): number is number => githubSafeInteger(number) !== undefined),
    ),
  ];
  const workflows = githubWorkflowValues(payload);
  const fields: Record<string, EventFieldValue | EventFieldValue[] | undefined> = {
    event: githubPayloadEvent(payload),
    action: githubNonEmptyText(payload.action),
    repository: githubNonEmptyText(repository?.full_name),
    pull_request: pulls.length ? pulls : undefined,
    from: githubNonEmptyText(asRecord(payload.sender)?.login),
    branch:
      (ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined) ??
      (payload.ref_type === "branch" ? ref : undefined) ??
      githubNonEmptyText(asRecord(pullRequest?.head)?.ref) ??
      (forkRun
        ? undefined
        : (githubNonEmptyText(run?.head_branch) ?? githubNonEmptyText(runSuite?.head_branch))) ??
      githubNonEmptyText(asRecord(payload.deployment)?.ref) ??
      (statusBranches.length ? statusBranches : undefined),
    workflow: workflows.length ? workflows : undefined,
    trigger: githubNonEmptyText(workflowRun?.event),
    result:
      githubNonEmptyText(run?.conclusion) ??
      githubNonEmptyText(asRecord(payload.deployment_status)?.state) ??
      (statusBranches.length || githubSafeSha(payload.sha)
        ? githubNonEmptyText(payload.state)
        : undefined),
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
    const signature = c.req.header("x-hub-signature-256");

    return handleBotWebhookDelivery(c, deps, secretCache, {
      maxBodyBytes: GITHUB_WEBHOOK_MAX_BODY_BYTES,
      routineKind: "git",
      hasCredentials: () => Boolean(signature && GITHUB_SIGNATURE.test(signature)),
      // The signature covers the bytes GitHub sent, so verify before decoding UTF-8.
      verify: (expected, raw) => (hasValidGithubSignature(signature, expected, raw) ? true : null),
      prepare: (raw, candidates) => {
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
        if (githubRoutines.length === 0) return null;

        return {
          prompt: formatGithubEventPrompt(githubEvent, payload),
          routines: githubRoutines,
          source: "github",
          // Derived only from the signed body, never unsigned headers, so replays and redeliveries
          // of the same CI run attempt collapse even with a fresh delivery id or updated timestamp.
          idempotencyKey: githubDeliveryIdempotencyKey(payload, text),
          ownerChat: true,
        };
      },
    });
  });
}
