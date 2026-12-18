# 工单系统 · Sub2API

面向 Sub2API 的同域工单服务。Vue 3、Element Plus、Node.js。一个 `tickets` 应用容器提供客户端、独立登录的后台和 HTTP API；`tickets-postgres` 单独保存工单、消息、附件和管理数据，不与主站或文档共用数据库，也不发布数据库端口。

**首次安装**：[选择编排](#选择编排) · [已有主站](#已有主站) · [全新安装](#全新安装) · [接入菜单](#接入菜单) · [启用后台更新](#启用后台更新)

**已有安装**：[备份与回滚](docs/updates.md) · [环境变量和故障排查](docs/operations.md) · [安全说明](SECURITY.md) · [配套文档系统](https://github.com/w7500890-world/wendang-xitong)

> 从 1.11 之前的 SQLite 版升级，请先停写、备份，再按[迁移步骤](docs/operations.md#从旧版迁移)更新编排、环境和代理。已有数据不要重新初始化或更改 Compose 项目名。

| 入口 | 默认地址 | 认证方式 |
| --- | --- | --- |
| 工单支持 | `/tickets/` | 仅允许同源 Sub2API 自定义菜单 iframe，服务端通过 `/api/v1/auth/me` 核验用户令牌 |
| 工单管理 | `/tickets/<TICKETS_ADMIN_PATH>/` | 独立员工账号，路径只在部署环境中设置 |
| 健康检查 | `/tickets/healthz` | 仅检查服务与数据库，不返回业务数据 |

## 选择编排

| 你的服务器 | 选用文件 | 运行的服务 | 配置文件和监听地址 |
| --- | --- | --- | --- |
| 已有 Sub2API 和 Nginx / 宝塔 | [compose.yaml](compose.yaml) | 工单、工单 PostgreSQL | `.env`，`127.0.0.1:8787` |
| 空服务器，需要同时安装 Sub2API | [compose.stack.yaml](compose.stack.yaml) | 上述两个服务，另加 Sub2API、主站 PostgreSQL、Redis、Nginx | `.data/production.env`，`127.0.0.1:8787` |

只选一行。默认端口相同，两套编排的数据卷不通用。`compose.preview.yaml` 是模拟账号预览，不能上线。下文按 Linux Bash、宿主机 HTTPS 反代、域名 `api.example.com` 举例，请换成你的主站域名。

准备 Docker Engine、带 `--wait` 的 Docker Compose、Git、curl、Node.js 24.12+ 和 npm。Node 只用于生成配置及可选的更新代理，前后端依赖由 Docker 安装。主机需能访问 GitHub、镜像仓库和 npm。将仓库放在**网站根目录外**，以下命令仅在新机器执行一次：

```bash
docker version
docker compose version
docker compose up --help | grep -- --wait
node -v
git clone https://github.com/w7500890-world/gongdan-xitong.git
cd gongdan-xitong
chmod 644 deploy/init-postgres.sql
umask 077
```

## 已有主站

**1. 生成并编辑配置。** 在仓库根目录执行：

```bash
npm run setup
chmod 600 .env
vi .env
```

在生成的 `.env` 中修改对应行，**不要用下面的片段覆盖整份文件**。

```dotenv
SUB2API_API_BASE=https://api.example.com/api/v1
CLIENT_BIND=127.0.0.1
CLIENT_PORT=8787
```

`SUB2API_API_BASE` 必须是工单容器能访问的可信主站地址，包含 `/api/v1`，不含 `/auth/me`。容器内的 `127.0.0.1` 指工单容器自身。`CLIENT_TRUSTED_PROXY` 先留空，确认容器看到的反代地址后再填单个 IP。保留随机生成的入口、账号、数据库密码和 `SMTP_SECRET_KEY`，并将整份配置加密备份到另一台机器。[全部配置项](docs/operations.md#21-配置)

**2. 启动并检查。** Compose 会先启动专属 PostgreSQL，数据库就绪后启动工单应用。

```bash
docker compose config --quiet
docker compose up -d --build --wait --wait-timeout 180 tickets
docker compose ps
curl -fsS http://127.0.0.1:8787/tickets/healthz
```

预期 `tickets`、`tickets-postgres` 均为 `healthy`，探针返回 `{"ok":true}`。若失败，先看 `docker compose logs --tail=80 tickets tickets-postgres`。数据库角色只在空卷初始化，改 `.env` 不会自动修改已有数据库密码。

**3. 挂到已有 Nginx。** 先备份站点配置。标准 Nginx 可执行：

```bash
sudo install -D -m 644 deploy/sub2api-tickets.conf /etc/nginx/snippets/sub2api-tickets.conf
```

在主站现有 HTTPS `server {}` 内加入 `include /etc/nginx/snippets/sub2api-tickets.conf;`。使用宝塔时也可在对应网站的 Nginx 配置中直接粘贴[完整片段](deploy/sub2api-tickets.conf)，两种方式不要重复使用。**另在主站精确注销路由** `location = /api/v1/auth/logout` **内加入**：

```nginx
mirror /_tickets_logout;
mirror_request_body off;
```

保留主站原有上游。没有精确路由时按[注销配置示例](docs/operations.md#23-nginx-接入)添加。`proxy_pass http://127.0.0.1:8787;` 末尾不能加 `/`。如改端口，工单和注销两个上游都要改。确认配置无误后执行 `sudo nginx -t && sudo nginx -s reload`，或在面板检查并重载。接下来直接[接入菜单](#接入菜单)。

## 全新安装

已有主站请跳过本节。从刚克隆的仓库根目录执行。先确认 `172.30.211.0/27` 未被占用，再初始化一次：

```bash
npm run stack:init
chmod 600 .data/production.env
vi .data/production.env
```

首次启动前将 `SUB2API_EMAIL` 改成可用的管理员邮箱，保存 `SUB2API_PASSWORD`。它们只用于初始化主站；工单后台使用另外一组账号。需要改回环端口时设置 `SITE_PORT`。

```bash
stack() { docker compose --env-file .data/production.env -f compose.stack.yaml "$@"; }
stack config --quiet
stack up -d --build --wait --wait-timeout 240
stack ps
curl -fsS http://127.0.0.1:8787/tickets/healthz
```

`stack` 是当前终端的快捷函数，重新登录后需重新定义。预期 6 个服务健康，只有内层 Nginx 发布回环端口。外层 HTTPS 代理把**整个主站**转到 `127.0.0.1:8787`，不要重复添加上一节的工单片段。核对原始 Host、HTTPS 协议和可信来源 IP，禁止缓存或记录带 Token 的完整 URL。[完整编排说明](docs/operations.md#3-新装完整编排)

## 接入菜单

1. 主站管理员创建用户可见的「工单支持」自定义菜单，嵌入地址填 `https://api.example.com/tickets/`。协议、域名和端口均须与主站一致，隐藏「在新窗口打开」。不要手工拼接 Token、用户 ID 或 API Key。
2. 在所选环境文件中查找 `TICKETS_ADMIN_PATH`、`TICKETS_ADMIN` 和 `ADMIN_PASSWORD`。例如入口值为 `admin-abc123`，后台就是 `https://api.example.com/tickets/admin-abc123/`。示例不是固定入口，后台使用独立账号，不使用主站凭据。
3. 从主站菜单打开工单，使用测试账号提交工单、后台回复并检查用户端。直接打开 `/tickets/` 返回 **403 是预期行为**，监控请用下方探针。

```bash
curl -fsS https://api.example.com/tickets/healthz
curl -sS -o /dev/null -w '%{http_code}\n' https://api.example.com/tickets/
```

如同时运行[文档系统](https://github.com/w7500890-world/wendang-xitong)，两个仓库分目录安装。已有主站将两个片段放在同一站点；全新编排的 [deploy/stack.conf](deploy/stack.conf) 已预留 `/docs/`，按文档项目的[共享网关配置](https://github.com/w7500890-world/wendang-xitong#共享网关)连接应用网络，无需重复添加 `/docs/` 代理。不要让两个系统共用数据库或口令。

## 启用后台更新

后台按钮依赖**宿主机**的更新代理。只装容器不会自动启动代理。以有权操作本项目 Docker 的部署账号在仓库根目录运行，选择对应的一组：

```bash
# 已有主站：先自检，成功后前台运行
node scripts/updater.ts --check-image
node scripts/updater.ts
```

```bash
# 全新安装：两条命令都要带 --stack
node scripts/updater.ts --stack --check-image
node scripts/updater.ts --stack
```

自检应只输出应用镜像名。正式环境按 [systemd 部署步骤](docs/updates.md#首次配置)修改用户、工作目录及 Node 路径后常驻，同一项目只运行一个代理。公开仓库匿名读取即可，不要向应用容器挂载 Docker socket。

内建管理员进入「系统设置 → 系统更新 → 检查更新」，核对 `main` 的提交后点击「立即更新」。代理执行构建、测试和备份，再切换工单应用。完成后验证健康检查、版本、提交和菜单。代理不会改变宿主机工作树，**更新后不要直接从旧目录重新构建**。

| 运维场景 | 操作 |
| --- | --- |
| 仅修改入口或环境变量 | `docker compose up -d --no-build --force-recreate --wait tickets`，完整编排用 `stack` 代替 `docker compose`。入口变更后同步修改管理员菜单。 |
| 备份 | 保存 `tickets-pg` 逻辑备份、原配置、SMTP 密钥及代理配置；完整编排另备主站数据。不要执行 `docker compose down -v`。 |
| 更新失败 | 核对 `docker compose ps` 和代理日志，检查受保护文件。需要回退时先备份现状，[按任务 ID 回滚镜像](docs/updates.md#手动升级及回滚)。回滚镜像不等于还原数据库。 |

## 运营功能

按用户和 IP 控制创建、回复、附件及重开，支持用户专属额度和有效期。浏览器通知与 SMTP 邮件可独立开启。后台「系统设置 → 系统更新」由内建管理员检查提交、确认安装；需单独启动[宿主机更新程序](docs/updates.md)，无需挂载 Docker socket。

## 客户端使用

- 在「新建」中选择分类和优先级，填写主题、问题和复现步骤。请勿提交密钥或密码。默认每个账号最多同时有 3 张未关闭工单，实际限制由「额度与黑名单」决定。
- 按工单号、主题、消息正文或附件名搜索，配合状态标签筛选。点击图钉可置顶工单。
- 在列表标题栏点击「开启通知」（窄屏为铃铛），按浏览器提示授权。后台使用顶栏铃铛，两端红色均表示未开启。两端独立记住当前浏览器中各账号的选择。通知不依赖邮件，需要保持对应工单页面打开，并使用 HTTPS 或本机回环地址。
- 长会话先加载最近 40 条记录，向上可加载更早的消息。回复已关闭的工单会自动重开，同样受未关闭数量限制。
- 新建和回复的文字草稿按账号和工单分开，存于当前标签页的 `sessionStorage`，超过 24 小时不再恢复。附件不会随草稿持久化。禁用浏览器存储时，刷新可能丢失草稿。
- 检测到常见凭据时可先「一键脱敏」并复查。服务端也检查工单主题、公开消息、文件名及文本附件。规则不能识别所有秘密或图片里的文字，截图、日志和内部备注都需要人工脱敏。

## 客服工作台

后台使用工单系统独立签发的 JWT，不读取主站令牌，也不依赖 Sub2API 登录状态。普通会话 8 小时。仅在可信设备勾选「记住密码」，同一浏览器的同源菜单、直链和新窗口可共用 30 天设备授权，凭证保存在 HttpOnly Cookie 中，不保存明文密码。切换或退出主站账号不会注销工单后台，离开设备前请在后台主动退出。旧版设备授权升级后需重新登录一次。详见[部署与排查](docs/operations.md)。

第一次使用 `TICKETS_ADMIN` 登录，通过「团队与权限」为每位员工创建独立账号。登录名不可更改；密码 16 至 128 位，数据库只保存员工密码的加盐 scrypt 哈希。编辑账号后旧会话失效，停用前需移交该成员未关闭的工单，并解除自动分派规则。已取消的旧角色显示为「待分配」，管理员需重新选择角色并启用后才能登录。管理员不能在界面中修改自己或内建账号。内建密码通过环境变量轮换并重建工单容器。

| 角色 | 操作范围 |
| --- | --- |
| 客服 | 查看工单、附件、内部备注、快捷回复及统计报表；回复、关注、分派、批量处理及修改状态、分类和优先级 |
| 管理员 | 在客服基础上管理账号、策略和快捷回复，查看全局日志，导出筛选结果 |

- 「额度与黑名单 → 全局额度 → 每位用户的工单额度」提供两个默认开启的开关。关闭「工单服务启用」会全局停用客户端，管理端仍可处理历史工单；只关闭「允许新建工单」仍可查看、回复和重开已有工单。点击「保存额度」生效。重新启用服务时保留原来的新建设置。
- 「用户专属额度」可单独禁止某位用户新建，支持到期自动失效。专属额度不能绕过全局开关、用户黑名单或 IP 黑名单。工单数填 0 仍表示不限数量。
- 邮件提醒仅发送至配置的客服收件人。客户仍可通过浏览器通知接收客服回复、关闭提醒。
- 负责人用于排队和协作，不是数据访问边界。所有后台成员均能看到全部客户工单，请按需授权。「分派给我」和「待分派」只统计未关闭工单；未分派工单首次由客服回复时自动认领。
- 点击工单查看会话、用户最近 20 张其他工单、最近 100 条操作记录。公开回复和内部备注分开提交；备注不对客户展示。提交遇到并发冲突时，抽屉保留未发送内容，可刷新核对再提交。草稿只保存在内存中。
- 批量分派、优先级、关闭和重开限当前页，任一项校验失败整批回滚。勾选期间暂停列表轮询。导出包含当前筛选下所有匹配工单，单次最多 5000 条，含用户邮箱，请保管好文件。
- 「服务策略」可按分类给新工单指定负责人。默认响应时限为紧急 60 分钟、标准 240 分钟、较低 1440 分钟，按连续自然时间计时。用户连续补充不会推迟截止时间。修改时限会影响等待中的工单，历史首次响应目标按创建时的策略和优先级保留。手机和桌面新建表单显示当前目标。
- 管理员可在「运营管理 → 工单分类」新增、编辑、删除分类，或在「已删除」中恢复。标识为 2 至 32 位小写字母、数字、下划线或短横线，以字母开头，创建后不可改名或重复使用；中英文名称可以编辑。删除后不能新建或改派到该分类，已有工单、筛选和报表保留分类名。至少保留一个启用分类，删除前先解除服务策略中的自动分派。客户端刷新后同步选项，正在填写的工单会保留文字并提示重选失效分类。
- 「运营管理 → 数据报表」支持今天、近 7 天、近 30 天和自定义日期（按北京时间，含首尾两天，最多 366 天）。工单量、已关闭量和首次响应按创建日期分组，首次响应达标率仅以已获回复的工单为分母；客服工作量按实际操作日期统计。全局日志记录登录、工单处理、配置变更、附件下载和导出等操作，不保存密码和内部备注正文。

## 开发和验证

Node.js 24.12+，安装依赖后执行：

```bash
npm ci --ignore-scripts
npm run build
npm test
npm run test:ui
npm audit --audit-level=high
```

浏览器测试使用 Chrome，可通过 `BROWSER_CHANNEL=msedge` 切换。`npm run bench` 仅用于观察本机测试数据库性能。`node tests/stack.live.ts` 是单独的真实编排联调，需要本机 `.data/production.env` 和专用测试账号，勿对外部生产站点执行。

`npm run preview:up` 仅用于本机独立预览，地址 `http://127.0.0.1:8797/tickets/` 和 `http://127.0.0.1:8797/tickets/admin/`，随机密码保存在 `.data/preview-admin.password`。预览账号为 `qa_owner`，数据仅驻留内存。预览客户端使用模拟身份，不可接入公网。`npm run preview:stop` 停止预览。不要将预览数据卷或账号带入正式环境。
