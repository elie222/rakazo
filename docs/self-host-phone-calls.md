# Phone calls

A bot can phone a business for its user, such as a bank's support line, and handle the call itself: it navigates the phone menu, waits on hold, talks to the person who answers and reports back. Every call needs the user's approval, each time. The call appears in the thread as a live card with its status and transcript. While the call runs, the user can message the AI on the call from the card, for example to answer its questions. Once the other side has answered, the user can also choose **Take over** and give a US or Canadian number: Rakazo rings that phone from the user's own Rakazo number, and pressing 1 joins them to the call in place of the AI. If they do not join, cannot be reached, or choose **Stop ringing**, the AI continues. The short announcements around it are spoken in English, Spanish or French. When the call ends, the bot reads the result and continues in the thread.

The bot opens each call by saying it is an AI assistant calling on behalf of the user and that the call is transcribed. It only shares the facts the user approved with the call.

The spoken conversation uses the user's own voice connection, which must support realtime speech (OpenAI first). Calls to the user's number get a short spoken message and the line hangs up.

## Configure a deployment

Set the same telephony configuration on the API and worker.

| Setting                      | Value                                                                  |
| ---------------------------- | ---------------------------------------------------------------------- |
| `TELEPHONY_PROVIDER`         | Use `twilio` for Twilio. Leave empty to turn phone calls off.          |
| `TELEPHONY_ACCOUNT_ID`       | Twilio Account SID (`AC...`).                                          |
| `TELEPHONY_API_KEY`          | Twilio API Key SID (`SK...`).                                          |
| `TELEPHONY_API_SECRET`       | That API key's secret.                                                 |
| `TELEPHONY_WEBHOOK_SECRET`   | The account's Auth Token. Rakazo uses it to check Twilio's signatures. |
| `TELEPHONY_SPACE_IDS`        | Use `*` for every Space or list Space IDs. Leave empty for no access.  |
| `TELEPHONY_MAX_NUMBERS`      | Most numbers the deployment may own at once. Defaults to `50`.         |
| `TELEPHONY_DAILY_CALLS`      | Calls each user may place in any 24 hours. Defaults to `10`.           |
| `TELEPHONY_MAX_CALL_MINUTES` | Longest a call may last. Defaults to `60`.                             |

Separate Space IDs with commas. App-wide access includes Spaces created after deployment.

Twilio must reach the API at a public HTTPS and WSS origin: the API's public address, or the public ingress address when one is set (see [Webhooks on a private network](./self-host-webhooks.md)). Rakazo gives Twilio these routes itself, so there is nothing to configure in the Twilio Console for them:

| Route                                    | Used for                                                                   |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| `POST /api/phone-calls/events`           | Call status updates. Rejected unless Twilio's signature checks out.        |
| `POST /api/phone-calls/inbound`          | Answers calls to the deployment's numbers.                                 |
| `POST /api/phone-calls/events/take-over` | Joins a user to their call. Rejected unless Twilio's signature checks out. |
| `WS /api/phone-calls/media`              | The call's audio. Each call carries its own secret token.                  |

### Set up Twilio

1. Create a Twilio account and upgrade it. Trial accounts can only call numbers you have verified.
2. Copy the Account SID and Auth Token from the Console.
3. Create a Standard API key and copy its SID and secret.
4. Under Voice geographic permissions, allow only the United States and Canada. This is the operator's backstop against calls to expensive destinations, whatever Rakazo allows.

Rakazo buys each user a US number of their own when their first call is approved, and the operator's account pays for it: about $1.15 a month per number, plus Twilio's per-minute call charges. Release numbers you no longer need from the Twilio Console.

## Limits

- The deployment owns at most `TELEPHONY_MAX_NUMBERS` numbers. Once it reaches that, users without a number cannot place calls.
- Each user can place `TELEPHONY_DAILY_CALLS` calls in any 24 hours.
- Taking over rings a second phone, which Twilio charges as another call. A user's phone is rung at most three times during a call. A ring the user stops counts; one Twilio refuses does not.
- Twilio hangs up any call after `TELEPHONY_MAX_CALL_MINUTES`, even if Rakazo has stopped.

Only the person who placed the call can take over, stop ringing, message the AI, end the call or open its transcript. Other members of a shared chat see the call status.

Calls move to another API process when one restarts. With a single API process, a restart can end any live call. When first deploying takeover support, finish upgrading all API and worker processes before using it. An older API cannot answer the dial result and the call can end. An older worker can also reconnect the AI in place of a person.

These guard against a runaway bot, not against a determined user: deleting a chat also deletes its calls, so they no longer count toward the daily limit. For a hard spending ceiling, set usage triggers or a balance limit in your Twilio account.

## Privacy

Rakazo does not record call audio. Audio passes through the API to the user's voice connection while the call runs. When a user takes over, the transcript stops, and their phone number is passed to the provider without being stored. The transcript is kept with the call and shown in its thread; the bot reads it when the call ends.

## Test without placing a real call

Set `TELEPHONY_PROVIDER=emulator` in a development process. The emulator buys numbers and answers calls in memory, and speaks the same media socket format as Twilio, so tests can play both ends of a call. It opens no media socket of its own, so no call agent speaks unless a test connects one. It refuses to start when `NODE_ENV=production`.
