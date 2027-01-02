# Logs and monitoring

Collect logs, errors, traces and product analytics, and alert on security events and host
problems.

## Logging

Backend services write structured logs to stdout. `LOG_LEVEL` is `debug`, `info`, `warn`, `error`,
or `off` (default `info`). Production defaults to `LOG_FORMAT=json`; development defaults to pretty
unless you set `json` or `pretty`.

Axiom is optional. Set both `AXIOM_TOKEN` and `AXIOM_DATASET` for ingest to one shared dataset.
Services set `service.name` (`rakazo-api`, `rakazo-worker`, `rakazo-sandbox-supervisor`,
`rakazo-updater`). A partial Axiom config logs a one-time warning and stays off. `AXIOM_EDGE` is a
regional hostname; `AXIOM_EDGE_URL` must be https and wins when both are set.

## Computer usage events

Computer usage is recorded at several boundaries:

- `run.computer`: one record per execution attempt, including runs that never request a computer
  (`reason=none`). `reason` is `tool`, `takeover`, or `script` otherwise; `tool` is an allowlisted
  built-in name and `trigger` identifies user, routine, or other run sources. Deduplicate `run.id`
  when counting runs, because a run can have several attempts.
- `computer.requested`: the first computer use in an attempt, with its reason, tool, and trigger.
- `computer.provisioned`: completed setup, with `operation=create`, `resume`, or `reuse` and
  `durationMs`. A setup request can reuse an already-running computer without spending a start.
- `sandbox.start`: Boat's actual `create`, `resume`, and `recover` requests, including starts during
  preparation or after the provider expires a computer. `outcome=accepted` means the provider
  accepted the request, not that all later setup succeeded. `rate_limited` and `failed` are
  separate outcomes. Count accepted creates/resumes for start usage; recoveries are shown separately
  because their quota treatment depends on the provider.
- `computer.suspended`: successful idle or active-limit suspension, with the active duration.
- `sandbox.wait`: provider readiness and stop waits, with the sandbox id, state, hydration, snapshot
  status and timestamps, stop status and timestamps, and elapsed time. Unchanged polls produce no
  extra lines; advancing snapshot or stop attempt timestamps count as changes. An immediate
  success produces none. Giving up on a recovery or forcing a stop records the final observed
  state and elapsed time. Wait failures are warnings because background jobs may retry.
  A requested recovery or update that fails because its provider is unavailable or unresponsive
  reports a fixed failure reason with computer and bot correlation ids to the optional error
  collector; provider error text and cause chains are excluded from that report.
- `computer.maintenance_refused`: a recovery or update refused as busy, with its guard reason and
  the computer state and control reservation as last read. A refused conditional claim means
  the state may have changed, or an active run or execution lease prevented maintenance.
- `computer.checkpoint_skipped`: replacement continuing from the last saved workspace after
  a checkpoint failed or the old sandbox disappeared, with the action and last workspace save time.

These records use fixed metadata, opaque correlation IDs, durations, and booleans. They do not add
prompts, responses, filenames, file contents, command arguments, or credentials. Request/job trace
fields link non-run starts back to the API route or background job that initiated them. Axiom is
an additional sink for the same logs; these events need no extra keys when ingest is configured.

For example, substitute your own dataset in these APL queries:

```apl
['YOUR_DATASET']
| where message == 'sandbox.start'
| summarize requests=count() by provider, operation, outcome
```

```apl
['YOUR_DATASET']
| where message == 'computer.requested'
| summarize requests=count() by trigger, reason, tool
```

```apl
['YOUR_DATASET']
| where message == 'run.computer'
| summarize attempts=count(), withoutComputer=countif(reason == 'none') by trigger
```

Track accepted starts per hour/day, rate-limit refusals, first-use tools, and the proportion of
attempts needing no computer before tuning `SANDBOX_IDLE_MS`. Increasing the idle window reduces
resumes between nearby uses but increases billed runtime; changing it does not remove unnecessary
starts caused by tools. Provider rolling-window limits remain the source of truth for quota.

## Browser memory

On Boat computers, `computer.page_browser_health` records available and total guest VM memory
in bytes alongside the open tab count for the browser on the tool's display. Successful
`browser_navigate`, `browser_snapshot`, and `browser_act` calls report at most once per browser
per minute per process. A `computer.page_browser_failed` event includes the same measurements if
the helper returned them. A call that could not finish counting tabs reports memory alone. Older helpers
report failures without these measurements until the computer prepares the new helper.

Use `sandbox.provider_ref` to find the VM in the provider dashboard and `sandbox.id` to find
related Rakazo failures. The memory figures include the whole guest, so check the process list
when memory falls with the tab count steady. The samples cover page-tool activity.

For example, chart both series for an affected sandbox in Axiom:

```apl
['YOUR_DATASET']
| where message in ('computer.page_browser_health', 'computer.page_browser_failed')
| where ['sandbox.id'] == 'SANDBOX_ID'
| summarize availableBytes=min(['computer.memory.available_bytes']),
    openTabs=max(['browser.tabs']) by bin(_time, 1m)
```

For an alert, start by looking for sustained low available RAM across several sampled minutes
for the same sandbox. Keep the tab count as diagnostic context.

## Scheduled routines

`routine.paused_after_failures` records an automatic pause with `routine.id`,
`space.id`, `bot.id`, `routine.failure_count`, and a fixed `run.failure_kind`.
Alert on this event if an operator should review routines that need attention.

For routines that keep running, group `agent.tool.completed` events with
`tool.outcome=error` by `routine.id` and `tool`. Count distinct `run.id` values
in a short window so several retries inside one run do not look like a failing
schedule. Nonzero shell exits count as tool errors. Use `run.trigger` to compare
interactive and scheduled runs. A completed run can still have failed tool
calls, and repeated tool errors warrant investigation even when the run
finishes. These logs omit tool inputs, outputs, and error text.

## Error reporting

Error reporting to Sentry or a Sentry-compatible collector such as GlitchTip is optional:

- `SENTRY_DSN` reports backend `error` logs, with the exception chain, `service`, and request or job
  ids as tags. Uncaught exceptions are reported before exit.
- `SENTRY_BROWSER_DSN` reports web app errors. The browser reads it from `/api/monitoring/config` at
  startup and posts reports to `/api/monitoring/tunnel`; the API forwards only envelopes addressed
  to that DSN. Use a separate project from `SENTRY_DSN`.
- `SENTRY_ENVIRONMENT` names the deployment. `SENTRY_RELEASE` defaults to the image's `GIT_SHA`.

Desktop and mobile use the connected server's `SENTRY_BROWSER_DSN`. Electron sends crash metadata
without memory dumps. Mobile native reporting requires a rebuilt app; Expo Go is unsupported.
For readable mobile crash stacks, build with `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT`,
and optional `SENTRY_URL` to upload symbols.

Nothing is sent until a DSN is set. Each must be an `https` address; an invalid one logs a warning
and stays off.

### What a report contains

Every report has the error's name, message, stack and causes, the release or app version, and the
environment if set. Each source adds:

| Source  | Also sent                                                                                                                                                                                                                                                        |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server  | The log message; ids such as the request, job, run, space, thread and bot; the model provider and model; the host's operating system, CPU, memory, time zone and any cloud region. A model request the provider rejected adds its sizes, settings and tool names |
| Web     | The page address without its query, which can include ids; request ids; the browser's language and time zone. Reply times are sent separately, as metrics                                                                                                        |
| Desktop | The stopped process and its exit code; for a window, its route with ids replaced, uptime and memory use; the kind of update failure; the app channel that failed. Only release builds report                                                                     |
| Mobile  | Request ids; iOS or Android; a general screen name; which microphone path failed; the app's loaded libraries; recent navigation, app and device state changes, and API calls (method, status, and path with ids replaced)                                        |

No field carries prompts, chat messages, file contents, cookies, request headers or bodies, console
output, email addresses or client IP addresses. Performance tracing and session replay are off.

Error text is filtered by pattern, and the filter is not a guarantee. It removes email addresses,
bearer tokens, JWTs, keys with common prefixes such as `sk-`, values labeled as a password, secret,
token, cookie, credential or API key, logins in URLs, shared page links, and account names in home
directory paths. Anything else an error quotes, such as a file name, a host address or a phrase from
a message, can still appear.

When `ANALYTICS_PSEUDONYM_SECRET` is set, reports can also carry a keyed hash of the signed-in user's id
so the collector can count affected users. Leave it unset to send no user; product analytics needs
the same secret.

Web, desktop and mobile send their reports to the Rakazo server, which forwards them. Only the
server needs to reach the collector, and the collector does not see client addresses.
`/api/monitoring/config` is public, so anyone who can reach the server can read
`SENTRY_BROWSER_DSN`.

Compose passes `SENTRY_DSN` into the API, worker, supervisor, and updater, and `SENTRY_BROWSER_DSN`
into the API only. Computer containers and updater child commands receive neither.

## Tracing

To enable OpenTelemetry traces, set one of these endpoints on the worker:

- `OTEL_EXPORTER_OTLP_ENDPOINT` is a base URL (for example, `http://otel-collector:4318`).
  The OTLP/HTTP exporter appends `/v1/traces`.
- `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is the full trace URL. It takes precedence if both are set.

Use an `https://` endpoint when sending authentication headers.

For Compose, set the endpoint in `.env` and recreate the worker. In the
[Kubernetes example](./self-host-kubernetes.md#change-configuration-and-recover-deliberately),
put the collector URL in `config.env`. Make sure the worker’s egress policy allows the
collector address and port. Keep credentials out of the ConfigMap: put any authentication
headers in `secrets.env` and add a `secretKeyRef` to the worker’s `env` in `workloads.yaml`,
as for `SMTP_URL`.

For an existing cluster, apply the `foundation` phase first. If you changed `workloads.yaml`,
apply the `app` phase next to roll out the new worker definition. If only environment
values changed, restart the `rakazo-worker` Deployment to pick them up.

The exporter honors `OTEL_EXPORTER_OTLP_HEADERS` (comma-separated `key=value` pairs),
`OTEL_EXPORTER_OTLP_TRACES_HEADERS` and `OTEL_SERVICE_NAME` (default `rakazo-worker`).
If both endpoints are empty or unset, the worker does not load or initialize the tracing SDK.
No collector or hosted service is required to run Rakazo.

Traces contain a `rakazo.agent.run` span with `pi.ai.request` model-call spans and
`pi.agent.tool` steps, including duration, token usage, cost when known, and success/error
status. Each span carries `rakazo.bot.id`, `rakazo.run.id`, and `rakazo.routine.id`
when the run belongs to a routine. Helper model calls inherit the same correlation.
Pi 0.87.1 exposes built-in telemetry through its newer harness; Rakazo’s legacy Agent
adapter maps its model and tool lifecycle through the same Pi telemetry contract.

Prompt, response, tool arguments and tool results are excluded by default.
`OTEL_CAPTURE_CONTENT=true` includes them: enable only with a trusted collector and
appropriate retention/access controls, since this content can contain secrets or personal
data. Unknown attributes and exception messages/stacks stay excluded. Export is batched,
best effort, and flushed when the worker shuts down; collector failures do not fail runs.

Traces are sent as JSON. For a collector that accepts only protobuf, set
`OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, or `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` to choose
it for traces alone. gRPC is not supported.

A worker that cannot deliver traces logs `OTLP trace export failed` once, and again only after an
export has succeeded in between.

## Product analytics

Product analytics is off by default. To enable the PostHog adapter, set
`ANALYTICS_PROVIDER=posthog`, `ANALYTICS_KEY` to a project capture token, and
`ANALYTICS_HOST` to the HTTPS ingestion host (default `https://us.i.posthog.com`)
on API and worker. Also set `ANALYTICS_PSEUDONYM_SECRET` to a server-only random
value (`openssl rand -hex 32`), identical on API and worker. Retain it when rotating
the public capture token so user and event identities stay stable. Never send this
secret to the browser or collector. Set `ANALYTICS_PROVIDER=none` to disable it.
The public website uses its separate `PUBLIC_POSTHOG_KEY` configuration.

The backend sends account creation, session creation, fixed screen names, message
counts, run starts/outcomes, and (on billing deployments) signup survey answers with
email addresses redacted from free-text responses (other user-typed text in those
two optional fields is sent as entered). Run events include the shared trigger enum;
analytics does not read or classify error text. User identifiers are pseudonymized
with the server-only secret. Aside from those email-redacted signup survey fields, no names,
emails, prompts, responses, message text, DOM, URLs, search parameters, document
contents, raw request headers, or raw errors are exported. There is no browser or
mobile analytics SDK, autocapture, session replay, or third-party script.

### Client versions and desktop sign-in

API request logs include `client.os` and `client.app_version` when available. Product
events captured during that request inherit `os` and `appVersion`. Desktop uses the
installed Rakazo version, mobile uses the store version plus the update suffix when
available, and web uses the bundle build ID. The bundle ID is also logged separately
as `client.build`. Background work and external browser callbacks may have no app
version. Client-reported fields are for diagnostics only.

For desktop browser sign-in, group `desktop.sso.event` by `desktop.sso.attempt` in the
API logs. Each attempt gets a fresh random ID independent of the sign-in nonce.
The same events go to the configured analytics provider under a pseudonym for that
attempt, separate from account identities. These unverified client reports use
`source=desktop_client_report` and a limited share of the analytics queue. Count
attempts rather than people. Order by `desktop.sso.observed_at` (Unix milliseconds).
The server uses receipt time if the client clock differs by more than five minutes.

- `desktop_sso_started` marks the start of a browser sign-in attempt.
- `desktop_sso_callback_received` means the app accepted the matching return before
  exchanging the code. Older desktop builds can only report this after the exchange.
- `desktop_sso_completed` means the app reported success and the page is navigating.
- `desktop_sso_cancelled` means the page left the flow or a new attempt replaced it. Abrupt shutdown can still leave a start without an outcome.
- `desktop_sso_setup_failed` means the app could not prepare a valid sign-in request.
- `desktop_sso_handoff_failed` covers rejection by the desktop app during request validation or browser launch.
- `desktop_sso_invalid_code` means the return carried `INVALID_SIGN_IN_CODE`. The provider can return it directly, or the desktop app can set it when the code is missing or the session exchange fails.
- `desktop_sso_return_ambiguous` means an older shell returned a destination that already contained the same error. Exclude it from confirmed failures.
- `desktop_sso_return_failed` means the callback carried another error, including a local cookie store failure (`SESSION_INSTALL_FAILED`) after a successful exchange.
- `desktop_sso_timed_out` means the five-minute wait elapsed. A closed browser can
  also cause this. Cancelling or replacing an attempt does not count as a timeout.

Delivery is best effort: memory is bounded, requests time out, and shutdown flushes
pending events. Analytics failure does not fail product operations. This is not a
durable audit trail, and events from before enablement are not backfilled.

## Security events

The API and worker append a row to `security_events` and write a `security.event` log line for:

- sign-up, sign-in, sign-out, and failed sign-in or sign-up. A sign-in's `via` is the auth route it
  used, and `providerId` is `google`, `apple` or `oidc` when it went through a provider
- session revocation, password and passkey changes, and account deletion
- accounts the identity provider deactivated or reactivated ([SCIM](./self-host-accounts.md#directory-provisioning-scim))
- model, MCP, connector, voice, memory, and secret credentials created, changed, or removed
- deployment settings changes, approval decisions, and approval policy changes
- server updates an admin starts from `/admin` (`deployment.settings.changed` with
  `kind: server_update`)
- refused private or internal destinations (`egress.refused`) and auth rate-limit hits

Each event has the user, space, client address, user agent, time, and a few identifiers. Events
never include message content, secrets, or tokens. Rows older than `SECURITY_EVENT_RETENTION_DAYS`
(default 90) are deleted, and Postgres rejects updates to the rows that remain.
An account's own events are also written to its organization's [audit log](./self-host-audit-log.md).

Operators read recent events through server-side database/log tooling. For example, query Postgres:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml exec postgres \
  psql -U rakazo -d rakazo -c 'SELECT "createdAt", type, ip, "userId", "userAgent", metadata
  FROM security_events ORDER BY "createdAt" DESC LIMIT 50'
```

Caddy writes a JSON access-log line for each request to stdout. The lines exclude
`Authorization`, `Cookie`, and `Set-Cookie`, and URL tokens are replaced with `REDACTED`. Docker
rotates container logs and drops them when it recreates a container. To keep Caddy's lines, ship
container stdout to your log sink with a collector. Security events reach the sink through the
API's own log shipping, and Postgres keeps them too.

## What to alert on

The queries below are pseudo-SQL over the JSON log lines, so translate them to your log sink. Field
names are the literal keys in each line: `message`, `security.event.type`, `client.ip`,
`user_agent.original`, `user.id`, and the `security.event.metadata` object. Tune the thresholds to
your traffic.

### Model credential reads

The API and worker emit `model.credential.read` when they load stored model credentials.
Successful reads use `info` and failed reads use `warn`. Set `LOG_LEVEL=info` (the default)
or `debug` on both services for the alerts below. At `warn`, the logger drops successful
reads before they reach the sink. At `error` or `off`, it drops both outcomes.

These events go only to the log sink. Restrict access and keep record identifiers private.
The read purpose and outcome describe secret storage access. A successful read says nothing
about provider acceptance or charges. A connection can serve many requests, and some reads
only check settings.

Pickers can show saved settings without opening the key. After restoring a backup
or changing `ENCRYPTION_KEY`, verify that a model request succeeds. A listed connection
alone does not confirm that the service can decrypt it.

Configure alerts in your sink for an unusual number of distinct records per account or
a burst of failed reads. Start with your deployment's normal volume. Existing connections
can cause a one-time increase when their owners first open settings after the upgrade.
Monitor worker events without a user context separately by service.

In the examples below, replace `<window>` with the time interval to evaluate. Set
`<account_limit>` and `<service_limit>` to the number of distinct credentials normally
read per account and per service for each purpose during that interval. Set
`<failure_limit>` separately for failed attempts. Keep the chosen values in your
monitoring system.

```sql
SELECT "user.id", "model.read_purpose", count(DISTINCT "model.record_id")
FROM logs WHERE message = 'model.credential.read' AND "user.id" IS NOT NULL
GROUP BY 1, 2, bucket(<window>) HAVING count(DISTINCT "model.record_id") > <account_limit>;

SELECT "service.name", "model.read_purpose", count(DISTINCT "model.record_id")
FROM logs WHERE message = 'model.credential.read' AND "user.id" IS NULL
  AND "model.read_success" = true
GROUP BY 1, 2, bucket(<window>) HAVING count(DISTINCT "model.record_id") > <service_limit>;

SELECT "service.name", "model.read_purpose", count(*)
FROM logs WHERE message = 'model.credential.read' AND "model.read_success" = false
GROUP BY 1, 2, bucket(<window>) HAVING count(*) > <failure_limit>;
```

If a key may have been exposed, preserve the relevant events, isolate the affected workload
and have the key owner revoke the key at the provider. Disconnecting it in Rakazo only stops
future use through that connection. Check provider usage, notify affected owners, and replace
the key after securing the workload. Verify the new connection and review any further alerts.
For a subscription, revoke the provider authorization and sign in again.

### Other alerts

Sign-up bursts from one address:

```sql
SELECT "client.ip", count(*) FROM logs
WHERE message = 'security.event' AND "security.event.type" = 'auth.sign_up'
GROUP BY "client.ip", bucket(1 hour) HAVING count(*) > 3
```

Password guessing, from one address and across many:

```sql
SELECT "client.ip", count(*) FROM logs
WHERE "security.event.type" IN ('auth.sign_in.failed', 'rate_limit.hit')
GROUP BY "client.ip", bucket(15 minutes) HAVING count(*) > 10;

SELECT count(DISTINCT "client.ip") FROM logs
WHERE "security.event.type" = 'auth.sign_in.failed'
GROUP BY bucket(15 minutes) HAVING count(*) > 50
```

Probes of internal addresses. Any hit deserves a look:

```sql
SELECT "user.id", "security.event.metadata.host", "security.event.metadata.reason", count(*)
FROM logs WHERE "security.event.type" = 'egress.refused'
GROUP BY 1, 2, 3
```

Scripted clients on account routes:

```sql
SELECT "client.ip", "user_agent.original", count(*) FROM logs
WHERE "security.event.type" LIKE 'auth.%'
  AND ("user_agent.original" IS NULL
    OR lower("user_agent.original") SIMILAR TO '%(curl|wget|python|go-http-client|headless|okhttp|java/)%')
GROUP BY 1, 2
```

Credential and settings changes from an address that user has not signed in from:

```sql
SELECT * FROM logs c
WHERE (c."security.event.type" LIKE 'credential.%'
    OR c."security.event.type" = 'deployment.settings.changed')
  AND NOT EXISTS (SELECT 1 FROM logs s WHERE s."security.event.type" = 'auth.sign_in'
    AND s."user.id" = c."user.id" AND s."client.ip" = c."client.ip")
```

## Host checks and alerts

Monitoring is opt-in. Install `host-alert.py` as `/usr/local/sbin/rakazo-host-alert` and
`check-host.sh` as `/usr/local/sbin/rakazo-host-check`, and `check-services.py` as
`/usr/local/sbin/rakazo-check-services` (all executable), then install the supplied host-check service
and timer and enable `rakazo-host-check.timer`. Checks run every five minutes and report low disk
space, failed backups, a verified backup older than 36 hours, missing configured IPv4 SSH rules, or
installed updates waiting for a reboot.
To also check API and worker containers, set `RAKAZO_MONITOR_COMPOSE_PROJECT` in `backup.env` to
the Compose project name (`rakazo-prod` for production). The worker probe checks heartbeat and
reconciliation freshness. Leave the variable unset if container monitoring is managed elsewhere.

The dedicated-volume check is enabled only by `RAKAZO_BACKUP_REQUIRE_VOLUME=1` in `backup.env`.
Identical alerts are suppressed for a day; recovery sends a separate notification.

Alerts go to the system journal by default; no external service is required. For optional Slack
delivery, create a root-only `/etc/rakazo/alerts.json` containing
`{"slack_webhook":"https://hooks.slack.com/services/REPLACE/ME/SECRET"}`. Never commit this file.
To notify immediately on backup failure, also install `rakazo-backup-alert.service` and copy
`infra/systemd/rakazo-backup-alerts.conf.example` to
`/etc/systemd/system/rakazo-backup.service.d/alerts.conf`. Run `systemctl daemon-reload` after
installing units or drop-ins. The base backup service does not require the monitoring tools.

## Host audit trail

`harden-host.sh` installs audit rules for writes to SSH keys, sudoers, accounts, `/etc/rakazo`, the
deployment's `.env`, `/usr/local/sbin`, systemd units, cron, and the Docker daemon config. A rule
whose directory does not exist yet, such as the `.env` before the first clone, is skipped with a
notice; rerun the script once it exists. Anyone with root can wipe local logs, so the record only
helps once it has left the host.

To ship it, create a root-only `/etc/rakazo/audit-ship.env` and put the sink's token in
`/etc/rakazo/audit-ship.token`, then rerun `harden-host.sh`. Only then does it install `audit-ship.py`
as `/usr/local/sbin/rakazo-audit-ship` and enable `rakazo-audit-ship.service`. The sink is any HTTPS
endpoint that accepts a JSON array of events with a bearer token, for example Axiom's
`https://api.axiom.co/v1/datasets/<dataset>/ingest`.

```env
RAKAZO_AUDIT_SINK_URL=https://ingest.example.com/v1/events
# Optional: name the SSH keys you expect (fingerprints from `ssh-keygen -lf key.pub`).
RAKAZO_AUDIT_KNOWN_KEYS=SHA256:replace-with-fingerprint=laptop SHA256:replace-with-fingerprint=ci
# Optional: RAKAZO_AUDIT_TOKEN_FILE (default /etc/rakazo/audit-ship.token), RAKAZO_AUDIT_HOST
# (default: the hostname), and RAKAZO_AUDIT_HEARTBEAT_SECONDS (default 10800, three hours).
```

Use a token that can only write to that one destination, so a compromised host cannot read or delete
what it already sent. The shipper follows `/var/log/auth.log` and the audit log and sends `ssh.login`
(with `key_name`, `unknown` for keys not listed), `ssh.failed`, `sudo.command`, `su`,
`identity.change`, and `file.change` (with the rule's `watch` key and the changed `paths`), plus a
`shipper.heartbeat` on start and every `RAKAZO_AUDIT_HEARTBEAT_SECONDS`. Every
event carries `event`, `host`, `source`, `message`, and `_time`. Offsets advance only after the sink
accepts a batch, and failures retry with backoff, so events arrive at least once. On first start it
ships the current auth log and starts the audit log at its end. With monitoring installed, the host
check alerts when a sink is configured but the shipper is not running.

Alert in the destination, not on the host. Starting points, written as Axiom APL here but plain
filters in any log store:

| Alert                               | Query                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Login with an unnamed key           | `where event == "ssh.login" and key_name == "unknown"`                                                |
| Watched file changed                | `where event == "file.change"` outside your own deploys and maintenance                               |
| Root use outside the deploy account | `where (event == "sudo.command" and user != "deploy") or event == "su" or event == "identity.change"` |
| Shipping stopped                    | no `shipper.heartbeat` from a `host` for more than two heartbeat intervals                            |
