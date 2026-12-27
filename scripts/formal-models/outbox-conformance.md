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

The test uses the public `check({ stateGraph })` callbacks in `tla-ts` to collect
named edges and successor records. The retry test narrows the existing config to one message
and one session, retaining two faults. It follows every path from a fault-free
first commit to redispatch without an echo or receipt. A lost acknowledgement
can be reported immediately after commit. Restart discards the old callback.
Paths that converge still exercise different histories in TypeScript.

| Model action    | Production operation or observation                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------- |
| Enqueue         | Admit to `outboxDisk` and send `enqueue` to `reduceOutbox`.                                             |
| Dispatch        | Send `dispatch-next`, require a delivery effect and compare the retry nonce with the first durable row. |
| ServerAccept    | Read the nonce from the model's first server row. The client has no receipt yet.                        |
| LoseAck         | Send `dispatch-failed` with the retryable failure outcome.                                              |
| UserRetry       | Force enqueue of the actual failed attempt. The coordinator calls `transitionSend`.                     |
| AppRestart      | Replace in-memory state with `createOutboxState()` and retain the files.                                |
| RestoreFromDisk | Pass `outboxDisk.load` results to `restore-succeeded`.                                                  |

On a persist effect the test saves `waitingOutboxAttempts`. After each step it
compares restore status and the presence, send state and nonce of both the
in-memory and disk entries with the model. Only the Expo filesystem is simulated.
A second replay keeps both messages and sessions but disables faults. It replaces
the scope object on `SessionSwitch`, passes receipts to `dispatch-accepted` and
follows both `DeliverEcho` successors. After each echo the transcript plus
`unmatchedSends` must show both identical messages. The test assumes server
uniqueness and excludes RPC serialization, physical disk failures and liveness.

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
