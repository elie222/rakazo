# Linq messaging runbook

Rakazo integrates Linq texting (`linq`: iMessage, RCS, and SMS) as a deployment-owned messaging provider. Both the API process (webhook intake and immediate replies) and the worker process (durable outbox retries) share the same encrypted configuration row in `integration_provider_configs`.

## Stage 1: Linq texting (`linq`)

### Webhook endpoint

Configure Linq's V3 webhook subscription to post to:

```text
https://<your-api-origin>/api/v1/messaging/webhook/linq
```

Subscribe to:

- `message.received`
- `message.sent`
- `message.delivered`
- `message.read`
- `message.failed`

Verify that Linq sends Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`) signed with the `whsec_...` signing secret stored in Rakazo.

### Configure with encrypted deployment settings (recommended)

Write the JSON payload to a `0600` file (or pipe directly from your secret manager) and redirect it to stdin so credentials never enter interactive shell history or process arguments:

```bash
# Example config file (chmod 600 linq-config.json; delete after saving):
# {
#   "provider": "linq",
#   "enabled": true,
#   "apiKey": "your-linq-api-key",
#   "signingSecret": "whsec_your-signing-secret",
#   "phoneNumber": "+15550008888"
# }
node apps/api/dist/cli/admin.js messaging set linq < linq-config.json
rm -f linq-config.json
```

Check non-secret operational status:

```bash
node apps/api/dist/cli/admin.js messaging status
```

### Self-host environment variables

If you do not store deployment messaging settings in Postgres, set:

- `LINQ_API_KEY`
- `LINQ_SIGNING_SECRET`
- `LINQ_PHONE_NUMBER` (strict E.164, e.g. `+15550008888`)
- `LINQ_API_URL` (optional `https://` override for testing/emulators; plaintext `http://` is rejected)

If both environment variables and encrypted deployment settings exist for `linq`, the encrypted deployment row takes precedence so live pause/re-enable and credential rotation apply without restarting processes.

### Pause, re-enable, and remove

These commands toggle the encrypted deployment connection row in Postgres. On an environment-only setup without a saved deployment row, unset the `LINQ_*` variables and restart (or save a paused deployment row with `"enabled": false` via `admin.js messaging set linq`, which overrides the environment fallback):

```bash
node apps/api/dist/cli/admin.js messaging pause linq
node apps/api/dist/cli/admin.js messaging enable linq
node apps/api/dist/cli/admin.js messaging remove linq
```

What happens while `linq` is paused:

- Both API and worker observe the paused state immediately without a restart.
- Inbound webhooks to `/api/v1/messaging/webhook/linq` return `404` so Linq treats delivery as unavailable rather than silently dropping events.
- Pending outbound messages in `messaging_outbound` are held (neither sent nor marked permanently failed) and resume automatically when `linq` is re-enabled.
- Linked `MessagingIdentity` rows and conversation history remain intact.

### Rotating credentials or signing secrets

Run `admin.js messaging set linq` with the new JSON payload. Rakazo encrypts the new payload into `integration_provider_configs`, invalidates the cached configuration, and cleans up the previous secret reference automatically.

### Outage replay and retention recovery

- If Rakazo returns `5xx` during an outage, Linq retries webhook delivery with exponential backoff. Rakazo deduplicates inbound turns by Linq message ID (`clientNonce`), so replayed deliveries never duplicate turns.
- If a webhook fails after Linq's retry window expires, recover missed events using Linq's webhook event replay/listing endpoints within Linq's retention window; re-delivering signed `message.received` or status webhooks to `/api/v1/messaging/webhook/linq` is safe and idempotent.
- Outbound sends carry a deterministic `idempotency_key` derived from the outbox row ID, so retrying a send whose HTTP response was lost does not double-text the user.
- API acceptance (`accepted`) is tracked separately from handset delivery (`sent`, `delivered`, `read`, `failed`) in `messaging_outbound` and `messaging_delivery_receipts`.

## Stage 2: Linq WhatsApp Beta (`linq-whatsapp`)

Linq's WhatsApp Beta API (`https://whatsapp.messages.api.linqapp.com/v1`) is a distinct provider (`linq-whatsapp`) from `linq` texting, with its own encrypted deployment row (`messaging-linq-whatsapp`), webhook route, and `MessagingIdentity` links. Both providers may share the same business phone number while keeping independent pause/resume controls and delivery state.

### Webhook endpoint

Configure your Linq WhatsApp Beta webhook subscription to post to:

```text
https://<your-api-origin>/api/v1/messaging/webhook/linq-whatsapp
```

Subscribe to:

- `message.received`
- `message.sent`
- `message.delivered`
- `message.read`
- `message.failed`

Other WhatsApp Beta event types (such as `chat.window.opened`, `template.updated`, and `chat.read`) are acknowledged with `200 OK` and safely ignored.

### Eligibility and policy enforcement

General-purpose AI assistants on the WhatsApp Business API are restricted by Meta's AI Provider terms to permitted markets:

- **EEA** (all 27 EU member states plus Iceland, Liechtenstein, and Norway)
- **Brazil (`BR`)**
- **Türkiye (`TR`)**

Rakazo enforces eligibility on both inbound webhooks and outbound sends/retries:

- `allowedMarkets` is required and only accepts `"EEA"`, `"BR"`, `"TR"`, or individual EEA ISO-2 codes (for example `["FR", "DE", "BR"]`). Unpermitted countries are rejected at configuration time.
- Only customers with `customer_kind === "phone_number"` are accepted; `username_identifier` and unknown kinds are rejected before linking or turn intake.
- Optional `allowedRecipients` restricts a pilot to specific E.164/digits-only numbers; removing a number blocks subsequent inbound turns and outbound sends/retries immediately.

### 24-hour customer service window

- Free-form replies are only sent within 24 hours of the customer's latest inbound message (`lastInboundAt`, advanced monotonically from provider message timestamps so delayed replays or status callbacks never reopen an expired window).
- Replies queued after the 24-hour window closes are marked permanently failed without calling Linq; the assistant's answer remains available inside Rakazo, and the customer can reopen the window by sending a new WhatsApp message.
- If Linq refuses a send with HTTP `422` (`error.code = 2036`, `outside_customer_window`), Rakazo classifies it as permanent and stops retrying.

### Configure with encrypted deployment settings

Write the JSON payload to a `0600` file (or pipe directly from your secret manager) and redirect it to stdin so credentials never enter interactive shell history:

```bash
# Example config file (chmod 600 linq-whatsapp-config.json; delete after saving):
# {
#   "provider": "linq-whatsapp",
#   "enabled": true,
#   "apiKey": "sk_live_your-whatsapp-api-key",
#   "signingSecret": "whsec_your-current-signing-secret",
#   "previousSigningSecret": "whsec_optional-prior-secret-during-rotation",
#   "phoneNumber": "+33155500001",
#   "allowedMarkets": ["EEA", "BR", "TR"],
#   "allowedRecipients": ["+33612345678"]
# }
node apps/api/dist/cli/admin.js messaging set linq-whatsapp < linq-whatsapp-config.json
rm -f linq-whatsapp-config.json
```

### Self-host environment variables

- `LINQ_WHATSAPP_API_KEY` (exact `sk_live_...` Bearer token)
- `LINQ_WHATSAPP_SIGNING_SECRET`
- `LINQ_WHATSAPP_PHONE_NUMBER` (strict E.164)
- `LINQ_WHATSAPP_ALLOWED_MARKETS` (comma-separated, e.g. `EEA,BR,TR`)
- `LINQ_WHATSAPP_ALLOWED_RECIPIENTS` (optional comma-separated pilot allowlist)
- `LINQ_WHATSAPP_PREVIOUS_SIGNING_SECRET` (optional during secret rotation)
- `LINQ_WHATSAPP_API_URL` (optional `https://` override; defaults to `https://whatsapp.messages.api.linqapp.com/v1`; plaintext `http://` is rejected)

### Signing secret rotation and independent rollback

- During webhook secret rotation, set `signingSecret` to the new secret and `previousSigningSecret` to the outgoing secret. Rakazo verifies Standard Webhooks signatures against both until you remove `previousSigningSecret`.
- Pausing `linq-whatsapp` (`node apps/api/dist/cli/admin.js messaging pause linq-whatsapp`) toggles the encrypted deployment connection row, stopping WhatsApp intake (`404`) and holding pending WhatsApp sends while leaving `linq` texting completely operational on the same phone number. On an environment-only setup without a saved deployment row, unset the `LINQ_WHATSAPP_*` variables and restart (or save a paused deployment row with `"enabled": false` via `admin.js messaging set linq-whatsapp`, which overrides the environment fallback).
