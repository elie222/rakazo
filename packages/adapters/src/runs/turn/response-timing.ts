import type { AgentRunRequest } from "@rakazo/adapter-kit";

export function responseTiming(startedAt: Date | null, now = Date.now) {
  const fields: Record<string, number> = {};
  const origin = startedAt?.getTime() ?? now();
  let calls = 0;
  let afterReport: ((fields: Record<string, number>) => void) | undefined;
  const mark: NonNullable<AgentRunRequest["onResponseStage"]> = (stage) => {
    if (stage === "model_request") calls++;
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
    return { ...fields, "run.model_calls": calls };
  }
  return { mark, finish };
}
