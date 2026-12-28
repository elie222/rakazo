import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { escapePromptData, redactSecrets, sliceWellFormed } from "@rakazo/core";
import { isSecretTool } from "../runs/turn/tool-completion-audit.js";
import { formatRecalledMemory } from "../runtime/context/history-compaction.prompt.js";
import type { MemoryPromptDocument } from "./memory-context.prompt.js";
import { withoutStamp } from "./memory-expiry.js";
import { rankedMatches } from "./memory-query.js";

/** Reuse only the access- and expiry-filtered snapshot loaded for this request.
 * Tool text is a local lookup key and never goes to an embedding service. */
export function nativeLiveMemory(
  documents: readonly MemoryPromptDocument[],
  inline: string,
  secrets: readonly string[],
  signal: AbortSignal,
): AgentRunRequest["liveMemory"] {
  const lines = new Set(
    documents.flatMap((doc) => redactSecrets(doc.content, secrets).split("\n")),
  );
  const rows = Array.from(lines)
    .filter((line) => line.trim())
    .map((line) => ({ line, fact: withoutStamp(line) }));
  const unseen = new Set(
    rows.filter(({ line }) => !inline.includes(escapePromptData(line))).map(({ fact }) => fact),
  );
  if (!unseen.size) return;
  let remaining = 3;
  let scans = 32;
  let pending: string | undefined;
  function close() {
    remaining = 0;
    pending = undefined;
  }
  return {
    afterTools(tools) {
      if (!remaining || signal.aborted) return;
      // The snapshot may be obsolete after a write. Explicit recall already supplied its results.
      if (tools.some((t) => ["remember", "forget_memory", "recall_memory"].includes(t.name)))
        return close();
      for (const tool of tools) {
        if (tool.failed || isSecretTool(tool.name)) continue;
        if (scans-- <= 0) return close();
        const query = redactSecrets(sliceWellFormed(tool.text(), 2048), secrets);
        const [best, second] = rankedMatches(rows, query);
        // A single term scores at most one. Require corroboration and a clear lead.
        if (
          !best ||
          best.score <= 1 ||
          best.score < 2 * (second?.score ?? 0) ||
          !unseen.delete(best.row.fact)
        )
          continue;
        pending = best.row.line;
        remaining--;
        break;
      }
    },
    take() {
      if (!pending || signal.aborted) return;
      const memory = sliceWellFormed(redactSecrets(pending, secrets), 500);
      pending = undefined;
      return formatRecalledMemory([{ memory }]);
    },
    close,
  };
}
