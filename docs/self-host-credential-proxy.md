# Optional credential proxy for bot shells

A credential proxy keeps API keys outside Rakazo and adds them to the HTTPS calls a bot's shell
makes, so the keys never reach the bot or its computer. The bot holds one agent credential, saved
in the vault as a [command variable](./bot-secrets.md#command-variables). The proxy decides which
APIs that credential reaches, can ask a person to approve a call first, and records every call.

[OneCLI](https://onecli.sh) is the provider. It is off unless the API and the worker set:

```dotenv
CREDENTIAL_PROXY_PROVIDER=onecli
# Optional: a self-hosted OneCLI API instead of https://api.onecli.sh
# CREDENTIAL_PROXY_BASE_URL=https://onecli.example.com
# Plaintext is refused unless the host is loopback, which only helps a local stack: a bot computer
# reaches its own loopback, not the API or worker's.
# CREDENTIAL_PROXY_ALLOW_INSECURE_HTTP=false
```

Bot computers must reach that API, which serves the setup, and its gateway, which carries the
calls. On a computer whose outbound network is limited, allow both.

Use one address that both the API or worker and every bot computer reach, normally an HTTPS
hostname. A loopback address such as `http://127.0.0.1:8080` is accepted at startup, but a bot in
the container or VM stacks resolves it to its own machine, so setup fails there and the command
runs without the proxy.

`CREDENTIAL_PROXY_ALLOW_INSECURE_HTTP` covers only that API address. The gateway a bot then sends
its calls through is the one OneCLI advertises in its response, and Rakazo does not check that URL,
so keep the gateway on HTTPS as well. Set the opt-in when the API itself speaks plain HTTP on a
network you trust.

There is no deployment-wide key: each person starts their own OneCLI agent session, so one
person's keys never reach another person's bots.

## Connecting a bot

In the owner's own chat, ask the bot to connect OneCLI. The bot calls `connect_credential_proxy`
and answers with a link and a short code. Open the link, sign in to OneCLI (or create an
account), check the code, pick the OneCLI vault, the services the bot may use and when the
session ends, and approve. A bot's computer can run at any hour, so pick **When I end it** to keep
the bot connected. A session with an end stops working then, and the bot says when that is; its
end can be changed in OneCLI while it is live. The session appears in OneCLI under the bot's
name, and the bot saves its token as `onecli-agent-credential` (`$ONECLI_AGENT_CREDENTIAL`) in
the vault its Space uses. A code lasts 15 minutes; if it expires, ask again. In a chat that has
read outside text (a web page, an email), the owner approves the connect step first, since
whoever approves the code decides where the bot's calls go.

The token of an agent session started in OneCLI another way can also be saved by hand as a
command variable under that name. Only an agent session's token (`oc_agent_...`) works; an API
key (`oc_key_...`) or an identity's auth key (`oc_auth_...`) is refused without being sent, and
connecting leaves it in place, telling the bot to ask the user to move it first.

Every bot that can use the item goes through the same OneCLI agent session. To keep some bots
out, limit the item to chosen bots in the Vault. To disconnect, end the session in OneCLI, which
stops its token. Removing the item only stops Rakazo giving it to new commands. After a session
ends, ask the bot to connect again: the new token replaces the saved one in place, so the bots
the item is limited to stay the same.

## What changes for a command

Before a bot's shell command runs on a Linux computer, Rakazo reads the credential with the other
command variables and adds OneCLI's settings: `HTTPS_PROXY` and `HTTP_PROXY`, `NO_PROXY` for
local addresses and OneCLI itself, and certificate paths for common tools (`SSL_CERT_FILE`,
`NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE` and others). The first command of a run on each
computer first runs OneCLI's setup, which writes OneCLI's certificate and the system ones under
`/tmp/onecli` and is skipped while they are there. The credential is redacted from what the bot
sees, like any command variable.

Rakazo also adds OneCLI's own settings for its CLI (`ONECLI_API_HOST`, `ONECLI_AGENT_TOKEN` and
others), unless the bot's command already has an `ONECLI_` variable besides the credential, such
as an owner's own `ONECLI_API_KEY` from the vault, the computer or a login profile. Then it adds
none of them, so an owner's own OneCLI settings are never mixed with the deployment's. The
command's shell checks this after its profile runs, and reads only variable names.

If OneCLI refuses the credential (its session ended, for one), cannot be reached, or its setup
fails, the command runs without it and the bot is told why. Before a command, Rakazo reads the
session again once its last read is a minute old or its end has passed, so a session ended during
a run is noticed within a minute. When OneCLI cannot be reached, or does not answer within 10
seconds, the commands of the next 15 seconds run without it at once rather than each waiting on
it. A paused session (what started it, such as the person who connected it, can no longer use its
vault) works again by itself once it can, so the bot is told not to connect again. The bot is
told its calls go through OneCLI when a run starts with the credential saved.

OneCLI Cloud's gateway is an HTTPS proxy, which `wget` and Python's `urllib` cannot use: their
calls fail or hang. `curl`, Node `fetch` and Python `requests` work, and the bot is told to use
them.

Not covered: the bot's browser, server-side tools such as `web_fetch` and `secret_request`, routine
checks that watch a command, a person's own computer, and computers with a native Windows shell.

## Trust

While it is connected, the HTTPS calls a bot's shell makes with clients that follow the proxy
settings go through OneCLI, which reads them to add keys and enforce its rules. It is not an egress
control: a client that ignores the settings, or a host in `NO_PROXY`, goes direct and OneCLI
neither sees nor records it. The setup downloads OneCLI's install script from the OneCLI API and
runs it on the computer. The bot can read its credential, as with any command variable, but the
credential works only through OneCLI, only for the services its session was given and under that
vault's rules, and OneCLI can end the session. Give each Space, or each limited item, a session
with only the services it needs.
