# Unified billing (design)

Status: proposal. Nothing here is built yet; [Migration](#migration) lists the order.

## Problem

Six kinds of spend cost the deployment money, and they are metered four different ways:

| Spend | Paid from | Recorded in | Overspend guard |
|---|---|---|---|
| Model calls | Credit wallet | `model_credit_entries`, `usage_records` | Reserve, then settle |
| Paid services | Credit wallet | `model_credit_entries` | Reserve, then settle |
| Speech (synthesis, transcription, live voice) | A share of the plan price | `speech_costs` | Its own reserve under a per-organization lock |
| Hosted images and video | A $1.00 monthly allowance | `media_charges`, plus prices read from job rows | None: running jobs are summed across Spaces |
| Computers | A share of the plan price, plus operator grants | Nothing: derived from `computer_runs` start and end times | Checked at start |
| Meeting bots | Not billed | `meeting_sessions`, `meeting_allowance_uses` | A count cap of 20 per Space per day |

Telephony and hosted web search also cost money per use and are not metered at all.

Each new kind built its own table and its own way of stopping concurrent requests from overspending. Billing reads Space-owned tables across an organization's Spaces: `computer_runs` through system context, and `external_effects` in tenant context, which keeps that table out of row-level security. Member budgets cover only the credit wallet, so computer time, speech and media are outside them.

The credit wallet already does everything the others need: an atomic reserve, settlement to the real cost, a reconciler for interrupted calls, funding lots with expiry, member budgets and an append-only journal (`billing_audit_events`). The design moves every kind of spend onto it.

## Design

### One ledger

`model_credit_entries` becomes the ledger for all spend. Rename the Prisma model to `BillingEntry` and keep `@@map("model_credit_entries")`, so no data moves. Add:

- `kind`: `model`, `paid_service`, `speech`, `image`, `video`, `computer`, `meeting`, `telephony`, `web_search`. Existing rows default to `model`, or `paid_service` where their `source` says so.
- `botId`, to attribute spend the way `usage_records` already does.

Every entry already has a unique `source`, a `pending` flag (held versus settled), an amount, allocations to funding lots, and Space, member and run attribution. Detail tables stay for detail only: `usage_records` keeps token counts (and own-key usage, which costs the deployment nothing), and `speech_costs` keeps units and pricing evidence. No balance is ever computed from them.

### Allowances are lots

A monthly allowance becomes a funding lot that only some kinds may spend and that expires when the period ends. `model_credit_lots` gains `kinds` (null means any kind). For example, the media allowance is a lot with `kinds = {image, video}`, $1.00 and `expiresAt` at period end.

- The period's allowance lot is created on the first reservation of the period, with a unique source per organization, kind and period start, and its amount comes from the existing plan functions (`sandboxAllowancePlan`, `speechAllowancePlan`, `mediaAllowancePlan`). A retry or race finds the existing lot.
- An operator grant (today `computer_allowance_grants`) is one more lot. A mid-period plan change adds a delta lot, the way prorated upgrades already do.
- The account's `balanceMicros` keeps counting only unrestricted funds, so a model call's reserve stays a single conditional update. A restricted lot's `availableMicros` is debited under the existing wallet lock.

A reservation spends restricted lots for its kind first, then unrestricted credits if the kind is allowed to fall back (see [Decisions](#decisions)). This is the same allocation that already spends monthly funds before top-ups.

### One flow

Every kind calls the same three functions, generalised from the credit functions:

1. `reserve(kind, source, maxMicros, attribution)`: checks member budget and cap, allocates lots, writes a pending entry. It refuses with a domain error when nothing can fund it.
2. `settle(source, actualMicros)`: replaces the hold with the real cost in the same transaction that saves the result, as `chargeMedia` and `settleModelCreditsTx` already do.
3. `release(source)`: returns a hold when the provider confirms nothing was charged.

The existing reconciler takes over stuck holds for every kind. A kind whose provider can report the real cost later registers a lookup. Otherwise the hold is released after a deadline, as media does today for a video that never finishes; a result that arrives later is still charged.

### Spend that runs over time

Computers and meeting bots cost by the second and have no up-front price. They reserve a chunk (one hour of the chosen size), extend it with a new chunk before it runs out, and settle at the exact duration when they stop. A refused extension stops the computer or makes the bot leave, with the same notice the computer allowance gives today. The reconciler settles a run that stopped without reporting from its last known end time.

The meeting count cap stays as an abuse limit, separate from billing.

### Reading balances

The usage page reads the ledger grouped by `kind` and the lots by `kinds`: "Credits $12.40 left", "Images and video $0.62 of $1.00 left", "Computer 3.1 h left". Member budgets read the same ledger, so they cover every kind with no extra code.

## Performance

- Chat: a credit-funded model call keeps exactly one reserve and one settle transaction. Calls on a personal key or subscription never touch the ledger. `thread-send-db-budget.postgres.test.ts` guards the send path.
- Media, speech and computers trade today's sums and cross-Space scans for one locked update on the wallet and one insert.
- Usage reads use the existing `(organizationId, createdAt)` index.

## Security

The ledger and lots are organization billing data, read and written only in system context, as credit entries are today. Billing stops reading `external_effects` and `computer_runs`. `external_effects` can then take plain Space row-level security, and `computer_runs` loses its system-context read.

## Decisions

These need an owner's answer before the matching migration step:

1. **Media funding.** Keep a $1.00 media-only lot each period, or spend credits? This decides whether the "Images and video" usage row stays.
2. **Fallback to credits.** When an allowance runs out, may the kind spend unrestricted credits, or does it stop? Today speech, media and computers stop.
3. **Meeting bots.** Charge recording time (Recall's self-serve price is $0.50 per recording hour, billed per second, plus $0.15 per hour for its transcription), and from which lot?
4. **Telephony and web search.** Meter now, or leave them unmetered until a deployment needs it?
5. **Member budgets.** Should they cover every kind once it is on the ledger? This is a visible change for organizations that already set budgets.

## Migration

Each step is its own pull request. Schema changes only add, the previous release keeps working alongside, and the old tables are dropped with `-- deferred` migrations once nothing reads them.

1. Ledger: add `kind`, `botId` and lot `kinds`; rename the Prisma model; route the credit functions through the generalised `reserve`, `settle` and `release`. No behaviour change.
2. Media: reserve at submission, settle on completion. Backfill the current period from `media_charges`. Then enable row-level security on `external_effects`.
3. Speech: move admission and settlement onto the ledger. Backfill from `speech_costs`.
4. Computers: chunked holds; backfill the current period from `computer_runs`. Then remove the system-context hour count.
5. Meeting bots, telephony and web search, as decided above.

Out of scope: payments bots make with a person's own wallet (`payments`, under the person's spending limit). That is the person's money, not the deployment's cost.
