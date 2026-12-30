# Deployment speech

A deployment can supply speech without a member voice key. Leave `DEPLOYMENT_VOICE` unset for
optional, self-hosted operation. Members' explicit account connections, Space copies (including
an empty copy), and bot voice choices retain precedence. A broken member connection is not
silently replaced with an operator-paid one. Device speech continues to run on the device.

Turn-based call sessions send a recognized utterance through the normal thread/run path, then speak
its reply. When `DEPLOYMENT_VOICE` uses a realtime-capable provider (`google`, `openai`, `xai`, or
an [opted-in compatible server](#self-hosted-realtime-calls)),
sets `"allowUnmeteredUsage": true`, and has a live price, app
calls can also open live speech-to-speech sessions over `/api/voice/live`, limited to the time
the organization's credits pay for (see [Credits](#credits)). Reasoning keeps its selected
connection and funding source, tools and approvals.

## Live pricing

The server reserves the live session separately from recorded transcription. Google, OpenAI
and xAI have built-in rates for their default live models. To set a different reservation
or duration estimate, add `pricing.live` next to `pricing.transcribe`. Use the live model ID,
`unit` of `seconds`, a rate in microdollars per second, a maximum reservation, a source and a version.
A fallback uses its own pricing block.

For Gemini 2.5 Flash Native Audio and GPT Realtime 2.1 (including Mini), the server uses
reported token breakdowns to estimate the session cost. This includes separately reported
thinking or transcription usage. Screen sessions using a separate transcription model, unknown
models and sessions without usable counts can use the live duration estimate. The reservation
limits admission and duration. Token charges can exceed it and count against the next admission.
The resulting estimates are separate from invoice reconciliation.

## Configure

Apply the additive database migration before enabling the deployment default. Set
`DEPLOYMENT_VOICE` as secret server configuration, a JSON object with:

```json
{
  "provider": "voice-provider-id",
  "connection": { "plaintext": "FAKE_SERVER_API_KEY" },
  "voiceId": "voice-id",
  "pricing": {
    "synthesize": {
      "model": "speech-model-id",
      "unit": "characters",
      "microsPerUnit": 15,
      "maxRequestMicros": 100000,
      "source": "https://pricing.example/speech",
      "version": "operator-reviewed-rate-v1"
    },
    "transcribe": {
      "model": "recognition-model-id",
      "unit": "seconds",
      "microsPerUnit": 100,
      "maxRequestMicros": 100000,
      "source": "https://pricing.example/recognition",
      "version": "operator-reviewed-rate-v1"
    }
  }
}
```

These are illustrative reservation amounts, **not plan quotas or new paid prices**. One USD is
1,000,000 micros. Choose a reservation large enough for an allowed request; admission is atomic
across API instances and Spaces for each account. A reservation is a budget guard, not a provider
spend cap: unexpectedly expensive requests are recorded in full and block further admission.
Configure a provider-side spend limit as well. Upload byte limits do not bound audio duration.

`connection` uses the existing voice connection fields: `plaintext`, optional `baseUrl`,
`sttBaseUrl`, `sttApiKey`, `ttsModel`, `sttModel` and `realtimeModel`. For compatible servers, set the
speech and transcription model fields to
match the pricing models. Endpoint fields require valid HTTP(S) URLs and a provider that
supports custom endpoints; unsupported fields are rejected so consent names the actual recipient.
Compatible connections require the main server URL; a separate recognition key requires its own
recognition URL. Startup reuses the provider credential serializer for endpoint, key and effective
model validation. Embedded URL credentials, blocked destinations and keyed public HTTP are
rejected before speech is advertised. Private endpoints require `MCP_ALLOW_PRIVATE_ENDPOINT=true`
at startup and dispatch. Fixed recognition models are validated by the provider descriptor.

Speech priced per character is metered by the server, which counts the text it sends. The adapter
must declare usable metering for the transcription model, and its unit must match the pricing
unit; startup rejects mismatches. Other speech units and transcription models without reliable
usage evidence, including compatible servers, require explicit `"allowUnmeteredUsage": true` in
this JSON. Use that opt-in
only with an operator process for importing cost evidence: every unmetered request retains its
full reservation until reconciled and can spend the credits after a few replies. Token-billed
models also require that opt-in because this policy cannot price mixed token classes automatically.

For Gemini transcription priced in seconds, the server estimates duration from the
[audio token count](https://ai.google.dev/gemini-api/docs/audio) at 32 tokens per second.
It excludes prompt text and saves the response ID when available. This estimates credit
use, not the provider invoice. Keep `allowUnmeteredUsage` enabled because a response can
omit the audio breakdown. Missing or ambiguous counts retain the reservation.

Endpoint/private-network restrictions remain in force. Keep server keys
out of account settings, client configuration, repository files and logs. Use a dedicated speech
service key, separate from reasoning credentials. No provider purchase or key retrieval is automated.

All operator-funded speech checks the member's recorded consent for the actual operation's
recipient and current disclosure version in that Space before dispatch or a credit hold.
Web, Electron and mobile ask through their voice disclosure. Automatic messaging voice-note
transcription leaves the attachment without a transcript when that consent is absent.

## Self-hosted realtime calls

For a server that implements the OpenAI Realtime WebSocket protocol, use these fields in the
`DEPLOYMENT_VOICE` example above. Keep the voice ID and pricing fields, and replace the example
model IDs with ones your server accepts.

```json
{
  "provider": "openai-compatible",
  "allowUnmeteredUsage": true,
  "connection": {
    "baseUrl": "https://speech.example/v1",
    "plaintext": "FAKE_SERVER_API_KEY",
    "realtimeModel": "local-live"
  }
}
```

This opens `wss://speech.example/v1/realtime?model=local-live` with the main server's key.
The server receives call audio, instructions and tools, and must accept `session.update`,
24 kHz PCM audio, server voice activity detection and the configured voice and transcription
model. A separate `sttBaseUrl` and `sttApiKey` apply only to recorded clips.
Supply a matching `pricing.live` entry for custom realtime servers. Older configurations with only a transcription rate keep recorded speech available and need this entry to resume live calls. For example, merge
this field into the pricing object and replace the sample rate with the operator's rate.

```json
{
  "live": {
    "model": "local-live",
    "unit": "seconds",
    "microsPerUnit": 500,
    "maxRequestMicros": 300000,
    "source": "https://pricing.example/live",
    "version": "example-v1"
  }
}
```

Omit `realtimeModel` for servers that only implement HTTP speech and transcription. Users can also
choose a **Call model** on a personal self-hosted connection. The native OpenAI provider keeps
its own endpoint.

## Credits

Where the deployment bills credits under a [billing configuration](./self-host-billing.md#billing-configuration),
speech is charged to the organization's credit balance like every other kind: the provider cost
times the `speech` multiple, from included credits up to the plan's optional `speech` limit and
from bought credits beyond it, within member budgets. Each request holds its most expensive
outcome (`maxRequestMicros`) before the provider is asked, settles at the measured cost and
releases the hold when the provider refuses it. A deployment without credit billing only records
speech.

A live call holds the smaller of what the credits can pay now and the `speech` kind's
`longestHoldMinutes` (10 minutes when unset, and never more than `maxRequestMicros`), and is
refused when that is under a minute. About a minute before the hold runs out it reserves again;
when nothing more can be paid, the call ends at the limit. It settles at its exact duration. A
running call records its progress every minute, so the credit reconciler charges one that stopped
without reporting up to its last recorded second. Included voice is offered only while the credits
can pay a request.

## Cost evidence and recovery

`speech_costs` stores authenticated account and Space attribution, local operation ID (`id`),
optional client call correlation (`callId`, untrusted metadata), provider request ID when returned,
operation, configured and observed model/unit, measured billable units, rate, pricing source and
version, reserved/accounted amounts, and estimated/confirmed state. It contains no transcript,
audio, credentials or provider response bodies. Token details are retained when the adapter exposes
them. Token-billed operations remain unresolved until evidence import: this simple policy never
applies a single blended token rate to differently priced token classes.

Admission commits a credit hold and pending row before contacting the provider. On success,
matching units yield an estimate using that row's pricing snapshot, refunding unused reservation;
observed overruns count in full. Missing/mismatched units remain unresolved and retain the reserve.
Device speech makes no paid request and creates no operator cost row. Explicit member-owned
connections are not charged to the operator ledger.

If settlement storage fails after speech completes, return the completed result and log the failure; its durable pending row remains available for recovery. Crashes, timeouts and interruptions leave pending rows; after ten minutes without news the credit reconciler charges their holds in full (a live call to its last recorded second). Never replay the audio or automatically
refund these: the provider may have billed it. Recover from the provider's usage/invoice export,
using the provider request ID when present, request time and local operation ID. The internal
`confirmSpeechCost` helper requires `runAsSystem` and accepts the operation ID plus
`{ costMicros, source, reference }`. Supply a non-secret, unique evidence reference and provenance;
zero requires evidence of no charge. The confirmed cost replaces the charge on the credit balance.
Repeated identical confirmation is idempotent; a changed cost, source or reference is rejected. Tenant SQL cannot edit or delete cost evidence; scoped accounting operations use an explicit system context. Preserve
source exports in the operator's private financial system. No invoice API/reconciliation worker
is installed here: the operator must schedule or perform this evidence import. Alert on old
unresolved rows; they are charged at their holds until resolved.

A completed request whose settlement write fails still returns its audio or transcript. The error
log identifies `speechCostId`, provider, operation and provider request ID (when available), so an
operator can locate its pending row without transcript, audio or credentials in the log.

## Ordered live voice backups

The top-level provider is always first. To try OpenAI after Google, for example, add this
field inside the existing secret `DEPLOYMENT_VOICE` JSON object with Google as primary.
Append more entries in priority order. Replace the example key and illustrative rates
with your own reviewed values. Deploy server support before adding the field.

```json
{
  "liveFallbacks": [
    {
      "provider": "openai",
      "connection": { "plaintext": "FAKE_BACKUP_API_KEY" },
      "voiceId": "marin",
      "pricing": {
        "model": "gpt-realtime-2.1-mini",
        "unit": "seconds",
        "microsPerUnit": 100,
        "maxRequestMicros": 60000,
        "source": "https://pricing.example/live",
        "version": "example-v1"
      }
    }
  ]
}
```

Each provider must be distinct and support realtime calls. Each backup uses its own
live model, voice, server key and per-second estimate. On a rate limit or unavailable
service during startup, the server tries approved backups in order. Each attempt reserves
its own hold against the same credits. Explicit startup refusals and cancellations
before dispatch release the reservation before another attempt. Failures with unknown usage
retain their reservations. The connected session settles by elapsed time.

A caller can decline a backup and still call. An established call stays on one service.
Screen sharing, personal connections, dictation and read-aloud keep their existing routing.
Omit the list or set it to `[]` to disable backups.

### Google live call models

For a personal Google connection, pick Gemini Live 1 or Gemini Live Duplex 1 in voice settings.
Existing connections keep their default. For deployment voice, set `connection.realtimeModel` to
`gemini-live-1` or `gemini-live-duplex-1` and set `pricing.live.model` to the same value.
Supply the per-second estimate and request cap described above. These models use duration estimates.
Allow outbound WebSockets to `generativelanguage.googleapis.com`. Duplex needs the Live Interactions
endpoint at `/v1beta/interactions/live`. It keeps listening while speaking and bills connected time,
including silence. Budget separately for thinking and tool tokens. Duplex cannot accept mid-call
text instructions, so follow-up updates after a tool has answered stay in chat. Choose Gemini Live 1
for calls that need spoken follow-ups or a bot-initiated greeting.
Screen control uses the standard Google live model and its rate under the configured request cap.
