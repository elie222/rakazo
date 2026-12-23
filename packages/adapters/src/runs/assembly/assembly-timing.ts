type ContextTask = "recall" | "images" | "memory" | "scratchpad" | "tickets";
type ParallelTask =
  | ContextTask
  | "history_load"
  | "connector_discovery"
  | "cloud_agents"
  | "meetings"
  | "media"
  | "live_plugins";

/** Serial stages partition assembly time. Overlapping task durations are diagnostic only. */
export function assemblyTiming(now = () => performance.now()) {
  const start = now();
  const fields: Record<string, number> = {};
  let stageStart = start;
  let stage = "saved_turn";
  let discoveryEnd: number | undefined;
  let contextEnd = start;

  function endStage(end: number) {
    fields[`run.assembly_${stage}_ms`] = Math.round(end - stageStart);
  }

  return {
    stage(name: string) {
      const end = now();
      endStage(end);
      stageStart = end;
      stage = name;
    },
    async measure<T>(name: ParallelTask, work: () => Promise<T>) {
      const started = now();
      try {
        return await work();
      } finally {
        const end = now();
        fields[`run.assembly_${name}_ms`] = Math.round(end - started);
        if (name === "connector_discovery") discoveryEnd = end;
        if (["recall", "images", "memory", "scratchpad", "tickets"].includes(name)) {
          contextEnd = Math.max(contextEnd, end);
        }
      }
    },
    historyRead(queryMs: number, openMs: number) {
      for (const [name, ms] of [
        ["query", queryMs],
        ["open", openMs],
      ] as const) {
        const field = `run.assembly_history_${name}_ms`;
        fields[field] = (fields[field] ?? 0) + Math.round(ms);
      }
    },
    historyRows(count: number) {
      fields["run.assembly_history_rows"] = count;
    },
    contextJoined() {
      // Only time after history and every sibling task finished delayed this join.
      if (discoveryEnd !== undefined) {
        fields["run.assembly_connector_blocked_ms"] = Math.max(
          0,
          Math.round(discoveryEnd - contextEnd),
        );
      }
    },
    finish() {
      const end = now();
      endStage(end);
      return {
        ...fields,
        "run.assembly_ms": Math.round(end - start),
        "run.assembly_last_stage": stage,
      };
    },
  };
}

export type AssemblyTiming = ReturnType<typeof assemblyTiming>;
