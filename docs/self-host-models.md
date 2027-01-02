# Models

Choose the deployment's default model, connect local or OpenAI-compatible servers, and configure
approvals, media generation and voice.

English | [简体中文](./zh-CN/self-host-models.md)

## Deployment model

The deployment model is used by anyone who has not connected a model of their own. `PI_DEFAULT_PROVIDER`
picks the provider and `PI_DEFAULT_MODEL` the model:

| `PI_DEFAULT_PROVIDER`  | Key                  | Default model                |
| ---------------------- | -------------------- | ---------------------------- |
| `openrouter` (default) | `OPENROUTER_API_KEY` | `anthropic/claude-haiku-5.5` |
| `anthropic`            | `ANTHROPIC_API_KEY`  | `claude-sonnet-5`            |
| `deepseek`             | `DEEPSEEK_API_KEY`   | `deepseek-flash`             |
| `digitalocean`         | `DIGITALOCEAN_TOKEN` | `kimi-k2.6`                  |

Pick a vision-capable model so screenshot computer tools stay available.

A provider that authenticates from the host needs no key: for Amazon Bedrock with an ECS task,
IRSA or EC2 instance role, opt in with `PI_DEFAULT_CREDENTIALS=host` and set
`PI_DEFAULT_PROVIDER=amazon-bedrock`, `PI_DEFAULT_MODEL` and `AWS_REGION`. With an instance
role, keep [restricted computer egress](./self-host-docker-computers.md#restricted-computer-egress) on so bot computers
cannot read the role's credentials from the metadata endpoint.

Google Vertex works the same way with `PI_DEFAULT_PROVIDER=google-vertex`, using the host's
application default credentials (`GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`,
`GOOGLE_CLOUD_LOCATION`). Runs on host credentials are billed to that cloud account.

On a server only you use, the deployment model can also run through the
[Claude Code CLI](#claude-code-cli) signed in on the host.

The Compose files also pass the standard provider key variables the agent runtime reads itself
(`OPENAI_API_KEY`, `GEMINI_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY`, `XAI_API_KEY` and others) to
the API and worker, for models that have no stored credential.

### Default for everyone

[Server admins](./self-host-accounts.md#server-admin-setup) can set the deployment model in **Settings → General → Open admin → Server defaults**. Choose a provider, paste the key and pick the model.
For **OpenAI-compatible**, enter the server URL, the exact model ID and an optional API key.
The [same endpoint restrictions](#openai-compatible-connections) apply as for personal connections.
Changing the server URL discards the saved key. Enter a new one if the new server needs it.

The saved choice replaces `PI_DEFAULT_PROVIDER` and `PI_DEFAULT_MODEL` for everyone without a model of
their own, from their next run and without a restart; **Default** goes back to the environment's.
The key is stored encrypted, is never shown again, and is redacted from run output like the
environment's. Each change is recorded in the security audit log.

`RAKAZO_MODEL_PROVIDER_ALLOWLIST` applies to it like any connection an account makes: a provider
the list leaves out is not offered, and a saved one stops serving and the environment's model
applies again. Deployments with model credits always run on the operator's own connection, so the
block is not offered there and a saved choice is ignored. Calls the operator pays for, such as the
deployment's approval checker, keep using the environment's keys. Messaging apps with open signup
are turned on at startup only when the environment configures a model.

`RAKAZO_LIVE_MODEL_CATALOG=off` (or `false`, `0`, `no`) disables provider and Codex live catalog probing; the default is on, and an unrecognized value stops the API at startup.

### DigitalOcean models

DigitalOcean serverless inference runs models from several makers through one DigitalOcean API
token. With `PI_DEFAULT_PROVIDER=digitalocean`, the deployment model uses `DIGITALOCEAN_TOKEN`, the
same token as [DigitalOcean computers](./self-host-sandbox-providers.md#digitalocean-computers)
and Action Gateway. People can also connect DigitalOcean in **Settings → Models** with their own
token, and the model list comes from their account.

## Approvals

Approvals have three modes in **Settings → Approvals**: Never ask skips ordinary approval prompts, Auto lets an
approval model pass actions that fit the request, and Ask asks before any change. A space starts
in Auto, which asks like Ask until an approval model is available. Each
person can allow or block single tools and sites in every mode, and a space can customize its
approvals apart from the account.
All modes still enforce block rules and safety checks. Purchases always require a person's approval;
unattended runs that cannot request approval refuse them.

In **Settings → Models → Approval model**, each user can select a model
from an existing connection and add ordered backups, independently of their main model. Personal
connections use their own credentials; hosted calls follow the same Rakazo credit rules as chat.
Backups are tried only when a checker fails. An explicit ask, including an uncertain decision,
still requires a person.

The deployment checker remains the default when no approval model is selected. For OpenRouter
Jev, set `RAKAZO_AUTO_REVIEW_PROVIDER=openrouter` and
`RAKAZO_AUTO_REVIEW_MODEL=typesafe/jev-1.14`; it uses `OPENROUTER_API_KEY` and the Decisions API.
TypeSafe direct remains available through `RAKAZO_AUTO_REVIEW_PROVIDER=jev` and
`TYPESAFE_API_KEY`. Core runs without either hosted service.

With TypeSafe, `RAKAZO_AUTO_REVIEW_MODEL` defaults to `jev-latest`, and
`RAKAZO_AUTO_REVIEW_MIN_CONFIDENCE` (0 to 1) is the confidence below which Auto asks the person
instead. Unset, each decision model uses its own calibrated floor (`0.5` for Jev). `RAKAZO_AUTO_REVIEW_TIMEOUT_MS` (200 to 30000, default `10000`) bounds each
check.

## Local models

To use an operator-controlled OpenAI-compatible server such as Ollama, LM Studio, llama.cpp, or
MLX, list its model IDs and an endpoint that both the API and worker processes can reach:

```env
RAKAZO_LOCAL_MODELS=qwen3:4b,llama3.1:8b,qwen3-vl
RAKAZO_LOCAL_MODELS_URL=http://127.0.0.1:11434/v1
# Optional: key for a server that requires one, sent as the bearer token.
RAKAZO_LOCAL_MODELS_API_KEY=
RAKAZO_LOCAL_CONTEXT_WINDOW=32768
RAKAZO_LOCAL_MAX_TOKENS=4096
# Optional: model ids on this endpoint that accept images (screenshot computer tools).
RAKAZO_LOCAL_VISION_MODELS=qwen3-vl
# Optional: model ids on this endpoint that accept OpenAI-style reasoning_effort.
RAKAZO_LOCAL_REASONING_MODELS=qwen3:4b
# Optional: prompt tokens per minute the server accepts (a rate-limited key or quota).
RAKAZO_LOCAL_TOKENS_PER_MINUTE=200000
# Optional: off when the server does not cache prompts.
RAKAZO_LOCAL_PROMPT_CACHE=off
```

To show friendly names in model pickers and role settings, replace the comma-separated list
with a single-quoted JSON array. Keep every model in the same order. Omit `name` to show its ID.

```env
RAKAZO_LOCAL_MODELS='[{"id":"qwen3:4b","name":"Qwen 3 4B"},{"id":"llama3.1:8b"},{"id":"qwen3-vl","name":"Qwen 3 Vision"}]'
```

Use the original IDs in all other settings. Restart the API and worker together after changing
the list. Older versions require the comma-separated list, so restore it before rolling back.

Set `RAKAZO_LOCAL_MODELS_API_KEY` when the server requires a key, such as LiteLLM, vLLM started
with `--api-key`, or a company gateway. Every request to `RAKAZO_LOCAL_MODELS_URL` then sends it as
`Authorization: Bearer`; unset, requests carry the placeholder `local`. Like the other deployment
keys, it stays on the API and worker and is redacted from run output. Use HTTPS unless the network
is trusted. To make a local model the deployment model, set `PI_DEFAULT_PROVIDER=local`,
`PI_DEFAULT_MODEL` to one of `RAKAZO_LOCAL_MODELS` and `PI_DEFAULT_CREDENTIALS=host`.

A model in `RAKAZO_LOCAL_REASONING_MODELS` offers thinking levels and sends the chosen level as
`reasoning_effort` (`medium` by default, `none` when thinking is off). Other local models never
receive the field.

`RAKAZO_LOCAL_MAX_TOKENS` is the output limit sent with every request to a local model, unless the
connection sets its own max-tokens value. It never exceeds a quarter of
`RAKAZO_LOCAL_CONTEXT_WINDOW`, so the prompt keeps the rest; a higher limit leaves less room for the
prompt, so long chats are compacted sooner.

A server behind a rate-limited key (a free tier, an organisation token quota) often answers `429`
with a fixed `Retry-After` of a minute, so each rejected call costs a minute. Set
`RAKAZO_LOCAL_TOKENS_PER_MINUTE` to the server's prompt-token limit and Rakazo paces calls to the
local provider under it with a sliding one-minute window, waiting only as long as the window needs.
The estimate is calibrated against the prompt tokens the server reports. Leave some headroom if
other clients share the key; a `429` that still happens keeps the usual `Retry-After` handling.
Unset, calls are sent as soon as they are ready. Like the other token limits, a value that is not
a positive integer is rejected when the local provider is configured.

Rakazo keeps a run's earlier messages unchanged between calls so a server's prompt cache keeps
hitting, and trims old page state only when that saves more than the cache would. A new message in
the same chat starts with the previous turn exactly as it was sent, so the cache carries over
between turns too. A server without
prompt caching (several hosted gateways and confidential-compute endpoints report no cached
tokens) gets nothing from that, and old page snapshots are only sent again on every call. Set
`RAKAZO_LOCAL_PROMPT_CACHE=off` to declare this: stale page state is then trimmed once about 3,000
tokens of it have built up. Unset, behaviour is unchanged.

The loopback default is suitable when running Rakazo from a source checkout. From containers,
prefer a stable LAN RFC1918 address (not Compose service DNS alone). On Docker Desktop,
`host.docker.internal` also works.
On Docker Desktop, a bot computer shell can often reach services bound to host `127.0.0.1`
through that same hostname. Do not run sensitive unauthenticated services on loopback while
bots run, or firewall / block that path. Linux does not get `host.docker.internal` the same
way by default.
Only configure an endpoint you control: prompts, attachments, and tool results sent to that model
leave Rakazo through this URL. Leave `RAKAZO_LOCAL_MODELS` blank to disable the provider.

## Optional memory embeddings

Memory uses keyword search by default. To add semantic matches to the same
`recall_memory` tool, set both `RAKAZO_EMBEDDING_MODEL` and
`RAKAZO_EMBEDDING_BASE_URL` on the API and workers. Set
`RAKAZO_EMBEDDING_API_KEY` when the endpoint requires bearer authentication.
Embedding credentials are independent of chat credentials. The same OpenAI-compatible
endpoint policy applies, including `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC`.

The endpoint receives search queries and current notes the caller can read, including
private member notes and notes unrelated to the question. Known secrets are redacted
first. Choose a trusted endpoint and review its retention settings before enabling it.
Use HTTPS for hosted services. For example, to use a hosted embedding API, supply
the corresponding key through your deployment's secret store and set

```dotenv
RAKAZO_EMBEDDING_MODEL=text-embedding-3-large
RAKAZO_EMBEDDING_BASE_URL=https://api.openai.com/v1
```

For OpenRouter, set `RAKAZO_EMBEDDING_API_KEY` to an OpenRouter key and use
the provider-qualified model ID. Review which upstream providers the key allows.

```dotenv
RAKAZO_EMBEDDING_MODEL=openai/text-embedding-3-large
RAKAZO_EMBEDDING_BASE_URL=https://openrouter.ai/api/v1
```

Other OpenAI-compatible servers must support `POST /v1/embeddings` with batches of 32
strings, indexed float vectors and up to 4,096 dimensions. The client sends raw text
without model-specific retrieval prefixes. Check retrieval quality when switching models.

For the x86-64 Linux images stack, add
[`docker-compose.embeddings.yml`](../infra/compose/docker-compose.embeddings.yml)
as an additional Compose file. For example, from `infra/compose` use
`docker compose -f docker-compose.images.yml -f docker-compose.embeddings.yml up -d`
with your usual project and environment options. Keep both files on subsequent updates.
The optional service downloads the pinned multilingual MiniLM weights on first start,
keeps them in a Docker volume and publishes no host port. Set these values before starting
the API and worker for a local deployment. Leave the embedding key unset.

```dotenv
RAKAZO_EMBEDDING_MODEL=sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2
RAKAZO_EMBEDDING_BASE_URL=http://memory-embeddings:80/v1
# Append this name to any existing list of private model hosts.
RAKAZO_OPENAI_COMPAT_PRIVATE_HOSTS=memory-embeddings
```

The first search embeds current notes in batches. Each process reuses vectors for unchanged
notes in the same Space, bot and user context. A restart or eviction requires re-embedding.
Queries are embedded on demand. The server falls back to keyword search on errors, after
three seconds or above 2,048 note lines. Only the first 500 characters of each line go to
the embedding server. The model may truncate further. To disable this, unset the embedding
settings and restart the API and workers.

## Claude Code CLI

Claude Pro and Max plans already work on any install through **Sign in with Claude** in
**Settings → Models** ([model subscriptions](./model-subscriptions.md)). As an alternative, a server
that only you use can run its deployment model through the official Claude Code CLI, signed in with your own account. For each model turn Rakazo starts the
`claude` command installed on the server and reads its reply. Rakazo never reads, stores, forwards
or refreshes your Claude sign-in, and every request to Anthropic is the CLI's own. Rakazo keeps the
conversation, tools, memory and approvals: the CLI only answers as the model, with its own tools,
settings and project files turned off. Each model turn continues the CLI's saved session from the
turn before, including the first turn of a new message in the same chat, so its prompt cache
carries over, and Rakazo removes each session once it moves on.

What it needs:

- The API and worker running from a source checkout on the same machine as the CLI, as the same
  OS user. The official Docker images and the desktop app's local stack do not include Claude
  Code, and adding it to them is not supported.
- Claude Code 2.1.280 or newer on that user's `PATH`, signed in once in a terminal as that user
  with `claude auth login`. On a server without a browser, the CLI can use the token
  `claude setup-token` creates instead: set it as `CLAUDE_CODE_OAUTH_TOKEN` together with
  `RAKAZO_CLAUDE_CODE_SETUP_TOKEN=1` in the API's and worker's environment. Either way there is
  no Claude sign-in inside Rakazo. Prefer the token: with `claude auth login`, the CLI tells the
  model the signed-in account's email, so bots may repeat it. With the token, the CLI runs with an
  empty config directory of its own and the email stays out.
- One account on the server. A Claude sign-in belongs to one person, so Rakazo refuses Claude Code
  runs while the server has more than one account (people who only message bots from chat apps do
  not count) or bills for model usage.

```env
PI_DEFAULT_PROVIDER=claude-code
PI_DEFAULT_CREDENTIALS=host
PI_DEFAULT_MODEL=claude-sonnet-5
```

Use a full model id the CLI accepts with `claude --model`, so Rakazo knows the model's context
and output limits. Usage counts against your own Claude plan and its limits, which assume
ordinary individual use; Rakazo shows no cost for these runs, and once the plan's limit is reached
runs fail with a rate-limit error until it resets. Your use of Claude Code is covered by
Anthropic's terms; see [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance).

The CLI runs in an empty private temporary directory with an allowlisted environment. API keys and
other server secrets, including `ANTHROPIC_API_KEY`, are never passed to it, so it always uses its
own sign-in. `RAKAZO_CLAUDE_CODE_SETUP_TOKEN=1` adds only `CLAUDE_CODE_OAUTH_TOKEN`, which the CLI
reads and Rakazo does not. When configured as the deployment model, every Anthropic catalog model
is offered under Claude Code for main, fallback, approval, and per-bot pickers. On a personal local
install running natively on this computer, **Claude Code (CLI)** can also be connected directly in
**Settings → Models → Add provider**.

## OpenCode CLI

A server that only you use can run its bots through the official OpenCode CLI, so models and plans
that OpenCode offers only in its own app, such as its free models, work for your bots. For each
turn Rakazo starts `opencode acp` on the server and talks to it over the Agent Client Protocol, the
same way an editor does. OpenCode runs the bot's turn itself, and Rakazo keeps the chat, memory and
approvals: OpenCode gets the bot's instructions as its system prompt and Rakazo's tools through a
private connection on this machine, and every tool call goes through Rakazo's approvals as usual.
OpenCode's own tools, plugins, MCP servers, skills and instruction files are turned off, and a turn
in which OpenCode tries to use one of its own tools is stopped. Rakazo never reads, stores or
refreshes your OpenCode sign-in.

What it needs:

- The API and worker running from a source checkout on your own computer, as the same OS user as
  the CLI. OpenCode can reach that computer's files and network, so this is only for your own
  machine: the official Docker images and hosted servers do not include it.
- OpenCode on that user's `PATH`. Its free models need no sign-in; for a plan or provider, sign in
  once in a terminal as that user with `opencode auth login`.
- One account on the server. The CLI's sign-in and plan are one person's, and the CLI runs with
  that person's access to the computer, so Rakazo refuses OpenCode runs while the server has more
  than one account (people who only message bots from chat apps do not count) or bills for model
  usage.

The desktop app's **This computer** server is not covered yet: it has no setting for a
deployment model, and it looks for commands only in a few standard folders, which do not include
where OpenCode's own installer puts it. Run from a source checkout instead.

On a personal local install running natively on this computer, connect **OpenCode (CLI)** in
**Settings → Models → Add provider**, or set it as the deployment model:

```env
PI_DEFAULT_PROVIDER=opencode-cli
PI_DEFAULT_CREDENTIALS=host
PI_DEFAULT_MODEL=opencode/big-pickle
```

Use a model id from `opencode models`. Each chat continues OpenCode's session from its previous
turn, so OpenCode keeps its context and prompt cache; after a restart, the next turn starts a new
session with the recent chat. Bots on OpenCode can use their computer's screen and see the images
people send, through the same tools and approvals as any bot, when the model OpenCode runs takes
images. Rakazo goes by its own model list where it knows the model, so a text-only model gets
neither. Usage counts against your OpenCode plan or provider, and Rakazo shows no cost
for these runs. Your use of OpenCode and of the models it reaches is covered by their own terms.

The CLI runs in a private working folder with an allowlisted environment: API keys and other server
secrets are never passed to it. Only the deployment model runs on OpenCode; it is not offered as a
connection in **Settings → Models**.

## Antigravity CLI

A self-hosted server can run individual bots through Google's official Antigravity CLI (`agy`), so
a Google plan that covers Antigravity works for your bots. For each turn Rakazo starts `agy acp`
on the server and talks to it over the Agent Client Protocol, as described for
[OpenCode](#opencode-cli): the CLI runs the bot's turn with Rakazo's tools and approvals, and
Rakazo keeps the chat and memory. Every session turns off all of the CLI's built-in tools, and a
turn in which it tries to use one is stopped. The CLI adds the bot's instructions to its own
system prompt rather than replacing it. Rakazo never reads or refreshes your Google sign-in.

### Separate member accounts on a shared Linux server

Install the official `agy` binary in the API and worker images or mount it on their
`PATH`. Use the same version in both. Mount private persistent storage at the same
absolute path in both services and set `RAKAZO_CLI_PROFILE_ROOT` to that directory.
The directory must belong to the API and worker OS user with mode `0700`. Mount it under a path whose components cannot be replaced by other local users. In Kubernetes
use a persistent volume accessible to every replica that delivers filesystem rename events across those replicas, so disconnecting also cancels an active turn. Keep the volume mounted while disconnecting members or deleting accounts.
Before upgrading or enabling sign-ins, generate a UUID once for the original
volume and set `RAKAZO_CLI_VOLUME_ID` to that UUID on the API and every worker.
Inside the mounted profile root, create `.rakazo-cli-volume/<uuid>` with both
directories private (mode `0700`) and owned by the service user. Keep the same
ID across restarts. Never reuse it on another volume or the unmounted path.
Sign-ins, refreshes and turns require the matching marker. Cleanup retries
until the original volume returns. The CLI
must be able to access its parent’s open volume through Linux `/proc`. Keep the volume out of bot computers
and restrict access to backups, since the CLI stores Google sign-ins there.
Leave model credit billing off. If a provider allowlist is configured, include `antigravity-cli`.

Each member opens **Settings → Models → Add provider → Gemini (Antigravity CLI)**,
opens the Google sign-in link, and pastes the authorization code into Rakazo.
Rakazo asks the signed-in CLI which models the account can run. In the bot's model
settings choose a model on that connection to use Antigravity. Choose a regular
model connection to use Pi. Members using the same bot each need their own connection
for its CLI model. After moving a Space to a different server, members must reconnect their CLI accounts there. A scheduled run uses its routine owner's connection and delegated
work requires an identifiable originating run.

Choose a regular model for webhook, GitHub, chat and email triggers. With member
profiles enabled, a provider choice can resolve to a member's login even when
an older server login remains. To keep using an eligible server login for a bot,
select that connection explicitly. A missing personal model does not switch
accounts automatically. Automatic team chat decisions also need a model that
can run without a member's profile.

### Single-account host profile

What it needs:

- The API and worker running directly on your own computer as the same OS user as the CLI — either
  the desktop app's native **This computer** stack on Apple Silicon macOS or a source checkout. As
  with OpenCode, this is only for your own machine: hosted Rakazo, multi-account servers, and
  Docker-based stacks do not include or offer it.
- A current `agy` on that user's `PATH` (including `~/.local/bin`, `~/.antigravity/antigravity/bin`,
  `/opt/homebrew/bin`, or `/usr/local/bin`). Its `agy acp --help` must list `--gemini-dir` and
  `--process-per-session`.
- One account on the server, as with the other CLI routes.

Sign in as the user that runs Rakazo. If you previously signed in to the default Antigravity
profile for Rakazo, run this once for the new profile. If `.rakazo-antigravity` already exists,
check that it is a private directory owned by that user before signing in. Use mode `700` on
macOS and Linux and replace any symlink with a directory. On macOS or Linux, run:

```sh
mkdir -p -m 700 "$HOME/.rakazo-antigravity"
agy acp --gemini-dir "$HOME/.rakazo-antigravity" --login
```

On Windows, run the same `agy` command in PowerShell. Rakazo starts the CLI with this profile
and lets the CLI manage its own sign-in, settings and sessions. The profile keeps your everyday
Antigravity hooks, MCP servers and skills separate from the bots.

Once signed in, open **Settings → Models**, choose **Add provider → Gemini (Antigravity CLI)**,
pick a model from the list the CLI offers, and choose **Connect**. Rakazo verifies the CLI and
lists its models without sending a prompt or enabling any CLI tools.

For a source-checkout deployment default, you can also configure it in `.env`:

```env
PI_DEFAULT_PROVIDER=antigravity-cli
PI_DEFAULT_CREDENTIALS=host
PI_DEFAULT_MODEL=<a model the CLI offers>
```

If the model id is not one the CLI offers, the run's error lists the ones it does. Bots on
Antigravity can use their computer's screen and see the images people send, as on OpenCode. Usage
counts against your Google plan, and Rakazo shows no cost for these runs. Your use is covered by
[Google's Antigravity terms](https://antigravity.google/terms).

## Kimi Code CLI

A server that only you use can run its bots through Moonshot AI's official Kimi Code CLI (`kimi`),
so a Kimi Code membership, or any provider you add to Kimi Code, works for your bots. For each turn
Rakazo starts `kimi acp` on the server and talks to it over the Agent Client Protocol, as described
for [OpenCode](#opencode-cli). Kimi Code gets the bot's instructions as its whole system prompt
and only Rakazo's tools: its own tools, MCP servers and skills are off, and a turn in which it
tries to use one is stopped. Rakazo never reads or refreshes your Kimi sign-in.

What it needs:

- The API and worker running from a source checkout on your own computer, as the same OS user as
  the CLI. As with OpenCode, this is only for your own machine.
- Kimi Code on that user's `PATH`.
- One account on the server, as with the other CLI routes.

Rakazo runs Kimi Code with its own profile, `.rakazo-kimi-code` in that user's home, so your
everyday Kimi Code settings stay out of the bots. Sign in to it once as that user. If
`.rakazo-kimi-code` already exists, check that it is a private directory owned by that user before
signing in: use mode `700` on macOS and Linux and replace any symlink with a directory. On macOS or
Linux, run:

```sh
mkdir -p -m 700 "$HOME/.rakazo-kimi-code"
KIMI_CODE_HOME="$HOME/.rakazo-kimi-code" kimi login
```

On Windows, in PowerShell:

```powershell
$env:KIMI_CODE_HOME = "$HOME\.rakazo-kimi-code"; kimi login
```

To use an API key instead, add a provider and model to `.rakazo-kimi-code/config.toml` as
[Kimi Code's provider docs](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/providers.html)
describe, with the key written in the file: the CLI gets no environment variables from Rakazo.

Then connect **Kimi Code (CLI)** in **Settings → Models → Add provider**, or set it as the
deployment model:

```env
PI_DEFAULT_PROVIDER=kimi-code-cli
PI_DEFAULT_CREDENTIALS=host
PI_DEFAULT_MODEL=<a model alias from the profile, such as kimi-code/k3>
```

Each turn takes only the profile's model settings (its providers, models and thinking), so hooks
and other settings in the profile do not run in a bot's turn, and the chat continues Kimi Code's session from its previous turn. If the model id is not one the profile
defines, the run's error lists the ones it does. Bots on Kimi Code can use their computer's screen
and see the images people send when the model takes images. Usage counts against your Kimi plan or
provider, and Rakazo shows no cost for these runs. Your use is covered by Kimi's own terms.

## Mistral Vibe CLI

A personal local install (macOS **This computer** running natively, or a single-account source
checkout on your own computer) can run bots through Mistral's official Mistral Vibe CLI
(`vibe-acp`), so a Mistral Vibe account or API key configured in Vibe works for your bots. For each
turn Rakazo starts `vibe-acp` on the host and talks to it over the Agent Client Protocol, as
described for [OpenCode](#opencode-cli). Mistral Vibe gets the bot's instructions as its system
prompt and only Rakazo's tools: its own tools, connectors, subagents, skills and plugins are off,
and a turn in which it tries to use one is stopped. Rakazo never reads or refreshes your Mistral
sign-in.

What it needs:

- Rakazo running natively on your own computer as the same OS user as `vibe-acp` (not hosted
  Rakazo, multi-account servers, or Docker containers).
- `vibe-acp` on that user's `PATH`.
- One account on the server, as with the other CLI routes.

Rakazo runs Mistral Vibe with its own profile, `.rakazo-mistral-vibe` in that user's home, so your
everyday Vibe settings stay out of the bots. Sign in to it once as that user. If
`.rakazo-mistral-vibe` already exists, check that it is a private directory owned by that user
before signing in: use mode `700` on macOS and Linux and replace any symlink with a directory. On
macOS or Linux, run:

```sh
mkdir -p -m 700 "$HOME/.rakazo-mistral-vibe"
VIBE_HOME="$HOME/.rakazo-mistral-vibe" vibe-acp --setup
```

On Windows, in PowerShell:

```powershell
$env:VIBE_HOME = "$HOME\.rakazo-mistral-vibe"; vibe-acp --setup
```

Then connect **Mistral Vibe (CLI)** in **Settings → Models → Add provider**, or set it as the
deployment model:

```env
PI_DEFAULT_PROVIDER=mistral-vibe-cli
PI_DEFAULT_CREDENTIALS=host
PI_DEFAULT_MODEL=<a model alias from the profile, such as devstral-2>
```

Each turn takes only the profile's model and provider settings, so personal MCP servers, connectors
and plugins in the profile do not run in a bot's turn, and the chat continues Mistral Vibe's
session from its previous turn. Bots on Mistral Vibe can use their computer's screen and see the
images people send when the model takes images. Usage counts against your Mistral account or
provider, and Rakazo shows no cost for these runs. Your use is covered by Mistral's own terms.

## Ollama Cloud

In **Settings → Models**, choose **Ollama Cloud**, paste an API key from ollama.com, then choose a model from the list that loads. This uses an OpenAI-compatible connection with no environment configuration, and stays available when `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=0`. `RAKAZO_MODEL_PROVIDER_ALLOWLIST` without `ollama-cloud` removes the preset, and with `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=0` its host exemption too; see [Limiting model providers](#limiting-model-providers).

## OpenAI-compatible connections

Each user can also connect their own OpenAI-compatible endpoint from **Connect a model** /
**Settings → Models** on web and mobile. Choose **OpenAI-compatible**, enter the server base URL
(for example `http://127.0.0.1:8000/v1`), the exact model id, and an optional API key.
A remote gateway that serves the OpenAI API connects the same way:

- **Server URL**: the gateway's API root, for example `https://gateway.example.com/v1`.
- **API key**: the key the gateway issued.
- **Model**: pick from the list the gateway returns, or choose **Other model…** and enter the
  exact model id from the gateway's catalog.

Add optional request headers under **Advanced**; values are stored encrypted, and only their names
are shown afterwards.
Public hosts and ordinary hostnames need HTTPS when they receive an API key or custom headers,
and must resolve only to public addresses. Set `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=0` on the API
and worker to block them.
Literal private IP, loopback, mDNS `.local` names, and `host.docker.internal` targets do not,
but they are refused unless `MCP_ALLOW_PRIVATE_ENDPOINT=true` is set on the API and worker, which
allows them for every user. This is checked on save, on model discovery, and on every run.
With the Docker images install and the desktop app, a `localhost` or `127.0.0.1` connection
reaches the computer running Docker (through `host.docker.internal`). On Linux, the model server
must listen on an address the Docker bridge can reach, not only `127.0.0.1`.
For a self-hosted endpoint whose hostname resolves to private IPs, set
`RAKAZO_OPENAI_COMPAT_PRIVATE_HOSTS=models.example.test,other.example.test` in the deployment
environment for both API and worker, then recreate those containers. Entries are exact hostnames
(case-insensitive, optional trailing dot), not URLs, suffixes, or wildcards. mDNS `.local` names
name a LAN host by convention, so they need no entry. mDNS resolves where the API and worker run:
it works on native installs and mDNS-aware hosts, but usually not on container bridge DNS. These
hosts ignore `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC`; every DNS answer must be private, and metadata and
link-local destinations remain blocked. This applies to discovery and model requests.
HTTPS still validates the hostname's certificate. Like private IP endpoints, trusted hostnames
also permit HTTP with API keys; use HTTPS unless the network is trusted. Only allow hosts you
control. Private endpoints require `MCP_ALLOW_PRIVATE_ENDPOINT=true` for the deployment; no app account bypasses that policy.
If that endpoint's model
accepts images, enable **Supports images** under **Advanced** when connecting so attachments and
screenshot computer tools stay available. Existing connections default to disabled. For centrally
managed endpoints, the deployment-wide fallback remains
`RAKAZO_OPENAI_COMPATIBLE_VISION_MODELS=gpt4o-vision,llava`.

## Limiting model providers

Set `RAKAZO_MODEL_PROVIDER_ALLOWLIST=provider1,provider2` in the deployment environment for both
API and worker, then recreate those containers, to limit which model providers users can connect.
Entries are the model registry's provider ids (for example `openrouter`, `anthropic`, and
`openai-compatible` for OpenAI-compatible endpoints). The list applies to the model catalog: a
provider not on it is not offered, a key for it is refused on save and on import, a bot cannot be
switched to it, and its runs fail with a clear error. An unset or empty list means every provider,
exactly the behavior without it.

Hosted OpenAI-compatible presets include Ollama Cloud (`ollama-cloud`), Concentrate AI
(`concentrate`) and DeepInfra (`deepinfra`). Choose one in **Settings → Models**, enter its API key, and select
a model. Rakazo loads the list automatically. Their HTTPS hosts remain available with `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=0`.
If you set a provider allowlist, include `openai-compatible` and the ids of the presets you
want to keep. Leaving out a preset id hides it and removes its host exemption.

## Thinking

For servers that accept standard `reasoning_effort`, enable **Supports thinking** under
**Advanced** when connecting. The setting is saved on the connection (no env var or restart).
Existing connections default to disabled. Deployment-local models opt in through
`RAKAZO_LOCAL_REASONING_MODELS`; reconnect through **Settings → Models** only to move to a personal
connection.

Enabled connections default to medium thinking. Web and desktop expose **Thinking** in a bot's
advanced settings; mobile inherits the same backend policy. Rakazo sends standard
`reasoning_effort` (`minimal`, `low`, `medium`, `high`, or `none` when off); the server owns
model-specific translation. Leave **Supports thinking** off when the server lacks standard effort
support. Existing token limits still apply; effort is not a separate reasoning-token budget.

## Prompt cache capabilities

For an OpenAI-compatible gateway that routes by session, enable **Advanced → Send a stable
session ID per chat** on the connection, or pass `cacheCapabilities: { scope: "connection",
sessionAffinity: true }` to `models/connect`. This is off by default. Rakazo sends an opaque
`X-Session-ID` with model requests and gives Pi the same ID for its cache keys. It stays
stable across turns and history compaction, and varies by user, space, bot, chat, connection
and server URL. A custom header of the same name takes precedence. The gateway decides
whether to reuse an upstream account or cached tokens.

The model connection API accepts `cacheCapabilities`, including `scope`,
`retentionMs`, `minimumTokens`, and `retentionMode`. Declare a positive
`retentionMs` only when the endpoint supports prefix reuse for that window.
For these connections with usable history-retrieval tools, the runtime
automatically uses cache-aware context:
recent history remains bounded on a cold request, and subsequent requests keep
that selected prefix while it is likely warm and fits the context budget.
Connections with unknown retention or `retentionMode: "none"` retain the default
retrieval policy, whose kept history starts at the same message for several exchanges in a row
instead of moving with each one, so the cached prefix holds. An explicit executor context strategy still takes precedence.
Callers without usable history-retrieval tools keep fitting original history
under the model's context budget instead of replacing it with snapshots.

When a connection omits `retentionMs`, the runtime can still try to reuse a
verified prefix after the endpoint reports cache activity. It estimates 60 minutes
for direct DeepSeek and 10 minutes for standard OpenAI. On OpenRouter and
Concentrate, recognized DeepSeek routes get 30 minutes and GPT routes get 10.
Other automatic routes fall back to five minutes. After five minutes the runtime
limits extra history in case the provider has evicted the prefix. Protocols with
explicit cache controls use their own timing. These estimates do not request
longer cache writes or change the provider's prices.

Cache warmth is advisory. Changing instructions or tools, context pressure,
worker eviction, or a process restart can require fresh prompt processing.
These settings do not create backend KV snapshots or keep a model loaded;
the inference server is responsible for retention and conversation switching.

## Paid data services

Bots can look up paid data (map places, search results, work emails, people and company profiles,
social posts, SEO data) through one deployment account. It is off by default. Configure the worker
(and API for inline execution):

```dotenv
PAID_SERVICES_PROVIDER=treg
PAID_SERVICES_API_KEY=replace-with-org-scoped-token
```

`PAID_SERVICES_PROVIDER` accepts `disabled` (the default), `treg`, or `fake` (for offline testing
only). `PAID_SERVICES_BASE_URL` points at a self-hosted Treg instead of `https://treg.to`. Use an
org-scoped token, and keep the account topped up or on automatic top-up: an empty balance makes
every call fail.

Bots find paid services with `find_tool` and run them with `service_call`. Calls follow the bot's
approval mode like other actions. Only read-only lookups are offered: actions on accounts, generation tasks, and services that need the account's own connections are left out.
Each call has a cost ceiling the bot sets and the approval card shows (at most $2) that the
provider enforces before it charges. When model credits are on, a call first holds that ceiling
from the organization's credits and then settles to what the provider charged plus 20%, never
above the ceiling; calls the provider does not bill are
free. A call that may have run without an answer keeps its hold for the credit
reconciler to flag. Every call appears in Usage under the `services` provider.

## Image and video generation

To use your own OpenAI-compatible server, open **Settings → Models → More models →
Image model**. Choose **Enter image model ID…** under the connection, enter the exact
image alias and save. This can be a model the server omits from its chat catalog.
Adding a chat connection alone never routes pictures to it.

The server must support `POST /images/generations` and, for editing, JSON requests to
`POST /images/edits` with image data URLs. These requests use the connection's current
server URL, key and custom headers. Linked output images are downloaded separately
without those credentials. Choosing a model that can read images in chat does not
give it image generation support.

Bot media tools are disabled by default. Configure the worker (and API for inline
execution) with a provider and its generic HTTP connection:

```dotenv
MEDIA_GENERATION_PROVIDER=fal
MEDIA_GENERATION_BASE_URL=https://queue.fal.run
MEDIA_GENERATION_API_KEY=replace-with-media-api-key
MEDIA_GENERATION_IMAGE_MODEL=fal-ai/flux/schnell
MEDIA_GENERATION_VIDEO_MODEL=fal-ai/wan/v2.2-a14b/text-to-video
```

For images only, `openai` uses the Images API (`POST /images/generations`) instead:

```dotenv
MEDIA_GENERATION_PROVIDER=openai
MEDIA_GENERATION_BASE_URL=https://api.openai.com/v1
MEDIA_GENERATION_API_KEY=replace-with-media-api-key
MEDIA_GENERATION_IMAGE_MODEL=gpt-image-1
```

`openrouter` makes images through OpenRouter's Images API (`POST /images`) and four-second
videos through its video jobs API (`POST /videos`); set either model or both:

```dotenv
MEDIA_GENERATION_PROVIDER=openrouter
MEDIA_GENERATION_BASE_URL=https://openrouter.ai/api/v1
MEDIA_GENERATION_API_KEY=replace-with-media-api-key
MEDIA_GENERATION_IMAGE_MODEL=openai/gpt-image-1-mini
MEDIA_GENERATION_VIDEO_MODEL=google/veo-3.1-fast
```

The video model must accept a four-second duration.

`MEDIA_GENERATION_PROVIDER` accepts `disabled` (the default), `fal`, `openai`, `openrouter`, or `fake`
(for offline testing only). The base URL is optional and defaults to the provider's URL above.
Only set the image/video model fields for capabilities you want enabled; `openai` takes an
image model only. Compatible servers can use the same connection fields; models must support
the corresponding fal queue API and Flux/Wan input and output shapes, or the Images API with
base64 image data (`b64_json`) in the response. Credentials stay on the server. Set these in
your deployment secret configuration; never commit actual credentials.

Bots use `generate_image` to attach one image (PNG, JPEG or WebP) or `generate_video` to submit a
four-second MP4. The video tool returns a job ID and queued/running status. The
worker keeps checking the job in the background, including after a restart, and
posts the finished video to the chat that asked for it, once; the bot then gets a
turn to follow up. A video that fails, or is still unfinished after an hour, is
marked failed and the bot gets a turn to say so. The bot can also call the tool
again with `jobId` to check progress. Use the existing per-bot tool switches and action approval rules to
control access. Both tools require approval by default. Task runs keep
these chat-only media tools unavailable so task work stays in Tasks.

Each run allows at most two submissions (including failures). Submissions are
never retried automatically: a lost response can mean the provider accepted and
charged for the request. Provider errors omit remote response bodies. Configure
account budgets and rate limits with your provider; the run cap is not a currency
budget. Provider 429 responses are returned without automatic retries. Outputs
must fit both the 10 MiB media ceiling and the configured attachment limit;
larger outputs are rejected.

Images use existing inline chat rendering. MP4 files can be previewed with native
video controls on web and Electron and opened/downloaded through the existing
native file flow on mobile. No new mobile player or settings screen is required.

## Voice

### macOS voices

When the API runs on macOS, Voice settings also offers **macOS**, which needs no key. The API renders each reply with the built-in `/usr/bin/say` into an audio clip, so it plays on the listener's device and stops like any other voice. Docker and Linux hosts do not list it.

### Spoken summaries

Off by default. Set `VOICE_SUMMARY_MIN_CHARS` (for example `600`) to have a voice read a bot reply longer than that many characters as a short summary written by that bot's own model. Each summary is an extra model call billed to the bot. The chat keeps the full reply, and if the summary call fails the full reply is read.

### Fish Audio

`FISH_TTS_MODEL` sets the Fish Audio speech model for connections that do not choose one (default
`s2.1-pro`), and `FISH_ASR_MODEL` the transcription model (default `transcribe-1-pro`). Set them on
the API and worker.

### Live voice chat and calls

In-app live voice chat, bot calls, and hold-to-talk are enabled by default (`PHONE_CALLS_ENABLED=true`).
Set `PHONE_CALLS_ENABLED=false` on both the API and worker to turn them off. `PHONE_CALL_COOLDOWN_MINUTES`
(default `2`) is the minimum time between a bot's calls to the same person, and `PHONE_CALL_RING_SECONDS`
(default `45`) is how long an unanswered call rings.

When a user connects **OpenAI**, **Google Gemini**, or **xAI** in **Settings → Voice** (either with an
API key or by reusing their existing connection from **Settings → Models**), web and desktop calls
stream bidirectional audio over `/api/voice/live` using that provider's realtime speech-to-speech API,
with automatic tool handoff back to the bot when actions or lookups are needed. Other voice providers
and mobile calls use turn-based speech recognition and text-to-speech.

- To supply a shared server-wide default voice provider for users without their own key, see
  [Deployment speech](./deployment-voice.md) (`DEPLOYMENT_VOICE`).
- To point **Settings → Voice → Self-hosted** at a local Kokoro or Whisper server on loopback, LAN, or
  the Docker network, set `MCP_ALLOW_PRIVATE_ENDPOINT=true` on the API and worker.
- For outbound PSTN phone calls to businesses via Twilio (`TELEPHONY_PROVIDER=twilio`), see
  [Phone calls](./self-host-phone-calls.md).
- For native mobile ringing and optional APNs VoIP configuration, see
  [Mobile incoming calls](./self-host-clients.md#mobile-incoming-calls).

## Restrict personal model connections

Under **Settings → Organization → Policies**, turn off **Allow personal model connections**
to keep personal keys out of this organization's spaces. Configure an organization or deployment
model first. Personal connections remain saved for other organizations. This setting governs
Rakazo model connections. Use network controls separately to restrict other outbound traffic.
