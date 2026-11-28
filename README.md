# Nacho 服务端（nacho-server / Control Server）

三层架构中的**核心控制节点**。它是唯一的持久化与调度中心：

```
┌───────────┐      面板 API Key       ┌────────────────┐     客户端令牌 / WS      ┌───────────┐
│   面板     │  ───────────────────▶  │    服务端       │  ◀───────────────────▶  │  客户端    │
│  (Web UI) │  ◀───────────────────  │  (nacho-server)│                          │  (Agent)  │
└───────────┘   概览/客户端/任务/日志   └────────────────┘   注册/心跳/拉取/上报     └───────────┘
                  /插件/健康/设置            SQLite
```

本仓库是**独立仓库**，只包含 Nacho 的服务端与 Windows Agent 源码，不包含面板前端（面板见 `nachomao/nacho-main`）。

> 三个组件之间的依赖关系、数据流、凭据模型和**改动归属**见面板仓的
> [ARCHITECTURE.md](https://github.com/nachomao/nacho-main/blob/main/ARCHITECTURE.md)。
> 改命令契约时必须同时改 Agent、服务端 Zod schema 和面板解析器三处。

- **面板** 只是前端 UI，不存任何业务数据，全部通过 `/api/panel/*` 读写服务端。
- **服务端**（本仓库）负责：存储业务数据、管理客户端注册与在线状态、为面板提供 API、把任务/指令**下发**到客户端、接收并记录执行结果。
- **客户端 Agent** 源码在本仓库的 `client/`（.NET 10），通过 `/agent/*` 注册、上报心跳与指标、拉取待执行指令、回报结果，并可用 WebSocket 保持长连接以实时接收下发。

Linux 上只运行一个 `control-server` 进程与 systemd 单元。Windows Agent 的安装脚本、版本清单和 exe 下载都是该服务的内置 HTTP 路由，共用同一地址和端口，不存在单独的部署服务端。

技术栈：Node.js (>=22) + Express + `node:sqlite`（Node 内置，**无需原生编译**）+ `ws` + zod。

---

## 目录结构

```
nacho-server/            # 本仓库根目录即服务端项目根目录
├── src/
│   ├── index.ts            # 入口：Express + HTTP + WebSocket + 离线扫描
│   ├── config.ts           # 环境变量配置
│   ├── types.ts            # 全站类型定义
│   ├── db/index.ts         # SQLite 建表与连接（node:sqlite）
│   ├── lib/                # auth 鉴权、http 助手、id、logger
│   ├── routes/
│   │   ├── panel.ts        # 面板 API（/api/panel/*）
│   │   └── agent.ts        # 客户端 API（/agent/*）
│   ├── services/           # 业务逻辑（clients/tasks/commands/logs/plugins/health/settings/overview/realtime）
│   ├── ws.ts               # 客户端 WebSocket 长连接
│   └── scripts/seed.ts     # 演示数据
├── client/                 # Windows Agent（.NET 10），产物发布到 artifacts/windows
│   ├── src/Nacho.Agent/
│   ├── tests/
│   └── deploy/publish.ps1  # 生成并校验 Agent 单文件制品
├── deploy/
│   ├── install.sh          # 一键部署（Ubuntu/Debian/CentOS）
│   ├── uninstall.sh        # 卸载
│   ├── napl                 # Linux 运维菜单与非交互 CLI
│   ├── build-release.mjs    # Linux x64 发布包制作与签名
│   └── napl-release-public.pem # 发布 manifest 公钥
├── .env.example
└── package.json
```

---

## 部署模式总览

同一套服务端支持三种部署模式：

| 模式 | 运行位置 | 管理方式 | 是否依赖 WSL |
|---|---|---|---:|
| Windows 本机部署 | Windows 本仓库 | 面板本机 API + `deploy/windows/local-control-server.ps1` | 否 |
| WSL2 部署 | 本机 WSL2 Linux 发行版 | `deploy/install.sh` + systemd | 是 |
| Linux 服务器部署 | 独立 Linux 主机 | `deploy/install.sh` + systemd | 否 |

- 面板和 Agent 一次只连接一个服务端地址；切换模式时同步更新面板连接与 Agent `serverUrl`。
- 多种模式同机并存时必须使用不同端口。Windows 本机管理器会检测端口占用；WSL/Linux 由 systemd、`ss` 和健康检查确认。
- Windows 本机模式不启动 WSL。WSL 只在明确选择该模式或执行 Linux 兼容验证时启动。
- 三种模式不得共享同一 SQLite 文件或 `.env`；迁移时分别备份并显式复制需要保留的数据。

---

## 快速开始（开发）

```bash
cp .env.example .env      # 按需修改密钥与端口
npm install
npm run seed              # 可选：写入演示数据
npm run dev               # 热重载启动，默认 http://localhost:8443
```

生产本地运行：

```bash
npm run build && npm start
```

---

## Windows 本机部署（由面板管理）

无需在本目录手动执行安装命令。在 Windows 启动 `nacho-panel` 后，从首次引导或“设置 → 连接”选择“本机部署”，面板的 Node.js Route Handler 会校验本目录，执行 `npm ci` 与构建，生成独立的 `PANEL_API_KEY`、`ENROLLMENT_KEY` 和本机关闭令牌，并通过 `deploy/windows/local-control-server.ps1` 启动受管进程。

- 默认监听 `127.0.0.1:8443`；局域网模式监听 `0.0.0.0`，Agent 安装链接使用检测到的局域网 IPv4 地址。
- 只有防火墙变更使用 UAC，规则限定为 `Private`、`LocalSubnet` 和所选 TCP 端口。
- 登录自启使用当前 Windows 用户的 `HKCU` 启动项，不安装系统服务。
- 修复会保留 SQLite 和密钥并在失败时恢复原构建／配置；彻底卸载删除 `.env`、`data/`、`dist/`、`node_modules/` 与 `.nacho-local/`，保留源码和发布制品。

该管理入口仅接受面板同源 JSON 请求，不应暴露为远程运维 API。

---

## WSL2 部署

WSL2 使用 Linux 部署链路，适合在本机验证 systemd、Linux 原生依赖和部署脚本，或作为明确选择的本机 Linux 服务。以下命令在 WSL 发行版内部执行：

```bash
sudo ./deploy/install.sh
systemctl is-active control-server.service
curl -fsS http://localhost:8443/health
```

默认运行副本为 `/opt/control-server`。Windows 面板连接 WSL 服务时使用 Windows 可达的地址；如果 Windows 上已有服务占用 8443，应为 WSL 或 Windows 本机服务选择其他端口。普通 Windows 本机部署不会自动启动 WSL。

---

## 一键部署到 Linux 服务器

支持 Ubuntu / Debian / CentOS / RHEL / Rocky / AlmaLinux / Fedora。脚本会自动安装 Node、创建系统用户、编译代码、生成随机密钥、安装并启动 systemd 服务、放行防火墙端口。

服务端和 Agent 独立发布：安装服务端不再要求预先打包 Windows Agent EXE。服务端定期从签名发布索引准备 Agent 制品；制品准备成功后才提供对应的客户端下载，向已安装设备下发升级仍需管理员在面板手动确认。安装脚本 `nacho.ps1` 可在服务端制品就绪后使用。

```bash
sudo ./deploy/install.sh
```

自定义参数（均可选，密钥留空则自动生成）：

```bash
sudo PORT=8443 \
     PANEL_API_KEY=你的面板密钥 \
     ENROLLMENT_KEY=你的入网密钥 \
     ./deploy/install.sh
```

部署完成后脚本会打印面板 API Key、入网密钥、健康检查地址与常用运维命令。

Windows 安装器会将完整日志保存到 `%ProgramData%\Nacho\install.log`，并等待设备注册成功后才报告安装完成；关闭开放入网时，输入的 Enrollment key 必须与本目录 `.env` 中的 `ENROLLMENT_KEY` 完全一致。

服务端启动后也可在面板“设置 → 安全”中切换“允许客户端免密注册”。新部署默认开启；开启后，任何能访问服务端的客户端都可在没有 Enrollment Key 的情况下注册。已保存的开关选择及现有 `.env` 中显式配置的值保持不变。

常用运维：

```bash
sudo napl                           # 交互式运维菜单（箭头选择、数字直达）
napl access                         # 列出面板地址、Panel API Key 与注册密钥
napl status                         # 运行概览
napl start|stop|restart             # 服务控制
napl logs --follow                  # 实时日志
napl backup list|create             # 备份
napl update check                   # 检查公开稳定 Release
napl uninstall keep-data            # 卸载并保留数据
napl uninstall purge                # 确认后彻底删除
```

安装位置：代码 `/opt/control-server`，数据库 `/var/lib/control-server/control.db`，配置 `/opt/control-server/.env`。面板和 Agent 应连接该服务器的可达地址或域名，不要把其地址写成客户端自身的 `localhost`。

`napl` 无参数进入交互式运维菜单，需要终端和管理权限；顶部显示版本、服务、健康、监听地址与磁盘。菜单支持 `↑/↓` 移动、`Enter` 或数字键执行、`q`/`Esc` 返回、`r` 刷新状态；`NO_COLOR=1` 或 `TERM=dumb` 时自动降级为无色文本。非交互子命令及其退出码保持不变。`napl access` 或菜单“设置 → 访问信息”可列出面板地址、Panel API Key 与注册密钥；将“一次性展示”启用后，访问信息只再展示一次，随后永久隐藏且无法在菜单中取消，重装摘要同样遵守该设置，`NACHO_HIDE_INSTALL_SECRETS=1` 仍可临时隐藏安装摘要中的密钥。备份默认保存在 `/var/backups/control-server`，保留最近 10 份。配置变更和升级失败时恢复旧状态，设备 token 不变。更新服务器仅提供 Ed25519 签名索引与通知：面板从同版本 `nacho-server` GitHub Release 下载源码与 Agent 制品，经 Panel API 分块传输；Linux root 升级执行器仅构建受信索引约束、大小与 SHA-256 已核对的源码，并负责重启健康检查及回滚。`napl update check` 默认读取统一推荐索引；源码安装须由面板发起，旧预构建包仍按 manifest 签名校验安装。

推荐索引 `schemaVersion=4` 使用全局 `sequence`，`panel`、`server` 各有 `releaseType`，Agent 沿用服务端类型。`GET /updates/index.json` 重定向至不可变 `/updates/revisions/<sequence>/index.json`，`.sig` 必须读取同一次发布的地址。旧 `update-channel.json`、`NACHO_UPDATE_CHANNEL` 不影响默认更新；仅显式 `NAPL_LEGACY_CHANNEL` 保留旧 v2/v3 检查入口。

`GET /api/panel/runtime-info` 返回 `updateMode`、`updateSourceConfigured`、`updateSource`、`updateSourceOrigin`（`panel`/`env`/`none`）、`capabilities.updateSourceManagement` 与 `updateExecutorProtocol`。旧频道写接口返回迁移提示，不再保存频道；更新写接口要求面板至少 0.2.4。创建上传会话必须提交 `{kind, version, sequence}`，服务端独立验签固定索引，并核对目标仍被推荐。上传期间只有面板发布变化可以继续提交；服务端／Agent 目标变化需重新确认。缓存只供展示，Agent 不会自动下发。

### 更新源管理与一次性迁移

- **面板是唯一管理入口，服务端是持久化与验签主体**：`PUT /api/panel/settings` 提交 `{ "updates": { "origin": "https://maojiu.cc" } }` 后，origin 写入 SQLite 设置；面板关闭或离线时服务端继续使用最后一次持久化的 origin 完成索引校验、Agent 制品准备和服务端升级检查。
- **读取顺序**：`settings.updates.origin` 非空优先（`updateSourceOrigin=panel`）；否则回退 `NACHO_UPDATE_ORIGIN`（`env`）；两者都无效为 `none`。`.env` 只保留为首次安装、无面板或 headless 部署的 bootstrap 回退，不再是唯一来源。
- **校验与缓存**：origin 只接受 `https://域名[:端口]`，拒绝 `http://`、路径、查询、凭据、占位地址与无效端口；保存新 origin 会清空内存与磁盘索引缓存，跨 origin 的缓存不会复用。索引仍必须通过 Ed25519 验签，并校验固定 GitHub 制品地址、大小与 SHA-256。
- **版本矩阵**：
  - `1.1.24`：没有设置分组与面板管理 API，只能按下方一次性迁移步骤处理；旧面板不会声称可管理。
  - `1.2.0`：支持 `NACHO_UPDATE_ORIGIN`，但没有 `updateSourceManagement` 能力；面板只保存本地并提示升级服务端。
  - `1.2.1+`：面板可写 `updates.origin`，设置优先于 `.env`，`.env` 继续作为 bootstrap/headless 回退。
- **1.1.24 一次性迁移**：先备份 `/opt/control-server/.env` 与 `/var/lib/control-server/control.db`；用 `1.2.1` 源码以原安装参数运行 `deploy/install.sh`，并传入 `NACHO_UPDATE_ORIGIN=https://maojiu.cc`；安装器保留既有 `.env` 其他字段、SQLite、Agent token、journal 与制品，仅补充缺失的 `NACHO_UPDATE_ORIGIN`；随后核对 `systemctl is-active control-server`、`/health` 与 `runtime-info.updateSourceConfigured=true`。迁移还会更新 root 拥有的 `/usr/local/lib/nacho-updater` 执行器副本；仅替换 Node 服务源码不能迁移独立执行器。失败时按备份恢复 `.env`、数据库与服务。

---

## 环境变量

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `PORT` | 监听端口 | `8443` |
| `HOST` | 监听地址 | `0.0.0.0` |
| `PANEL_API_KEY` | 面板访问 API 所需密钥（`Authorization: Bearer <key>`） | 必填 |
| `ENROLLMENT_KEY` | 客户端注册入网密钥 | 必填 |
| `ALLOW_OPEN_ENROLLMENT` | 是否允许客户端免入网密钥注册 | `true` |
| `PUBLIC_BASE_URL` | 安装脚本写入的外部服务端地址，留空时使用请求地址 | 空 |
| `TRUST_PROXY` | 是否信任反向代理头以计算外部安装地址 | `false` |
| `ARTIFACTS_PATH` | Agent 发布制品目录 | `./artifacts` |
| `HEALTH_ARTIFACTS_PATH` | 健康快照目录；留空时按制品或数据库目录推导 | 空 |
| `OFFLINE_THRESHOLD` | 超过该秒数无心跳判定为离线 | `60` |
| `DATABASE_PATH` | SQLite 文件路径 | `./data/nacho.db` |
| `CORS_ORIGIN` | 允许的面板来源，`*` 或逗号分隔 | `*` |
| `LOCAL_CONTROL_TOKEN` | 可选的 loopback 优雅关闭令牌；本机管理器自动生成 | 空 |
| `NACHO_UPDATE_ORIGIN` | 独立更新服务器 HTTPS 根地址；未通过面板保存 `updates.origin` 时作为回退（bootstrap/headless） | 空 |

---

## 邮件通知：手填 SMTP 或授权 Gmail / Outlook

控制服务端负责发信，面板关闭后仍处理告警。升级保留已有表单设置，但不自动开启邮件，也不补发历史告警。发送前请配置专用测试收件人。

1. 在控制服务端私有 .env 中设置 NACHO_MAIL_KEY（独立随机 32 字节，Base64），重启服务。迁移后的密码及授权令牌加密保存在 SQLite。备份时将密钥与数据库分别保护；密钥丢失需重新输入密码、重新授权。迁移不保证擦除旧数据库页、WAL 或旧备份中的明文副本；请限制其访问权限，并轮换旧密码或授权码。
2. 同机默认回调源为 http://localhost:PORT（使用实际端口）。远程使用经过证书校验的 HTTPS 反代，设置 NACHO_MAIL_ORIGIN 为固定根域名/端口（不带子路径），在 NACHO_MAIL_TRUSTED_PROXY_IPS 列出实际直连反代 IP。代理保留原始 Host，覆盖而不是透传 X-Forwarded-Proto；不要在反代日志记录邮件 OAuth 回调的查询参数。该配置不改变现有 TRUST_PROXY 或其他路由。
3. 手填 SMTP：填主机、端口、TLS（通常 465）或 STARTTLS（通常 587）、用户名、密码/授权码、发件人和收件人。仅允许证书验证通过的加密连接。可信企业内网 SMTP 主机由部署管理员在 NACHO_MAIL_SMTP_PRIVATE_HOSTS 中按逗号列出。
4. Gmail 或 Outlook（含 Microsoft 365）：管理员分别注册 Web OAuth 应用。Gmail 启用 Gmail API，将「授权重定向 URI」指定为邮件源加 /api/email/oauth/gmail/callback。Outlook 注册支持组织与个人 Microsoft 账号的 Entra Web 应用，配置委托 Mail.Send，将回调指定为邮件源加 /api/email/oauth/outlook/callback。将应用 ID/密钥填到 .env.example 对应的 Gmail/Outlook 字段，真实值仅进入私有 .env；不需把 OAuth 参数填入面板。Google 外部正式使用按其 OAuth 应用审核要求执行；Microsoft 组织策略可能要求管理员批准。
5. 在「设置 → 通知」选择渠道；授权渠道在浏览器完成授权后回面板。保存收件人后可单独试发。确认收件箱收到后，手动开启并保存邮件通知。返回「发送渠道已受理」不等于邮件已到达。解除绑定删除本地授权；如需撤销供应商端授权，请到对应账号的授权管理页操作。

告警沿用离线、失败与资源阈值和免打扰设置。切换发送渠道或收件人后需要重新开启；旧待发任务不转给新收件人。邮件使用纯文本简要告警，不附带原始命令结果或采集日志。

## 鉴权模型

- **面板 → 服务端**：所有 `/api/panel/*` 请求需带 `Authorization: Bearer <PANEL_API_KEY>`。
- **客户端注册**：`POST /agent/enroll` 需在 body 中带 `enrollmentKey`；成功后返回**一次性客户端令牌 `token`**，客户端须自行持久化。
- **客户端 → 服务端**：注册之后的所有 `/agent/*` 请求需带 `Authorization: Bearer <token>`。

---

## API 一览

### 面板 API（`/api/panel`，需面板密钥）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/overview` | 首页概览统计 |
| GET | `/clients` | 客户端列表（含实时在线状态） |
| GET/POST/PATCH/DELETE | `/clients[/:id]` | 客户端增删改查 |
| POST | `/clients/:id/commands` | 向单台客户端下发一次性指令 |
| GET | `/commands?clientId=` | 指令记录 |
| GET/POST/DELETE | `/groups[/:name]` | 客户端分组 |
| GET/POST/PATCH/DELETE | `/tasks[/:id]` | 计划任务增删改查 |
| POST | `/tasks/:id/enabled` | 启用/停用任务 |
| POST | `/tasks/:id/dispatch` | **把任务下发到目标客户端**（核心链路） |
| GET/DELETE | `/logs`，`/logs/sources` | 日志查询与清空 |
| GET/POST/PATCH/DELETE | `/plugins[/:id]` | 插件管理，`/:id/status` 改状态 |
| GET | `/health/findings`、`/health/packages`、`/health/stats` | 健康发现项、采集包和统计 |
| POST | `/health/findings/:id/read`、`/health/findings/read-all` | 标记已读 |
| POST | `/health/collections` | 向在线 Windows Agent 批量下发日志采集并创建关联日志包 |
| GET | `/health/packages/:id/download` | 校验 SHA-256 后下载原始 JSON 快照 |
| POST | `/health/packages/:id/reanalyze` | 对已归档快照重新运行内置高信号分析 |
| POST | `/health/packages/:id/recollect` | 对失败日志包的原客户端重新采集 |
| GET/PUT | `/settings` | 系统设置读写 |
| GET/POST/PUT/DELETE | `/install-profiles[/:id]` | 安装档案、默认档案与乐观锁更新 |
| GET/POST | `/install-profiles/:id/revisions[...]` | 安装档案历史与恢复 |
| POST | `/terminal/sessions` | 创建 WebSSH 终端会话（一次性 ticket） |
| POST | `/terminal/sessions/:id/reconnect` | 重新签发终端 ticket（面板重连） |
| DELETE | `/terminal/sessions/:id` | 结束终端会话 |
| GET | `/terminal/sessions` | 终端会话审计列表 |
| POST | `/clients/:id/files/sessions` | 创建 WebSSH 文件会话 |
| POST | `/files/sessions/:id/reconnect` | 重新签发文件会话 ticket |
| DELETE | `/files/sessions/:id` | 结束文件会话 |
| GET | `/files/sessions` | 文件会话审计列表 |

计划任务的 `daily` / `weekly` / `cron` 触发器由服务端调度器自动下发：`timezone` 使用 IANA 时区名（缺省 `UTC`），任务记录会返回 `nextRunAt`、`lastRunAt`、`lastStatus` 与 `lastError`。调度运行单独记录在 `task_runs`，服务重启后只补齐一次错过排期，按运行 ID 复用已创建命令避免重复投递；下发异常自动重试最多 3 次。`logon` / `startup` / `boot` 属于客户端事件触发，不参与服务端定时排期。

### 客户端 API（`/agent`）

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| POST | `/enroll` | 入网密钥 | 注册并领取令牌 |
| POST | `/heartbeat` | 令牌 | 上报心跳与指标，返回待执行指令数 |
| GET | `/commands/pending` | 令牌 | 拉取待执行指令（轮询回退） |
| POST | `/commands/:id/report` | 令牌 | 上报指令执行结果 |
| POST | `/findings` | 令牌 | 上报健康发现 |
| WS | `/agent/ws?token=<token>` | 令牌 | 长连接，实时接收下发指令 |
| WS | `/agent/terminal?session=&ticket=` | 令牌 | WebSSH 终端会话通道 |
| WS | `/agent/files?session=&ticket=` | 令牌 | WebSSH 文件传输通道 |

健康中心复用 `collect-logs` 的 512 KiB 结构化结果上限。服务端把结果原子归档为 JSON，保存字节数和 SHA-256，
然后分析电源、磁盘、应用崩溃、服务、网络和 Agent 自身错误；相同事件按指纹合并，每个日志包最多生成 100 项发现。
`HEALTH_ARTIFACTS_PATH` 可单独指定快照目录；未指定时优先使用 `ARTIFACTS_PATH/health`，两项均未指定则落在数据库目录旁。

Windows Agent 安装与制品接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/nacho.ps1[?profile=PROFILE_ID]` | 按默认或指定安装档案动态生成 Windows 安装脚本 |
| GET | `/uninstall.ps1` | Windows 卸载脚本 |
| GET | `/agent/downloads/windows/latest.json` | 当前 Windows Agent 版本与 SHA-256 清单 |
| GET | `/agent/downloads/windows/:file` | Windows Agent 单文件制品 |
| POST | `/agent/commands/:id/ack` | 客户端持久化指令后的确认接口 |

WebSocket 同时接受 `Authorization: Bearer <token>` 与旧版 query token；新客户端使用 Authorization 头。

## WebSSH 终端与文件传输

仅支持已建立实时通道的 Windows Agent。面板先调用 Panel API 创建会话并取得一次性 ticket，再打开浏览器 WebSocket；
服务端通过 Agent 主通道下发 `terminal-open` / `file-open`，Agent 以设备令牌接入独立会话通道，服务端双向转发。
设备令牌与面板 Key 不会进入浏览器 URL。

- 终端：`/agent/terminal` 与 `/api/panel/terminal/ws`。持久 PowerShell/CMD 行会话，支持窗口尺寸、面板断线重连（128 KiB 回放缓冲）、
  输出上限（Agent 4 MiB、服务端 8 MiB）、空闲 15 分钟与最长 60 分钟。单客户端同时 1 个终端会话，全局最多 8 个。
- 文件：`/agent/files` 与 `/api/panel/files/ws`。支持驱动器/目录浏览、删除与分块传输；分块 256 KiB，逐块 SHA-256 校验；
  上传按 `receivedBytes` 断点续传，下载可按偏移续传；单文件上限 512 MiB。
- 审计：终端与文件会话分别记录到 `terminal_sessions` / `file_sessions`，关闭时写入原因、输入/输出或上/下行字节数；
  日志来源为 `terminal`，不记录终端内容与文件正文。
- 本地策略：未设置 `disableAllPolicies` 时，终端仍受 Agent 的 `allowCmdExecution` / `allowPowerShellExecution` 约束。

---

## 核心链路示例

```bash
BASE=http://SERVER:8443
PANEL_KEY=面板密钥
ENROLL_KEY=入网密钥

# 1) 客户端注册领取令牌
TOKEN=$(curl -s -X POST $BASE/agent/enroll \
  -H 'content-type: application/json' \
  -d "{\"enrollmentKey\":\"$ENROLL_KEY\",\"name\":\"web-01\",\"os\":\"Linux\"}" \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.token')

# 2) 面板下发一次性指令
curl -s -X POST $BASE/api/panel/clients/<clientId>/commands \
  -H "authorization: Bearer $PANEL_KEY" -H 'content-type: application/json' \
  -d '{"type":"run-program","payload":{"program":"echo","args":"hi"}}'

# Windows CMD / Windows PowerShell 批量执行；服务端去重并校验所有目标均为 Windows
curl -s -X POST $BASE/api/panel/commands/batch \
  -H "authorization: Bearer $PANEL_KEY" -H 'content-type: application/json' \
  -d '{"clientIds":["<clientId>"],"type":"run-shell","payload":{"shell":"cmd","script":"ver","timeoutSeconds":30}}'

# Windows 服务控制复用同一个通用命令接口；允许列表由目标 Agent 本机配置决定
curl -s -X POST $BASE/api/panel/clients/<clientId>/commands \
  -H "authorization: Bearer $PANEL_KEY" -H 'content-type: application/json' \
  -d '{"type":"manage-service","payload":{"serviceName":"ExampleService","action":"query","timeoutSeconds":30}}'

# Agent 1.1.18+ 手动获取 Windows 服务、PID、CPU 与内存快照；该只读动作不受 allowedServices 限制
curl -H "Authorization: Bearer $PANEL_API_KEY" -H "Content-Type: application/json" \
  -d '{"type":"manage-service","payload":{"action":"list"}}' \
  http://localhost:8443/api/panel/clients/CLIENT_ID/commands

# Agent 1.1.19+ 手动获取全部可见 Windows 进程快照；该命令仅支持单个 Windows 客户端
curl -H "Authorization: Bearer $PANEL_API_KEY" -H "Content-Type: application/json" \
  -d '{"type":"list-processes","payload":{}}' \
  http://localhost:8443/api/panel/clients/CLIENT_ID/commands

# Agent 1.1.20+ 重启活动用户会话中的普通进程；参数、会话与重启 intent 仅由 Agent 本机处理
curl -H "Authorization: Bearer $PANEL_API_KEY" -H "Content-Type: application/json" \
  -d '{"type":"restart-process","payload":{"processId":1234,"expectedPath":"C:\\Example\\worker.exe","expectedStartedAtUtc":"2026-08-25T08:00:00Z","timeoutSeconds":30}}' \
  http://localhost:8443/api/panel/clients/CLIENT_ID/commands

# Agent 1.1.20+ 切换 Windows 任务管理器式效能模式
curl -H "Authorization: Bearer $PANEL_API_KEY" -H "Content-Type: application/json" \
  -d '{"type":"set-process-efficiency","payload":{"processId":1234,"expectedPath":"C:\\Example\\worker.exe","expectedStartedAtUtc":"2026-08-25T08:00:00Z","enabled":true}}' \
  http://localhost:8443/api/panel/clients/CLIENT_ID/commands

# Windows 进程终止同样复用通用接口，并由目标 Agent 的 allowedProcessPaths 约束
curl -s -X POST $BASE/api/panel/clients/<clientId>/commands \
  -H "authorization: Bearer $PANEL_KEY" -H 'content-type: application/json' \
  -d '{"type":"terminate-process","payload":{"processId":1234,"expectedPath":"C:\\Program Files\\Example\\worker.exe","timeoutSeconds":30,"killProcessTree":true}}'

# Windows 系统重启复用通用接口，并由目标 Agent 的 allowSystemRestart 本机策略约束
curl -s -X POST $BASE/api/panel/clients/<clientId>/commands \
  -H "authorization: Bearer $PANEL_KEY" -H 'content-type: application/json' \
  -d '{"type":"restart-system","payload":{"delaySeconds":30,"reason":"Nacho administrator requested restart"}}'

# Windows 日志采集仍复用通用接口，并由 allowLogCollection 与固定来源白名单约束
curl -s -X POST $BASE/api/panel/clients/<clientId>/commands \
  -H "authorization: Bearer $PANEL_KEY" -H 'content-type: application/json' \
  -d '{"type":"collect-logs","payload":{"sources":["agent","system","application"],"sinceUtc":"2026-07-24T07:00:00Z","untilUtc":"2026-07-24T08:00:00Z","maxEntries":200}}'

# Windows 本地账户查询；所有 payload 固定包含 action/userName/groupName
curl -s -X POST $BASE/api/panel/clients/<clientId>/commands \
  -H "authorization: Bearer $PANEL_KEY" -H 'content-type: application/json' \
  -d '{"type":"manage-local-user","payload":{"action":"list","userName":null,"groupName":null}}'

# 3) 客户端拉取待执行指令
curl -s $BASE/agent/commands/pending -H "authorization: Bearer $TOKEN"

# 4) 客户端回报结果
curl -s -X POST $BASE/agent/commands/<cmdId>/report \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"status":"success","result":"hi","exitCode":0}'
```

面板前端只需把请求指向本服务端的 `/api/panel/*` 并带上面板 API Key 即可打通全链路。

## Windows 软件仓库与批量安装

- `POST /api/panel/managed-artifacts` 创建 package/file 草稿；`PUT /api/panel/managed-artifacts/:id/content` 要求 `application/octet-stream` 与 `Content-Length`，边读边计算 SHA-256，完成后原子改名为 ready。软件包上限 1 GiB，普通文件上限 512 MiB。
- `GET /api/panel/managed-artifacts` 读取仓库；`DELETE /api/panel/managed-artifacts/:id` 在存在 pending/sent/running 命令时返回冲突。终态删除会移除正文并隐藏元数据，但保留 deleted 元数据、命令 payload 和批次历史。
- `POST /api/panel/package-deployments` 接收无重复的 artifactIds、在线 Windows clientIds 与 60–7200 秒超时，并创建“包数 × 客户端数”的 `install-package` 命令矩阵。
- `GET /api/panel/deployment-batches/:id` 返回逐项命令、客户端、制品和状态；`GET /api/panel/deployment-batches?kind=package&limit=1` 用于页面刷新后恢复最近批次。
- `GET /agent/managed-artifacts/:artifactId?commandId=:commandId` 使用设备 token，并同时校验客户端、命令、deployment item、活动命令状态和 ready artifact；公开 `/agent/downloads/windows/*` 仍只服务 Agent 自升级。
- 增量初始化创建 `managed_artifacts`、`deployment_batches`、`deployment_items`，可在旧库及重复启动上执行。
- 安装结果和服务日志分离：完整结构化结果只在命令记录中，服务日志仅保存 resultBytes 与 exitCode，不复制参数、包正文或结果正文。

## Windows 文件下发与回滚

- `POST /api/panel/file-deployments` 接收一个 ready file artifact、无重复的在线 Windows `clientIds`、绝对 `destinationPath`、`fail|replace` 冲突策略和 `createDirectories`，为每台目标创建独立 `deploy-file` 命令并写入复用的 deployment batch/item。
- `deploy-file` payload 严格包含 `artifactId`、`fileName`、`sha256`、`sizeBytes`、`destinationPath`、`conflictPolicy` 和 `createDirectories`；文件上限为 512 MiB。通用命令接口拒绝绕过专用部署入口。
- Agent 文件下载继续使用 `/agent/managed-artifacts/:artifactId?commandId=...`，同时绑定设备 token、客户端、活动命令、deployment item 和 ready artifact；不复用公开升级下载地址。
- `POST /api/panel/clients/:clientId/file-deployments/:commandId/rollback` 只接受属于该客户端、状态为 success 且结构化结果声明有效备份的原 `deploy-file`，然后创建严格 `{ originalCommandId }` 的 `rollback-file-deploy`；同一原命令只允许一个活动或成功回滚。
- 批次通过 `GET /api/panel/deployment-batches?kind=file` 与 `GET /api/panel/deployment-batches/:id` 恢复。文件正文与完整命令结果不复制到服务日志，日志只记录类型、ID、目标数量、字节数、状态和结果字节数。

## Windows 本地用户管理

- `manage-local-user` 只通过单机通用命令入口下发给 Windows 客户端；action 为 `list|enable|disable|delete|add-to-group|remove-from-group`。payload 严格固定为 `action`、`userName`、`groupName` 三个字段：`list` 两个名称均为 `null`，启停/删除的 `groupName` 为 `null`，组操作要求两个名称。
- 用户名采用 1–20 字符 Windows 本机账户约束，组名采用 1–256 字符本地组约束；拒绝控制字符、域分隔符、歧义名称、多余或缺失字段。服务端拒绝 Linux 目标。
- `list` 结果包含稳定排序的 `userName`、SID、启用状态、内置账户标记和本地组；写结果包含 action、changed、目标快照和结构化 error。服务端对结果再次执行严格结构校验，并统一限制为 512 KiB UTF-8。
- 完整账户列表、SID 和组成员关系只保存在命令 result。创建日志只记录 action、客户端和命令 ID；结果日志只记录 action、changed、exitCode 与结果字节数。
- 面板用户管理使用在线 Windows 单选目标，刷新后从命令历史恢复最近 list；启停和组操作显示确认摘要，删除要求再次输入完整账户名，写操作成功后自动下发新的 list。

## Windows 注册表管理

- `manage-registry` 只通过单机通用命令入口下发给 Windows 客户端，action 为 `list|get|set|delete`；hive 限定 `HKLM|HKU`，view 限定 `registry64|registry32`，禁止 HKCU。payload 始终严格包含 `action`、`hive`、`view`、`subKey`、`valueName`、`valueKind`、`value` 七个字段，不适用字段必须为 `null`。
- `set` 支持 `string|expandString|dword|qword|multiString|binary`。DWORD 范围为 0..4294967295，QWORD 使用十进制字符串或安全整数并限制在有符号 64 位正数范围；binary 使用规范 Base64。任一值的 JSON 序列化上限为 64 KiB，完整命令结果仍限制为 512 KiB UTF-8。
- 服务端拒绝控制字符、空/双反斜杠、`.`/`..` 段、错误值类型、多余字段和非 Windows 目标；Agent 再次独立验证。结果 action 必须与原命令一致，success/error 与终态保持一致。
- 结果中的 `previous` 与 `current` 保留值类型和数据，供面板生成严格的逆向 `set` 或 `delete`；删除仅删除值，不递归删除键。完整值只保存在命令 payload/result，审计日志只记录 action、hive、view、路径 SHA-256 短摘要、changed 和结果字节数。
- 面板提供在线 Windows 单选、hive/view/subKey、真实值列表、按类型编辑器、Base64 解码字节数、写/删确认、刷新恢复和“回滚上次操作”；长路径和长值只在局部容器滚动。

## Windows 消息推送

- 面板通过 `POST /api/panel/commands/batch` 提交严格的 `show-message` 请求：title 为 1–128 个 Unicode 标量，message 为 1–2000 个标量，severity 为 `info|warning|error`，timeoutSeconds 为 5–300。调用方不得提交 `expiresAt`。
- 服务端为同一批次生成完全相同的 `expiresAt=创建时间+5分钟`，每台在线 Windows 客户端各创建一条命令；非 Windows、重复 ID、未知字段、控制字符和越界标量均拒绝。
- 结果严格包含 sessionId、deliveryStatus、responseCode、timedOut、durationMs 和结构化 error，不包含用户名。完整 title/message 只保存在命令 payload，日志仅保存 severity、投递状态、session ID、响应代码与结果字节数。
- `confirmed|canceled|timed-out` 表示 WTS 原生对话框的投递/响应结果；它只证明 WTSSendMessage 调用及其响应，不证明用户已经阅读或理解正文。expired、无活动会话和 Win32 错误返回结构化失败。
- 面板提供 Unicode 标量计数、级别、超时、在线 Windows 多选、确认摘要、逐客户端轮询结果和刷新恢复，不把消息草稿写入 settings。
- Agent 1.1.7 的部署配置默认启用 `allowMessagePush`；首次升级会在 Windows 数据目录中备份原配置并执行一次性迁移，之后由迁移标记保护管理员的后续显式修改。控制服务迁移到独立 Linux 时只需保留/重新注册设备连接，消息推送策略不会因服务端位置变化而恢复为关闭。

## Windows 打开网页

Agent 1.1.16 的测试配置默认设置 `disableAllPolicies:true`，统一绕过本机 allow/deny 门禁，保留协议、payload、过期时间、会话、路径和结果校验。将该字段设为 `false` 后恢复各项旧细粒度策略。

- 面板通过 `POST /api/panel/commands/batch` 提交严格 `open-url` 请求，调用方只传 `url`；服务端拒绝 `expiresAt` 注入，并为同批在线 Windows 目标生成相同的五分钟 UTC 过期时间。
- URL 最长 2048 字符，必须是带主机的绝对 HTTP/HTTPS URL；控制字符、userinfo、相对地址及 `file:`、`javascript:`、`data:` 等其他协议在面板、服务端和 Agent 三处分别校验。
- Agent 不再设置打开网页的本机策略门禁；通过三层严格校验的绝对 HTTP/HTTPS URL 会直接进入活动会话解析与启动流程。1.1.15 首次启动会备份现有配置、物理删除旧 `allowOpenUrl`/scheme/host 字段并写幂等迁移标记。
- Agent 复用活动控制台优先、RDP 稳定回退的 `ActiveUserSessionResolver`，通过 WTS 用户 token、`DuplicateTokenEx`、用户环境块与 `CreateProcessAsUserW` 在 `winsta0\default` 启动系统 `explorer.exe`，URL 作为独立参数传入，不在 Session 0 或 shell 拼接中启动。
- result 严格包含 `sessionId`、`processStarted`、`pid`、`durationMs`、`expired` 和结构化 `error`。成功文案只表示“已启动浏览器请求”，不代表页面内容已经加载。无活动会话、过期与 Win32 错误均为结构化失败。
- URL intent 在调用 Win32 前持久化；已进入启动阶段的命令遇到 Agent 重启或重复执行时不再打开同一 URL。服务日志只记录规范化 scheme/host、进程启动摘要和结果字节数，不记录 path、query、fragment 或完整 URL。

## 客户端已安装但面板未显示

Agent 首次注册成功后会立即写入 `DATABASE_PATH` 指向的 SQLite `clients` 表，面板客户端列表再通过 `GET /api/panel/clients` 读取同一份数据。

排查顺序：

1. 在 Windows 上确认 `NachoAgent` 服务正在运行，并检查 `%ProgramData%\Nacho\agent.json` 中的 `serverUrl` 是否指向当前控制服务端。
2. 确认首次安装输入的是服务端 `.env` 中的 `ENROLLMENT_KEY`；该密钥只用于 Agent 首次注册，不是面板密钥。
3. 在面板“设置 → 服务端连接”中填写控制服务端根地址以及同一服务端 `.env` 中的 `PANEL_API_KEY`，不要把浏览器所在机器的 `localhost` 当成远程 Linux 服务端。
4. 使用下面的请求直接确认数据库列表接口；401 表示 `PANEL_API_KEY` 不一致，正常响应中的 `data` 即为面板应展示的设备列表。

```bash
curl -s http://SERVER:PORT/api/panel/clients \
  -H "Authorization: Bearer $PANEL_API_KEY"
```

Windows 安装链接固定为 `http://SERVER:PORT/nacho.ps1`，与控制服务端共用地址和端口，不需要额外开放下载端口。

## Windows 系统重启说明

`restart-system` 仍使用通用命令创建、查询、ACK 和报告接口，服务端会保存重启前 `running/requested` 进度以及重启后 `success/verified` 或 `failed` 结果。安全策略、Windows 权限、单活动意图、启动标识核验和 120 秒验证宽限期全部由目标 Agent 执行；服务端不建立旁路队列，也不会自行推断重启成功。

新安装 Agent 的 `allowSystemRestart` 为 `false`。管理员应只在已保存工作、允许重启且确认 Agent 自动启动与服务端可达的 Windows 机器上临时开启该值，完成真实验收后恢复原配置。

## Windows 日志采集说明

`collect-logs` 使用同一套命令创建、查询、ACK、结果报告、WebSocket/HTTP 投递和 SQLite 持久化链路，服务端不读取目标日志、不建立旁路队列，也不推断采集成功。Agent 只接受 `agent`、`system`、`application` 三个固定来源、最长 24 小时窗口、1 至 1000 条记录，并把完整结果限制为 512 KiB UTF-8。

HTTP 与 WebSocket 的通用结果持久化入口都拒绝超过 512 KiB 的结果。对于 `collect-logs`，服务端业务日志只记录结果字节数，不把采集正文复制到服务端日志表；正文只保存在对应命令结果中。面板会对全部结果字段、每条记录、来源计数、控制字符和字节上限进行严格校验，畸形 JSON 只显示为未解析结果。

新安装 Agent 的 `allowLogCollection` 为 `false`，升级不会覆盖已有管理员配置。日志内容可能包含业务与设备诊断数据；管理员应选择最短必要时间窗与最少来源，避免采集凭据，并在真实验收后恢复配置。当前范围排除任意文件/通道/XPath、Security 日志、PowerShell 操作日志、远程机器、实时订阅、删除、导出包和服务端日志聚合。

## GitHub 下载和 Linux 下载工具

公开 GitHub 制品下载先在当前机器并行检测直连与镜像，5 秒内选择可用入口；优先 GitHub，失败后使用 `gh-proxy.com`、`ghfast.top`。签名索引内的官方制品地址不会被替换，下载完成仍严格核对大小与 SHA-256。

仅 GitHub 的文件下载启用并发：达到 8 MiB 且支持 Range 时，Linux 使用 aria2，最多四路连接，每段最小 2 MiB。其他下载、API 查询、上传和 Git 克隆不启用文件分段；不支持 Range 或大小未知时降为单连接。连接成功但速度慢不会触发主动换源，网络失败则清理未完成文件并尝试剩余入口。

安装与已验证的升级流程会尝试从 apt-get、dnf 或 yum 安装固定的 `aria2` 软件包，准备时间最多三分钟。普通服务缺少工具时，只能向 `control-server-downloader.path` 提交固定的 aria2 请求，由 root 拥有的执行器安装；不授予业务用户 sudo 或任意安装命令权限。工具安装失败、无包源或缺少特权入口时会记录原因并使用单连接。卸载删除本项目的工具准备单元，保留系统安装的 aria2 软件包。
