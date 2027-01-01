import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { finishQueryTiming } from "@rakazo/db";

export function responseTiming(
  startedAt: Date,
  dispatch: { dispatchedAt: number; lookupDone: number; claimedAt: number; sentAt?: number },
  now = Date.now,
) {
  const fields: Record<string, number> = {};
  const origin = startedAt.getTime();
  fields["run.lookup_ms"] = Math.max(0, dispatch.lookupDone - dispatch.dispatchedAt);
  fields["run.claim_ms"] = Math.max(0, dispatch.claimedAt - dispatch.lookupDone);
  let calls = 0;
  let afterReport: ((fields: Record<string, number>) => void) | undefined;
  const mark: NonNullable<AgentRunRequest["onResponseStage"]> = (stage) => {
    if (stage === "model_request") {
      calls++;
      if (calls === 1) Object.assign(fields, finishQueryTiming());
    }
    fields[`run.${stage}_ms`] ??= Math.max(0, now() - origin);
    if (stage === "checkpoint_done" && afterReport) {
      afterReport({
        "run.checkpoint_start_ms": fields["run.checkpoint_start_ms"]!,
        "run.checkpoint_done_ms": fields["run.checkpoint_done_ms"]!,
      });
      afterReport = undefined;
    }
  };
  function finish(onLateCheckpoint: (fields: Record<string, number>) => void) {
    if (
      fields["run.checkpoint_start_ms"] !== undefined &&
      fields["run.checkpoint_done_ms"] === undefined
    )
      afterReport = onLateCheckpoint;
    const request = fields["run.model_request_ms"];
    if (request !== undefined) {
      fields["run.attempt_to_model_ms"] = Math.max(0, origin + request - dispatch.dispatchedAt);
      if (dispatch.sentAt !== undefined)
        fields["run.send_to_model_ms"] = Math.max(0, origin + request - dispatch.sentAt);
      const fetch = fields["run.model_fetch_ms"];
      if (fetch !== undefined) {
        fields["run.model_request_to_fetch_ms"] = Math.max(0, fetch - request);
        if (dispatch.sentAt !== undefined)
          fields["run.send_to_fetch_ms"] = Math.max(0, origin + fetch - dispatch.sentAt);
      }
      for (const stage of ["first_delta", "first_text"]) {
        const offset = fields[`run.${stage}_ms`];
        if (offset !== undefined)
          fields[`run.model_to_${stage}_ms`] = Math.max(0, offset - request);
      }
    }
    return { ...fields, "run.model_calls": calls };
  }
  return { mark, finish };
}
