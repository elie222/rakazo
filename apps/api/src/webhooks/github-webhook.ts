import { createHmac, timingSafeEqual } from "node:crypto";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { storedRoutinesStartedBy } from "@rakazo/adapters";
import type { EventFieldValue, RoutineEvent } from "@rakazo/core";
import { INBOUND_ROUTINE_MAX } from "@rakazo/core";
import { spacePaused } from "@rakazo/db";
import type { Context, Hono } from "hono";
import { readBoundedBytes } from "../http/http-body.js";
import { githubEventMetadataPrompt } from "../messaging/inbound-delivery.prompt.js";
import type { WebhookDeps, WebhookSecretCache } from "./webhook-inbound.js";
import {
  deliverWebhookEvent,
  inboundRoutineOwnerWhere,
  loadWebhookTarget,
  parseWebhookPayload,
  WEBHOOK_MAX_BODY_BYTES,
  webhookDeliveryResponse,
  webhookMatchText,
} from "./webhook-inbound.js";

export function hasValidGithubSignature(
  signature: string | undefined,
  secret: string,
  raw: Uint8Array,
): boolean {
  if (!signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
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

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function githubEventName(header: string | undefined): string {
  const value = header?.trim() ?? "";
  return GITHUB_EVENT_NAMES.has(value) ? value : "event";
}

function safeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function safeSha(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value) ? value : undefined;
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
  const workflowRun = record(payload.workflow_run);
  const release = record(payload.release);

  const fields: Array<[string, unknown]> = [
    ["repositoryId", repository?.id],
    ["senderId", sender?.id],
    ["installationId", installation?.id],
    ["organizationId", organization?.id],
    ["number", payload.number],
    ["pullRequestId", pullRequest?.id],
    ["issueId", issue?.id],
    ["commentId", comment?.id],
    ["workflowRunId", workflowRun?.id],
    ["releaseId", release?.id],
  ];
  for (const [key, value] of fields) {
    const integer = safeInteger(value);
    if (integer !== undefined) metadata[key] = integer;
  }

  if (typeof payload.action === "string" && GITHUB_ACTIONS.has(payload.action)) {
    metadata.action = payload.action;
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
  ] as const) {
    const sha = safeSha(value);
    if (sha) metadata[key] = sha;
  }

  return metadata;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * A Git event as a routine's condition reads it, with the fields `ROUTINE_EVENT_FIELDS.git` names:
 * the pull request a change, a comment or a CI run belongs to, the branch it is on, and how CI
 * ended (a workflow run's, workflow job's, check suite's or check run's conclusion, or a status's
 * or deployment status's state).
 */
export function githubRoutineEvent(
  payload: Record<string, unknown>,
  eventText: string,
): RoutineEvent {
  const pullRequest = record(payload.pull_request);
  const issue = record(payload.issue);
  const run =
    record(payload.workflow_run) ??
    record(payload.workflow_job) ??
    record(payload.check_suite) ??
    record(payload.check_run);
  const runSuite = record(record(payload.check_run)?.check_suite);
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
  const fields: Record<string, EventFieldValue | EventFieldValue[] | undefined> = {
    action: text(payload.action),
    repository: text(record(payload.repository)?.full_name),
    pull_request: pulls.length ? pulls : undefined,
    from: text(record(payload.sender)?.login),
    branch:
      (ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined) ??
      (payload.ref_type === "branch" ? ref : undefined) ??
      text(record(pullRequest?.head)?.ref) ??
      text(run?.head_branch) ??
      text(runSuite?.head_branch) ??
      text(record(payload.deployment)?.ref) ??
      (statusBranches.length ? statusBranches : undefined),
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
  throttled: (c: Context) => boolean,
) {
  app.post("/api/v1/bots/:botId/github", async (c) => {
    const unauthorized = () => c.json({ error: "Unauthorized" }, 401);
    // Counted before the body is read, so an unauthenticated caller cannot force work per request.
    if (throttled(c)) return c.json({ error: "Too many requests" }, 429, { "retry-after": "60" });

    // Reject oversized bodies before target lookup so size limits do not reveal active bots.
    // The signature covers the bytes GitHub sent, so keep them: decoding first would let a
    // body that is not valid UTF-8 change between what was signed and what is verified.
    // It runs before authentication, so it must not allocate from an unauthenticated length.
    const raw = await readBoundedBytes(c.req.raw, WEBHOOK_MAX_BODY_BYTES, undefined, {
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
    if (!hasValidGithubSignature(c.req.header("x-hub-signature-256"), target.expected, raw)) {
      return unauthorized();
    }
    // A paused Space drops deliveries: accepted, so the sender does not retry them later.
    if (await spacePaused(deps.prisma, target.bot.spaceId)) {
      return c.json({ ok: true, ignored: true });
    }

    const candidates = await deps.prisma.routine.findMany({
      where: {
        botId: target.bot.id,
        spaceId: target.bot.spaceId,
        // The delivery runs as the bot's creator, so only their own routines may ride on it.
        ...inboundRoutineOwnerWhere(target.bot.userId, target.threadId),
        active: true,
        githubEnabled: true,
      },
      select: {
        id: true,
        name: true,
        prompt: true,
        modelProvider: true,
        modelId: true,
        thinkingLevel: true,
        eventFilters: true,
        memberUserId: true,
      },
      orderBy: { updatedAt: "desc" },
    });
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
    const githubEvent = githubEventName(c.req.header("x-github-event"));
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
        // The signature covers only the body, so key on it: a replay with a fresh delivery id still dedupes.
        idempotencyKey: text,
        ownerChat: true,
      }),
    );
  });
}
