import { isRecord } from "@rakazo/core";

function asObject(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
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

/**
 * Derive the GitHub event kind from the signed payload body alone so an unsigned `X-GitHub-Event`
 * header cannot spoof routine filters, app trigger event routing, or metadata labels.
 */
export function githubPayloadEvent(payload: Record<string, unknown>): string | undefined {
  if (asObject(payload.workflow_run)) return "workflow_run";
  if (asObject(payload.workflow_job)) return "workflow_job";
  if (asObject(payload.check_run)) return "check_run";
  if (asObject(payload.check_suite)) return "check_suite";
  if (asObject(payload.pull_request)) {
    if (asObject(payload.review)) return "pull_request_review";
    if (asObject(payload.comment)) return "pull_request_review_comment";
    return "pull_request";
  }
  if (asObject(payload.issue)) {
    return asObject(payload.comment) ? "issue_comment" : "issues";
  }
  if (asObject(payload.discussion)) {
    return asObject(payload.comment) ? "discussion_comment" : "discussion";
  }
  if (asObject(payload.release)) return "release";
  if (asObject(payload.deployment_status)) return "deployment_status";
  if (asObject(payload.deployment)) return "deployment";
  if (asObject(payload.merge_group)) return "merge_group";
  if (safeSha(payload.before) && safeSha(payload.after) && text(payload.ref)) return "push";
  if (safeSha(payload.sha) && text(payload.state) && Array.isArray(payload.branches)) {
    return "status";
  }
  if (text(payload.ref) && text(payload.ref_type)) {
    return payload.master_branch !== undefined ? "create" : "delete";
  }
  if (text(payload.zen) && safeInteger(payload.hook_id) !== undefined) return "ping";
  return undefined;
}

function isCrossRepositoryHead(
  repository: Record<string, unknown> | undefined,
  headRepository: Record<string, unknown> | undefined,
): boolean {
  if (!repository || !headRepository) return false;
  const repoId = safeInteger(repository.id);
  const headRepoId = safeInteger(headRepository.id);
  if (repoId !== undefined && headRepoId !== undefined) return repoId !== headRepoId;
  const repoName = text(repository.full_name)?.toLowerCase();
  const headRepoName = text(headRepository.full_name)?.toLowerCase();
  if (repoName && headRepoName) return repoName !== headRepoName;
  return false;
}

function pullRequestProvenance(
  repository: Record<string, unknown> | undefined,
  lists: readonly unknown[],
): "cross_repo" | "same_repo" | "unknown" {
  let hasVerifiedSameRepo = false;
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const head = asObject(asObject(item)?.head);
      if (!head) continue;
      if (head.repo === null) return "cross_repo";
      const headRepo = asObject(head.repo);
      if (repository && (!headRepo || isCrossRepositoryHead(repository, headRepo))) {
        return "cross_repo";
      }
      if (repository && headRepo) hasVerifiedSameRepo = true;
    }
  }
  return hasVerifiedSameRepo ? "same_repo" : "unknown";
}

/**
 * Whether a CI run (`workflow_run`, `workflow_job`, `check_suite`, `check_run`) came from a fork,
 * a deleted fork (`head_repository: null` or PR `head.repo: null`), a cross-repo associated PR,
 * or a `workflow_job` / `check_suite` / `check_run` payload whose head repository cannot be
 * verified against `payload.repository`.
 */
export function isForkCiRun(payload: Record<string, unknown>): boolean {
  const repository = asObject(payload.repository);
  const workflowRun = asObject(payload.workflow_run);
  const workflowJob = asObject(payload.workflow_job);
  const checkSuite = asObject(payload.check_suite);
  const checkRun = asObject(payload.check_run);
  const checkRunSuite = asObject(checkRun?.check_suite);
  if (
    workflowRun?.head_repository === null ||
    workflowJob?.head_repository === null ||
    checkSuite?.head_repository === null ||
    checkRunSuite?.head_repository === null
  ) {
    return true;
  }
  const prProvenance = pullRequestProvenance(repository, [
    workflowRun?.pull_requests,
    checkSuite?.pull_requests,
    checkRun?.pull_requests,
    checkRunSuite?.pull_requests,
  ]);
  if (prProvenance === "cross_repo") return true;
  const headRepository =
    asObject(workflowRun?.head_repository) ??
    asObject(workflowJob?.head_repository) ??
    asObject(checkSuite?.head_repository) ??
    asObject(checkRunSuite?.head_repository);
  if ((workflowJob || checkSuite || checkRun) && !workflowRun) {
    // GitHub's workflow_job, check_suite, and check_run schemas omit head_repository (and strip
    // fork PRs from pull_requests), so branch provenance must be proved by head_repository or a
    // verified same-repo pull request.
    if (!repository || (!headRepository && prProvenance !== "same_repo")) return true;
  }
  return isCrossRepositoryHead(repository, headRepository);
}

/** Deduplicated workflow identifiers (names and paths) carried on a signed GitHub CI payload. */
export function githubWorkflowValues(payload: Record<string, unknown>): string[] {
  const workflow = asObject(payload.workflow);
  const workflowRun = asObject(payload.workflow_run);
  const workflowJob = asObject(payload.workflow_job);
  return [
    ...new Set(
      [
        text(workflowRun?.name),
        text(workflowRun?.path),
        text(workflow?.name),
        text(workflow?.path),
        text(workflowJob?.workflow_name),
      ].filter((value): value is string => value !== undefined),
    ),
  ];
}
