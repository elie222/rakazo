# Billing

Charge for hosted use with Stripe: an own-key plan, monthly model credits and top-ups.

## Plans

Billing stays off unless `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are both set (see
`.env.example`). Enabling billing offers a monthly own-key plan for a personal model connection or
monthly model credits in USD: $10, $20, $50, $100, $200, or $500. One-time top-ups use the same
amounts. Monthly credits expire at the end of their service period; one-time top-ups do not expire.
The hosted computer is included in both paths, and monthly credits include the own-key plan.

The [billing configuration](#billing-configuration) sets the own-key plan's tiers: Standard, Pro,
Max and Ultra, each with a monthly and yearly price, monthly included credits and a maximum computer
size. New organizations start on Standard; existing subscribers
keep the price they signed up at. A `null` yearly price offers that tier monthly only. Billing reads a plan's tier from its price's lookup key, which Rakazo creates as
`rakazo_byok_<tier>_<monthly|yearly>_<cents>` (Standard's keys name no tier), so keep those keys
on any price you create by hand. Computers default to Standard and apply the organization's
selection on the next start. Before selling a tier, make sure the sandbox account can run its
larger sizes. If a computer cannot resize, it starts at its current size.

Subscribers can change tier from Billing at the same interval, and monthly subscribers can switch
to yearly, which charges the yearly price less the unused part of the month. A tier change charges
the prorated difference now, and a downgrade credits the unused difference to the next invoice.
Both are offered only to a paid-up plan that is not cancelling and has no monthly credits; the
yearly switch also only when it saves money. Billing reads a plan's period and tier from its price
on every sync, so a switch made in the Stripe billing portal also shows correctly. Portal plan
switching skips those checks and allows both directions, including yearly back to monthly with its
own proration, so enable it only if that is acceptable; the yearly price exists after the first yearly checkout or switch. Runs check
access on the server, so a lapsed organization's bots and routines stop until it subscribes.

## Billing configuration

`BILLING_CONFIGURATION` is deployment-owned JSON that sets prices and plans. Billing requires it:
with Stripe, an app store or the billing emulator configured but no configuration, the API refuses
to start, and so do workers once the API has recorded that billing is on. A deployment with billing
off ignores the plans and meters nothing beyond the credits an organization holds. An invalid or
empty value stops the API and workers at start. Set the same value on both, never
send it from a client, and keep it out of the repository: the example below uses made-up numbers.

```json
{
  "kinds": {
    "model": { "multiple": 1 },
    "paid_service": { "multiple": 1.5 },
    "speech": { "multiple": 1, "longestHoldMinutes": 10 },
    "image": { "multiple": 1 },
    "video": { "multiple": 1 },
    "computer": {
      "unitPricesUsd": { "standard-hour": 0.1, "large-hour": 0.2, "xlarge-hour": 0.4 },
      "longestHoldMinutes": 60
    },
    "meeting": { "unitPricesUsd": { "minute": 0.01 } },
    "telephony": { "multiple": 1 },
    "web_search": { "multiple": 1 }
  },
  "plans": {
    "trial": {
      "includedCreditCents": 150,
      "limits": { "image": 0, "video": 0, "speech": 30, "computer": 60 }
    },
    "standard": {
      "name": "Standard",
      "monthlyPriceCents": 1800,
      "annualPriceCents": 18000,
      "legacyPriceCents": { "month": 1200, "year": 12000 },
      "includedCreditCents": 300,
      "computerSize": "standard",
      "limits": { "image": 70, "video": 70, "computer": 600 }
    },
    "pro": {
      "name": "Pro",
      "monthlyPriceCents": 5500,
      "annualPriceCents": 55000,
      "legacyPriceCents": null,
      "includedCreditCents": 900,
      "computerSize": "large",
      "limits": {}
    },
    "max": {
      "name": "Max",
      "monthlyPriceCents": 11000,
      "annualPriceCents": null,
      "legacyPriceCents": null,
      "includedCreditCents": 2100,
      "computerSize": "xlarge",
      "limits": {}
    },
    "ultra": {
      "name": "Ultra",
      "monthlyPriceCents": 22000,
      "annualPriceCents": 220000,
      "legacyPriceCents": { "month": 15000, "year": 150000 },
      "includedCreditCents": 6000,
      "computerSize": "xlarge",
      "limits": {}
    }
  }
}
```

- **`kinds`** prices every kind of spend: the customer pays the provider's cost times `multiple`.
  A model offering with its own token prices in [`MODEL_CREDIT_OFFERINGS`](./deployment/model-credit-offerings.md)
  charges those instead. `computer` must give `unitPricesUsd` per hour for every size, since no
  provider reports what computer time costs; a provider that cannot confirm its size is charged
  the largest size's price, and a small dev sandbox half a Standard hour. `meeting` and
  `telephony` (per minute) may give `unitPricesUsd` too; with a `multiple` they are charged the
  provider's list price per minute that its adapter declares. `longestHoldMinutes` bounds one
  hold for an action of unknown length, such as a call, a meeting bot or a running computer,
  which reserves again before it runs out (60 by default). Every kind is charged to the credit
  balance.
- **`plans`** sets each own-key tier and the trial. `includedCreditCents` is granted each monthly
  window on a paid tier, and once when an own-key plan starts on the trial. The "3× AI usage" label
  each tier shows is its included credits over Standard's. `legacyPriceCents` marks older
  own-key-only subscriptions: one at or below that price gets no included credits. It is
  required on every paid tier; `null` says the tier has no older subscriptions. Changing
  a plan's sale price never changes which subscribers get included credits.
  `GET /api/v1/billing/plans` publishes, without a session, each tier's name, prices, included
  credits, computer size and the computer hours its `computer` limit buys, for a pricing page.
- **`limits`** caps, in cents per monthly window, how much of a plan's included credits one kind
  may spend. Beyond the limit that kind is paid from bought credits, or refused when there are none.
  Bought credits are never limited by kind. Only a limited kind adds a check to its reservations.
  A limit of 0 keeps a kind off a plan's included credits, as the example does for media on the trial.
- **Deprecated keys:** `allowances` (`mediaCents`, `speechPercent`, `creditPlanComputerPercent`)
  and each plan's `computerAllowanceCents` set the former separate balances. They are still
  accepted and ignored, so an existing configuration stays valid; remove them when convenient.
  Use `limits` instead.

Hosted computer time holds what the organization can fund, up to `longestHoldMinutes`, when the
computer starts, and that is its time limit. A computer starts only when a few minutes can be
funded. Shortly before the hold runs out it reserves again; when nothing more can be funded, the
computer is saved and stopped with the same note an exhausted allowance gave. Each stretch is
charged its exact running time when it stops. Computers on a person's own provider account, and
host computers, are recorded for usage only.

Meeting bots and phone calls work the same way. A bot is sent, or a call placed, only when two
minutes can be funded; its hold starts when the bot is sent (or a calendar bot starts joining) or
the call is dialed, and renews before it runs out. When nothing more can be funded, the bot leaves the meeting and says why, and the
call hangs up with the time limit as its reason. A bot is charged from when its hold started to
when it left, a call only for the time it was answered. A bot the previous release sent is charged from
when this release first sees it. Hosted web search holds its provider's list price per search
before it is sent and settles at what the provider charged, which is nothing when the search
fails or a free fallback answers it. Emulators, SearXNG, keyless search, and Parallel or Keenable
without an API key cost the deployment nothing and are never charged.

## Existing seat subscriptions

Joining or removing a full member starts a seat update immediately. Guests do not count.
On a migrated database, each membership change also saves a seat update backup in the same
database transaction. If the API restarts before the update finishes, a billing-enabled API
instance picks up the backup and recounts current members. Keep billing credentials on the API.
General workers do not need them. Seat backups use Graphile even when ordinary jobs run
in memory (`WAKEUP_DRIVER=memory`). Only the in-memory jobs are lost on restart.

## Model credits

Configure the managed default model through the existing [model connection settings](./self-host-models.md#deployment-model).
Customers can choose another available model, with its usage deducted at model cost.
In credit mode, the configured hosted provider uses Rakazo's key even when a personal
key for that provider is saved. Switching back to BYOK restores that connection. Personal connections
to other providers continue to use their own keys and never debit Rakazo credits. Hosted calls reserve an upper cost estimate atomically before starting, then settle
to reported or catalog-priced usage. Unknown usage retains its reservation for reconciliation.

`STRIPE_PRICE_ID` is optional and only needed to display the legacy seat price. Existing live seat
subscriptions retain their access and billing portal. Upgrades charge the prorated difference
immediately and add the amount collected to the credit balance; a failed payment leaves the plan
unchanged. Downgrades lower the next renewal without charging now or removing credits.
Credit purchases require settled payments; webhook
replays do not add credits twice, and refunds reduce the remaining account balance.

Monthly funds are spent before top-ups. Each grant has an audited allocation lot, so reservations
retain their funding source across renewal: unused monthly holds expire when released, while
purchased top-ups remain available. Prorated upgrades share the original period end. Expiration
creates a financial journal delta and runs before balance reads, reservations, settlements, and
background recovery. Unclassified legacy balances are preserved as non-expiring funds.

## Reviewing an account's credit usage

An operator can cap a person's total hosted model-credit usage without deactivating their
account. From the API container, run:

```sh
node dist/cli/model-credit-cap.js set customer@example.test 2
node dist/cli/model-credit-cap.js status customer@example.test
node dist/cli/model-credit-cap.js clear customer@example.test
```

The amount is a **total recorded USD ceiling**, not an additional allowance. It counts model
spend and outstanding reservations across all their organizations, bots and runs. For example,
a person who has used $1.50 has $0.50 left under a $2 cap. Set zero to stop new hosted model
calls. Setting or clearing a cap is audited; it does not reactivate an account, change its
balance, cancel renewal, or refund a payment. Reactivate a deactivated person separately after
setting their cap.

Only hosted charges recorded with per-user attribution in the credit journal count. Earlier
baseline records do not reliably identify whose hosted credits were spent; usage baselines
also include personal-key activity. Those records are excluded rather than guessed. This is
not a complete lifetime-spend total for people who used credits before per-user journaling.
The operator command reports this boundary alongside the allowance.

The cap has no automatic reset or expiry, and credit purchases cannot lift it. At the limit,
new hosted calls fail with “Usage limit reached. Contact support to continue.” Sign-in and
personal model connections remain available. Reservations may stop a call before the displayed
remaining amount reaches zero because its maximum estimated cost must fit. Calls already
admitted can finish; actual provider charges above their reserved estimate can exceed the cap.
Unknown usage keeps its hold until reconciled. Deleting an organization does not erase usage
from the cap, because it is counted from the durable journal.

Uncapped calls read only the nullable user setting alongside their existing credit account
lock, with no added database round trips or history scans. Only capped calls lock the person's
row and sum their indexed journal. Automatic assignment and timed caps are not enabled.
Deploy the API and worker changes before relying on enforcement; the previous release ignores
the new nullable setting while a rolling deployment finishes.

## Accounting

Postgres owns accounting. `billing_audit_events` is an append-only journal enforced by database
triggers; credit entries, usage rows, and balances are projections. Each managed call shares one
`callId` across reservation, durable provider receipt, usage, and settlement. Provider generation
IDs, token buckets, cost provenance, and pricing snapshots are retained. Usage and settlement
commit together, and journal/usage history survives clearing messages or deleting a bot or
organization. Corrections append evidence rather than rewriting earlier journal events. Existing
rows receive explicit baseline events when the migration runs; earlier history cannot be recovered.

The API/worker reconciler recovers saved receipts and, when supported by the configured provider,
fetches authoritative generation costs for interrupted calls and estimates. Retries use leases and
idempotent settlement. Unverifiable calls retain their holds and become `needs_review` after six
attempts. An hourly, paginated audit rebuilds drifted balance caches from the journal and records
repairs. Investigate `Model credit hold requires review` logs using the shared call ID; do not turn
missing provider evidence into a zero-cost settlement.

OpenRouter inference requests include the normal Rakazo user ID in `user`, `HTTP-Referer`
(`https://rakazo.com`), and `X-OpenRouter-Title` (`Rakazo`). These values are sent only to OpenRouter's
HTTPS inference endpoints, never to compatible custom hosts. The one exception is TrustedRouter, whose
API gets the same `HTTP-Referer` and `X-Title` (`Rakazo`), but no user ID. Recovery uses the existing
configured deployment credential; no Redis or external accounting service is required.

## Stripe setup

The adapter pins Stripe API `2026-09-30.endive`. Configure webhook destinations for your own account,
using snapshot payloads on the same API version. Subscribe to all `customer.subscription` events,
`customer.deleted`, `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`invoice.paid`, `invoice.payment_failed`, `charge.refunded`, `charge.dispute.created`,
`charge.dispute.closed`, `charge.dispute.funds_withdrawn`, and `charge.dispute.funds_reinstated`.
Credits a dispute holds back return if it is won. Credit Checkout restricts payment methods to cards. New subscriptions
explicitly retain classic billing mode so API upgrades do not change invoice/proration behavior.

A subscription whose charge failed (past due, unpaid or paused) has no access until the payment
goes through; its owner is sent to the billing portal to update the card, and Stripe's own retry
and cancellation settings decide when it ends. A plan counts as paid once an invoice that charged
something is paid, not when a trial turns active.

For local testing, forward Stripe test events to `/api/v1/billing/webhook`. Use the signing secret
from `stripe listen` and test API credentials; keep them in an ignored environment file.

## Support chat

`CRISP_WEBSITE_ID` on the API shows a [Crisp](https://crisp.chat) support chat on the paywall.

## Member usage and budgets

In organization settings, open **Members** on web, desktop or mobile. Owners and admins see
the current UTC calendar month for each current member. The report counts customer-funded
usage records in the organization's existing Spaces. It separates provider-reported and fixed
tariff costs from estimates, flags calls without prices and shows only known token totals.
Personal connections can contribute to these costs. Operator expenses are excluded.

**Credits** shows settled charges to this organization's wallet. **Held** shows outstanding
reservations. These can overlap with reported model costs, so don't add the figures together.
A guest's calls paid from their own wallet do not use the host's credits.

Choose **Edit budget** to set a recurring USD limit. Zero blocks new credit reservations.
Clear the field and choose **Remove budget** to restore unlimited access. Owners can edit all
budgets. Admins can edit anyone except themselves and the owner. The limit belongs to the
membership and is removed if the membership is deleted.

The server checks each attributed hosted model, paid service, speech, image, video or computer reservation against settled
charges and holds from the same UTC month, including activity before the limit was set.
Settlement replaces the hold in the original reservation month. A final cost above the hold
can put a member over budget. Lowering a limit leaves existing work in place. Personal keys,
subscriptions and purchases outside the credit wallet are outside this limit. A computer's time
counts against its owner's limit. Reopen Members to refresh usage.

## Android subscriptions

To offer the Standard plan alongside web billing, upload an Android build with Play Billing
support. In Play Console, create the subscription `own_key` with auto-renewing base plans
`standard-monthly` ($20/month) and `standard-yearly` ($192/year) for the unified Standard plan
(legacy `monthly` / `yearly` base plans remain supported at $15/$144 without monthly included AI
credits). Add a seven-day new-customer offer named `trial` to each. The app prefers the unified
base plans when both are active, falls back to the legacy pair otherwise, and displays the
recurring price returned by Play.

Enable the Android Publisher API and grant a dedicated service account access to view
financial data and manage subscriptions for this app. Configure Play to publish subscription
and voided purchase notifications to a Pub/Sub topic. Create an authenticated push subscription
using that account, with the endpoint and audience both set to
`https://app.example.com/api/v1/billing/store/webhook` on your own domain. Keep the Pub/Sub envelope.

Set `STORE_BILLING_CONFIG` on the API to the service account JSON with two additional fields,
`packageName` (the Android application ID) and `pushAudience` (the exact audience above).
Store it as a secret. Omit it to leave store billing disabled. Use an internal track and a
Play license tester to verify activation, renewal and cancellation before rollout.

## iPhone subscriptions

To offer the Standard plan through the App Store, create one subscription group in App Store
Connect with four auto-renewing subscriptions at the same level for the unified Standard plan
($20/month, $192/year; legacy `own_key_*` products remain supported at $15/$144 without monthly
included AI credits, and the app falls back to them until the unified products are active):

| Product ID              | Period  | Introductory offer |
| ----------------------- | ------- | ------------------ |
| `standard_monthly`      | 1 month | 1 week free        |
| `standard_yearly`       | 1 year  | 1 week free        |
| `standard_monthly_paid` | 1 month | none               |
| `standard_yearly_paid`  | 1 year  | none               |

The app sells the last two to owners who already had a trial. It displays the price Apple returns.

Create an In-App Purchase key under **Users and Access**, **Integrations**. Set
`APP_STORE_BILLING_CONFIG` on the API to JSON with `issuerId`, `keyId`, `privateKey` (the contents of
the `.p8` file) and `bundleId`. Store it as a secret. Omit it to leave App Store billing disabled.

Set both the production and sandbox server notification URLs to
`https://app.example.com/api/v1/billing/store/app-store/webhook` on your own domain, version 2.

Standard uses the App Store or Google Play when a native offer is available and falls back to
web checkout otherwise. Monthly AI credit plans always use web checkout on every storefront.
Check each store’s external
payment rules before distributing a build. Apple does not let a server cancel a
subscription, so deleting an account tells the subscriber to cancel it in the App Store.
TestFlight and App Review purchases use Apple's sandbox and are accepted without counting as paid.
