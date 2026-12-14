import type { AutoReviewResult } from "@autobots/adapter-kit";
import { getLogger } from "@autobots/logging";
import type { AutoReviewChecker } from "./auto-review.js";
import { AUTO_REVIEW_FAILURE_REASONS, autoReviewFailureCode } from "./auto-review-failures.js";

/** Whose choice a reviewer is: the deployment's, the member's own, or one of their backups. */
export type AutoReviewCheckerRole = "default" | "member" | "backup";

export type AutoReviewCandidate = AutoReviewChecker & { role: AutoReviewCheckerRole };

/** A deliberate ask is final. Only unavailable checkers advance to an ordered backup. */
export async function reviewWithBackups(
  candidates: AutoReviewCandidate[],
  review: (candidate: AutoReviewCandidate) => Promise<AutoReviewResult>,
  signal: AbortSignal,
): Promise<AutoReviewResult> {
  let result: AutoReviewResult = {
    decision: "error",
    model: "unavailable",
    reason: AUTO_REVIEW_FAILURE_REASONS.unexpected,
  };
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (signal.aborted) break;
    const key = JSON.stringify([
      candidate.provider,
      candidate.model,
      candidate.credentialId ?? null,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      result = await review(candidate);
    } catch (error) {
      // A cancelled run is not a checker failure.
      if (signal.aborted) break;
      const code = autoReviewFailureCode(error);
      // Only the cause: ids, messages and the reviewed action stay out of logs.
      getLogger().warn("auto_review.checker_failed", {
        "auto_review.reason": code,
        "auto_review.provider": candidate.provider,
        "auto_review.role": candidate.role,
        "error.name": error instanceof Error ? error.name : typeof error,
      });
      result = {
        decision: "error",
        model: `${candidate.provider}/${candidate.model}`,
        reason: AUTO_REVIEW_FAILURE_REASONS[code],
      };
    }
    if (result.decision !== "error") return result;
  }
  return result;
}
