# External credential providers

A deployment can let people fill website logins from a password manager they run themselves,
without saving the passwords in Rakazo. A small gateway next to the password manager (the
_provider_) answers signed requests over a private address. The vault keeps a _reference_ to one
of the provider's items, and a fill fetches the item's fields for one `browser_act` call. Nothing
of the value is stored, not even for the rest of the run. A provider can also make the item's
authenticator codes from a key it keeps, which never leaves it.

The model uses the same `list_secrets` entry and `fill_secret` and `fill_code` steps as for any
saved login. `list_secrets` shows `source: "provider"`, the field labels and, when the provider
makes the login's codes, `authenticatorCode: true`.

## Turning it on

Set `RAKAZO_CREDENTIAL_PROVIDER_ORIGINS` on the API and the worker. Entries are separated by
commas or spaces; each is an origin (`http://` or `https://`, no path), optionally bound to
people with `@userId+userId`:

```
RAKAZO_CREDENTIAL_PROVIDER_ORIGINS=http://host.docker.internal:8080@user-id-1
```

Unset or empty hides the feature. People see it only when an entry names them (or names no one).
Removing an entry stops every fill through it at once.

Keep `MCP_STDIO_ENABLED` off on a deployment that uses a provider: stdio MCP servers run next to
the worker, which holds the pairing keys.

To try it without a password manager, run the example provider in
[`examples/credential-provider-gateway`](../examples/credential-provider-gateway/README.md), which
serves practice logins from a file.

## Settings

- **Credential providers → Connect**: a label and one of the allowed origins. At most two.
- **Pair**: makes a new 32-byte key and shows the pairing string once
  (`ecp1.<connectionId>.<userId>.<key>`), for the provider's pair command. It needs a recent
  identity confirmation.
- **Refresh items** reads the provider's catalog now: titles, sites, field labels and whether it
  makes the item's codes, never values. An item whose field labels differ only in case is left
  out. The catalog is also read on its own (see below).
- **Disconnect** forgets the connection and its catalog, and removes the logins made from its
  catalog from the person's vaults. Run the provider's unpair command too.
- **Vault → New → Login from _provider_**: one catalog item and one of its HTTPS sites, for a
  login under a name of the person's choosing or at another of the item's sites. Its fields are
  the item's; visible ones are marked as seen by the bot.
- **Vault → New → Login → Save in _provider_**: a new login sent to a provider that saves
  logins, instead of saved in the vault (see below).
- **Bot settings → Make this a login bot** (see below).

These changes are recorded as security events.

## Saving a login in the provider

A provider may also take new logins. When it answers the save probe, Vault → New → Login offers
**Save in** with the vault and each such provider, and **Bot**: any login bot, or one of the
person's login bots in this Space, for the provider's policy. Sending needs a recent identity
confirmation, and only the signed-in person sends: no tool, routine or run reaches it.

The values go in one request sealed under a key of their own (see the protocol below) and are not
kept by Rakazo, not even encrypted. The provider holds the request until its owner approves it on
the provider's own machine, where it shows the same short code Rakazo shows with the request, or
until it expires. Rakazo keeps one encrypted account-level row per save, with its title, site,
bot, code and state, never a value. While someone has the save open, Rakazo checks how it stands
every few seconds and asks the provider at most every 10 seconds; opening the vault asks about
its waiting saves within a 3 second wait. A provider that no longer knows a request
leaves it pending until it would have expired. Once the provider says it is saved, Rakazo reads
the catalog at once, so the vault gets the login the way it gets every listed item. Ended saves
are forgotten an hour later, and disconnecting forgets a connection's saves. A person may have 3
saves waiting and send 10 an hour. The request and how it ended are recorded as
`credential.created` and `credential.changed` events with `kind: credential_provider_save`.

## Logins from the provider's catalog

Every item a paired provider lists is a login in the vault without anyone saving it: the provider's
own policy decides what may be used. When a vault is read (Settings → Vault, the provider
settings, or a bot's `list_secrets`), each paired provider's catalog is read again if it was last
tried 10 minutes ago or more, answered or not. The read waits at most 3 seconds; a later answer is
applied when it arrives. When and whether a provider was last tried is kept with its saved catalog,
so the API and the worker share it, and a provider that is down is not asked on every read. A
bot's own list asks a provider only when the bot is a strict login bot, the only kind its logins
fill on. The catalog is never read on a timer.

An item no login points at gets one named from its title, filling at its first HTTPS site. It goes
when its item or its connection goes. A login the person saved, or renamed or noted since, keeps its
name, site and note, and stays when its item goes, where its fills fail closed. Every login's
fields and code follow the catalog. A change sends the person's open vault screens a content-free
signal, and they read the vault again.

A vault is mirrored only when a catalog was saved again or a connection added or removed since that
vault was last mirrored; a read that finds it in step opens none of its logins. What each vault was
last mirrored from is kept as one more encrypted account-level row beside the catalogs (see
Storage), so it needs no column of its own.

## When a provider login fills

Before the call is gated and again at the fill, all of these must hold:

1. The login's connection is the run user's, paired, and still allowed for them.
2. The run is one the user started themselves, as approvals count it: their message, their
   follow-up, the end of their call, or a run of one of their saved routines. As for the personal
   calendar, a routine run counts only with the saved routine it ran for. Runs from channels,
   team chat, email, other bots, webhooks, helpers and group chats never fill.
3. The Space is not shared with other people.
4. The bot is a strict login bot now, and this run offers none of the tools a login bot has off.
5. Nothing from outside the login's own sites has entered the run: no message from someone else,
   no change a routine's trigger read (an MCP event, a changed page), no earlier turn's tool
   result that the run replays from its thread (the rule that starts such a run as one that read
   outside content; replayed results don't say which site they came from, so any of them counts,
   a sign-in's own pages included), no page the page tools read on another site or on one the run
   never saw (a failed step can show a dialog of the page left open), no result of a tool that
   reads outside text (a connector or MCP read such as chat history, a fetched or searched page,
   email, files, the screen, another bot), no read of earlier messages with
   `read_history` or `search_history`, which return what replay would and reach past a cleared
   conversation, and nothing a tool marks as outside content itself, such as recalled memory, a
   reflection, or a saved page's source or titles, which an earlier run may have filled from
   another site. Pages the page tools read on the login's site or one of its other sites don't
   count, since every sign-in reads the site it signs in to. Nor does a `find_tool` call that
   found only built-in tools, exactly as the run offers them; one that found anything else (a
   connector's or MCP server's tool, a paid service, an app to connect) does. Which sites each
   page read came from, which `find_tool` calls found only built-in tools, and whether a tool
   marked outside content, is kept with the run's paused turn, so an approved call that resumes
   later still knows them; a call whose results are not known counts as outside content, and a
   call refused before it ran read nothing. Once outside content entered the run, its fills are
   refused and the bot is told to ask the user to sign in with `request_takeover`, or to clear
   the conversation and send the request again: a new run in the same thread would replay what
   was read. A bot that is not a strict login bot is told that instead, since clearing would not
   help it.
6. The bot's saved state has not reached the model in this run: its durable memory, scratchpad,
   recalled memories, task board, saved skills or a compacted summary of earlier history, whether
   loaded with the run or read with `scratchpad_list`, `skill_read` or `task_catalog`. Earlier runs
   may have written them from outside content, and they no longer say so. A login bot that fills
   provider logins keeps none of these.

A provider login asks for no approval of its own: the call is gated like any other `browser_act`
call. A call fills one provider login, and a call that signs in and also completes a purchase or
types a saved card is refused.

`fill_code` with a provider login asks the provider for the current code under the same checks. A
login whose provider makes no codes is refused before the gate, a code past its `validUntil` is
not typed, and codes stop after a site keeps asking for them, as with a saved key.

A provider login's values are hidden from the model's view of the run that filled them only:
Rakazo keeps no copy, so a later run cannot recognize them. Fill only fields a site does not
show back after sign-in.

Any failure types nothing: the call reports "This login could not be loaded from its provider" and
the bot is told to ask the user to sign in themselves with `request_takeover`. The provider's
fields must carry exactly the saved labels (case included) and hidden flags.

Every fill is a `credential.revealed` security event with `kind: credential_provider_fill` (or
`credential_provider_code`), the run, bot, connection and site, and the result `provided`: the
value was handed to the page browser, which types it only on the saved site's page. Every refusal,
before the gate or at the fill, is a denied `browser_act` call in the audit log, with the stage,
connection, site and a reason such as `credential_provider_not_owner_started`, `_shared_space`,
`_outside_content`, `_not_strict`, `_not_connected`, `_with_purchase`, `_no_code` or the
provider's refusal. Never a value.

## Strict login bots

The value is typed into the browser on the bot's computer. That browser, the bot's shell commands
(including background processes and files left by earlier runs), other bots on the same Team
computer and the computer's Shell tab all run as the same Linux user, and can read the filled
field or the submitted form through the browser's debugging port, the screen or the browser's
files. Fills from a credential provider are therefore not secret from a bot that can run code on
its computer.

**Make this a login bot** narrows this in one step. It needs the bot's own Private computer, run
by this server itself (other computer providers follow once deleting a home is proven to leave
nothing behind there), and a Space nobody else uses, and the bot must be idle (a new bot's intro
question may still be waiting for its answer: it is offered only `ask_user` and `update_bot`, and
the answer starts it over with the bot's settings at that time). It turns off every
tool that runs code, writes files or shows a screen (`shell`, `write_file`, `render_plot`,
`computer_act`, `computer_observe`, `launch_app`, `open_path`, `user_computer_*`,
`skill_create`, `skill_update`, `add_mcp_server`, `run_subagent`, `generate_image`,
`generate_video`), destroys the computer, deletes its home, starts it from an empty home and
records which computer and home it was. If the computer can't start again afterwards, its files
are already cleared and its tools turned off, and it is not a login bot until this is tried again.
A fill is refused once the bot is on another computer, a different set of tools is turned off, any
of those tools ran on it since, or its home is one saved before it was made a login bot (saved
before the home was deleted). Make it a login bot again to continue.

Turning a tool back on and off again without using it keeps the bot a login bot: the set of
tools turned off is the same, and none of them ran. A run that ran code or wrote files with it
while it was on ends it, and so does a helper's, since a helper's runs are the bot's own. A look
at the screen with `computer_observe` leaves nothing on the computer, so it does not.

Stopping, sleeping and restarting the computer keep it a login bot, and so do Reset, Recover and
an image update: each keeps or restores only the home saved since it was emptied, into which
nothing that runs code has written.

A login bot does not change who can use the browser's signed-in session afterwards. The person's
own direct use of the computer (taking control of the screen, the Shell tab, uploading files) is
not prevented and leaves no lasting record a fill could check; in a Space nobody else uses, that
person is the login's owner.

## Protocol (`ecp1`)

Both sides share a 32-byte key `K`. HKDF-SHA256 derives `Kreq` (info `ecp1 req`) and `Kres`
(`ecp1 res`) with an empty salt, and a per-request `Kenc` (`ecp1 enc`) salted with the request
nonce's 16 raw bytes.

Requests carry `X-Ecp-Connection`, `X-Ecp-Ts` (Unix milliseconds), `X-Ecp-Nonce` (16 random
bytes, base64url without padding) and
`X-Ecp-Sig = hex(HMAC-SHA256(Kreq, "req\n" METHOD "\n" PATH "\n" TS "\n" NONCE "\n" hex(SHA-256(body))))`.

A `200` answer is accepted only if
`X-Ecp-Sig = hex(HMAC-SHA256(Kres, "res\n" NONCE "\n" STATUS "\n" hex(SHA-256(body))))` verifies,
and its JSON echoes `v: 1`, the connection, the user, the nonce and `status: "ok"`. Its `payload` is
`base64url(IV ‖ AES-256-GCM(Kenc, JSON) ‖ tag)` with a random 12-byte IV and
`AAD = kind "\n" connectionId "\n" itemId "\n" origin "\n" nonce`, where `kind` is `catalog`
(with an empty item and origin), `fill` or `code`. Everything else, every non-200
included, is a failure. The client sends no redirect-following request, reads at most 64 KB and
waits at most 10 seconds.

- `GET /v1/catalog`: payload
  `{"items":[{"id","title","urls","fields":[{"label","hidden"}],"revision","code"?}]}`, with
  `code: true` when the provider makes the item's authenticator codes. At most 500 items, and the
  answer must fit the 64 KB read, so a provider with more lists only those that fit. An item id is
  opaque to the client: 1 to 128 letters, digits, `_` or `-`, in the provider's own form.
- `POST /v1/fill` with `{"requestId","userId","botId","runId","itemId","origin"}`: payload
  `{"fields":[{"label","value","hidden"}],"itemId","origin","requestId"}`. The client types nothing
  unless the item, site and request match and the labels and hidden flags are exactly the saved
  login's.
- `POST /v1/code` with the same body: payload `{"code","validUntil","itemId","origin","requestId"}`,
  a 6 to 8 digit code and the Unix millisecond time it stops being valid. The client types nothing
  unless the item, site and request match and the code is still valid.

### Saving a login

Optional: a provider that does not save answers anything but a `200` to these, and Rakazo offers
no save in it.

- `GET /v1/save`, the probe: payload `kind` `save`, empty item and origin,
  `{"maxPending","ttlMs","v":1}`.
- `POST /v1/save` with `{"payload","requestId","userId"}`. `requestId` is 1 to 64 letters, digits,
  `_` or `-` (Rakazo sends 22). `payload` is `base64url(IV ‖ AES-256-GCM(Ksreq, JSON) ‖ tag)` with
  a random 12-byte IV, `Ksreq` derived from `K` like `Kenc` but with info `ecp1 save req`, and
  `AAD = "save-req\n" connectionId "\n/v1/save\n" TS "\n" NONCE "\n" requestId`, with this
  request's own `X-Ecp-Ts` and `X-Ecp-Nonce`. Its JSON is
  `{"bot","fields":[{"hidden","label","value"}],"note"?,"origin","otp"?,"title","url"?}`: `bot` is
  a bot id or `*` for any login bot; 1 to 8 fields, where the first visible one is labelled
  `username` and the first hidden one `password`, and the others keep their own labels; `otp` is an
  `otpauth://totp/` URI. The title, labels and values hold no control characters. Rakazo sends it
  with sorted keys and resends the same bytes. A provider may refuse with a `400` what it cannot
  store, such as a label it keeps for itself.
- `GET /v1/save/<requestId>`: the save's status, or a `403` for a request it does not know.

Both answers carry the status as a payload of `kind` `save` with the request id in the item slot
and an empty origin: `{"requestId","saveId","state","expiresAt"?,"itemId"?,"fields"?,"code"?}`.
`state` is `pending`, `saved`, `rejected` or `expired`; `saveId` is the 8-character code (`a` to
`z`, `2` to `7`) the provider shows its owner with the request; `expiresAt` is the Unix millisecond
time a pending request expires. A saved one adds the new `itemId`, its `fields` (labels and hidden
flags in the order sent) and `code: true` when the provider makes its codes; the catalog lists the
item from then on. The same `requestId` with the same JSON answers the existing status; with
other JSON it is a `409`. A `404` means the provider does not save, a `429` that too many saves are
waiting. Ask about one save at most every 10 seconds.

Test vectors: `packages/adapters/src/credential-providers/ecp1-vectors.json`, and
`ecp1-save-vectors.json` beside it for saving.

## Storage

No table of its own: connections (`credential-provider:<id>`, with the key), catalogs (the items
the provider last listed, when it last answered and when it was last tried), strict login bot
records, what each vault was last mirrored from and saves sent to a provider are encrypted
account-level rows in `secrets`.
A provider login is a `vault_credentials` login whose encrypted value is `{"external":{...}}`: the
connection, the item id, the field labels, whether the provider makes its codes, and whether it was
made from the catalog. Reveal shows no fields for it, and the vault editor cannot replace it with
typed values.
