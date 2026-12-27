import type { ThreadMessage } from "@rakazo/contracts";
import { reportReplyTime } from "./monitoring";

type Sample = {
  start: number;
  first?: boolean;
  last?: number;
  done?: boolean;
  committed: Set<string>;
  pending: number;
};
const samples = new Map<string, Sample>();

// Ignoring background tabs avoids treating throttled frames as service latency.
export function trackSend(id: string, start: number) {
  if (document.hidden || samples.has(id)) return;
  if (samples.size >= 100) samples.delete(samples.keys().next().value!);
  samples.set(id, { start, committed: new Set(), pending: 0 });
  reportReplyTime("chat.send_ack", performance.now() - start);
}
if (typeof document !== "undefined")
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) samples.clear();
  });

function settle(id: string, s: Sample) {
  if (!s.done || s.pending || s.last === undefined) return;
  reportReplyTime("chat.last_reply_paint", s.last);
  samples.delete(id);
}

export function endReply(id: string, completed: boolean) {
  const s = samples.get(id);
  if (!s) return;
  if (!completed) {
    samples.delete(id);
    return;
  }
  if (s.done) return;
  s.done = true;
  reportReplyTime("chat.completion_received", performance.now() - s.start);
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (samples.get(id) === s) settle(id, s);
    }),
  );
}

export function replyRendered(message: Pick<ThreadMessage, "id" | "runId" | "role" | "blocks">) {
  const id = message.runId;
  if (!id || message.role !== "bot") return;
  const s = samples.get(id);
  if (!s) return;
  const live = message.id.startsWith("progress:");
  if (live && (s.first || s.pending)) return;
  if (
    !message.blocks.some((b) =>
      b.kind === "text"
        ? b.text.trim()
        : b.kind === "progress"
          ? !b.activity && !b.modelRetry && !b.quotaRetryAt && b.text.trim()
          : [
              "products",
              "money",
              "card",
              "image",
              "file",
              "chart",
              "page",
              "ask",
              "choice",
              "app",
            ].includes(b.kind),
    )
  )
    return;
  if (!live) {
    if (s.committed.has(message.id)) return;
    s.committed.add(message.id);
  }
  s.pending++;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (samples.get(id) !== s) return;
      s.pending--;
      const ms = performance.now() - s.start;
      if (!s.first) reportReplyTime("chat.first_reply_paint", ms);
      s.first = true;
      if (!live) s.last = ms;
      settle(id, s);
    }),
  );
}
