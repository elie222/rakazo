import type { RoutineHistory, RoutineRun } from "@rakazo/contracts";
import {
  formatRoutineRunAt,
  mergeRoutineRunPages,
  routineHistoryPage,
  routineRunLateness,
} from "@rakazo/core/routine-presets";
import { normalizeRunError } from "@rakazo/core/thread-cards";
import type { Sources } from "../../app.contract.d.ts";
import { rpc } from "../api/client.ts";

const STATUS: Record<string, string> = {
  queued: "Queued",
  leased: "Starting",
  running: "Running",
  waiting_input: "Needs input",
  waiting_takeover: "Needs takeover",
  failed: "Failed",
  cancelled: "Cancelled",
};

function lateLabel(run: RoutineRun): string {
  const late = routineRunLateness(run);
  if (!late) return "";
  const unit = late.unit === "minutes" ? "m" : late.unit === "hours" ? "h" : "d";
  return `Started ${late.count}${unit} late`;
}

function statusLabel(run: RoutineRun): string {
  if (run.status !== "completed") return STATUS[run.status] ?? run.status;
  return run.messageId ? "" : "No reply";
}

export const routineRunSources: Pick<Sources, "routineRuns"> = {
  // The newest runs, then `pages` older pages, each asked for from where the last ended.
  routineRuns: async ([routineId, pages], store) => {
    const loaded: RoutineHistory[] = [];
    let before: RoutineHistory["nextCursor"] = null;
    for (let page = 0; page <= pages; page += 1) {
      const history: RoutineHistory = await rpc(
        store,
        "routines/history",
        routineHistoryPage(routineId, before),
      );
      loaded.push(history);
      before = history.nextCursor;
      if (!before) break;
    }
    const failed = (run: RoutineRun) => run.status === "failed" && Boolean(run.error);
    return {
      runs: mergeRoutineRunPages(loaded).map((run) => ({
        id: run.id,
        messageId: run.messageId ?? "",
        chatKind: run.groupId ? "group" : "bot",
        chatId: run.groupId ?? run.botId,
        at: formatRoutineRunAt(run, "en"),
        late: lateLabel(run),
        status: statusLabel(run),
        failed: failed(run),
        summary: failed(run) ? normalizeRunError(run.error ?? "").summary : "",
        details: failed(run) ? (run.error ?? "") : "",
      })),
      more: before !== null,
    };
  },
};
