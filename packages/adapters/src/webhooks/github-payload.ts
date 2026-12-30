import { asRecord } from "@rakazo/core";

export function githubSafeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function githubSafeSha(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value) ? value : undefined;
}

export function githubNonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * Derive the GitHub event kind from the signed payload body alone so an unsigned `X-GitHub-Event`
 * header cannot spoof routine filters, app trigger event routing, or metadata labels.
 */
export function githubPayloadEvent(payload: Record<string, unknown>): string | undefined {
  if (asRecord(payload.workflow_run)) return "workflow_run";
  if (asRecord(payload.workflow_job)) return "workflow_job";
  if (asRecord(payload.check_run)) return "check_run";
  if (asRecord(payload.check_suite)) return "check_suite";
  if (asRecord(payload.pull_request)) {
    if (asRecord(payload.review)) return "pull_request_review";
    if (asRecord(payload.comment)) return "pull_request_review_comment";
    return "pull_request";
  }
  if (asRecord(payload.issue)) {
    return asRecord(payload.comment) ? "issue_comment" : "issues";
  }
  if (asRecord(payload.discussion)) {
    return asRecord(payload.comment) ? "discussion_comment" : "discussion";
  }
  if (asRecord(payload.release)) return "release";
  if (asRecord(payload.deployment_status)) return "deployment_status";
  if (asRecord(payload.deployment)) return "deployment";
  if (asRecord(payload.merge_group)) return "merge_group";
  if (
    githubSafeSha(payload.before) &&
    githubSafeSha(payload.after) &&
    githubNonEmptyText(payload.ref)
  )
    return "push";
  if (
    githubSafeSha(payload.sha) &&
    githubNonEmptyText(payload.state) &&
    Array.isArray(payload.branches)
  ) {
    return "status";
  }
  if (githubNonEmptyText(payload.ref) && githubNonEmptyText(payload.ref_type)) {
    return payload.master_branch !== undefined ? "create" : "delete";
  }
  if (githubNonEmptyText(payload.zen) && githubSafeInteger(payload.hook_id) !== undefined)
    return "ping";
  return undefined;
}

function isCrossRepositoryHead(
  repository: Record<string, unknown> | undefined,
  headRepository: Record<string, unknown> | undefined,
): boolean {
  if (!repository || !headRepository) return false;
  const repoId = githubSafeInteger(repository.id);
  const headRepoId = githubSafeInteger(headRepository.id);
  if (repoId !== undefined && headRepoId !== undefined) return repoId !== headRepoId;
  const repoName = githubNonEmptyText(repository.full_name)?.toLowerCase();
  const headRepoName = githubNonEmptyText(headRepository.full_name)?.toLowerCase();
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
      const head = asRecord(asRecord(item)?.head);
      if (!head) continue;
      if (head.repo === null) return "cross_repo";
      const headRepo = asRecord(head.repo);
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
  const repository = asRecord(payload.repository);
  const workflowRun = asRecord(payload.workflow_run);
  const workflowJob = asRecord(payload.workflow_job);
  const checkSuite = asRecord(payload.check_suite);
  const checkRun = asRecord(payload.check_run);
  const checkRunSuite = asRecord(checkRun?.check_suite);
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
    asRecord(workflowRun?.head_repository) ??
    asRecord(workflowJob?.head_repository) ??
    asRecord(checkSuite?.head_repository) ??
    asRecord(checkRunSuite?.head_repository);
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
  const workflow = asRecord(payload.workflow);
  const workflowRun = asRecord(payload.workflow_run);
  const workflowJob = asRecord(payload.workflow_job);
  return [
    ...new Set(
      [
        githubNonEmptyText(workflowRun?.name),
        githubNonEmptyText(workflowRun?.path),
        githubNonEmptyText(workflow?.name),
        githubNonEmptyText(workflow?.path),
        githubNonEmptyText(workflowJob?.workflow_name),
      ].filter((value): value is string => value !== undefined),
    ),
  ];
}
