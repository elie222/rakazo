import type { AgentRunRequest } from "@rakazo/adapter-kit";

export function responseTiming(startedAt: Date | null, now = Date.now) {
  const fields: Record<string, number> = {};
  const origin = startedAt?.getTime() ?? now();
  let calls = 0;
  const mark: NonNullable<AgentRunRequest["onResponseStage"]> = (stage) => {
    if (stage === "model_request") calls++;
    fields[`run.${stage}_ms`] ??= Math.max(0, now() - origin);
  };
  return { mark, fields: () => ({ ...fields, "run.model_calls": calls }) };
}
