import type { BackgroundJob, BackgroundJobPayloads } from "../background-jobs.js";

export const ATTACHMENT_UPLOAD_PREFIX = "attachment.upload:";

export function mediaPollJob(jobId: string, availableAt?: Date): BackgroundJob {
  return {
    name: "media.poll",
    payload: { jobId },
    replaceKey: `media.poll:${jobId}`,
    ...(availableAt ? { availableAt } : {}),
  };
}

export function attachmentUploadJobKey(id: string) {
  return ATTACHMENT_UPLOAD_PREFIX + id;
}

export function attachmentUploadJob(
  payload: BackgroundJobPayloads["attachment.upload"],
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "attachment.upload",
    payload,
    replaceKey: attachmentUploadJobKey(payload.uploadId),
    availableAt,
    maxAttempts: 5,
  };
}
