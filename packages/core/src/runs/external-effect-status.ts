/**
 * `ExternalEffect.status` holds one of two lifecycles, told apart by the effect's kind: a tool
 * call's approval, or a media generation job. Each table lists where a status may move next.
 */

export type ApprovalEffectStatus =
  | "intended"
  | "approved"
  | "denied"
  | "executing"
  | "completed"
  | "uncertain";

const approvalTransitions: Record<ApprovalEffectStatus, readonly ApprovalEffectStatus[]> = {
  // completed: a tool that needs no approval, or a secret request the user dismissed.
  intended: ["approved", "denied", "executing", "completed"],
  // intended: a file changed after the approval, so a new card asks about the same call.
  approved: ["executing", "intended"],
  // intended: a secret card hands its claim back so the answer can approve the saved value.
  executing: ["completed", "uncertain", "intended"],
  denied: [],
  completed: [],
  uncertain: [],
};

export type MediaJobStatus =
  | "media_submitting"
  | "media_pending"
  | "media_polling"
  | "media_completed"
  | "media_failed";

const mediaJobTransitions: Record<MediaJobStatus, readonly MediaJobStatus[]> = {
  media_submitting: ["media_pending", "media_polling", "media_failed"],
  media_pending: ["media_polling", "media_failed"],
  // media_polling: a stale poll claim is taken over by the next poller.
  media_polling: ["media_pending", "media_polling", "media_completed", "media_failed"],
  media_completed: [],
  media_failed: [],
};

function sourcesOf<S extends string>(table: Record<S, readonly S[]>, to: S): { in: S[] } {
  return { in: (Object.keys(table) as S[]).filter((from) => table[from].includes(to)) };
}

/** The statuses an approval effect may move to `to` from, for the `where` of the write. */
export function approvalEffectStatusSources(to: ApprovalEffectStatus): {
  in: ApprovalEffectStatus[];
} {
  return sourcesOf(approvalTransitions, to);
}

/** The statuses a media job may move to `to` from, for the `where` of the write. */
export function mediaJobStatusSources(to: MediaJobStatus): { in: MediaJobStatus[] } {
  return sourcesOf(mediaJobTransitions, to);
}
