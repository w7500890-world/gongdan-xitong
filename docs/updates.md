# 系统更新、备份与恢复

[部署手册](operations.md) · [安全说明](../SECURITY.md)

## 后台更新

宿主机负责拉取 GitHub 与控制 Docker，应用容器仅保存更新任务。没有额外的对外 HTTP 端口。使用标准 Compose 项目名和本地检出目录，不要把 `.git`、任何 Git 凭据或 Docker socket 挂载给工单服务。

### 首次配置

1. 按部署手册完成首次启动。宿主机安装 Node.js 24.12+、Git、Docker Compose，使用专门的部署账号。拥有 Docker 控制权的账号在常见配置下等同于主机管理员，应限制访问、保护工作目录。建议使用 rootless Docker 或专用主机。
2. 仓库 `origin` 必须是 `https://github.com/w7500890-world/gongdan-xitong.git`。公开仓库支持匿名拉取，不需要 GitHub 账号或 Token。建议保护 `main`、启用评审并禁止强推。
3. 在项目根目录执行以下命令。单服务与完整编排二选一，不要启动多个更新程序。程序仅需 Node 标准库，无需在宿主机安装 Web 依赖。

```bash
git -c credential.interactive=false ls-remote origin refs/heads/main
docker context show
# 单服务，使用 compose.yaml 和 .env
node scripts/updater.ts
# 或完整编排，使用 compose.stack.yaml 和 .data/production.env
node scripts/updater.ts --stack
```

后台程序每 10 秒轮询一次本地任务，仅在收到指令时访问 GitHub。`--once` 处理一次轮询后退出，用于排错或首次验证。停止程序后约 45 秒，后台会提示未连接。处理长任务期间不会接收另一次安装。Windows 在 Docker Desktop 启动后，从项目目录用 PowerShell 执行同样的 Node 命令；关闭进程或重启电脑后需重新启动该程序。

Linux 可用 [systemd 示例](../deploy/tickets-updater.service)。先调整 User、WorkingDirectory 和 Node 绝对路径，给部署账号配置可用的 Docker 上下文。使用完整编排时在 ExecStart 后加 `--stack`。不要在服务文件中存储密码。

**公开仓库不等于代理在线。** 只有源码压缩包或只运行应用容器时，没有宿主机进程领取任务。先核对 Git 历史包含当前运行提交，再从同一部署目录运行代理。单服务用 `docker compose -f compose.yaml config --images tickets` 确认输出为 `<项目名>-tickets`，不能带固定版本标签；完整编排改用对应的 `--env-file` 和 `-f` 参数。接入现有部署前请保留原镜像和编排备份。

```bash
sudo install -m 644 deploy/tickets-updater.service /etc/systemd/system/tickets-updater.service
sudo systemctl daemon-reload
sudo systemctl enable --now tickets-updater.service
sudo systemctl status tickets-updater.service
sudo journalctl -u tickets-updater.service -n 50 --no-pager
```

### 执行安装

内建 `admin` 登录 → 系统设置 → 系统更新 → 检查更新。核对当前与远端 SHA、评审记录和变更说明，选择维护时间，再点击「立即更新」并输入工单管理密码。检查结果在 15 分钟内有效。远端发生变化必须重新检查。检查和安装都写入操作日志。普通管理员、客服和客户不能安装。

- 程序只从固定 `main` 取回提交，验证当前运行提交是其祖先。未标记的初始镜像以宿主机 HEAD 为基准，首次可将相同源码重建为带版本的镜像。当前提交必须保留在本地 Git 对象库，勿在未核对运行版本前执行垃圾回收。
- 构建使用指定提交的 `git archive`，不覆盖本地工作树。更新不会自动修改宿主机脚本、编排、Nginx 或配置。构建边界文件变化（Dockerfile、.dockerignore、.gitattributes、两份生产编排、更新程序）会拒绝自动安装，需人工评审并按下文手动升级。更新流程不等同于提交签名校验，不能给不受信任的人主分支写权限。
- 运行 `npm ci --ignore-scripts`、类型检查及生产构建、`npm audit --audit-level=high` 和服务端测试。高危或严重依赖问题、审计不可用、测试或备份失败时停止安装。通过后保留旧镜像标签 `项目名-tickets:rollback-任务UUID`，数据库快照保存至 `.data/backups/任务UUID.sqlite`。请另行加密备份至独立存储并监测磁盘占用。
- 只替换 `tickets`，短暂 502 或重新登录属于可能情况。重新登录后检查版本、任务、操作日志与菜单。新容器未通过健康检查或版本不符会尝试切回旧镜像；不会自动还原数据库。数据库不兼容或回滚失败时需人工介入。若工单容器完全不可用，后台无法上报故障，以宿主机日志为准。
- 等待领取超过 60 秒或执行阶段超过 30 分钟视为过期。再次操作前先确认没有其他构建或切换仍在运行。应用更新只涵盖工单系统；维护主站、PostgreSQL 和 Redis 需按其自身升级要求进行。

## 备份与恢复演练

以下为 Linux Bash 示例。用当前生产目录和同一套 Compose 参数；先定义 `dc` 函数（二选一）。不要跨环境误用命令。Windows PowerShell 旧版的文本重定向可能损坏二进制备份，应使用支持二进制流的环境。

```bash
dc() { docker compose -f compose.yaml "$@"; }
# 完整编排改用：
# dc() { docker compose --env-file .data/production.env -f compose.stack.yaml "$@"; }
dc ps
docker inspect --format '{{range .Mounts}}{{println .Destination .Name}}{{end}}' "$(dc ps -q tickets)"
```

SQLite WAL 必须使用一致性备份，不能只复制正在写入的主文件。备份含工单、附件、员工账号、审计与设备记录。需要另外保护 `.env` 或 `.data/production.env`、代理配置与证书；完整编排还需另备主站数据卷、PostgreSQL 和 Redis。不要在同一机器上把快照当作唯一备份。

```bash
set -eu
umask 077
mkdir -p .data/backups
SNAP=".data/backups/tickets-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
dc exec -T tickets node server/maintenance.ts backup > "$SNAP.partial"
test -s "$SNAP.partial"
mv -n "$SNAP.partial" "$SNAP"
sha256sum "$SNAP" > "$SNAP.sha256"
sha256sum -c "$SNAP.sha256"
```

在独立的新卷验证恢复。这里使用当前工单镜像，不启动监听、不读取生产配置、不连接外网。`restore` 会拒绝写入已有数据库的卷，并进行完整性、外键和表结构检查。

```bash
IMAGE=$(docker inspect --format '{{.Image}}' "$(dc ps -q tickets)")
RECOVERY=tickets-restore-$(date -u +%Y%m%dT%H%M%SZ)
docker volume create "$RECOVERY"
docker run --rm --network none -i -v "$RECOVERY:/data" --entrypoint node "$IMAGE" server/maintenance.ts restore < "$SNAP"
docker run --rm --network none -v "$RECOVERY:/data" --entrypoint node "$IMAGE" --input-type=module -e "import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync('/data/tickets.sqlite',{readOnly:true}); console.log(db.prepare('SELECT count(*) tickets,(SELECT count(*) FROM messages) messages,(SELECT count(*) FROM files) attachments FROM tickets').get()); db.close()"
```

正式恢复需先停止更新程序、隔离流量、暂停写入并备份现状，核实备份时间、潜在增量损失和原 Sub2API 用户库。将对应卷的定义改成 `external: true` 与 `name: 恢复卷实际名称`（单服务为 `tickets-data`，完整编排为 `tickets`），核实 `dc config --quiet` 后只重建工单服务，确认实际挂载和数据完整，旧卷保留。检查恢复的权限、会话、通知队列及待执行任务；必要时轮换管理密码。恢复完成再切流，禁止两套实例同时接单。

## 手动升级及回滚

停止更新程序并完成上述备份。确认工作树干净、当前镜像与数据库兼容，审阅即将生效的构建脚本、编排和依赖。后台更新不改变宿主机 HEAD，切勿直接用过期的本地工作树覆盖运行版本。下例使用默认 Compose 项目名、镜像名和当前目录，不修改其他服务。

```bash
set -eu
test -z "$(git status --porcelain)"
OLD=$(docker inspect --format '{{.Image}}' "$(dc ps -q tickets)")
IMAGE=$(dc config --images tickets)
ROLLBACK="$IMAGE:rollback-$(date -u +%Y%m%dT%H%M%SZ)"
docker tag "$OLD" "$ROLLBACK"
printf '保留此回滚标签：%s\n' "$ROLLBACK"
git fetch --no-tags origin main
git log --oneline HEAD..FETCH_HEAD
git diff --stat HEAD FETCH_HEAD
# 审阅并批准后继续，禁止强制重置部署目录
git merge --ff-only FETCH_HEAD
dc config --quiet
dc build --pull --build-arg TICKETS_REVISION="$(git rev-parse HEAD)" --build-arg VERIFY_UPDATE=1 tickets
dc up -d --no-deps --no-build --pull never --wait --wait-timeout 100 tickets
dc ps
```

若仍兼容当前数据库，可使用已记录的回滚标签和升级前的受信编排，仅切换镜像：

```bash
docker tag "${ROLLBACK:?指定旧镜像标签}" "${IMAGE:?指定原服务镜像名}"
dc up -d --no-deps --no-build --pull never --force-recreate --wait tickets
dc logs --tail=80 tickets
```

验证 `/tickets/healthz`、上游登录和注销、工单列表、管理入口与附件，确认后重启更新程序。若数据库不兼容，先按恢复演练在新卷恢复，保留原始数据供增量核对。禁止 `docker compose down -v`、批量清理卷和未核实的镜像清理。
