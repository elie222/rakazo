# Unified billing (design)

Status: built. Code kept only so the previous release runs alongside (settling media charges and speech rows written without a hold) goes once the release after v0.47.0 ships, as its `compat-shim` notes say.

## The rule

Every paid action is one entry in one ledger, charged to the organization's credit wallet:

1. **Price:** what the provider charges, times the multiple the deployment sets for that kind of spend.
2. **Reserve** the most it can cost before it runs. Refuse if the wallet cannot fund it, if the kind is over its limit this period, or if the member is over budget.
3. **Settle** at the real price when it finishes. **Release** the hold if nothing was charged.

Only what the deployment pays for is charged: anything on a person's own key, subscription or connection is recorded for usage and never charged.

Nothing else differs between kinds. A kind is a label on the entry (`model`, `paid_service`, `speech`, `image`, `video`, `computer`, `meeting`, `telephony`, `web_search`), not a separate system.

## Problem

Today the same job is done four ways:

| Spend                               | Paid from                 | Recorded in                                     | Overspend guard                               |
| ----------------------------------- | ------------------------- | ----------------------------------------------- | --------------------------------------------- |
| Model calls, paid services          | Credit wallet             | `model_credit_entries`                          | Reserve, then settle                          |
| Speech                              | 20% of the plan price     | `speech_costs`                                  | Its own reserve under a per-organization lock |
| Images and video                    | A $1.00 monthly allowance | `media_charges`, plus prices read from job rows | None: running jobs are summed across Spaces   |
| Computers                           | A per-tier allowance      | Derived from `computer_runs` times              | Checked at start                              |
| Meeting bots, telephony, web search | Not billed                | —                                               | Meeting bots: 20 per Space per day            |

Each balance can pay for one thing only, so a user with computer time left is refused an image. Plan amounts, shares and allowances are constants in `packages/contracts`, so changing a price needs a release. Media billing reads `external_effects` across Spaces, which keeps that table out of row-level security. Member budgets cover only the credit wallet.

The credit wallet already has an atomic reserve, settlement, a reconciler for interrupted calls, funding lots with expiry, member budgets and an append-only journal (`billing_audit_events`). Every kind moves onto it.

## Design

### One ledger

`model_credit_entries` becomes the ledger for all spend. Rename the Prisma model to `BillingEntry` and keep `@@map("model_credit_entries")`, so no data moves. Add `kind` (existing rows: `model`, or `paid_service` where `source` says so) and `botId`.

Detail tables stay for detail only: `usage_records` keeps token counts and own-key usage, and `speech_costs` keeps units and pricing evidence. No balance is computed from them.

### Prices and plans are deployment configuration

The code ships no commercial numbers. One deployment-owned billing configuration (`BILLING_CONFIGURATION`, format in [Billing](self-host-billing.md#billing-configuration)), validated at start and failing closed like `MODEL_CREDIT_OFFERINGS`, sets:

- **A multiple per kind:** the customer price is the provider's cost times this multiple, for example 4 for models and 2 for video. A model offering that sets its own token prices in `MODEL_CREDIT_OFFERINGS` uses those instead. A kind with no provider-reported cost gives its unit price (per computer-hour by size, per meeting-minute).
- **Plans:** each plan, the trial included, sets its monthly included credits and a monthly **limit per kind**. A kind with no limit can spend the whole wallet.

A self-hosted deployment without this configuration meters nothing, as today.

Plans move whole, so one place defines each: name, price, included credits, limits and largest computer size. That replaces `BYOK_TIERS`, `MEDIA_ALLOWANCE_CENTS`, `SPEECH_ALLOWANCE_PERCENT`, `CREDITS_SANDBOX_ALLOWANCE_PERCENT` and `TRIAL_SANDBOX_ALLOWANCE_CENTS`. The "3× usage" label each tier shows today is stored separately (`aiUsageMultiple`) but always equals its included credits over Standard's, so it is derived instead.

### Limits

A limit caps how much of a plan's included credits one kind may spend in a period: "the trial includes $3, of which video may use at most $0.50". Credits an organization buys are not limited by kind. Allocation already records which lot funds each entry, so a reservation takes included funds up to the kind's remaining limit and the rest from bought credits, or is refused.

Only kinds with a limit pay for the check: one indexed sum over the ledger by organization, kind and period, inside the reserve transaction.

### Actions of unknown length

Live voice, phone calls, meeting bots and computers do not know their cost up front. They follow the same rule by capping their length: the reservation is the smaller of what the organization can fund right now (wallet, kind limit, member budget) and the kind's longest hold, and that amount divided by the price per second is the action's time limit. Live voice already works this way (`maxDurationSeconds` in `apps/api/src/calls/app-live-voice.ts`).

- Before it starts, the person sees how long they have, for example "About 10 minutes available".
- While it runs, a countdown appears near the end, and the action ends cleanly at the limit rather than being cut off.
- Shortly before a hold runs out, it reserves again. When the wallet has more (a top-up, a new period), the limit moves out; when it does not, the countdown carries on.
- Settlement charges the exact duration. The reconciler settles one that stopped without reporting, from its last known end time.

The longest hold (for example 30 minutes) keeps one long call from holding the whole wallet while chat waits. The meeting count cap stays as an abuse limit, separate from billing.

### Reading balances

The usage page shows one credit balance, spend this period by kind, and each limited kind's remaining limit. Member budgets read the same ledger, so they cover every kind. The time available and the countdown come from the server with the reservation, so web, desktop and mobile show the same figure.

## Performance

- A credit-funded model call keeps one reserve and one settle transaction. With no limit on `model`, it gains no query. Calls on a personal key or subscription never touch the ledger. `thread-send-db-budget.postgres.test.ts` guards the send path.
- Media, speech and computers trade sums and cross-Space scans for one wallet update and one insert, plus the limit sum where a limit is set.

## Security

The ledger is organization billing data, read and written only in system context, as credit entries are today. Billing stops reading `external_effects` and `computer_runs`, so `external_effects` can take plain Space row-level security.

## Decisions

1. Kind limits cap a plan's included credits only; bought credits pay for any kind.
2. Meeting bots, telephony and hosted web search are metered from the start, like every other kind.
3. Member budgets cover every kind.
4. Production prices, multiples and plans live only in the deployment's billing configuration. The repository holds its schema and fake example values.

## Migration

Each step is its own pull request. Schema changes only add, the previous release keeps working alongside, and old tables are dropped with `-- deferred` migrations once nothing reads them.

1. Ledger and configuration: add `kind` and `botId`, rename the Prisma model, load the billing configuration with today's amounts and a multiple of 1 for new kinds, and route credit reservations through it. No behaviour change.
2. Media onto the ledger, then row-level security on `external_effects`.
3. Speech onto the ledger.
4. Computers onto the ledger with time-limited holds.
5. Meeting bots, telephony and web search onto the ledger.
6. Usage page, time available and countdowns on web, desktop and mobile; remove the old allowance tables and constants.

Moving a kind from its separate allowance to the shared wallet is a visible change for customers. Each step ships with the matching plan amounts set in production.

Out of scope: payments bots make from a person's own wallet (`payments`, under the person's spending limit). That is the person's money, not the deployment's cost.
