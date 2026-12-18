# 部署与维护手册

[项目首页](../README.md) · [更新、备份与回滚](updates.md) · [安全要求](../SECURITY.md)

## 1. 选择编排

| 场景 | 文件 | 服务 | 环境文件 | 工单数据卷（逻辑名） |
| --- | --- | --- | --- | --- |
| 已有 Sub2API | [compose.yaml](../compose.yaml) | tickets、tickets-postgres | `.env` | `tickets-pg`、`tickets-data` |
| 新装独立整套系统 | [compose.stack.yaml](../compose.stack.yaml) | nginx、tickets、tickets-postgres、sub2api、postgres、redis | `.data/production.env` | `tickets-pg`、`tickets` |
| 开发预览 | [compose.preview.yaml](../compose.preview.yaml) | tickets（模拟用户） | 自动生成预览密码 | 内存临时数据 |

前台和后台共用一个应用容器、域名和端口。后台路径为 `/tickets/<TICKETS_ADMIN_PATH>/`。PostgreSQL 18 使用单独的内部网络和 `tickets-pg` 卷；应用只拿到 `tickets_app` 的口令，无超级用户、建库或管理角色权限。旧应用卷承载升级源和代理心跳。不要用预览服务接收真实工单。

以下为 Linux Bash 命令，默认从仓库根目录执行。准备 Docker Engine、Compose v2（支持 `up --wait`）、Git、curl、OpenSSL、可用 DNS、HTTPS 证书及反向代理。构建需要访问基础镜像和 npm 官方仓库。完整编排初始化和可选更新服务需要宿主机 Node.js 24.12+。单机本地文件系统，预留至少可同时容纳数据库、快照及新旧镜像的可用空间。不要把数据库卷放到共享网络盘或运行多台写入实例。

```bash
docker version
docker compose version
docker compose up --help | grep -- --wait
git clone https://github.com/w7500890-world/gongdan-xitong.git
cd gongdan-xitong
chmod 644 deploy/init-postgres.sql
umask 077
git rev-parse HEAD
```

本仓库可匿名读取，不要把令牌写入 Git 地址、配置样例、命令行或 Docker 构建参数。已有安装不要重复初始化，先核对 `docker compose ls`、挂载卷和备份点。

## 2. 已有 Sub2API

### 2.1 配置

```bash
npm run setup  # Node.js 24.12+，已有 .env 请手动补充变量
```

在受控终端编辑 `.env`。每套环境使用独立密码，留意 Shell 中同名变量会优先于环境文件。不要把展开的 `docker compose config`、完整 `docker inspect` 或 `.env` 粘贴到日志中。初始化 SQL 不含明文凭据，需允许容器内的 PostgreSQL 用户读取。环境文件仍应仅部署账号可读。

| 变量 | 说明 |
| --- | --- |
| `SUB2API_API_BASE` | 必填，例如 `https://api.example.com/api/v1`。固定、可信、容器可达、不重定向的地址。容器内 `127.0.0.1` 不是宿主机。仅同一受控私网可用 `http://sub2api:8080/api/v1`。 |
| `TICKETS_ADMIN`、`ADMIN_PASSWORD` | 内建账号（2 至 48 位小写字母、数字或 `_.@-`，不能是 `admin`）与独立随机密码（至少 16 位）。 |
| `TICKETS_ADMIN_PATH` | 管理入口单段，建议 `admin-` 加 24 位随机十六进制，不含 `/`。仅通过环境配置变更。 |
| `TICKETS_PG_ROOT_PASSWORD`、`TICKETS_PG_PASSWORD` | 初始化管理员及应用角色口令。分别用 `openssl rand -hex 32` 生成。仅首次空卷初始化，后续换密需同步修改库内角色。 |
| `SMTP_SECRET_KEY` | 必填，`openssl rand -hex 32` 生成的独立密钥。勿丢失或随更新重新生成，否则无法解密 SMTP 配置。 |
| `CLIENT_BIND`、`CLIENT_PORT` | 默认 `127.0.0.1:8787`。调整端口后同步修改 Nginx 工单和注销的上游。不要裸露公网。 |
| `CLIENT_TRUSTED_PROXY` | 可选，仅填工单容器实际看到的 Nginx 直连源 IP（包括 Docker 网关转换）。留空将使用直接连接地址。不能填客户 IP 或网段。 |
| `SMTP_HOST`、`SMTP_PORT` | 可选，465 为隐式 TLS，其余端口要求 STARTTLS。 |
| `SMTP_USER`、`SMTP_PASSWORD`、`SMTP_FROM` | 可选邮件凭据及发件人。另需在后台配置收件人、通知事件并测试。 |
| `TICKETS_REVISION` | 构建时的完整 Git SHA；手动重建时使用实际检出的提交。 |

### 从旧版迁移

1. 先停更新代理，在维护窗口停旧 `tickets`。保留旧镜像、编排、环境文件与完整 `/data`（含 `tickets.sqlite`、WAL 和 SHM）。对照 `docker inspect` 确认卷和项目名，不能把空目录当作旧卷。
2. 审核 1.11 版本的编排、初始化 SQL 和更新代理；保留原密码，补齐上表变量。确认 `deploy/init-postgres.sql` 可读，在原项目启动 `tickets-postgres` 后再启动应用。数据库无须对外发布端口。
3. 仅首次初始化会只读打开 `/data/tickets.sqlite`，检查完整性和外键，在同一 PostgreSQL 事务内复制业务表、校验数量、恢复序列和标记完成。源文件不存在视为全新安装。设备、旧入口和更新任务不迁移。错误时停止切流并核查源数据，不要删卷重试。
4. 对照日志和旧快照核对工单、消息、员工、附件数量及内容。确认原管理员密码搭配新账号有效，新入口加入仅管理员菜单。保留离线快照，更新受信 Git 基线及宿主代理后启动代理。回退到旧版需使用原编排、旧镜像与旧卷，先核对迁移后增量。

### SMTP 服务

内建管理员登录「系统设置 → SMTP 服务」填写公网邮件域名、465/587/2525 端口、TLS 或 STARTTLS、发件地址、用户名和授权码。采用 AES-256-GCM 加密保存，不回显授权码。连接与用户名不变时留空保留原值，变更后须重新填写。移除数据库配置则回退到环境变量。先给受控邮箱发测试邮件，再在「邮件提醒」启用所需事件。浏览器通知无需 SMTP。

### 2.2 启动

```bash
docker compose config --quiet
TICKETS_REVISION=$(git rev-parse HEAD) docker compose up -d --build --wait tickets
docker compose ps
curl -fsS http://127.0.0.1:8787/tickets/healthz
```

应返回 `{"ok":true}`。健康检查只覆盖工单进程及 PostgreSQL，不证明上游登录、邮件或更新服务可用。

### 2.3 Nginx 接入

将 [sub2api-tickets.conf](../deploy/sub2api-tickets.conf) 部署至宿主机 `/etc/nginx/snippets/sub2api-tickets.conf`，在现有 Sub2API HTTPS `server {}` 内 `include`。若 Nginx 在容器内，使用与工单容器共享的私有网络和唯一服务名。`proxy_pass http://127.0.0.1:8787;` **末尾没有 `/`**，保留 `/tickets/` 前缀；裸路径重定向、附件大小、登录查询参数、认证头、Cookie 白名单和禁用日志均由片段处理。

部分 Sub2API 版本注销后旧访问令牌在到期前仍可能有效。务必在原有精确注销路由增加以下两条指令，沿用原路由的上游及必要头部；若之前仅有 `location /`，可按下例新建精确路由，替换示例端口为真实主站上游。不要声明两个相同的 location。需支持 Nginx mirror 模块。

```nginx
include /etc/nginx/snippets/sub2api-tickets.conf;
location = /api/v1/auth/logout {
    mirror /_tickets_logout;
    mirror_request_body off;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_pass http://127.0.0.1:8080;
}
```

注销镜像依赖原请求的 Bearer 头，且是异步的。内网镜像仅转发必要头部，不转发刷新令牌、Cookie 或请求体。不得镜像全部 `/api/`。若前面还有 CDN，请先在可信代理链恢复真实地址，覆盖客户端传来的 IP 头，并关闭带令牌 URL 的日志及缓存。上游启用 IP 绑定时也需配置其可信代理。未验证前勿启用 IP 黑名单，以免误封整台网关。

```bash
sudo nginx -t && sudo nginx -s reload
curl -fsS https://api.example.com/tickets/healthz
curl -sS -o /dev/null -w '%{http_code}\n' -H 'X-Ticket-Request: 1' https://api.example.com/tickets/api/tickets
```

预期为 JSON 和 `401`，而不是主站 HTML。外层代理需放行至少 9 MiB 请求体，支持同源 iframe。非默认 HTTPS 端口要保留带端口的 Host。原样转发浏览器的 `Sec-Fetch-Dest` 和 `Sec-Fetch-Site`，不要在代理中伪造这些值。正式客户端 HTML 只响应 `iframe` + `same-origin`，直访、新窗口和缺失这些头的请求返回 `403`。检查健康状态请使用 `/tickets/healthz`。

## 3. 新装完整编排

本节是第 2 节的替代方案。仅在全新环境执行一次初始化：

```bash
umask 077
node scripts/setup.ts
chmod 600 .data/production.env
stack() { docker compose --env-file .data/production.env -f compose.stack.yaml "$@"; }
stack config --quiet
TICKETS_REVISION=$(git rev-parse HEAD) stack up -d --build --wait --wait-timeout 240
stack ps
curl -fsS http://127.0.0.1:8787/tickets/healthz
```

`setup.ts` 拒绝覆盖已有文件。请从自己的密码管理工具或受控编辑器读取 `SUB2API_EMAIL` 和 `SUB2API_PASSWORD` 登录主站；首次初始化后的账号以主站数据库为准。`ADMIN_PASSWORD` 单独用于工单后台。请离线保管数据库密码、Redis 密码、JWT 与 TOTP 密钥，重建环境文件可能导致数据无法正常读取。可在此文件设置 `SITE_PORT`（默认 8787）和邮件变量。

编排已包含 [内层 Nginx](../deploy/stack.conf) 和注销镜像，PostgreSQL、Redis 与 Sub2API 不向宿主机单独发布端口。默认仅在回环提供 HTTP，正式站点由外层 TLS 网关反代整个站点到该端口，保留原始 Host、请求路径和协议，禁止缓存认证请求。内层当前按直连模式使用 `$remote_addr`，前置代理场景必须按实际固定代理配置 `set_real_ip_from`、`real_ip_header` 和 `X-Forwarded-Proto`，勿直接信任公网传来的头。检查 `172.30.211.0/27` 无冲突；如改动，同步调整 Nginx 固定地址与 `CLIENT_TRUSTED_PROXY`。确认 Sub2API 自身的条款、存储、版本与安全配置后再对外开放。

## 4. 主站菜单与后台

如同时使用独立的文档系统，完整编排的 Nginx 已为 `/docs/` 预留同源入口。主站启动后，在文档项目的 `.env` 中设置 `DOCS_NETWORK=tickets-live_internal`、`DOCS_NETWORK_EXTERNAL=true` 和 `TRUSTED_PROXY=172.30.211.30`（按实际网络与网关地址修改），再启动文档编排。网关按请求解析 `docs:8080`，无需等待文档服务即可启动。确认主站 `/docs/healthz` 返回 `{"ok":true}` 后，将文档菜单指向主站的 `/docs/` 完整 URL，不能直接填独立端口。停止整套主站并移除网络前，先停止并移除文档容器。

1. 在 Sub2API 系统设置创建用户可见的自定义菜单，名称“工单支持”，站内嵌入 URL `https://api.example.com/tickets/`。协议、主机、端口必须相同。不要手动拼接 token。可另建仅管理员可见的 `/tickets/<TICKETS_ADMIN_PATH>/` 菜单；仍须单独登录工单后台。
2. 勾选隐藏「在新窗口打开」。客户端只在同源 `/custom/<菜单 ID>` 页的 `iframe.custom-embed-frame` 内启动，`ui_mode` 和 `src_url` 不作为入口凭证。菜单令牌优先，仅在没有传入 `token` 时尝试同源 `auth_token`。页面清理查询参数，先验证 `/tickets/api/session`，后加载列表。入口校验不是 API 身份验证，每次请求仍由固定上游 `/auth/me` 核验，`user_id` 只能用于一致性校验。
3. 首次使用 `TICKETS_ADMIN` 和 `ADMIN_PASSWORD` 登录。变更 `TICKETS_ADMIN_PATH` 后运行 `docker compose up -d --no-build --force-recreate --wait tickets`，同步更新管理员菜单。旧入口失效、全部员工重新登录。登录后按角色授权，无需重复输入管理密码。
4. 为成员创建独立账号。后台普通会话有效期 8 小时，服务重启后失效；可信设备可保持登录 30 天。修改员工账号、密码或停用时旧会话失效。忘记内建密码时更新环境变量并仅重建 `tickets`，然后核实会话撤销。

**菜单与直链共用登录**：工单后台独立签发和校验 JWT，按员工账号、权限版本及登录期限授权。签名密钥由管理密码、账号和入口派生，与主站及文档后台分离。第一次升级到此机制时需重新登录一次，原设备凭证不可沿用。勾选「记住密码」后，同源管理菜单和直链共用管理 API 路径下的 `ticket_desk` HttpOnly Cookie。设备授权固定 30 天，不随恢复登录续期。退出工单后台即撤销该设备授权。主站切换账号或注销不影响后台，共享电脑请勿勾选保持登录，离开时单独退出各后台。

验收时分别测试菜单登录后打开直链，以及直链登录后打开菜单；再从任一处退出、刷新另一处。未生效时检查 HTTPS（本机回环除外）、协议/域名/端口、浏览器 Cookie 权限、外部 `Host`、`X-Forwarded-Proto`，确保 Nginx 保留设备 Cookie、后台自己的 `Authorization` 和 `Set-Cookie`，不要把这些请求头写入日志。

5. 客户端和后台铃铛红色表示未开启。通知需要安全上下文、浏览器授权和页面保持打开，不强制依赖邮件。浏览器原生权限框与系统通知外观由操作系统决定，页面内提示使用主站风格。
6. 「系统设置 → 系统更新」仅内建管理员可用，需[启动宿主机更新服务](updates.md)。

### 工单服务开关

管理员进入「额度与黑名单 → 全局额度 → 每位用户的工单额度」，修改后点击「保存额度」。升级自动在 PostgreSQL 的 `quota_defaults` 表增加两列，默认均开启；与原额度使用同一修订号，冲突时放弃更改并重新加载后再保存。全局变更记录在操作日志中。

| 工单服务启用 | 允许新建工单 | 用户端效果 |
| --- | --- | --- |
| 开 | 开 | 按全局额度、用户专属额度及黑名单正常受理。 |
| 开 | 关 | 新建请求返回 `423 newTicketsDisabled`，用户仍可依原权限访问和处理已有工单。 |
| 关 | 任意 | 确认停用后用户端返回 `423 serviceDisabled`，包括附件、通知、查询和写入；后台、健康检查和注销不受影响。恢复服务不改变新建开关。 |

保存后服务端立即按新规则检查请求。已打开的客户端会在下一次请求或前台轮询时更新，恢复后可点「重试」。如只需限制个别用户，在「用户专属额度」关闭该用户的新建权限；全局禁用和黑名单优先，0 仍表示数量不限。升级同时取消旧的待发、失败的提交人邮件任务，保留投递历史，不影响客服邮件及客户端浏览器通知。

## 5. 验收与排障

| 检查 | 预期及处理 |
| --- | --- |
| 两个独立用户各建一单 | 互相看不到工单和附件，后台显示真实归属；上游管理员也不能绕过员工登录。 |
| 客服回复、置顶、关闭和重开 | 消息可见，内部备注不外发；验证并发额度、每日限额、冷却、黑名单及误封解除。 |
| 上传小文件与错误格式 | 最多 3 个、合计 8 MiB；413 排查各级代理限制，格式错误检查后缀与内容。 |
| 页面空白或 404 | 核对 `/tickets/` 的保留、同源菜单、CSP、资源路径和构建版本；不要缓存入口 HTML。 |
| 一直提示登录 | 核对 API 前缀、容器 DNS、证书、时钟、IP 绑定和账号状态；不要用禁用鉴权的方式处理。 |
| 主站注销后 | 原客户会话在工单客户端被拒绝；排查注销地址、认证头与镜像转发。后台会话独立。 |
| 报表与日志 | 报表按北京时间；确认操作日志可见且无密码、令牌和附件内容。 |
| 更新不可用 | 确认宿主机账号、Git 读取权限、Compose 项目、部署路径及更新程序心跳。 |

日常排障使用 `docker compose ps`、`docker compose logs --tail=100 tickets`、`docker compose exec -T tickets df -h /data`。完整编排用 `stack` 替换 `docker compose`。切换至其他 Sub2API 用户库时必须使用独立工单数据卷，避免相同用户 ID 访问历史数据。备份恢复见[更新手册](updates.md)。
