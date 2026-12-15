# 自托管 Rakazo

[English](../self-host.md) | 简体中文

在自己掌控的机器上运行 API、后台任务、网页应用、数据库和机器人计算机。
Rakazo 需要持续运行的后端服务，不是静态网站；`apps/www` 中的官网可以单独托管。

## 托管平台

选择一种一键部署方式。

- [部署到 DigitalOcean](https://marketplace.digitalocean.com/apps/rakazo?refcode=de7fd0239eb7&action=deploy)（推荐链接），创建预装 Rakazo 的 Droplet。
- [部署到 Railway](https://railway.com/new/template/rakazo-template)（[设置指南（英文）](../../infra/railway/README.md)）
- [部署到 Render](https://render.com/deploy?repo=https://github.com/elie222/rakazo)（[设置指南（英文）](../../infra/render/README.md)）

## 准备条件

- 一台 2 vCPU、4 GB 内存的服务器。Rakazo 本身约占 1 GB；每台运行中的机器人计算机最多可用 2 GB（`RAKAZO_COMPUTER_MEMORY`），因此有多个繁忙机器人时请增加内存，或使用远程计算机提供商。
- Docker Engine 26 或更新版本（API 1.45+）、Compose 插件、curl 和 OpenSSL。在 Linux 上以 root 运行安装器时会自动安装 Docker。使用已发布镜像时不需要 Node.js。
- 可用的模型：注册后在应用中连接提供商，或使用自己运行的模型服务器，见[模型接入](./self-host-models.md)。
- 对公网提供服务时，需要域名和 TLS，见[生产部署（英文）](../self-host-production.md)。

## 已发布镜像（无需检出源码）

在空目录中运行：

```bash
mkdir -p rakazo && cd rakazo &&
curl -fsSLO https://raw.githubusercontent.com/elie222/rakazo/main/infra/compose/install-images.sh &&
bash install-images.sh
```

安装器下载 `docker-compose.images.yml` 和 `.env.images.example`，生成包含随机密钥的 `.env`，然后拉取并启动镜像。
再次运行会保留已有的 `.env`。密钥要求与恢复方法见[密钥清单](./self-host-secrets.md)。

如需先配置公开地址、镜像标签或可选提供商：

```bash
bash install-images.sh --prepare-only
# 编辑 .env 后启动
bash install-images.sh
```

当 `RAKAZO_IMAGE_TAG` 为 `v0.8.0` 这样的发布版本时，安装脚本会从该版本而不是 `main` 下载 Compose 文件。

`SANDBOX_PROVIDER` 默认为 `docker`，无需远程计算机服务账号即可使用本地 Docker 计算机。
镜像版 Compose 会在内部网络运行沙箱监督服务，并拉取计算机镜像。
可选远程提供商为 `e2b`、`novita`、`daytona`、`createos`、`boat` 或 `digitalocean`；选择后填写对应的 API 密钥。
远程计算机的选择与密钥配置见[计算机提供商（英文）](../self-host-sandbox-providers.md)。
无论选择哪种提供商，这套 Compose 都要求配置 `SANDBOX_SUPERVISOR_TOKEN`；留空会拒绝启动。

也可以设置 `OPENROUTER_API_KEY`；如需使用插件，再设置 `COMPOSIO_API_KEY`。
也可以注册后在界面中连接模型。Claude Pro 或 Max 以及符合条件的 ChatGPT 套餐可以在 **Settings → Models** 中用各自的账号登录连接（见[模型订阅（英文）](../model-subscriptions.md)）。

默认镜像标签是 `latest`，仅跟随稳定发布版本；发布的镜像同时支持 `amd64` 和 `arm64`。
安装前必须已有稳定发布版本；安装器不会回退到主分支构建。默认不启用自动更新；如需启用，
请参阅[定时稳定版更新（英文）](../self-host-upgrading.md#scheduled-stable-updates)。
固定版本与更新方法见[升级](./self-host-upgrading.md)。

打开 [http://127.0.0.1:5173](http://127.0.0.1:5173)，注册并连接模型。注册账号不会自动获得服务器管理权限。
在机器人中打开计算机，或发送需要使用桌面的消息，即可启动本地 Docker 计算机。

### 公网访问

镜像版默认只在回环地址 `127.0.0.1:5173` 监听。在宿主机上配置 TLS 反向代理，例如：

```Caddyfile
app.example.com {
	reverse_proxy 127.0.0.1:5173
}
```

在 `.env` 中将 `BETTER_AUTH_URL`、`WEB_ORIGIN` 和 `API_URL` 都设为同一个 HTTPS 来源地址，
并将 `RAKAZO_HOST` 设为其主机名，例如 `app.example.com`。Cookie 和跨域检查使用这些地址。
网页服务会将 `/api` 和 `/rpc` 代理到后端，不要将 `3100` 端口暴露到公网。

如果还要通过其他主机名访问（例如局域网 IP 或 tailnet 名称），请用逗号分隔写入
`RAKAZO_ALLOWED_HOSTS`。否则网页服务会拒绝其他 `Host` 请求头，计算机屏幕可能保持空白。
如需 Compose 内置 Caddy 或完整的主机加固流程，使用[生产部署指南（英文）](../self-host-production.md#public-single-vm-deployment)。

在应用前再加一层 Cookie 登录门（例如 Google / oauth2-proxy）时，必须把计算机屏幕路径 `/novnc/session/*` 单独转发到 Rakazo，由应用校验屏幕能力 URL，否则画面会一直被外层登录重定向挡住。见[登录门与计算机屏幕](./self-host-login-gate.md)。

### 从 Docker 面板部署

能从 URL 部署 Compose 文件的服务器面板（Hostinger 的 Docker Manager、Coolify、Dokploy 等）不需要 shell、安装器或 `.env`。粘贴：

```text
https://raw.githubusercontent.com/elie222/rakazo/main/infra/compose/docker-compose.standalone.yml
```

它就是镜像版 Compose 文件，只多一项：首次启动时，一次性的 `secrets` 服务会把安装器会生成的所有密钥（见[密钥清单](./self-host-secrets.md)）生成到 `secrets` 卷中。之后的启动会复用它们，绝不替换。每个服务只拿到自己用到的密钥副本。你在面板中设为环境变量的值总是优先于生成值，因此要么在首次启动前设置，要么不设置：修改数据库密码或 `ENCRYPTION_KEY` 会破坏已有安装。

只要用户不是通过 `127.0.0.1` 访问 Rakazo，就要把 `RAKAZO_PUBLIC_URL` 设为用户打开的地址，例如 `https://app.example.com`：它会设置 `BETTER_AUTH_URL`、`WEB_ORIGIN` 和 `API_URL` 并允许该主机；不设置时应用会拒绝该地址。可选变量：

- `OPENROUTER_API_KEY`，或注册后在应用中添加模型。
- `RAKAZO_WEB_BIND`：网页端口保持在 `127.0.0.1:5173`，在你决定之前不会公开。如果面板的代理通过 Docker 网络访问 `web` 服务的 5173 端口，保持不变即可。要直接通过服务器地址打开应用，请设置 `RAKAZO_WEB_BIND=0.0.0.0` 和 `RAKAZO_PUBLIC_URL=http://<server-address>:5173`。这样会通过明文 HTTP 提供登录，因此只用于试用 Rakazo，正式使用前请在前面加上 TLS。

`secrets` 卷保存 `ENCRYPTION_KEY`，因此要和数据库一起备份：没有它就无法读取加密内容。删除该栈的卷会同时删除两者。

[管理命令](#管理命令)通过同一个启动步骤运行，它会读取生成的密钥：`docker compose exec api sh /run/rakazo-secrets/start node dist/cli/admin.js …`。

### 受限网络

安装脚本、Compose 文件或镜像无法下载时，见[受限网络与镜像下载](./self-host-restricted-network.md)。
下载镜像设置不会自动解决模型和远程计算机提供商的网络访问问题。

## 任意 VPS：粘贴 user data

DigitalOcean、Vultr、Akamai（Linode）、Hetzner 和 Hostinger 等主机商在创建服务器时可以接收 cloud-init “user data” 脚本。创建一台 Ubuntu 22.04 或更新版本、[满足上述配置](#准备条件)的服务器，把 [`infra/cloud-init/user-data.yaml`](../../infra/cloud-init/user-data.yaml) 粘贴到该字段中，Rakazo 会在首次启动时自行安装到 `/opt/rakazo`，无需 SSH。`/var/log/cloud-init-output.log` 显示进度。

它的两个设置都是可选的。`OPENROUTER_API_KEY` 为所有人提供模型；user data 始终可以从主机的元数据服务读取，因此你也可以改为在应用中连接模型。不设置 `RAKAZO_DOMAIN` 时，Rakazo 只监听服务器的回环地址：用 `ssh -N -L 5173:127.0.0.1:5173 root@SERVER_IP` 打开 SSH 隧道，然后访问 `http://127.0.0.1:5173`。

要公开提供服务，把域名的 DNS 指向该服务器并运行：

```bash
sudo bash /opt/rakazo/setup-server.sh --domain app.example.com
```

它会在 `.env` 中设置公开地址、重启服务栈并启动 Caddy，由 Caddy 为该域名自动申请 HTTPS 证书。在 user data 中设置 `RAKAZO_DOMAIN` 会在首次启动时完成同样的操作。注册默认开放，因此创建好自己的账号后请关闭注册：

```bash
sudo bash /opt/rakazo/setup-server.sh --close-signup
```

该脚本可以安全地重复运行，登录提示也会重复给出下一步。

## 从源码运行

需要 Node.js 24.x（至少 24.24.0）或 26.15.0 及以上版本、pnpm 12 和 Docker；不支持 Node.js 25.x。
从仓库根目录开始：

```bash
cp .env.example .env
```

将 `POSTGRES_PASSWORD` 和 `POSTGRES_APP_PASSWORD` 分别设为 `openssl rand -hex 16` 生成的值，
并填入 `DATABASE_MIGRATION_URL` 和 `DATABASE_URL`。
为 `BETTER_AUTH_SECRET`、`ENCRYPTION_KEY`、`SCREEN_PROXY_SECRET` 和 `SANDBOX_SUPERVISOR_TOKEN`
分别生成至少 32 个字符的独立密钥；`ENCRYPTION_KEY` 使用 64 个十六进制字符。已有安装必须保留原密钥，否则已存储的凭据可能无法解密。

```bash
pnpm install
pnpm sandbox:build
pnpm dev
```

打开终端打印的地址，默认是 `http://127.0.0.1:5173`。`pnpm dev` 会先准备数据库并应用迁移。
开发服务运行时，可用 `pnpm --filter @rakazo/desktop dev` 启动桌面端，并选择“现有实例”。
桌面端的“这台电脑”选项会自行安装镜像版服务，默认使用 `45173` 端口，与开发服务不同。
该服务只监听回环地址，手机无法连接；见[桌面端“这台电脑”服务（英文）](../self-host-clients.md#desktop-this-computer-servers)。

在直接运行 API 和 worker 的无头 Linux 主机上，请安装 Fontconfig 和一种拉丁字体，用于 PNG 图表标签。Debian 和 Ubuntu 上安装 `fontconfig` 和 `fonts-dejavu-core`。

在 WSL 中开发时，将仓库和 `data` 放在 Linux 文件系统中，例如 `~/rakazo`，并以普通用户运行。
宿主机运行的监督服务会让机器人容器使用该用户的 UID/GID。
若无法访问 Docker Desktop 容器 IP，在 `.env` 中设置 `SANDBOX_CONTROL_VIA_LOOPBACK=true`；
Compose 内运行监督服务时不要设置此项。

在 Windows 上，如果旧克隆使用 `core.autocrlf=true`，计算机面板可能卡在启动阶段
（沙箱日志出现 `bash\r`）：请在干净的工作树中运行 `git config core.autocrlf false`，
再运行 `git add --renormalize . && git checkout -- .`，然后重新运行 `pnpm sandbox:build`。

## 使用源码版 Compose

准备好 `.env` 后，也可以在仓库根目录运行：

```bash
docker compose --env-file .env -f infra/compose/docker-compose.yml up --build
```

Postgres 默认仅在 Compose 内部网络开放。密码宜使用无需 URI 转义的字符，例如随机十六进制字符串。
已有数据卷保留首次初始化时的用户、密码和数据库；仅修改 `.env` 不会更改数据库中的密码。
不要用 `docker compose down -v` 排障，它会删除数据库状态。需要从宿主机连接时，使用
`infra/compose/docker-compose.postgres-host.yml` 叠加配置，仅开放 `127.0.0.1:5433`。
也可以直接进入数据库容器：

```bash
docker compose --env-file .env -f infra/compose/docker-compose.yml \
  exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

不要把 Postgres 发布到公网接口。

## 配置与运维

- [模型接入、审批与语音](./self-host-models.md)
- [备份与恢复](./self-host-backups.md)
- [升级](./self-host-upgrading.md)
- [受限网络与镜像下载](./self-host-restricted-network.md)
- [无影云电脑](../wuying-computers.zh-CN.md)
- [配置](./self-host-configuration.md)、[密钥清单](./self-host-secrets.md)、[账号与登录](./self-host-accounts.md)（含[设置团队](./self-host-accounts.md#设置团队)）、[工具集成](./self-host-integrations.md)
- [存储与加密](../self-host-storage.md)、[日志与监控](../self-host-observability.md)、[客户端](../self-host-clients.md)（英文）

## 管理命令

`admin.js` 在 API 容器中执行操作者任务。它需要服务器的 shell 访问权限，不开放任何端口。

```bash
docker compose --env-file .env -f docker-compose.images.yml exec api \
  node dist/cli/admin.js bot webhook-key <bot-id> [--rotate] [--json]
```

`bot webhook-key` 为没有 webhook 密钥的机器人生成新密钥，并打印其 webhook URL（有[已发布的 webhook 地址（英文）](../self-host-webhooks.md)时使用该地址，否则使用 `API_URL`，再加上 `/api/v1/bots/<bot-id>/webhook`）和密钥。机器人已有密钥时只打印 URL；`--rotate` 会替换密钥，旧密钥随即失效。`--json` 打印一行 `{"botId","url","key","created"}`，便于通过管道传给其他程序，让密钥不出现在聊天和日志中。每个新密钥都会记录为带 `by: operator` 的 `credential.changed` [安全事件（英文）](../self-host-observability.md#security-events)。

### 暂停 Space

```sh
node dist/cli/admin.js space pause <space-id>
node dist/cli/admin.js space status <space-id>
node dist/cli/admin.js space resume <space-id>
```

`space pause` 会冻结一个 Space，例如在将其数据库复制到别处时使用。正在进行的运行会被取消。任何触发器都不会启动新的运行，例行任务和排队中的任务会暂停等待，其成员和 API 密钥会收到 “This space is paused” 错误。发往该 Space 的聊天消息和 Webhook 会被接收并丢弃，因此恢复后不会重放。发往其机器人的邮件则会以临时失败拒绝，让发件方邮件服务器保留并在 Space 恢复后重试投递，或在迁移后投递到新服务器。其计算机保持原样。`space status` 会报告是否仍有活跃运行；如果有，请再次运行 `space pause`。已停止运行的 worker 可能需要几分钟完成当前步骤，因此当 `status` 给出时间时，请等到该时间后再复制。`space resume` 会将其恢复原状：等待中的任务会继续执行，暂停期间到期的例行任务会执行一次。这两个操作都会记入审计日志。

### 删除计算机

```sh
node dist/cli/admin.js computer delete <computer-id> --confirm
```

`computer delete` 会永久移除一台没有机器人使用的云计算机，包括其在提供商处的沙箱、已保存文件和数据库记录。其用量历史会保留。如果仍有机器人使用该计算机，命令会拒绝执行。省略 `--confirm` 可以预览将删除的内容。

### 删除账号与计费

用 `node dist/cli/admin.js access grant <email> <free-months> [standard|pro|max|ultra]` 赠送自带密钥使用权限。例如，`node dist/cli/admin.js access grant person@example.test 6 max` 会在不创建订阅的情况下提供六个 30 天月的 Max 权益。同一命名档位的赠送会延长其到期时间。当组织使用自己的 API 密钥，且没有有效订阅或等待计费恢复的订阅时，适用未过期的最高命名档位。省略档位时使用原来的 Standard 权限赠送。

以下命令在 API 容器中运行。省略 `--confirm` 可以预览目标和操作。

```sh
node dist/cli/admin.js account delete person@example.test --confirm
node dist/cli/admin.js billing cancel person@example.test --confirm
node dist/cli/admin.js billing refund person@example.test EXAMPLE-0001 --confirm
```

- **删除账号**使用与 Settings 相同的清理流程。它会永久删除该账号及其相关 Space，取消其订阅，并且需要数据库任务运行器。
- **取消计费**会立即结束所选组织的订阅，并让其未完成的结账失效。如果该账号拥有多个计费组织，请在邮箱后传入组织 ID。
- **计费退款**会全额退还一张已支付、只有一笔无争议卡费的发票。确认前请检查发票和额度使用情况。模型额度购买的退款会通过常规计费同步对账。要结束周期性套餐，请使用单独的取消命令。

## 报告问题

镜像版可以生成诊断报告，附到[自托管问题](https://github.com/elie222/rakazo/issues/new?template=self-host.yml)中：

```bash
docker compose -f docker-compose.images.yml exec api node dist/cli/diagnostics.js
```

源码版改为在仓库根目录运行下面的命令，生产部署换用 `infra/compose/docker-compose.prod.yml`：

```bash
docker compose --env-file .env -f infra/compose/docker-compose.yml exec api node dist/cli/diagnostics.js
```

报告包含版本、功能开关、迁移状态、任务队列健康状况、各机器人的 MCP 服务器健康状态、过去一天按类型分组的失败运行以及最近运行情况；不会输出密钥、设置值、姓名、地址、路径或消息内容，服务器、机器人和运行仅显示为短哈希。
用户让机器人报告问题时，反馈只保存在本服务器的 `feedback_reports` 表中，不会自动发送给 Rakazo 项目。
