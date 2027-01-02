# Formal Models (TLA-ts)

Bounded TLA+ specifications checked offline with `tla-ts` via `pnpm verify:models` (and in CI via `.github/workflows/formal-models.yml` only when `scripts/formal-models/**` or `pnpm-lock.yaml` change).

## Models

- `ai-consent.tla` — Migration from separate AI grants and declines to one decision per member, Space and recipient. See the assumptions below.
- [hosted-credits.tla](hosted-credits.tla) — Two calls spending one wallet while settlements and corrections race. [Bounds, implementation evidence and follow-up priorities](hosted-credits.md).
- `routine-tick.tla` — Two workers claiming one occurrence during a pause or watch replacement (`routine-watch.ts`, `run-routines.ts`, and the routine update route).
- `routine-lifecycle.tla` — Spent one-shot cleanup racing with subscription edits, rescheduling, and run transitions (`packages/adapters/src/routines/routine-end.ts`).
- `outbox.tla` — Mobile offline outbox coordinator (`packages/core/src/composer/outbox-coordinator.ts`), send reducer (`send-state.ts`), disk restore, and `(threadId, clientNonce)` idempotency.
- `screen-lease.tla` — Sandbox screen lease fencing (`packages/core/src/node/screen-lease.ts`) and supervisor slot allocation, warm/full release, failed teardown retry, and restart recovery (`infra/sandboxes/supervisor/src/supervisor-logic.ts`).
- `run-lease.tla` — Multi-worker run lease claiming, expiration takeover, graceful shutdown requeue, cancellation, and fenced finalization (`packages/adapters/src/runs/lifecycle/run-lifecycle.ts`).
- `run-lifecycle.tla` — Single-run task lifecycle. Checks atomic attempt closure and compares the retry budget derived from history with a reference streak. Checks cancellation racing an answer and competing retry deliveries. Assumes fenced writes from `run-lease.tla`. Bounds exploration at four claims and reduces the setup limit from eight to two. Checks safety only, with no claim about eventual progress or callback delivery.
- `inbox-cache.tla` — Mobile local-first per-account inbox store (`apps/mobile/lib/inbox/inbox-cache.ts` and `inbox-cache-disk.ts`), epoch fencing across sign-out/eviction, account switching without cache wipes, and disk-vs-live precedence.
- `web-thread-cache.tla` — Web/desktop IndexedDB thread cache (`apps/web/src/lib/cache/local-cache.ts`) and optimistic unread state machine (`apps/web/src/lib/chat/optimistic-unread.ts`): auth epoch fencing, disk-vs-live precedence, no regression to blank on status change, stale roster refresh suppression, and manual mark-as-unread precedence.

## AI consent assumptions

The model covers one key, three writes, one delayed approval, one disclosure change and one migration. It starts from all nine combinations of absent, obsolete and current grant and decline rows. A current decline wins a conflict. A delayed approval must match both the disclosure and a revision that advances even on withdrawal. A fresh decision can still grant permission after withdrawal.

The migration locks both legacy tables before reading and publishing decisions. During overlap, database triggers project current choices to old readers and import legacy writes under the membership lock. Old servers cannot prove an approval is fresh after withdrawal or decline, so those approvals must go through an upgraded server. The deferred migration removes the triggers and old tables.

The model checks the effect of a serialized commit on one key. It assumes a shared current disclosure. It does not verify SQL locking, trigger execution, bulk withdrawal across keys, migration completion or requests already in flight. PostgreSQL tests exercise the implementation.

## Guidelines

- Add models only for concurrency protocols where interleavings are hard to verify by unit tests alone.
- Keep each model fast (well under a second total) with bounded faults and explicit fairness for liveness properties.
- Register every model in `verify.mjs` with a `minDistinctStates` floor and deliberate regression mutations that fail with the expected invariant or liveness violation.
