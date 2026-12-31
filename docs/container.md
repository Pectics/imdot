# 用 Docker 或 systemd 运行 imdot

[首页](../README.md) · [配置向导](setup.md) · [客户端和进程分工](deployment.md) · [Compose 示例](../examples/compose.yaml)

一份配置只供一位可信所有者使用，同时只运行一个常驻进程。imdot 的 HTTP 服务始终绑定 `127.0.0.1`。按客户端所在位置选择一种方式。

| 使用场景 | 运行方式 | 入口 |
| --- | --- | --- |
| Linux 或 macOS 本机使用 stdio | Compose `local` | 客户端用 `exec -T` 启动前端，不发布端口 |
| Linux 本机使用 HTTP，或连接宿主机回环地址上的 SnowLuma | Compose `host` | 共享主机网络，本机 HTTP 用独立 Bearer |
| ChatGPT 远程接入 | Compose `https` | Caddy 提供 HTTPS，imdot 使用 OAuth 和所有者配对码 |
| macOS 本机使用 HTTP，或直接用主机上的 Node | [原生运行](#原生运行) | 本机回环地址或 stdio |
| Linux 登录后常驻 | [systemd 用户服务](#systemd-用户服务) | 合并启动，或分别监督 daemon 与 HTTP 前端 |

使用[出站代理](deployment.md#出站代理)时，通过 Compose 的 `environment` 或 `env_file` 将变量传给 imdot 应用容器，选择容器内可达的网关地址。systemd 可在应用单元的 `[Service]` 中用 `EnvironmentFile=` 引用权限为 0600 的私有环境文件。分开部署时可让两个应用单元引用同一文件。

## 首次构建和配置

在仓库根目录使用 Docker Engine 或 Docker Desktop 的 Linux 容器，建议使用 Docker Compose 2.23.1 或更新版本。镜像使用 Node.js 26 和 pnpm 12.29.0，宿主机无需安装它们。以下 Bash / zsh 函数固定项目名和文件路径，用 `--env-file /dev/null` 避免 Compose 自动解析当前目录的 `.env`。新终端需要重新定义函数。

```bash
imdot_root="$PWD"
imdot_compose() {
  docker compose --env-file /dev/null -p imdot -f "$imdot_root/examples/compose.yaml" "$@"
}

imdot_compose --profile local build imdot
imdot_compose --profile local run --rm imdot node dist/cli.js init -c /data/imdot.json
imdot_compose --profile local run --rm imdot node dist/cli.js doctor --offline -c /data/imdot.json
```

这里的 `run --rm` 只运行一次命令，三个模式共用同一份镜像和数据卷。按需选择 stdio、Streamable HTTP 或「ChatGPT · 远程 OAuth」。暂时没有账号时，可选「暂不接入平台」和 HTTP 验证启动。空 stdio 配置无需常驻进程。

容器内登录 Microsoft 时建议使用设备码。需要本机浏览器回调的授权流程建议在主机上完成。隔离网络中的容器和主机有各自的回环地址，不要为登录临时开放公网端口。

镜像以 UID/GID `1000:1000` 运行。卷 `imdot-data` 挂在 `/data`，保留 `imdot.json`、`.env` 和 `.imdot/` 中的订阅、授权记录、登录缓存及其他状态。由 imdot 直接读取同目录的 `.env`，无需将它交给 Compose 或加入镜像。向导会原子替换文件，须使整个目录可写。若改用宿主机目录，预先核对容器内属主，私有目录用 0700，文件用 0600，并确保文件系统支持 Unix socket、硬链接和 SQLite 文件锁。macOS 优先使用 Docker 命名卷。

### 可选的媒体解码器

默认镜像无需安装 FFmpeg。要发送[图片缩略图和视频封面](notifications.md#图片缩略图和视频封面)，可用以下命令替换上面的构建命令。升级时也传入同一构建参数。

```bash
imdot_compose --profile local build --build-arg IMDOT_FFMPEG=1 imdot
```

构建后再在向导中启用缩略图。保留只读容器和原有挂载即可。仅使用消息、名称和转发卡片预览时无需这个构建参数。

## 选择一个 Compose 模式

示例没有自动启动的服务，每次只启用一个 [profile](https://docs.docker.com/compose/how-tos/profiles/)。切换前先对原模式执行 `down`，保留数据卷。不要使用 `--profile '*'` 或在另一处运行同一账号。

### local · 不发布端口

已配置平台或需要测试空 HTTP 服务时，启动容器。

```bash
imdot_compose --profile local up -d
imdot_compose --profile local ps
```

在本机 MCP 客户端中将以下命令拆成可执行文件 `docker` 和参数，替换仓库绝对路径。保留 `-T`，让客户端直接接管标准输入输出。空 stdio 配置可跳过上面的启动步骤，把下方的 `exec -T` 换成 `run --rm -T`。

```bash
docker compose --env-file /dev/null -p imdot -f /absolute/path/to/imdot/examples/compose.yaml --profile local exec -T imdot node dist/cli.js mcp --transport stdio -c /data/imdot.json
```

此模式下 `127.0.0.1` 指向容器自身。普通端口映射无法把请求送到容器回环地址。选择 HTTP 做空服务测试时，可用 `imdot_compose --profile local exec -T imdot node scripts/check-container.mjs` 在容器内检查。跨主机连接 SnowLuma 请使用有效的 `wss://` 地址。

### host · 仅限可信 Linux 主机

`host` 让容器共享主机网络，也允许它访问主机上的其他本地服务。仅在需要这种访问时使用。要访问宿主机上的 `ws://127.0.0.1`，首次配置时选择「仅保存配置」，随后在 `host` 模式下检查连接。要使用本机 HTTP，在向导中选择 Streamable HTTP 并保存独立 Bearer。

```bash
imdot_compose --profile host up -d
imdot_compose --profile host ps
```

客户端连接 `http://127.0.0.1:8787/mcp`，若修改过端口则使用实际值。通过客户端的私密设置提供 Bearer。不要把这个入口转发到公网，也不要改为监听所有网卡。

### https · 仅用于远程 OAuth

1. 准备专用域名，将 DNS 指向这台主机，确认公网 TCP 443 可直达 Caddy，主机上没有其他服务占用此端口。示例采用 [TLS-ALPN 验证](https://caddyserver.com/docs/caddyfile/directives/tls)，不发布 TCP 80。宿主机须允许 Docker 发布 443。
2. 在 `init` 选择「ChatGPT · 远程 OAuth」，设置 `mcp.publicOrigin` 为 `https://dot.example.com`，不含 `/mcp`，本机端口保持 `8787`。替换为自己的域名。配置 SnowLuma 时须填写登录 QQ 号。
3. 在同一终端设置小写域名，先运行预检。下一组命令中的 `up` 会公开 HTTPS 并触发证书申请，只在确认准备就绪后执行。

```bash
export IMDOT_PUBLIC_HOST=dot.example.com
imdot_compose --profile https run --rm imdot-https node scripts/check-container.mjs --https
imdot_compose --profile https up -d
imdot_compose --profile https ps
```

`imdot-https` 每次启动都核对 OAuth 域名和端口。首次启动时，Compose 等待应用健康后才启动 Caddy。两者共享网络命名空间，只有 Caddy 在 8443 接收来自宿主机 443 的 TLS 流量，再把同一域名的请求转发到 `127.0.0.1:8787`。Caddy 的证书卷与 imdot 的数据卷分开，代理无需读取平台凭据。

证书就绪后，在能访问该公网域名的环境验证入口。下面的命令会通过公网检查 OAuth 发现、CIMD 授权页和令牌端点。服务端需能访问 ChatGPT 客户端元数据。使用本机登记的自定义客户端时改用 `--client-mode provided`。检查不会创建真实授权。

```bash
imdot_compose --profile https exec -T imdot-https node dist/cli.js doctor --remote --client-mode cimd -c /data/imdot.json
```

在 ChatGPT 中填写 `https://dot.example.com/mcp` 并选择 OAuth。打开自己发起的授权页后，核对域名和权限，在私密终端生成一次性配对码，仅在该授权页输入。配对码 5 分钟内有效，重新生成会替换旧码。

```bash
imdot_compose --profile https exec imdot-https node dist/cli.js pair -c /data/imdot.json
```

需要断开所有 OAuth 连接时，将上一条命令中的 `pair` 换为 `revoke`。它也会撤销待用配对码。不要将配对码、令牌或授权 URL 发到聊天或日志中。

## 检查、更新和停机

有平台配置时，在运行中的服务里执行 `status`。脚本可用 `status --check` 获取相同报告，未就绪时退出码非零。`host` 和 `https` 模式分别替换下方的 profile 和服务名为 `host / imdot-host`、`https / imdot-https`。

```bash
imdot_compose --profile local exec -T imdot node dist/cli.js status --check -c /data/imdot.json
imdot_compose --profile local down
```

- 镜像按默认的 `start` 命令检查已配置平台的就绪状态。HTTP 模式还会在回环地址核对 401 鉴权挑战，无需发送凭据。空 HTTP 配置只检查该挑战。此时没有 daemon，`status` 不适用。若首次启动时平台离线，恢复后可重新执行 `imdot_compose --profile https up -d` 启动等待中的 Caddy。
- 修改配置时先停机，重跑首次配置中的 `init` 和离线检查，再启动原模式。升级时先重建镜像。`https` 模式下重新确认 `IMDOT_PUBLIC_HOST`，一起重建应用和代理容器，以便共享新的网络命名空间。
- `down` 保留命名卷。`down -v` 会删除卷。备份时停止服务，加密保管配置、凭据、`.imdot` 状态和 Caddy 证书，跳过临时的 `daemon.sock`。恢复后检查权限，再运行离线检查。

## 原生运行

Linux 和 macOS 均可使用 Node.js 24.15+（24.x）或 26+、pnpm 12.29.0。在仓库根目录执行。示例将配置放在源码目录之外。

```bash
umask 077
mkdir -p "$HOME/.config/imdot"
imdot_config="$HOME/.config/imdot/imdot.json"
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
node dist/cli.js init -c "$imdot_config"
node dist/cli.js doctor --offline -c "$imdot_config"
node dist/cli.js start -c "$imdot_config"
```

按 Ctrl+C 停止。使用 systemd 时跳过最后一行。有平台配置时，另开终端使用 `node dist/cli.js status --check -c "$HOME/.config/imdot/imdot.json"`。其他命令沿用同一路径，包括 `daemon`、`mcp --transport stdio`、`pair` 和 `revoke`。Unix socket 的完整路径不能超过 100 字节。

## systemd 用户服务

Linux 用户级单元使用 `%h/workspace/imdot` 下已构建的程序和 `%h/.config/imdot/imdot.json`。先核对 `pwd` 和 `command -v node`。示例 PATH 包含 nvm 的 `v26.15.0/bin`、`/usr/local/bin` 和系统目录。位置不同时，在安装后的单元中修改 `WorkingDirectory` 和 `Environment=PATH=`。systemd 不加载交互式 shell 的 nvm 配置。

旧版示例从工作目录读取 `imdot.json`。升级时可在各单元的 `-c` 后保留原路径。若要迁移，先停机，把 `imdot.json`、`.env` 和 `.imdot/` 一起移到新目录，排除 `daemon.sock`，确认属主和权限。所有进程使用同一个配置路径。

推荐用 [imdot.service](../examples/systemd/imdot.service) 按配置启动。在启用前先检查单元。

```bash
units="$HOME/.config/systemd/user"
mkdir -p "$units"
install -m 0644 examples/systemd/imdot.service "$units/imdot.service"
systemd-analyze --user verify "$units/imdot.service"
systemctl --user daemon-reload
systemctl --user enable --now imdot.service
systemctl --user status imdot.service
```

需要独立重启 HTTP 前端时，改用 [imdot-daemon.service](../examples/systemd/imdot-daemon.service) 和 [imdot-mcp.service](../examples/systemd/imdot-mcp.service)。先停用已启用的合并单元，再按上面的安装和校验步骤处理两个文件。先启用 daemon，确认 `status --check` 成功后启用 HTTP 前端。stdio 只需 daemon，空 HTTP 配置只需前端。可用 `systemctl --user restart imdot-mcp.service` 单独重启前端。

向导保存的 `.env` 已可直接使用。拆分部署时，可选的 `~/.config/imdot/daemon.env` 与 `~/.config/imdot/mcp.env` 分别为两个进程提供环境覆盖，权限设为 0600。登录时自启由用户服务管理，登出后是否保留进程取决于主机的用户会话策略。
