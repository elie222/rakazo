# Texted codes

When a bot signs in for someone and the site texts a one-time code, the bot asks for it with a
code card and waits. With texted codes, a small program on the person's own device (the _relay_)
reads the code from their messages and sends it in, so the card is answered without them. The
relay is told only which cards are waiting and for which site; it never sees the chat, and the
server never sees a text other than the one code it is sent.

The relay in [`examples/texted-code-relay`](../examples/texted-code-relay/README.md) reads texts
from a file, for trying the feature. A relay for a phone or computer reads its messages the same
way and follows the protocol below.

## Turning it on

Texted codes are a Labs feature: each person turns them on in Settings → Labs, then pairs a relay
in Settings → Vault → Texted codes. Pairing and turning codes on ask the person to confirm it's
them. Pairing shows a string once, for the relay's pair command; pairing again replaces the relay,
and **Disconnect** removes it with the senders it remembered. Leaving the Labs feature switches the
relay off.

## When a code is typed

A code card takes a texted code only when all of these hold:

- The run is waiting on the card, which is the person's own and at most 10 minutes old, in a Space
  nobody else uses.
- The person started the run with a message of their own (or its follow-up). Runs started by a
  routine, another bot, a group or an outside message are left to the person.
- A saved login was typed in full on the card's exact origin by the same run, at most 5 minutes
  before the card. A login typed over two pages counts when both pages were typed by that run on
  that origin within 5 minutes.
- The bot did nothing but sign in between the login and the card: page snapshots and up to three
  presses (clicks or Enter, at most two between the login's pages), and the card at most two
  minutes after the login. No other run used the bot's computer in between.
- The text came after the login and before now, on this server's clock; it was not used before;
  and the card has had no texted code yet. At most 6 codes an hour are typed for a person.

The relay sends a code typed for the site in the WebOTP form (`@host #123456` on the text's last
line) only for a card on that exact host. Another code is typed on its own only when the relay
remembers the sender for the card's site and this is the only card waiting. Otherwise the card
offers it: "Use texts from {sender} for {site}?" **Use** types it and remembers the sender for the
site; **Not now** drops it. A sender remembered for one site is never offered for another.

A text that looks like it could approve a payment or an account change is never typed: the relay
sends only a notice without the code, and the text is spent. The card stays open, for the person
or for the sign-in text that follows.

A card that can't take a code says why: another run is using the bot's computer, or the bot did
more than sign in. While a card that could take a code waits, the run keeps the bot's computer for
up to 10 minutes, so another run can't use it in between.

A code from a text, typed on its own or after **Use**, is typed into the page only while nothing
from outside the code's site has entered the run, by the same rule as a provider login (see
[When a provider login fills](external-credentials.md#when-a-provider-login-fills)). Otherwise
nothing is typed and the bot is told to ask the person for the code.

## Protocol (`tcr1`)

Pairing makes two keys: a 32-byte request key `Kreq` the relay signs with, and an Ed25519 key pair
whose public half the relay pins. The pairing string is
`tcr1.<relayId>.<base64url(Kreq)>.<base64url(server public key, raw 32 bytes)>`.

Requests carry `X-Tcr-Relay`, `X-Tcr-Ts` (Unix milliseconds, within two minutes of the server's
clock), `X-Tcr-Nonce` (16 random bytes, hex, never repeated) and
`X-Tcr-Sig = hex(HMAC-SHA256(Kreq, "tcr1 req\n" METHOD "\n" TARGET "\n" TS "\n" NONCE "\n" hex(SHA-256(body))))`,
where `TARGET` is the path and query. Any failure is the same `401`. A `200` answer is accepted
only if `X-Tcr-Sig`, base64url, is an Ed25519 signature of
`"tcr1 res\n" NONCE "\n" hex(SHA-256(body))` by the pinned key, and its JSON names the relay. A
relay sends at most 30 requests a minute.

- `GET /api/v1/texted-codes/armed?known=<digest>`: `{"relayId","userId","enabled","windows":[{"cardId","origin","since","until"}]}`,
  the cards waiting and when a text for each may have come. `digest` is
  `hex(SHA-256(the card ids the relay has, sorted, joined by "\n"))`. When it matches, the server
  holds the request for up to 25 seconds, until a card opens.
- `POST /api/v1/texted-codes/codes` with
  `{"cardId","code"?,"msgRef","senderId","messageTime","method","boundHost"?,"iframeHost"?,"flags":{"sensitive"}}`:
  `{"status":"filled"|"offered"}` or `{"status":"refused","reason"}`. `msgRef` is the relay's
  keyed hex digest of the text, so the server can refuse a text it saw before without learning
  it. `method` is `origin_bound` (with `boundHost`, and `iframeHost` for an embedded page) or
  `generic`. A sensitive text's notice has no `code`.

Test vectors, with `Kreq` = 32 bytes of `0x11` and the Ed25519 seed = 32 bytes of `0x22`:

- `POST`, `/api/v1/texted-codes/codes`, `TS` = `1767225600000`, `NONCE` = `ab` × 16, body
  `{"cardId":"card_1"}`: request signature
  `d94f3df68ba79bcd4cd51442b240cb75334a443277519d9d25cc08c75bfd1386`.
- Server public key `oJql9HpnWYAv-VX43C0qFKXJnSO-l_hkEn_5ODRVpPA`; the same nonce and the body
  `{"relayId":"tcr_example","userId":"user_1","status":"filled"}` sign as
  `rqCu8gvnNYLOK-qftlCZiw8XRtB-F3mAeWO1Uz3T-owI-a6jd_FkhpB1QuMIjI21znjhhNhV9C1Mws66ci2NBw`.
- The digest of cards `card_b` and `card_a` is
  `1c671d29de1cbb362a08116211ecd1f5f590a0f99e8fccd244c20e6caf4adeb1`.

## Storage

`texted_code_relays` holds one relay per person, its keys encrypted in `secrets`.
`texted_code_senders` holds the senders remembered for each site. `texted_code_uses` keeps each
text's `msgRef` and the card it went to for a day, and `texted_code_nonces` each request's
nonce for 10 minutes. While the person's relay is on, `run_login_fills` records which saved login
a run typed where, and `run_browser_acts` the kinds of steps it asked the page for (never what
they typed). A code is held encrypted, like a typed one, until the run reads it; an offered code
is deleted when the card is answered, dismissed or the run ends. No code is written to a message,
an event, an audit row, a notification or a log.
