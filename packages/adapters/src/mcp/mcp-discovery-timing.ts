import type { McpServer } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

type Outcome = "ok" | "timeout" | "cancelled" | "error" | "installing" | "backoff";
export type ToolCacheState =
  | "hit"
  | "expired"
  | "list_changed"
  | "probe_failed"
  | "empty"
  | "refresh";

// Count only the time the caller waited, including retries. A timed-out session may
// continue connecting or listing after the caller has moved on.
export function discoveryTiming(
  server: McpServer,
  runId: string | undefined,
  session: "absent" | "revision_changed" | "present",
) {
  const start = performance.now();
  let listStart: number | undefined;
  let listMs = 0;
  let attempts = 0;
  let finished = false;
  let reason: ToolCacheState | "idle" | "lookup_miss" | "not_checked" = "not_checked";

  return {
    async list<T>(
      refresh: "idle" | "lookup_miss" | undefined,
      request: (report: (state: ToolCacheState) => void) => Promise<T>,
    ) {
      attempts++;
      listStart = performance.now();
      try {
        return await request((state) => {
          reason = refresh ?? state;
        });
      } finally {
        listMs += performance.now() - listStart;
        listStart = undefined;
      }
    },
    finish(outcome: Outcome, toolCount?: number) {
      // A later failure mapping the tools must not count discovery twice.
      if (finished) return;
      finished = true;
      const now = performance.now();
      const elapsed = now - start;
      const listing = listMs + (listStart === undefined ? 0 : now - listStart);
      getLogger().info("mcp.discovery_timing", {
        "run.id": runId,
        "connector.id": server.id,
        "mcp.transport": server.transport,
        "mcp.session": session,
        "mcp.cache": reason === "hit" || reason === "not_checked" ? reason : "miss",
        "mcp.cache_reason": reason,
        "mcp.outcome": outcome,
        "mcp.tool_count": toolCount,
        "mcp.list_attempts": attempts,
        "mcp.duration_ms": Math.round(elapsed),
        "mcp.session_ms": Math.round(elapsed - listing),
        "mcp.list_ms": Math.round(listing),
      });
    },
  };
}
