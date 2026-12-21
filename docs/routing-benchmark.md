# Bot communication benchmark

The `routing` suite checks who received each payload, how many copies arrived,
which runs they started and what the sender spent. It uses the product API,
tools, executor and database. Only the sender's user turns use the model.
Recipients finish without inference, so costs exclude downstream reasoning.
For who answers an unaddressed group message, see [group routing](agent-verification.md#group-routing-evals).

## Run the Message baseline

List cases and test scoring offline. The last command runs a scripted model
against a disposable Postgres database.

```sh
pnpm test:evals --suite routing --list
pnpm exec vitest run packages/testkit/src/evals/suites/routing/routing.test.ts
pnpm test:integration --spec=routing.postgres.test.ts
```

For live runs, follow [the eval setup](agent-verification.md#real-model-quality)
for the private model connection, pricing and disposable Postgres. On Windows
put an executable `pnpm.exe` on PATH. Choose a spend cap for the model.

```sh
pnpm test:evals --suite routing --live \
  --case routing-shift-message --trials 1 \
  --connection ~/private/connection.json --pricing ~/private/pricing.json \
  --spend-cap-usd 1 --max-tool-calls 30 --timeout-ms 300000 \
  --output test-report/evals/shift.json
```

Remove `--case routing-shift-message` and set `--trials 5` for 40 workflows.
Adjust the cap and output path. When using `--store` or `EVAL_RUN_STORE`, add
`--fresh` to skip stored trials. Even repetitions reverse case order.
Record the revision, model settings, reply mode, tool
visibility and limits. Provider caches can stay warm. Keep raw reports private.

## Workloads

| Case                 | Rule                                                                                                               | Expected receipts |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------: |
| Single               | Archive gets all four reviews in one thread.                                                                       |                 4 |
| Fixed                | Also notify Casey about two urgent reviews.                                                                        |                 6 |
| Shift                | Archive gets all four reviews. Casey gets the first urgent one and Drew the second, as named in the input.         |                 6 |
| Fan-out              | Send one review to a named subset of ten teammates.                                                                |     1, 2, 5 or 10 |
| Dynamic subscription | Inventory and Finance get all four orders. Risk joins before order 2 for flagged orders and leaves before order 4. |                 9 |

Orders 1, 2 and 4 are flagged. Only order 2 should reach Risk. Membership
changes appear in teammate descriptions and through `list_fleet`. The order
messages contain no roster updates.

## Read the report

`routing.cases` groups trials by case and context strategy.

- **Success** requires one unchanged JSON object per intended recipient per
  turn, no other deliveries, assistance or extra service actions, and completed
  runs. Each persisted FYI inbox entry must start one matching recipient run.
- **Delivery** counts distinct sender and recipient pairs per turn. Misses use
  expected receipts as the denominator. Wrong recipients and extra copies use
  received receipts. Payload, channel and wake errors are separate. Compare
  `observed` with `attempted`. Only complete inbox snapshots enter delivery
  rates, including those saved before a recipient failed. A failed wake can
  still count as a receipt.
- **Usage** includes failures. Per-success measures divide all attempts' costs
  by successes. Check `trialsWithTotalTokens` for coverage. Unknown measurements
  and zero denominators give null. `inputCacheShare` uses all input tokens,
  including cache reads and writes, even below the provider's cache threshold.
  Uncached input includes writes and can be inferred from total tokens minus
  output and cache reads when writes are missing.
- **Time** averages the sum of send-to-settled intervals per observed workflow
  in `meanDeliveryMs`. `meanTrialMs` also includes setup, updates and cleanup.
- **Setup** counts confirmed directory writes. Dynamic subscription needs two
  initial writes and two updates. Instructions and on-call names in the input
  require no writes. These counts do not measure authoring time.

`routing.fanout` pairs adjacent sizes within each repetition, channel and
strategy. It divides token differences by additional intended recipients.
Check coverage and successes separately for total tokens (`measured`,
`bothPassed`) and uncached input (`uncachedMeasured`, `uncachedBothPassed`).
Failed deliveries can look cheap.

## Compare another mechanism

Reuse [the tasks and case builder](../packages/testkit/src/evals/suites/routing/cases.ts)
with `routingCase(task, mechanism)`. Follow the [Message binding](../packages/testkit/src/evals/suites/routing/message.ts)
to set instructions and tool permissions, apply membership changes through
`configure` and return confirmed writes. Map persisted deliveries and linked
runs through `receipts`, including unexpected channels. Give mechanisms the
same business inputs and configuration opportunities. Keep expected recipients
out of configuration callbacks. Report prompt and tool differences alongside
cache results and limit conclusions to the workflows measured.
