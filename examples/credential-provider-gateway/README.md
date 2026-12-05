# Example credential provider

A small gateway for trying [external credential providers](../../docs/external-credentials.md)
end to end without a password manager. It serves logins from a JSON file in plain text, so use it
only with practice logins, never real passwords. It needs Node 24 or newer and nothing else.

## Run it

```sh
cd examples/credential-provider-gateway
cp logins.example.json logins.json
node gateway.ts serve
```

It listens on `127.0.0.1:8787` (change with `--port` and `--host`). On Linux, a Rakazo running in
Docker can't reach the host's loopback: listen on the Docker bridge address instead, for example
`--host 172.17.0.1`.

## Connect Rakazo

1. Set `RAKAZO_CREDENTIAL_PROVIDER_ORIGINS` on the API and the worker, then restart them:
   `http://127.0.0.1:8787`, or `http://host.docker.internal:8787` when Rakazo runs in Docker.
2. In Settings → Vault → Credential providers, connect that origin and choose **Pair**. Copy the
   pairing string, run `node gateway.ts pair` in a second terminal and paste it. It is saved in
   `pairing.json`, readable only by you. `node gateway.ts unpair` forgets it.
3. **Refresh items** lists the example logins.

## Sign in with a bot

Open a bot's settings and choose **Make this a login bot** (it needs the bot's own Private
computer). Then, in a new conversation, ask it to sign in. These practice sites print their test
credentials on the page, so ask for your saved login:

- "Sign in at https://the-internet.herokuapp.com/login with my saved login." fills the practice
  login.
- "Sign in at https://authenticationtest.com/totpChallenge/ with my saved login." fills the login
  and types its authenticator code. First copy the email that page shows into `logins.json`.

`logins.example.json` holds the demo credentials these sites publish, not anyone's secrets. The
code step works only with that site's own authenticator key.

To see a refusal, set the practice login's `bots` to `["some-other-bot"]` in `logins.json` and
ask again: the login is still listed, but the gateway refuses the fill and nothing is typed.

## Save a login from Rakazo

In Settings → Vault → New → Login, pick this provider under **Save in** and the bot that may use
the login, fill it in and choose **Send to** the provider. Rakazo shows a short request code and
waits. In a second terminal:

```sh
node gateway.ts pending
node gateway.ts approve <code>
```

`approve` shows the login's title, site, username and bot, never the password, and asks before it
adds the login and a rule for that bot and site to `logins.json`. `reject <code>` turns it down.
Rakazo's page shows the result within seconds, and the login appears in the vault. A request waits
15 minutes in `saves.json`, in plain text like the logins file.

## The logins file

- `logins`: each has an `id`, a `title`, its `fields` (`label`, `value`, `hidden` for password
  fields) and, to make authenticator codes, a base32 `totp` key.
- `allow`: each rule lets `bots` (a list of bot ids, or `"any"`) use one `login` on its `sites`.
  The catalog lists a login with the sites its rules name; a fill or code needs a rule for the
  login, the site and the bot.

Edits apply on the next request. Rakazo reads the catalog again after 10 minutes, or at once with
**Refresh items**. Each request prints one audit line with its result and ids, never a value.

## What a real gateway adds

- Logins from an encrypted store, such as a password manager, and the pairing key in the
  system's keychain instead of files.
- Its own system user, so bots and other programs on the machine can't read its files or memory.
- Replay protection that survives restarts (the highest accepted timestamp, kept on disk), and
  rate limits per bot.
- An audit log kept where the person can review it.
- Saves approved in the password manager or on the machine's own screen, and written into the
  encrypted store.
