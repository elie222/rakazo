# A retry must keep the original message identity

If a message reached the server but its receipt never reached the phone, retrying
after a failure or restart must reuse the original `clientNonce`. A new nonce
would let a second row through the unique key on `(threadId, clientNonce)`.
[OneDurableMessagePerNonce](outbox.tla) forbids duplicate logical messages as
well as duplicate nonces.

Run the [conformance test](../../apps/mobile/lib/thread/send/outbox-conformance.test.ts)
with `pnpm exec vitest run apps/mobile/lib/thread/send/outbox-conformance.test.ts`.
It runs in the existing mobile unit suite. Changes to core include mobile through
the workspace dependency graph. Changes under `scripts/formal-models/` to the
spec or config select all unit packages. `pnpm verify:models` separately checks
the full model and its deliberate mutations.

## How the replay works

The test walks all 18,459 labeled transitions between the 6,269 reachable
states in the checked-in configuration. It saves one reducer and filesystem
snapshot per state, starting with the shortest path to that state. Each
outgoing action starts from that snapshot. Even when two paths converge, the
test checks both incoming transitions. It does not explore every history.
If the bounds or actions change, review the new counts before updating them.

- Enqueue and retry call the coordinator. Dispatch checks the delivery effect.
  A persist effect saves the waiting entries through the real disk adapter.
- A restart drops memory. Restore loads from the simulated Expo filesystem.
- Server acceptance and session changes are environment actions. The request
  removed from the model identifies the receipt or failure and its original
  session. A callback with no pending recipient does nothing.
- Echoes update the transcript. The model numbers messages from one and the
  client from zero. The test compares the receipt and dispatch sequence
  numbers, queue, disk and restore state after each transition.

The replay checks each transition twice for visibility. With sender-only
nonces from the transcript, each pending send must stay visible until its
own echo arrives. With older snapshots and live events that lack nonces,
the test compares the combined transcript and queue count to `VisibleCount`.
A failed send can own an identical echo, so the fallback keeps the pending
bubble visible in that case. Neither match removes a durable retry.

The replay assumes server uniqueness. It does not exercise network delivery,
actual process restarts, physical disk failures or liveness.

## Other production boundaries

The [test helper](../../packages/core/src/node/model.test-support.ts) reads
the checked-in specs at test time. It follows named transitions and requires
a unique successor unless the test explicitly enumerates alternatives.
The normal unit and PostgreSQL suites run these checks. No checker runs in
an application process.

| Model                                                                             | Observable behavior                                                                                                                 |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [Run lease](../../packages/adapters/src/runs/wakeups/run-wakeup.postgres.test.ts) | After expiry and takeover, compare the database owner, fence and status after stale finalization and requeue.                       |
| [Screen lease](../../packages/core/src/node/screen-lease.test.ts)                 | Compare both production guards to the TLA+ operators for 49 pairs including absence and equal fences. This checks the guards alone. |
| [AI consent](../../apps/api/src/account/ai-decisions.postgres.test.ts)            | After migration, a delayed approval must conflict after withdrawal. A fresh prompt can approve.                                     |
| [Mobile inbox](../../apps/mobile/lib/inbox/inbox-cache.test.ts)                   | Compare cache source and contents after disk and live callbacks race sign-out.                                                      |
| [Web and desktop cache](../../apps/web/src/lib/cache/local-cache.test.ts)         | Compare memory cursor, disk presence and authentication epoch after a captured read completes.                                      |

To extend this pattern, pick an observable consequence of an invariant, bind
actions to production functions, and project only the fields relevant to that
rule. Require representative paths so a missing transition cannot silently
erase coverage. To check sensitivity, temporarily change the forced enqueue
branch in `outbox-coordinator.ts` to replace the nonce. The unchanged model
should disagree at `UserRetry`. Restore the implementation and rerun the test.
