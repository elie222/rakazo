# Models

Choose which AI models your bots think with, using your own subscription, your own API key, or a
model you run yourself.

## Connect a provider

Open **Settings → Models**. Under **Add provider**, pick a provider and connect it:

- **Sign in with ChatGPT** to use an eligible plan's Codex allowance.
- **Connect API key** for OpenAI, Anthropic, Google, OpenRouter and many others.
- **OpenAI-compatible server URL** for a model you host yourself, such as Ollama or vLLM on your own
  machine, or a remote gateway that serves the OpenAI API (for example
  `https://gateway.example.com/v1` with the gateway's API key). Paste the address and its models
  are found automatically; choose one. If none are found, choose **Try again**. Under
  **Advanced** you can set the protocol and custom headers. After you connect, open the model
  under the provider to set its **Protocol**, **Context limit**, **Supports images** and **Thinking**.

For project-scoped connections, enter the **Project ID** and **Region** alongside the API key.
Use the region where your model is available; the form starts with `global`. These settings
belong to each connection and are used both when checking the key and when running a bot.

Connected providers are listed under **Providers** and are available in every [space](./spaces.md).
You can connect the same provider more than once; the bot model picker lists each connection's
models separately and runs the bot on the connection you pick.

Have a ChatGPT, Claude, OpenCode, or other plan? See [Model subscriptions](./model-subscriptions.md)
for connection options, separate API billing, and provider restrictions.

> [!NOTE]
> On rakazo.com you can skip this and choose **Use Rakazo credits**, which includes monthly model
> credits. See [Account and billing](./account.md).

## Main model and fallbacks

**Main model** is what every bot uses unless you choose otherwise. Choose **Add fallback** to list
backup models; if the main model fails or hits a limit, the bot moves to the next one. **Move up**
and **Move down** set the order.

A bot with its own model can still use the account’s fallback list. If you choose a specific
connection for the bot, Rakazo keeps that connection and skips account fallbacks.

Each model has a **Thinking** level, from **Minimal** to **Max**. Higher thinking is slower and
costs more, and helps on hard, multi-step work.

## Approval model

**Approval model** is the model that checks bot actions when approvals are set to **Auto**. A fast,
inexpensive model works well here. See [Approvals](./approvals.md).

## Per bot and per routine

To give one bot a different model, open its settings, expand **Settings** (**Advanced** on
mobile), and choose its **Model** and **Thinking**. A [routine](./routines.md) can also have its own
model, for example a cheaper one for a simple daily check.

> [!TIP]
> Bots that use the computer's screen need a model that can read images. Models that can't are
> marked **Can't read images** in the picker.

## Usage

On web and desktop, **Settings → Usage** shows runs, tokens and cost by model, plus remaining
allowance and reset times for connected ChatGPT and Claude subscriptions (with a refresh button per
connection). On mobile, **Settings** shows a **Usage** summary and subscription allowances under
**Account**. For a breakdown by model, type `/` at the start of a draft
in a bot chat and choose **Settings: Usage**.

## Compatible server wire protocol

OpenAI-compatible connections default to Chat Completions. Choose **Protocol** for a custom
server in personal or organization settings. In `models/connect`, set `apiProtocol` alongside
`provider: "openai-compatible"`, `baseUrl`, and `modelId`.

| Protocol               | `apiProtocol`          |
| ---------------------- | ---------------------- |
| Chat Completions       | `chat-completions`     |
| Responses              | `responses`            |
| Anthropic Messages     | `anthropic-messages`   |
| Gemini GenerateContent | `google-generative-ai` |

To use a different protocol for one model, open **Manage model → Protocol** or set
`settings.apiProtocol` in `models/saveModelSettings`. Choose **Default** or omit the field to
follow the connection. Changing the server URL clears per-model protocols and defaults the
connection to Chat Completions unless you specify another protocol.

Anthropic Messages uses Anthropic's headers and posts to `/v1/messages`. Gemini GenerateContent
sends the connection key in `x-goog-api-key`, lists models at `/v1beta/models`, and streams from
`/v1beta/models/{model}:streamGenerateContent`. For a gateway serving multiple protocols, save its
root or `/v1` URL. Gemini replaces a trailing `/v1` with `/v1beta` for its requests and preserves
any gateway prefix. An explicit `/v1beta` URL also works. The same private-endpoint opt-in, HTTPS,
redirect and custom-header checks apply to every protocol.
