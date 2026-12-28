# External credential providers

A deployment can let people fill website logins from [1Password](#1password) directly or from
a gateway next to a password manager. Gateways answer signed requests over a private address.
In both cases the Rakazo vault keeps a reference to each item. A fill fetches the item's
current fields for one `browser_act` call. Rakazo never saves the login values or authenticator keys.

The model uses the same `list_secrets` entry and `fill_secret` and `fill_code` steps as for any
saved login. `list_secrets` shows `source: "provider"`, the field labels and, when the provider
makes the login's codes, `authenticatorCode: true`.

## Turning it on

Set `RAKAZO_CREDENTIAL_PROVIDER_ORIGINS` on the API and the worker. Entries are separated by
commas or spaces. Each entry is a provider ID (`1password`) or a gateway origin
(`http://` or `https://`, no path). Append `@userId+userId` to restrict an entry to specific people.

```
RAKAZO_CREDENTIAL_PROVIDER_ORIGINS=http://host.docker.internal:8080@user-id-1
```

Unset or empty disables new connections and fills. People can still disconnect a stored service
account. Removing an entry stops every fill through it once the API and worker have restarted.

Keep `MCP_STDIO_ENABLED` off on a deployment that uses a provider: stdio MCP servers run next to
the worker, which holds pairing keys and service account tokens.

## 1Password

1. Add `1password` to the allowed providers on both services and restart them. For example,
   `RAKAZO_CREDENTIAL_PROVIDER_ORIGINS=1password@user-id-1` enables it for one person.
2. In 1Password, create a dedicated vault such as **Shared with Rakazo**. Move only website
   logins your bots may use into it. The default Shared vault cannot be used with a service account.
3. [Create a service account](https://www.1password.dev/service-accounts/get-started) with
   **Read Items** on just that vault. Leave all other permissions off. Rakazo rejects tokens
   that list zero or multiple vaults and only calls read operations. Check the permissions in
   1Password since the vault list does not report write access.
4. Open **Settings → Vault → Credential providers → Connect** in your account, choose **1Password**
   if prompted, paste the service account token and confirm your identity. Use **Refresh items**
   to see changes immediately. You can also wait for the next catalog read.
5. To stop sharing, disconnect the provider and revoke its token in 1Password. To replace a token,
   disconnect and reconnect with the new one.

The API and worker use the 1Password SDK. The service account token and vault ID are encrypted
with the account's provider connection. An initial sync inspects eligible Login items in memory
to discover their built-in username and password fields and whether they have one supported
authenticator key. Later syncs inspect only new or changed logins. The saved catalog contains
titles, item IDs, HTTPS origins, field labels, code availability and revisions. Keep secrets
out of titles. Use at most 500 active website logins per vault.

Each fill checks that the item is still active and that the exact HTTPS origin still allows
autofill. Save URLs with an explicit `https://` prefix. Sites marked **Never** are excluded. The adapter computes codes using Rakazo's
authenticator support. Notes, custom fields, cards and other item types are excluded. New logins
created by bots are never written to 1Password.

## Gateways

To try it without a password manager, run the example provider in
[`examples/credential-provider-gateway`](../examples/credential-provider-gateway/README.md), which
serves practice logins from a file. To choose a shared Bitwarden or Vaultwarden collection in Settings, or configure
multiple accounts and read-write rules, see
[`examples/vaultwarden-credential-provider`](../examples/vaultwarden-credential-provider/README.md).

## Gateway settings

- **Credential providers → Connect**: a label and one of the allowed origins. At most two.
- **Pair**: makes a new 32-byte key and shows the pairing string once
  (`ecp1.<connectionId>.<userId>.<key>`), for the provider's pair command. It needs a recent
  identity confirmation.
- **Refresh items** reads the provider's catalog now: titles, sites, field labels and whether it
  makes the item's codes, never values. An item whose field labels differ only in case is left
  out. The catalog is also read on its own (see below).
- **Share logins** appears when the provider offers collections. Choose a collection and its
  bots in the account vault. The first grant requires recent identity confirmation. Until then
  only collection names are shown. This applies only to Spaces using the account vault.
  Disconnect and unpair to change the grant.
- **Disconnect** forgets the connection and its catalog, and removes the logins made from its
  catalog from the person's vaults. Run the provider's unpair command too.
- **Vault → New → Login from _provider_**: one catalog item and one of its HTTPS sites, for a
  login under a name of the person's choosing or at another of the item's sites. Its fields are
  the item's; visible ones are marked as seen by the bot.

These changes are recorded as security events.

## Logins from the provider's catalog

Every item a paired provider lists is a login in the vault without anyone saving it: the provider's
own policy decides what may be used. When a vault is read (Settings → Vault, the provider
settings, or a bot's `list_secrets`), each paired provider's catalog is read again if it was last
tried 10 minutes ago or more, answered or not. The read waits at most 3 seconds; a later answer is
applied when it arrives. When and whether a provider was last tried is kept with its saved catalog,
so the API and the worker share it, and a provider that is down is not asked on every read. The
catalog is never read on a timer.

An item no login points at gets one named from its title, filling at its first HTTPS site. It goes
when its item or its connection goes. A login the person saved, or renamed or noted since, keeps its
name, site and note, and stays when its item goes, where its fills fail closed. Every login's
fields and code follow the catalog. A change sends the person's open vault screens a content-free
signal, and they read the vault again.

A vault is mirrored only when a catalog was saved again or a connection added or removed since that
vault was last mirrored; a read that finds it in step opens none of its logins. What each vault was
last mirrored from is kept as one more encrypted account-level row beside the catalogs (see
Storage), so it needs no column of its own.

## A bot's new logins

When a paired provider's catalog says it takes new logins (`saves: true`), a login a bot creates
with `generate_secret` goes to that provider instead of the vault. The provider stores it and
answers with its new item; the vault keeps a provider login pointing at that item, as it does for
any other, and Rakazo keeps no copy of the values. With more than one such provider, the first
paired one is used. The call is approved like any other `generate_secret` call; the provider
decides which bots may use the login afterwards.

If the provider can't save it, nothing is saved and the bot is told not to create the account
with it. A login a bot saves from a login card, and a password also kept as a command variable,
still go to the vault: the person typed the one and the bot's shell needs the other.

## When a provider login fills

A provider login fills under the same rules as a login saved in the vault. Before the call is
gated and again at the fill, Rakazo checks only that the login's connection is the run user's,
paired and still allowed for them, and that the bot itself fills it rather than a helper. Who
started the run, whether the Space is shared and what the run has read are left to the approval
mode, as for every other call.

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
connection, site and a reason such as `credential_provider_not_connected`, `_helper`,
`_with_purchase`, `_no_code` or the provider's refusal. Never a value.

## What a bot can see

The value is typed into the browser on the bot's computer. That browser, the bot's shell commands
(including background processes and files left by earlier runs), other bots on the same Team
computer and the computer's Shell tab all run as the same Linux user, and can read the filled
field or the submitted form through the browser's debugging port, the screen or the browser's
files. A fill from a credential provider is therefore no more secret from a bot that can run code
on its computer than a login saved in the vault.

Every item the provider lists is a login the person's bots can fill, so the provider decides what
is shared. Point it at a vault or collection kept for Rakazo, holding only the logins bots should
use, rather than the whole password manager.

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
(with an empty item and origin), `fill`, `code` or `save` (with an empty item). Everything else, every non-200
included, is a failure. The client sends no redirect-following request, reads at most 64 KB and
waits at most 20 seconds for catalogs and shared collection reads, 10 seconds otherwise.

- `GET /v1/catalog`: payload
  `{"items":[{"id","title","urls","fields":[{"label","hidden"}],"revision","code"?}]}`, with
  `code: true` when the provider makes the item's authenticator codes, and `"saves": true` beside
  `items` when it takes new logins. At most 500 items, and the
  answer must fit the 64 KB read, so a provider with more lists only those that fit. An item id is
  opaque to the client: 1 to 128 letters, digits, `_` or `-`, in the provider's own form.
- A read-only provider may return `{"items":[],"sharing":{"choices":[{"id","name"}]}}` on
  discovery. One signed `POST /v1/collection` with `{"collectionId","bots"}` selects a listed
  collection. IDs follow the item ID format. Bots are an array of 1–100 bot IDs or `"any"`.
  These IDs travel in the signed request body, so use a private transport. The encrypted
  catalog response and later reads include `"sharing":{"selected":{"id","name"},"bots":...}`
  alongside the items. The provider enforces this selection on every read, accepts retries
  of the same selection and refuses changes or saves for this pairing. If the response is
  lost, retry **Share logins** with the same selection. A refresh cannot authorize it.
- `POST /v1/fill` with `{"requestId","userId","botId","runId","itemId","origin"}`: payload
  `{"fields":[{"label","value","hidden"}],"itemId","origin","requestId"}`. The client types nothing
  unless the item, site and request match and the labels and hidden flags are exactly the saved
  login's.
- `POST /v1/code` with the same body: payload `{"code","validUntil","itemId","origin","requestId"}`,
  a 6 to 8 digit code and the Unix millisecond time it stops being valid. The client types nothing
  unless the item, site and request match and the code is still valid.

- `POST /v1/save`, only when the catalog says `saves`, with
  `{"botId","login","origin","requestId","runId","userId"}`: payload `{"itemId","requestId","code"?}`.
  `login` is `base64url(IV ‖ AES-256-GCM(Ksave, JSON) ‖ tag)` of
  `{"fields":[{"label","value","hidden"}],"title"}`, with a random 12-byte IV, `Ksave` derived
  like `Kenc` with info `ecp1 save`, and `AAD = "save-req\n" connectionId "\n" origin "\n" requestId`.
  The provider keeps the login for that site and answers with its item id, which its catalog lists
  from then on; the client saves nothing unless the request id matches.

Test vectors: `packages/adapters/src/credential-providers/ecp1-vectors.json`. Saving is checked
against the example gateway.

## Storage

No table of its own: connections (`credential-provider:<id>`, with the pairing key or service account access), catalogs (the items
the provider last listed, when it last answered and when it was last tried) and what each vault
was last mirrored from are encrypted account-level rows in `secrets`.
For a collection shared with specific bots, `vault_credentials.providerBotIds` restricts
visibility and use across present and future Spaces. An empty array imposes no extra limit.
A provider login is a `vault_credentials` login whose encrypted value is `{"external":{...}}`: the
connection, the item id, the field labels, whether the provider makes its codes, and whether it was
made from the catalog. Reveal shows no fields for it, and the vault editor cannot replace it with
typed values.
