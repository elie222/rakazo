# Linq messaging runbook

Rakazo integrates Linq texting (`linq`: iMessage, RCS, and SMS) as a deployment-owned messaging provider. Both the API process (webhook intake and immediate replies) and the worker process (durable outbox retries) share the same encrypted configuration row in `integration_provider_configs`.

## Stage 1: Linq texting (`linq`)

### Webhook endpoint

Configure Linq's V3 webhook subscription to post to:

```text
https://<your-api-origin>/webhooks/messaging/linq
```

Subscribe to:

- `message.received`
- `message.sent`
- `message.delivered`
- `message.read`
- `message.failed`

Verify that Linq sends Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`) signed with the `whsec_...` signing secret stored in Rakazo.

### Configure with encrypted deployment settings (recommended)

Pass credentials via stdin so secrets do not appear in shell history or process arguments:

```bash
node apps/api/dist/cli/admin.js messaging set linq <<'EOF'
{
  "provider": "linq",
  "enabled": true,
  "apiKey": "your-linq-api-key",
  "signingSecret": "whsec_your-signing-secret",
  "phoneNumber": "+15550008888"
}
EOF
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
- `LINQ_API_URL` (optional override for testing/emulators)

If both environment variables and encrypted deployment settings exist for `linq`, the encrypted deployment row takes precedence so live pause/re-enable and credential rotation apply without restarting processes.

### Pause, re-enable, and remove

```bash
node apps/api/dist/cli/admin.js messaging pause linq
node apps/api/dist/cli/admin.js messaging enable linq
node apps/api/dist/cli/admin.js messaging remove linq
```

What happens while `linq` is paused:

- Both API and worker observe the paused state immediately without a restart.
- Inbound webhooks to `/webhooks/messaging/linq` return `404` so Linq treats delivery as unavailable rather than silently dropping events.
- Pending outbound messages in `messaging_outbound` are held (neither sent nor marked permanently failed) and resume automatically when `linq` is re-enabled.
- Linked `MessagingIdentity` rows and conversation history remain intact.

### Rotating credentials or signing secrets

Run `admin.js messaging set linq` with the new JSON payload. Rakazo encrypts the new payload into `integration_provider_configs`, invalidates the cached configuration, and cleans up the previous secret reference automatically.

### Outage replay and retention recovery

- If Rakazo returns `5xx` during an outage, Linq retries webhook delivery with exponential backoff. Rakazo deduplicates inbound turns by Linq message ID (`clientNonce`), so replayed deliveries never duplicate turns.
- If a webhook fails after Linq's retry window expires, recover missed events using Linq's webhook event replay/listing endpoints within Linq's retention window; re-delivering signed `message.received` or status webhooks to `/webhooks/messaging/linq` is safe and idempotent.
- Outbound sends carry a deterministic `idempotency_key` derived from the outbox row ID, so retrying a send whose HTTP response was lost does not double-text the user.
- API acceptance (`accepted`) is tracked separately from handset delivery (`sent`, `delivered`, `read`, `failed`) in `messaging_outbound` and `messaging_delivery_receipts`.
