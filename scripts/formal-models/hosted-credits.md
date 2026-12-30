# Hosted credit reservations

The [billing guide](../../docs/self-host-billing.md) requires an atomic hold before a hosted call. Unknown cost keeps the hold. In [reserveCredits and settleCreditsTx](../../packages/db/src/billing/model-credits.ts), the account lock serializes spending. Settlement reads the entry again under lock and applies the difference from its current debit. An ordinary settlement requires a pending entry. Reconciliation can change an already settled cost.

## What can go wrong

Start with four units. A holds three and settles for one. B now holds the remaining three. Correcting A to two leaves a balance of minus one. Refusing B based on a future correction would be wrong, as would returning the original hold twice. If B settles for one, exactly one unit remains spendable.

The [PostgreSQL ledger test](../../packages/db/src/billing/model-credits.postgres.test.ts) exercises that order with a concurrent replay of A's reservation, duplicate corrections and a late ordinary settlement. It checks both the account and the funding lot. Existing tests cover competing initial holds, expiry and overdraft separately. The [audit suite](../../packages/adapters/src/models/credits/model-credit-audit.postgres.test.ts) also exercises real usage arriving before and after fallback.

## Model boundary

[hosted-credits.tla](hosted-credits.tla) checks every reachable order for one non-expiring grant, two distinct call IDs with stable attribution, and the amounts above. Each call can have one correction read outstanding. Both calls can reconcile repeatedly to the same value. The read before locking may overlap settlement. Each locked write commits atomically. Refusals, matching reservation retries, missing costs and ignored reports leave state unchanged.

- **AffordableReservation** checks available funds at each new debit. A later correction may create debt.
- **Conservation** requires balance plus both current debits to equal four, including pending holds.
- **CorrectionStands** prevents an ordinary report from replacing a correction.

The baseline reaches 60 states. [Mutations](verify.mjs) admit an unaffordable hold, debit a replay, compute a correction from the pre-lock read, or overwrite a correction. The last bug preserves the sum, so it needs its own invariant.

Safety only. The model assumes serialization and a chosen cost. It does not verify SQL locks, lot allocation, budgets, expiry, provider dispatch, eventual recovery or [usage report selection](../../packages/db/src/billing/usage.ts). If two authoritative reports disagree, which should prevail? The model assumes identical retries and leaves that question open.

## Follow-up priorities

Ranked by the value of additional specification work given current coverage. These are failure scenarios, not confirmed defects.

1. **Concurrent spending and reconciliation.** Covered here. Keep rounding and allocation arithmetic in property tests and transaction behavior in PostgreSQL.
2. **Duplicate external writes.** Model a crash after provider acceptance but before recording success, followed by lease takeover. [Executor tests](../../packages/adapters/src/runs/executor/executor-effect-idempotency.test.ts) already distinguish uncertain media from safe retries. Which providers can confirm an ambiguous write before retry?
3. **Approval revocation.** Model withdrawal between approval and dispatch once the cutoff for in-flight work is defined. The [consent model](ai-consent.tla) concerns disclosure decisions. Use [effect key tests](../../packages/core/src/node/approval-effect-key.test.ts) and [replay tests](../../packages/adapters/src/runs/executor/executor-approval-replay.test.ts) for changed arguments and targets. Use [evals](../../packages/testkit/src/evals/suites/approval.ts) for interpreting intent.
4. **Deletion during a run.** Combine [run fencing](run-lease.tla) with [Space teardown](../../apps/api/src/spaces/space-deletion.postgres.test.ts) to test stale completion. Decide which callbacks may still write after deletion, including [late usage](../../packages/db/src/billing/usage.test.ts).
5. **Cross-Space reads and memory.** Test unauthorized rows with [PostgreSQL roles](../../packages/db/src/database/row-security.postgres.test.ts) and exact prompt membership with [context fixtures](../../packages/adapters/src/memory/memory-context.test.ts). Respect [shared memory settings](../../docs/memory.md). Use [memory evals](../../packages/testkit/src/evals/suites/memory.ts) for relevance and recall.
6. **Fallback billing.** Extend [runtime fallback tests](../../packages/adapters/src/runtime/pi/pi-runtime-fallback.test.ts) across the [credit observer](../../packages/adapters/src/models/credits/model-credit-observer.test.ts) and usage ledger. Check each attempt's call ID, model, payer and tariff against its reservation, including a backup after a partial response.
