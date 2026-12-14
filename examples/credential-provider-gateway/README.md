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

It listens on `127.0.0.1:8787` (change with `--port` and `--host`). On Linux, a Autobots running in
Docker can't reach the host's loopback: listen on the Docker bridge address instead, for example
`--host 172.17.0.1`.

## Connect Autobots

1. Set `AUTOBOTS_CREDENTIAL_PROVIDER_ORIGINS` on the API and the worker, then restart them:
   `http://127.0.0.1:8787`, or `http://host.docker.internal:8787` when Autobots runs in Docker.
2. In Settings → Vault → Credential providers, connect that origin and choose **Pair**. Copy the
   pairing string, run `node gateway.ts pair` in a second terminal and paste it. It is saved in
   `pairing.json`, readable only by you. `node gateway.ts unpair` forgets it.
3. **Refresh items** lists the example logins.

## Sign in with a bot

In a new conversation, ask a bot to sign in. These practice sites print their test
credentials on the page, so ask for your saved login:

- "Sign in at https://the-internet.herokuapp.com/login with my saved login." fills the practice
  login.
- "Sign in at https://authenticationtest.com/totpChallenge/ with my saved login." fills the login
  and types its authenticator code. First copy the email that page shows into `logins.json`.

`logins.example.json` holds the demo credentials these sites publish, not anyone's secrets. The
code step works only with that site's own authenticator key.

To see a refusal, set the practice login's `bots` to `["some-other-bot"]` in `logins.json` and
ask again: the login is still listed, but the gateway refuses the fill and nothing is typed.

## Save new logins

Start it with `node gateway.ts serve --saves` and choose **Refresh items** in Autobots. Logins a bot
then creates with `generate_secret` are added to `logins.json`, with a rule that lets that bot use
them on that site, instead of being saved in the vault. They are kept in plain text like every
other login here, so try this only with throwaway accounts.

## The logins file

- `logins`: each has an `id`, a `title`, its `fields` (`label`, `value`, `hidden` for password
  fields) and, to make authenticator codes, a base32 `totp` key.
- `allow`: each rule lets `bots` (a list of bot ids, or `"any"`) use one `login` on its `sites`.
  The catalog lists a login with the sites its rules name; a fill or code needs a rule for the
  login, the site and the bot.

Edits apply on the next request. Autobots reads the catalog again after 10 minutes, or at once with
**Refresh items**. Each request prints one audit line with its result and ids, never a value.

## What a real gateway adds

- Logins from an encrypted store, such as a password manager, and the pairing key in the
  system's keychain instead of files.
- Its own system user, so bots and other programs on the machine can't read its files or memory.
- Replay protection that survives restarts (the highest accepted timestamp, kept on disk), and
  rate limits per bot.
- An audit log kept where the person can review it.
