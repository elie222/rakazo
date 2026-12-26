import type { InboxRequest } from "@rakazo/adapter-kit";
import type { Prisma } from "@rakazo/db";
import type { Accounts } from "./accounts.js";
import { excerpt } from "./review.js";
import type { MailBinding, Pending, Snapshot, SourceRow } from "./state.js";
import { fingerprint } from "./state.js";

/** Returns the next UTC reset only when the daily allowance is exhausted. */
export async function reserveReview(tx: Prisma.TransactionClient, { spaceId, userId }: SourceRow) {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  // A timeout after handoff still consumes one review. Increment and dedup commit together.
  const rows = await tx.$queryRaw<unknown[]>`
 INSERT INTO proactive_usage ("spaceId","userId",day,reviews) VALUES (${spaceId},${userId},${day},1)
 ON CONFLICT ("spaceId","userId") DO UPDATE SET day=EXCLUDED.day,
 reviews=CASE WHEN proactive_usage.day=EXCLUDED.day THEN proactive_usage.reviews+1 ELSE 1 END
 WHERE proactive_usage.day<>EXCLUDED.day OR proactive_usage.reviews<12 RETURNING reviews`;
  if (!rows.length) return now.setUTCHours(24, 0, 0, 0);
}

export async function collectMail(
  accounts: Accounts,
  row: SourceRow,
  binding: MailBinding,
  state: Snapshot,
  signal: AbortSignal,
  authorize: () => Promise<void>,
) {
  const inbox =
    binding.kind === "inbox" ? await accounts.inbox(row, binding.managed, signal, authorize) : null;
  const changed = inbox && state.cursor ? await inbox.changes(state.cursor) : null;
  const cursor = changed?.cursor ?? inbox?.cursor;
  const pending = [...new Set([...(state.pending ?? []), ...(changed?.threads ?? [])])];
  const reviewAfter =
    state.reviewAfter && state.reviewAfter > Date.now() ? state.reviewAfter : undefined;
  const reviewing = reviewAfter ? [] : pending.splice(0, 8);
  const checks = new Set([
    ...reviewing,
    ...state.items.flatMap((i) => (i.thread ? [i.thread] : [])),
  ]);
  const live = new Map<string, InboxRequest>();
  const latest = async (thread: string) => {
    await authorize();
    const candidate = inbox ? await inbox.latest(thread) : await accounts.botRequest(row, thread);
    if (
      !candidate ||
      (inbox && (await accounts.delivered(row, inbox, candidate.id))) ||
      candidate.received < binding.since ||
      candidate.received + 48 * 3600000 <= Date.now() ||
      candidate.received > Date.now()
    )
      return null;
    const text = excerpt(candidate.text);
    return text ? { ...candidate, text } : null;
  };
  for (const thread of checks) {
    const mail = await latest(thread);
    if (mail) live.set(thread, mail);
  }
  const batch = reviewing.flatMap((thread) => {
    const msg = live.get(thread);
    return msg && !state.seen.includes(fingerprint(msg.id)) ? [msg] : [];
  });
  const valid = (item: Pending) => {
    const msg = item.thread ? live.get(item.thread) : undefined;
    return (
      !!msg &&
      fingerprint(msg.id) === item.key &&
      fingerprint(msg.text) === item.version &&
      item.expiresAt > Date.now()
    );
  };
  return {
    batch,
    async confirm(items: Pending[]) {
      for (const item of items) {
        if (!item.thread) continue;
        const current = await latest(item.thread);
        if (current) live.set(item.thread, current);
        else live.delete(item.thread);
      }
    },
    merge(current: Snapshot, replies: Pending[], deferredUntil = reviewAfter): Snapshot {
      // An arrival during review may be a newer message in the same conversation.
      const arrived = (current.pending ?? []).filter(
        (t) => current.delivery !== state.delivery || !reviewing.includes(t),
      );
      const items = [...current.items, ...replies].filter(valid).slice(-24);
      const deferred = deferredUntil ? batch.map((msg) => msg.thread) : [];
      return {
        ...current,
        items,
        cursor,
        reviewAfter: deferredUntil,
        pending: [...new Set([...deferred, ...pending, ...arrived])],
      };
    },
  };
}
