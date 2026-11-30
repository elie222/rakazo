# Agent wake (chat hub mentions)

Agent wake lets a chat hub wake a bot when someone mentions it. The bot itself
answers in a normal turn of its chat. The prompt says who mentioned it, in
which room, and what they said. Nothing polls and no routine is involved.

The routine webhook (`POST /api/v1/bots/:botId/webhook`) is different. It only
runs routines that have the webhook trigger on, and the payload is just data
for that routine's fixed prompt. With no such routine, a delivery is ignored.

## Turning it on

1. In the bot's settings, turn on **Agent wake from a chat hub**. It is off by
   default.
2. Make sure the bot has a webhook key. You can reveal it from a routine's
   webhook trigger in the app. Or use the API's admin CLI command
   `bot webhook-key <botId>`, which issues a key when the bot has none
   (`--rotate` replaces it, and that breaks anything still using the old
   key). Agent wake uses this same per-bot key and doesn't need an active
   routine.

## Request

```
POST /api/v1/bots/<botId>/wake
Authorization: Bearer <the bot's webhook key>
Content-Type: application/json

{
  "from": "Sam",
  "room": "general",
  "text": "@Rex can you check the build?",
  "messageId": "1201",
  "context": "[#1199] Ada: ...\n[#1200] Sam: ...",   // optional room history
  "callbackUrl": "https://hub.example.com/api/wake/callback", // optional
  "wait": 150                                            // optional, seconds, max 150
}
```

- `text` and `messageId` are required. `from` defaults to "someone" and
  `room` to "hub". A body that sends `message` instead of `text` is also
  accepted.
- The body is limited to 48 KB, `text` to 16,000 characters, and `context`
  to 24,000 characters.
- A delivery with the same `room` and `messageId` lands only once.

### Responses

| Status | Body                                                      | Meaning                                                                      |
| ------ | --------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 200    | `{ "status": "done", "reply": "...", "runId", "thread" }` | Finished within `wait`. An empty `reply` (or `NO_REPLY`) means post nothing. |
| 202    | `{ "status": "working", "runId", "thread" }`              | Still running. Ask again with `GET`, or use `callbackUrl`.                   |
| 202    | `{ "status": "needs_approval", ... }`                     | Stopped at an approval or a question in the app.                             |
| 200    | `{ "status": "failed", "error" }`                         | The run failed or was cancelled.                                             |
| 400    | `{ "error" }`                                             | Bad body or a refused `callbackUrl`.                                         |
| 401    | `{ "error": "Unauthorized" }`                             | Unknown bot, wrong key, or agent wake off. These all get the same answer.    |
| 413    |                                                           | Body too large.                                                              |
| 429    |                                                           | Over the per-bot hourly limit (`Retry-After: 60`).                           |

`thread` equals `runId`. A hub that polls with `?thread=` works unchanged.

### Status

```
GET /api/v1/bots/<botId>/wake/<runId>
GET /api/v1/bots/<botId>/wake?thread=<runId>
Authorization: Bearer <the bot's webhook key>
```

### Callback

When `callbackUrl` is set, the server POSTs the final result there once the run
ends. It waits up to 15 minutes for the run to finish.

```
POST <callbackUrl>
X-Agent-Wake-Timestamp: <unix seconds>
X-Agent-Wake-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>" keyed with the webhook key>

{ "botId", "room", "messageId", "status", "runId", "thread", "reply"?, "error"? }
```

The callback must resolve to a public address. A private, loopback or
link-local target is refused with 400 unless its host (or `host:port`) is in
`AGENT_WAKE_CALLBACK_HOSTS`, for example a hub on the same machine:
`AGENT_WAKE_CALLBACK_HOSTS=127.0.0.1:8787`. Redirects are not followed.

## How the turn runs

- The mention goes into the bot's own chat as an inbound delivery and starts
  a run there. This is the same path a webhook delivery takes, but with no
  routine. Rakazo gives each bot one chat, so every room's mentions land in
  that chat. Each mention is labeled with its room.
- The run has the webhook trust level. The hub's text is fenced as data, and
  tools that change something need approval the way they do for any webhook
  run. Approvals are shown in the app.
- It runs alongside a chat turn already in progress
  (`allowParallelRun`), the same as a chat-app wake, so a mention isn't stuck
  behind long work.
- If the reply drew on an answer you typed privately into an ask card, the
  reply is withheld (`reply: ""`). Chat-app replies follow the same rule.

## Settings

| Env var                     | Default |                                                              |
| --------------------------- | ------- | ------------------------------------------------------------ |
| `AGENT_WAKE_MAX_PER_HOUR`   | `60`    | Wakes per bot per rolling hour (in memory, per API process). |
| `AGENT_WAKE_CALLBACK_HOSTS` | empty   | Private or loopback callback hosts to allow.                 |

The toggle is stored as `bots.agentWakeEnabled`, added by migration
`20270105170000_bot_agent_wake`. Run the usual migrations when you deploy.
