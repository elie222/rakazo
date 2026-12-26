# 模型接入

[English](../self-host-models.md) | 简体中文

选择部署的默认模型，连接本地或 OpenAI 兼容服务器，并配置审批、媒体生成和语音。

## 部署默认模型

未连接个人模型的用户使用部署默认模型。`PI_DEFAULT_PROVIDER` 选择提供商，`PI_DEFAULT_MODEL` 选择模型：

| `PI_DEFAULT_PROVIDER` | 密钥                 | 默认模型                     |
| --------------------- | -------------------- | ---------------------------- |
| `openrouter`（默认）  | `OPENROUTER_API_KEY` | `anthropic/claude-haiku-5.5` |
| `anthropic`           | `ANTHROPIC_API_KEY`  | `claude-sonnet-5`            |
| `deepseek`            | `DEEPSEEK_API_KEY`   | `deepseek-flash`             |

请选择支持视觉的模型，这样截图计算机工具才能保持可用。

通过宿主机认证的提供商不需要密钥：Amazon Bedrock 配合 ECS 任务、IRSA 或 EC2 实例角色时，用 `PI_DEFAULT_CREDENTIALS=host` 显式启用，并设置 `PI_DEFAULT_PROVIDER=amazon-bedrock`、`PI_DEFAULT_MODEL` 和 `AWS_REGION`。使用实例角色时，请保留[计算机出站限制（英文）](../self-host-docker-computers.md#restricted-computer-egress)，防止机器人计算机从元数据端点读取角色凭据。

Google Vertex 的用法相同，设置 `PI_DEFAULT_PROVIDER=google-vertex`，使用宿主机的应用默认凭据（`GOOGLE_APPLICATION_CREDENTIALS`、`GOOGLE_CLOUD_PROJECT`、`GOOGLE_CLOUD_LOCATION`）。使用宿主机凭据的运行费用由对应云账号承担。

在只有你自己使用的服务器上，部署默认模型也可以通过在宿主机上登录的 [Claude Code CLI](#claude-code-cli) 运行。

Compose 文件还会把智能体运行时自己读取的标准提供商密钥变量（`OPENAI_API_KEY`、`GEMINI_API_KEY`、`MISTRAL_API_KEY`、`GROQ_API_KEY`、`XAI_API_KEY` 等）传给 API 和 worker，供没有已存储凭据的模型使用。

### 所有人的默认模型

管理员（`RAKAZO_ADMIN_EMAILS`）也可以在 **Settings → Models → Default for everyone** 中设置部署模型：选择通过 API 密钥连接的提供商，粘贴密钥并选择模型。对于没有自己模型的所有人，它会取代 `PI_DEFAULT_PROVIDER` 和 `PI_DEFAULT_MODEL`，从下一次运行起生效，无需重启；选择 **Default** 则恢复环境中的设置。密钥加密保存，不会再次显示，并像环境中的密钥一样从运行输出中隐藏。每次更改都会记入安全审计日志。

`RAKAZO_MODEL_PROVIDER_ALLOWLIST` 对它的作用与对任何账号连接相同：列表未包含的提供商不会提供，已保存的选择会停止服务，并重新使用环境中的模型。启用模型额度的部署始终使用运营方自己的连接，因此不提供此选项，已保存的选择也会被忽略。由运营方付费的调用（例如部署的审批检查器）继续使用环境中的密钥。开放注册的消息应用只在环境配置了模型时才会在启动时开启。

`RAKAZO_LIVE_MODEL_CATALOG=off`（或 `false`、`0`、`no`）可关闭提供商和 Codex 的在线模型目录探测；默认开启，无法识别的值会让 API 在启动时停止。

## 审批

**Settings → Approvals** 中的审批有三种模式：“从不询问”（Never ask）跳过常规审批提示；“自动”（Auto）由审批模型放行符合请求的操作；“询问”（Ask）在任何更改前请求确认。新空间默认使用自动模式，但在审批模型可用之前，它会像询问模式一样请求确认。每个人在任何模式下都可以允许或阻止单个工具和站点；空间也可以使用独立于账号的审批设置。所有模式仍遵守阻止规则和安全检查。购买始终需要人工批准；无法请求批准的无人值守运行会拒绝购买。

在 **Settings → Models → Approval model** 中，每个用户可以从已有连接选择模型，并按顺序添加备用模型，与主模型分别配置。个人连接使用自己的凭据；托管调用遵循与聊天相同的 Rakazo 额度规则。只有检查器失败时才尝试备用模型。明确要求确认（包括无法确定的判断）仍须由人处理。

未选择审批模型时，默认使用部署检查器。使用 OpenRouter Jev 时，设置 `RAKAZO_AUTO_REVIEW_PROVIDER=openrouter` 和 `RAKAZO_AUTO_REVIEW_MODEL=typesafe/jev-1.14`；它使用 `OPENROUTER_API_KEY` 和 Decisions API。直接使用 TypeSafe 时设置 `RAKAZO_AUTO_REVIEW_PROVIDER=jev` 和 `TYPESAFE_API_KEY`。核心功能不依赖这两个托管服务。

使用 TypeSafe 时，`RAKAZO_AUTO_REVIEW_MODEL` 默认是 `jev-latest`，`RAKAZO_AUTO_REVIEW_MIN_CONFIDENCE`（0 到 1）是低于此置信度时自动模式改为询问用户的阈值。未设置时，每个决策模型使用自己校准的下限（Jev 为 `0.5`）。`RAKAZO_AUTO_REVIEW_TIMEOUT_MS`（200 到 30000，默认 `10000`）限制每次检查的时长。

## 本地模型

要使用由运营方控制的 OpenAI 兼容服务器（例如 Ollama、LM Studio、llama.cpp 或 MLX），列出其模型 ID 和一个 API 与 worker 进程都能访问的端点：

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

服务器需要密钥时设置 `RAKAZO_LOCAL_MODELS_API_KEY`，例如 LiteLLM、使用 `--api-key` 启动的 vLLM 或公司网关。之后发送到 `RAKAZO_LOCAL_MODELS_URL` 的每个请求都会把它作为 `Authorization: Bearer` 发送；未设置时请求使用占位值 `local`。该密钥和其他部署密钥一样只保留在 API 和 worker 上，并会从运行输出中隐藏。除非网络可信，否则应使用 HTTPS。要把本地模型设为部署默认模型，请设置 `PI_DEFAULT_PROVIDER=local`、把 `PI_DEFAULT_MODEL` 设为 `RAKAZO_LOCAL_MODELS` 中的某个模型，并设置 `PI_DEFAULT_CREDENTIALS=host`。

`RAKAZO_LOCAL_REASONING_MODELS` 中的模型提供思考等级，并把所选等级作为 `reasoning_effort` 发送（默认 `medium`，关闭思考时为 `none`）。其他本地模型永远不会收到该字段。

`RAKAZO_LOCAL_MAX_TOKENS` 是每次请求本地模型时发送的输出上限，除非连接设置了自己的 max-tokens 值。它不会超过 `RAKAZO_LOCAL_CONTEXT_WINDOW` 的四分之一，剩余部分留给提示词；上限越高，留给提示词的空间越少，长聊天会更早被压缩。

位于限流密钥（免费套餐、组织 token 配额）之后的服务器经常以 `429` 和固定一分钟的 `Retry-After` 响应，因此每次被拒绝的调用都要浪费一分钟。把 `RAKAZO_LOCAL_TOKENS_PER_MINUTE` 设为服务器的提示词 token 上限后，Rakazo 会用一分钟滑动窗口把对本地提供商的调用控制在该上限以下，只等待窗口所需的时间。估算会按服务器报告的提示词 token 校准。如果其他客户端共用该密钥，请留出余量；仍然出现的 `429` 会按通常的 `Retry-After` 处理。未设置时，调用在准备好后立即发送。和其他 token 上限一样，配置本地提供商时，非正整数的值会被拒绝。

Rakazo 在两次调用之间保持运行中较早的消息不变，让服务器的提示词缓存持续命中，并且只有在裁剪旧页面状态比缓存节省更多时才裁剪。同一聊天中的新消息会以上一回合发送时的原样开头，因此缓存在回合之间也能延续。没有提示词缓存的服务器（若干托管网关和机密计算端点不报告缓存 token）无法从中获益，旧页面快照只会在每次调用时重复发送。设置 `RAKAZO_LOCAL_PROMPT_CACHE=off` 来声明这一点：过期页面状态累积到约 3,000 个 token 时就会被裁剪。未设置时行为不变。

回环地址默认值适用于从源码检出运行 Rakazo。从容器访问时，宜使用稳定的局域网 RFC1918 地址（不要只依赖 Compose 服务 DNS）。在 Docker Desktop 上，`host.docker.internal` 也可以使用。在 Docker Desktop 上，机器人计算机的 shell 通常也能通过同一主机名访问绑定在宿主机 `127.0.0.1` 上的服务。机器人运行期间，不要在回环地址上运行未经认证的敏感服务，或用防火墙阻断这条路径。Linux 默认不提供相同的 `host.docker.internal` 行为。只配置自己掌控的端点：发送给该模型的提示词、附件和工具结果会经由此 URL 离开 Rakazo。将 `RAKAZO_LOCAL_MODELS` 留空可禁用此提供商。

## Claude Code CLI

Claude Pro 和 Max 套餐已经可以在任何安装中通过 **Settings → Models** 里的 **Sign in with Claude** 使用（见[模型订阅（英文）](../model-subscriptions.md)）。另一种方式是：只有你自己使用的服务器可以通过官方 Claude Code CLI 运行部署默认模型，并用你自己的账号登录。每个模型回合，Rakazo 都会启动服务器上安装的 `claude` 命令并读取其回复。Rakazo 从不读取、存储、转发或刷新你的 Claude 登录，所有发往 Anthropic 的请求都由 CLI 自己发出。Rakazo 负责对话、工具、记忆和审批：CLI 只作为模型回答，其自身的工具、设置和项目文件都被关闭。每个模型回合都会延续 CLI 上一回合保存的会话，包括同一聊天中新消息的第一个回合，因此其提示词缓存可以延续；Rakazo 在继续之后会删除每个会话。

需要：

- API 和 worker 从源码检出运行，与 CLI 位于同一台机器，并使用同一个操作系统用户。官方 Docker 镜像和桌面应用的本地服务栈不包含 Claude Code，也不支持把它加进去。
- 该用户的 `PATH` 中有 Claude Code 2.1.280 或更新版本，并以该用户身份在终端中用 `claude auth login` 登录过一次。在没有浏览器的服务器上，CLI 可以改用 `claude setup-token` 生成的令牌：在 API 和 worker 的环境中把它设为 `CLAUDE_CODE_OAUTH_TOKEN`，并同时设置 `RAKAZO_CLAUDE_CODE_SETUP_TOKEN=1`。无论哪种方式，Rakazo 内部都没有 Claude 登录。推荐使用令牌：使用 `claude auth login` 时，CLI 会把已登录账号的邮箱告诉模型，机器人可能会复述它。使用令牌时，CLI 会使用自己的空配置目录运行，邮箱不会被带入。
- 服务器上只有一个账号。Claude 登录属于一个人，因此当服务器有多个账号（只通过聊天应用给机器人发消息的人不计）或对模型使用计费时，Rakazo 会拒绝 Claude Code 运行。

```env
PI_DEFAULT_PROVIDER=claude-code
PI_DEFAULT_CREDENTIALS=host
PI_DEFAULT_MODEL=claude-sonnet-5
```

请使用 CLI 的 `claude --model` 接受的完整模型 ID，这样 Rakazo 才知道该模型的上下文和输出上限。用量计入你自己的 Claude 套餐及其限额，这些限额按普通个人使用设计；Rakazo 不显示这些运行的费用，达到套餐限额后，运行会以限流错误失败，直到额度重置。你对 Claude Code 的使用受 Anthropic 条款约束；见 [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)。

CLI 在一个空的私有临时目录中运行，环境变量采用允许列表。API 密钥和其他服务器密钥（包括 `ANTHROPIC_API_KEY`）永远不会传给它，因此它始终使用自己的登录。`RAKAZO_CLAUDE_CODE_SETUP_TOKEN=1` 只会额外传入 `CLAUDE_CODE_OAUTH_TOKEN`，由 CLI 读取，Rakazo 不读取。只有部署默认模型可以运行在 Claude Code 上；它不会作为连接出现在 **Settings → Models** 中。

## OpenCode CLI

只有你自己使用的服务器可以通过官方 OpenCode CLI 运行机器人，这样 OpenCode 只在自家应用中提供的模型和套餐（例如其免费模型）也能用于你的机器人。每个回合，Rakazo 都会在服务器上启动 `opencode acp`，并像编辑器一样通过 Agent Client Protocol 与它通信。OpenCode 自己运行机器人的回合，Rakazo 负责聊天、记忆和审批：OpenCode 把机器人的指令作为系统提示词，通过本机上的私有连接获得 Rakazo 的工具，每次工具调用都照常经过 Rakazo 的审批。OpenCode 自己的工具、插件、MCP 服务器、技能和指令文件都被关闭，OpenCode 试图使用自身工具的回合会被停止。Rakazo 从不读取、存储或刷新你的 OpenCode 登录。

需要：

- 使用已包含 OpenCode 的官方 Docker 镜像，或者 API 和 worker 在你自己的计算机上从源码检出运行，并与 CLI 使用同一个操作系统用户。OpenCode 可以访问其所在计算机或容器的文件和网络，因此只适用于你自己的服务器。
- 从源码检出运行时，该用户的 `PATH` 中有 OpenCode。其免费模型无需登录；使用套餐或提供商时，以该用户身份在终端中用 `opencode auth login` 登录一次，使用 Docker 时则[在容器中](#在-docker-中使用-opencode)登录。
- 服务器上只有一个账号。CLI 的登录和套餐属于一个人，而且 CLI 以此人对计算机的访问权限运行，因此当服务器有多个账号（只通过聊天应用给机器人发消息的人不计）或对模型使用计费时，Rakazo 会拒绝 OpenCode 运行。

打开 **Settings → Models**，选择 **Add provider → OpenCode CLI**，从 CLI 提供的列表中选择模型，然后选择 **Connect**。那里的 **OpenCode** 和 **OpenCode Go** 提供商是另外的连接：它们使用 API 密钥和 Rakazo 自己的运行时。OpenCode CLI 的模型只能用作主模型，不能用作备用、审批或计算机模型。“自动”（Auto）审批也不会使用它：如果没有[审批模型](#审批)，`.env` 中也没有默认模型，Auto 会在每次更改前询问。请连接使用 API 密钥的模型，例如 **OpenCode Go** 上的决策模型。如果要让机器人使用其计算机屏幕，请选择能识别图片的主模型：当主模型运行在 OpenCode CLI 上时，单独设置的计算机模型不起作用。

如果要把 OpenCode 设为服务器的默认模型，请在 `.env` 中设置。桌面应用的 **This computer** 服务器没有这项设置，请在其 **Settings → Models** 中连接。

```env
PI_DEFAULT_PROVIDER=opencode-cli
PI_DEFAULT_CREDENTIALS=host
PI_DEFAULT_MODEL=opencode/big-pickle
```

请使用 `opencode models` 中的模型 ID。每个聊天都会延续 OpenCode 上一回合的会话，因此 OpenCode 会保留上下文和提示词缓存；重启后，下一回合会带着最近的聊天开始新会话。当 OpenCode 运行的模型接受图片时，OpenCode 上的机器人可以通过与其他机器人相同的工具和审批使用其计算机屏幕，并查看用户发送的图片。Rakazo 认识该模型时以自己的模型列表为准，因此纯文本模型两者都不会获得。用量计入你的 OpenCode 套餐或提供商，Rakazo 不显示这些运行的费用。你对 OpenCode 及其所访问模型的使用受它们各自的条款约束。

CLI 在私有工作目录中运行，环境变量采用允许列表：API 密钥和其他服务器密钥永远不会传给它。

### 在 Docker 中使用 OpenCode

免费模型可以直接连接。要列出模型，或为套餐或提供商登录，请在 API 容器中运行 CLI，然后重新打开 **Settings → Models** 中的该连接：

```bash
docker compose --env-file .env -f docker-compose.images.yml exec api opencode models --standalone
docker compose --env-file .env -f docker-compose.images.yml exec api opencode auth login --standalone
```

API 和 worker 共用这一登录，它保存在 `/data` 卷上，重新创建容器后仍然有效。该卷的备份会包含此登录，请妥善保密。OpenCode 在容器中与 Rakazo 使用同一个用户运行，因此环境变量允许列表并不能将它与容器内 Rakazo 自己的文件和进程隔离。

## Antigravity CLI

只有你自己使用的服务器可以通过 Google 官方的 Antigravity CLI（`agy`）运行机器人，这样涵盖 Antigravity 的 Google 套餐也能用于你的机器人。每个回合，Rakazo 都会在服务器上启动 `agy acp`，并按 [OpenCode](#opencode-cli) 中描述的方式通过 Agent Client Protocol 与它通信：CLI 使用 Rakazo 的工具和审批运行机器人的回合，Rakazo 负责聊天和记忆。每个会话都会关闭 CLI 的所有内置工具，它试图使用其中之一的回合会被停止。CLI 会把机器人的指令追加到自己的系统提示词中，而不是替换它。Rakazo 从不读取或刷新你的 Google 登录。

需要：

- API 和 worker 在你自己的计算机上从源码检出运行，并与 CLI 使用同一个操作系统用户。和 OpenCode 一样，这只适用于你自己的机器。
- 该用户的 `PATH` 中有新版 `agy`。`agy acp --help` 必须列出 `--gemini-dir` 和 `--process-per-session`。
- 服务器上只有一个账号，与其他 CLI 方式相同。

请以运行 Rakazo 的用户身份登录。如果之前为 Rakazo 登录的是 Antigravity 的默认配置，请为新的配置目录登录一次。如果 `.rakazo-antigravity` 已存在，请在登录前确认它是该用户拥有的私有目录。在 macOS 和 Linux 上使用 `700` 权限，并将任何符号链接替换为目录。在 macOS 或 Linux 上运行：

```sh
mkdir -p -m 700 "$HOME/.rakazo-antigravity"
agy acp --gemini-dir "$HOME/.rakazo-antigravity" --login
```

在 Windows 上，请在 PowerShell 中运行同一条 `agy` 命令。Rakazo 使用这个配置目录启动 CLI，由 CLI 管理登录、设置和会话。机器人使用单独的配置目录，与日常使用的 Antigravity hook、MCP 服务器和技能分开。

```env
PI_DEFAULT_PROVIDER=antigravity-cli
PI_DEFAULT_CREDENTIALS=host
PI_DEFAULT_MODEL=<a model the CLI offers>
```

如果模型 ID 不是 CLI 提供的模型，运行错误会列出它提供的模型。Antigravity 上的机器人可以使用其计算机屏幕并查看用户发送的图片，与 OpenCode 相同。用量计入你的 Google 套餐，Rakazo 不显示这些运行的费用。你的使用受 [Google 的 Antigravity 条款](https://antigravity.google/terms)约束。

## Ollama Cloud

在 **Settings → Models** 中选择 **Ollama Cloud**，粘贴来自 ollama.com 的 API 密钥，然后从加载出的列表中选择模型。这使用 OpenAI 兼容连接，无需配置环境变量；即使 `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=0` 也仍然可用。`RAKAZO_MODEL_PROVIDER_ALLOWLIST` 不含 `ollama-cloud` 时会移除该预设，在 `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=0` 下还会移除其主机豁免；见[限制模型提供商](#限制模型提供商)。

## OpenAI 兼容连接

每个用户也可以在网页和移动端的 **Connect a model** / **Settings → Models** 中连接自己的 OpenAI 兼容端点。选择 **OpenAI-compatible**，填写服务器基础 URL（例如 `http://127.0.0.1:8000/v1`）、准确的模型 ID，以及可选的 API 密钥。可在 **Advanced** 中添加可选的请求头；其值加密保存，之后只显示名称。公网主机和普通主机名在接收 API 密钥或自定义请求头时需要 HTTPS，并且必须只解析到公网地址。在 API 和 worker 上设置 `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=0` 可以阻止它们。字面私有 IP、回环地址、mDNS `.local` 名称和 `host.docker.internal` 目标不受此限，但除非在 API 和 worker 上设置 `MCP_ALLOW_PRIVATE_ENDPOINT=true`（对所有用户生效），否则会被拒绝。保存时、模型发现时以及每次运行时都会检查。使用 Docker 镜像安装和桌面应用时，`localhost` 或 `127.0.0.1` 连接会（通过 `host.docker.internal`）访问运行 Docker 的计算机。在 Linux 上，模型服务器必须监听 Docker 网桥能访问的地址，而不能只监听 `127.0.0.1`。

对于主机名解析到私有 IP 的自托管端点，请在 API 和 worker 的部署环境中设置 `RAKAZO_OPENAI_COMPAT_PRIVATE_HOSTS=models.example.test,other.example.test`，然后重建这些容器。条目必须是精确主机名（大小写不敏感，可带末尾点），不能使用 URL、后缀或通配符。按照惯例，mDNS `.local` 名称指向局域网主机，因此无需加入。mDNS 在 API 和 worker 运行的位置解析：原生安装和支持 mDNS 的主机可用，容器网桥 DNS 通常不行。这些主机忽略 `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC`；DNS 的每个答案都必须是私有地址，元数据和链路本地目标仍会被阻止。这适用于模型发现和模型请求。HTTPS 仍会校验主机名的证书。和私有 IP 端点一样，受信任主机名也允许携带 API 密钥使用 HTTP；除非网络可信，否则请使用 HTTPS。只允许你自己控制的主机。私有端点要求部署设置 `MCP_ALLOW_PRIVATE_ENDPOINT=true`；任何应用账号都不能绕过该策略。

如果该端点的模型接受图片，连接时在 **Advanced** 中启用 **Supports images**，让附件和截图计算机工具保持可用。已有连接默认不启用。对于集中管理的端点，部署级回退仍然是 `RAKAZO_OPENAI_COMPATIBLE_VISION_MODELS=gpt4o-vision,llava`。

## 限制模型提供商

在 API 和 worker 的部署环境中设置 `RAKAZO_MODEL_PROVIDER_ALLOWLIST=provider1,provider2`，然后重建这些容器，即可限制用户能连接的模型提供商。条目是模型注册表中的提供商 ID（例如 `openrouter`、`anthropic`，以及表示 OpenAI 兼容端点的 `openai-compatible`）。该列表作用于模型目录：不在列表中的提供商不会提供，其密钥在保存和导入时会被拒绝，机器人不能切换到它，其运行会以明确的错误失败。未设置或为空的列表表示允许所有提供商，行为与不设置完全相同。

托管的 OpenAI 兼容预设包括 Ollama Cloud（`ollama-cloud`）、Concentrate AI（`concentrate`）和 DeepInfra（`deepinfra`）。在 **Settings → Models** 中选择其一，填写 API 密钥并选择模型，Rakazo 会自动加载模型列表。即使 `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=0`，它们的 HTTPS 主机仍然可用。设置提供商允许列表时，请包含 `openai-compatible` 以及要保留的预设 ID。省略某个预设 ID 会隐藏它并移除其主机豁免。

## 思考能力

对于接受标准 `reasoning_effort` 的服务器，连接时在 **Advanced** 中启用 **Supports thinking**。该设置保存在连接上（无需环境变量或重启）。已有连接默认不启用。部署本地模型通过 `RAKAZO_LOCAL_REASONING_MODELS` 启用；只有想改用个人连接时才需要通过 **Settings → Models** 重新连接。

启用后的连接默认使用中等思考强度。网页和桌面在机器人的高级设置中提供 **Thinking**；移动端遵循相同的后端策略。Rakazo 发送标准的 `reasoning_effort`（`minimal`、`low`、`medium`、`high`，关闭时为 `none`）；服务器负责针对具体模型的转换。服务器不支持标准强度参数时，请保持 **Supports thinking** 关闭。现有 token 上限仍然适用；强度不是单独的思考 token 预算。

## 提示词缓存能力

模型连接 API 接受 `cacheCapabilities`，包括 `scope`、`retentionMs`、`minimumTokens` 和 `retentionMode`。只有端点确实支持在该时间窗口内复用前缀时，才声明正的 `retentionMs`。对于这些带有可用历史检索工具的连接，运行时会自动使用感知缓存的上下文：冷请求时近期历史保持有界，后续请求在缓存可能仍然有效且符合上下文预算时保留所选前缀。保留时间未知或 `retentionMode: "none"` 的连接沿用默认检索策略，其保留的历史会连续几轮对话都从同一条消息开始，而不是每次都移动，因此缓存的前缀得以保持。显式指定的执行器上下文策略仍然优先。没有可用历史检索工具的调用方会继续把原始历史压缩到模型的上下文预算内，而不是用快照替代。

缓存是否仍然有效只是建议性的。修改指令或工具、上下文压力、worker 被驱逐或进程重启，都可能需要重新处理提示词。这些设置不会创建后端 KV 快照，也不会让模型保持加载；保留和会话切换由推理服务器负责。

## 付费数据服务

机器人可以通过一个部署账户查询付费数据（地图地点、搜索结果、工作邮箱、人物和公司资料、社交帖子、SEO 数据）。此功能默认关闭。在 worker（内联执行时还包括 API）中配置：

```dotenv
PAID_SERVICES_PROVIDER=treg
PAID_SERVICES_API_KEY=replace-with-org-scoped-token
```

`PAID_SERVICES_PROVIDER` 接受 `disabled`（默认）、`treg` 或 `fake`（仅用于离线测试）。`PAID_SERVICES_BASE_URL` 可把请求指向自托管的 Treg，而不是 `https://treg.to`。请使用组织级令牌，并保持账户余额充足或开启自动充值：余额为空时每次调用都会失败。

机器人通过 `find_tool` 查找付费服务，并通过 `service_call` 调用；调用和其他操作一样遵循机器人的审批模式。只提供只读查询：账户操作、生成任务以及需要账户自身连接的服务不会开放。每次调用都有一个由机器人设置、审批卡展示的费用上限（最多 $2），提供商会在收费前强制执行。启用模型额度时，调用会先从组织额度中预留该上限，再按提供商实际收费加 20% 结算，且不会超过上限；提供商未收费的调用免费。可能已运行但没有返回结果的调用会保留预留，交由额度核对器标记。每次调用都会出现在用量中的 `services` 提供商下。

## 图片与视频生成

机器人媒体工具默认关闭。在 worker（内联执行时还包括 API）中配置提供商及其通用 HTTP 连接：

```dotenv
MEDIA_GENERATION_PROVIDER=fal
MEDIA_GENERATION_BASE_URL=https://queue.fal.run
MEDIA_GENERATION_API_KEY=replace-with-media-api-key
MEDIA_GENERATION_IMAGE_MODEL=fal-ai/flux/schnell
MEDIA_GENERATION_VIDEO_MODEL=fal-ai/wan/v2.2-a14b/text-to-video
```

仅生成图片时，`openai` 改用 Images API（`POST /images/generations`）：

```dotenv
MEDIA_GENERATION_PROVIDER=openai
MEDIA_GENERATION_BASE_URL=https://api.openai.com/v1
MEDIA_GENERATION_API_KEY=replace-with-media-api-key
MEDIA_GENERATION_IMAGE_MODEL=gpt-image-1
```

`openrouter` 通过 OpenRouter 的 Images API（`POST /images`）生成图片，通过其视频任务 API（`POST /videos`）生成四秒视频；可设置其中一个模型或两个都设置：

```dotenv
MEDIA_GENERATION_PROVIDER=openrouter
MEDIA_GENERATION_BASE_URL=https://openrouter.ai/api/v1
MEDIA_GENERATION_API_KEY=replace-with-media-api-key
MEDIA_GENERATION_IMAGE_MODEL=openai/gpt-image-1-mini
MEDIA_GENERATION_VIDEO_MODEL=google/veo-3.1-fast
```

视频模型必须接受四秒时长。

`MEDIA_GENERATION_PROVIDER` 接受 `disabled`（默认）、`fal`、`openai`、`openrouter` 或 `fake`（仅用于离线测试）。基础 URL 可选，默认使用上面对应提供商的地址。只为要启用的能力设置图片或视频模型字段；`openai` 只接受图片模型。兼容服务器可以使用同一组连接字段；模型必须支持相应的 fal 队列 API 以及 Flux/Wan 的输入和输出格式，或支持在响应中返回 base64 图片数据（`b64_json`）的 Images API。凭据保留在服务器上。请把这些值放进部署的密钥配置；绝不要提交真实凭据。

机器人使用 `generate_image` 附上一张图片（PNG、JPEG 或 WebP），或使用 `generate_video` 提交一段四秒 MP4。视频工具返回任务 ID 和排队或运行中状态。worker 会在后台持续检查任务（重启后也会继续），并把完成的视频发送到发起请求的聊天，且只发送一次；之后机器人会获得一个回合来跟进。视频失败或一小时后仍未完成时会被标记为失败，机器人会获得一个回合来说明。机器人也可以带 `jobId` 再次调用该工具查询进度。使用现有的按机器人工具开关和操作审批规则控制访问。两个工具默认都需要审批。工单板运行无法使用这些仅限聊天的媒体工具，让工单工作留在看板上。

每次运行最多提交两次（包括失败的提交）。提交永远不会自动重试：丢失的响应可能意味着提供商已经接受并对请求计费。提供商错误不会包含远程响应体。请在提供商处配置账户预算和限流；运行次数上限不是货币预算。提供商的 429 响应会直接返回，不会自动重试。输出必须同时满足 10 MiB 媒体上限和所配置的附件上限；更大的输出会被拒绝。

图片使用现有的聊天内联渲染。MP4 文件在网页和 Electron 中可用原生视频控件预览，在移动端通过现有的原生文件流程打开或下载。不需要新的移动端播放器或设置界面。

## 语音

### macOS 声音

API 在 macOS 上运行时，语音设置还会提供 **macOS**，无需密钥。API 用系统自带的 `/usr/bin/say` 把每条回复渲染成音频片段，因此它在收听者的设备上播放，并能像其他声音一样停止。Docker 和 Linux 主机不会列出它。

### 朗读摘要

默认关闭。设置 `VOICE_SUMMARY_MIN_CHARS`（例如 `600`）后，长于该字符数的机器人回复会由语音朗读一段由该机器人自己的模型撰写的简短摘要。每段摘要都是一次额外的模型调用，计费给该机器人。聊天保留完整回复；摘要调用失败时会朗读完整回复。

### Fish Audio

`FISH_TTS_MODEL` 为未选择模型的连接设置 Fish Audio 语音模型（默认 `s2.1-pro`），`FISH_ASR_MODEL` 设置转写模型（默认 `transcribe-1-pro`）。请在 API 和 worker 上设置。

### 通话

在 API 和 worker 上设置 `PHONE_CALLS_ENABLED=true` 后，机器人可以在应用中给用户打电话，用户也可以按住说话。`PHONE_CALL_COOLDOWN_MINUTES`（默认 `2`）是机器人两次呼叫同一人之间的最短间隔，`PHONE_CALL_RING_SECONDS`（默认 `45`）是未接听呼叫的响铃时长。

移动端原生来电和可选的 APNs VoIP 配置见[移动端来电（英文）](../self-host-clients.md#mobile-incoming-calls)。
