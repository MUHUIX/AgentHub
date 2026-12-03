# deploy/ —— 部署与升级（板块 5）

面向**使用者**的部署资料。

## 先看清你现在处在哪一档

`compose.yml` 拉的是 GHCR 预构建镜像，**默认标签是 `latest`**（2026-12-03 起恢复默认；
在此之前这里是"必填无默认"，因为当时 GHCR 上确实只有 `dev-<sha>` 这类一次性标签 ——
那个护栏要防的事已经过去了，`v2.4.0` 起 tag 触发的构建成功、`:latest` 与 `:2.x.y` 都在打）。

⚠️ 但有一条运维事实必须知道：**发版不会自动出镜像**。
`.github/workflows/docker.yml` 是独立一条流水线，而 GitHub 规定 `GITHUB_TOKEN` 创建的 tag
不会再触发其它 workflow —— 所以每次发版要**人手跑一次**：

```bash
gh workflow run "Docker image" --ref v<版本>     # --ref 必须是 tag；填分支名只会产出 dev-<sha>
```

**不确定 latest 指到哪？**（本机就能查，不依赖能不能连上 ghcr）

```bash
curl -s https://api.github.com/repos/MUHUIX/AgentHub/actions/workflows/docker.yml/runs?per_page=5
```

看最近一条 `conclusion=success` 的运行：`head_branch` 是 `v*` → `latest` 就是那个版本；
只有 `main` 的手工运行 → 那会儿的产物是 `dev-<head_sha 前 7 位>`，用它或回到 ① 档现场 build。

| 档 | 什么时候适用 | 怎么起 |
| --- | --- | --- |
| **① 拉预构建镜像（默认路径）** | 正常部署与升级，目标机不装 Node、不 clone 仓库 | 见下面「两条命令（拉镜像版）」 |
| ② 现场 build | 要跑未发布的改动、或镜像确实还没出 | 用 `gateway/docker-compose.yml`（那份带 `build:`） |


## 两条命令（拉镜像版 —— 默认路径）


```bash
# ① 准备配置与数据目录
cp deploy/.env.example deploy/.env
#    编辑 deploy/.env，只填两个必填项：AGENTHUB_SECRET_KEY 与 AGENTHUB_ADMIN_TOKEN
#    （镜像标签不用填，默认 latest）
mkdir -p deploy/data && sudo chown 1000:1000 deploy/data     # 容器内是 uid 1000 在写

# ② 起服务
docker compose -f deploy/compose.yml up -d

# ③ 打开控制台
#    http://127.0.0.1:19528/     输入 AGENTHUB_ADMIN_TOKEN 登录
```

## 三条命令（现场 build 版 —— 要跑未发布的改动时用）

需要本机有 Docker；**不需要** clone 整个仓库，但需要仓库里的 `gateway/` 目录
（Dockerfile 的 build context 是仓库根，所以要带上根 `package.json`、`package-lock.json`、`src/`、`index.html`、`vite.config.ts`、`electron/backend`）。最省事就是 clone 后切到要部署的版本。

```bash
# ① 准备配置与数据目录
cp gateway/.env.example gateway/.env
#    编辑 gateway/.env，填两个必填项：AGENTHUB_SECRET_KEY 与 AGENTHUB_ADMIN_TOKEN
mkdir -p gateway-data && sudo chown 1000:1000 gateway-data     # 容器内是 uid 1000 在写

# ② 现场构建并启动（这一份 compose 就是 build 版）
docker compose --env-file gateway/.env -f gateway/docker-compose.yml up -d --build

# ③ 打开控制台
#    http://127.0.0.1:19528/     输入 AGENTHUB_ADMIN_TOKEN 登录
```

> 让 `latest` / 版本号标签**真的存在**，两条路（都需要仓库的 `packages: write` 权限）：
> (a) `gh workflow run "Docker image" --ref v<版本>` —— **`--ref` 必须是 tag**，填分支名只会得到
> `dev-<sha>`；(b) 到 Actions 里 Run workflow 并勾 `mark_latest=true`。
> 注意 `release.yml` 用 `GITHUB_TOKEN` 打 tag，而 GitHub 规定 `GITHUB_TOKEN` 产生的事件不触发
> 其它 workflow，所以**发版那一刻本流水线不会自动跑**，必须手工触发上面任意一条。
> 确认某个标签在不在：能连 ghcr 的机器上 `docker manifest inspect ghcr.io/muhuix/agenthub-gateway:<标签>`；
> 连不上就用上面那条 Actions runs 的 curl 反推。


对外提供模型服务的地址是 `http://<主机>:19527/v1`（OpenAI / Anthropic / Responses 三协议兼容），
API Key 在控制台「本地网关 → API Keys」里创建。


## 这个目录里有什么

| 文件 | 什么时候看 |
| --- | --- |
| `compose.yml` | 主配置。每一项都有注释说明"不设会怎样" |
| `.env.example` | 复制成 `.env` 用。**变量全集以此为准**，compose 里没有的设了不生效 |
| `remote-access.md` | 想在家里/手机上打开控制台 —— 四档做法（SSH 隧道 / 反代 / 直接公开 / 群晖） |
| `caddy/Caddyfile` | 自动 HTTPS 的反代样例（含 SSE 不缓冲那条硬要求） |
| `nas-群晖.md` | Container Manager 图形化步骤 + uid 1000 权限那一行 |
| `upgrade.md` | 升级两步走；以及从旧 9527/9528 端口迁移的一次性改法 |
| `backup-restore.md` | 备份**必须抄哪些文件**（`/api/backup` 只含数据库，不含配置与授权） |

## 起步后先看这两件事

1. **号池是不是空的**：新容器的数据目录是空的，`GET /api/readyz` 返回 503 是**合法状态**
   （空池 ≠ 故障）。传号走 WebDAV/S3 号池同步，前提是两个前提：两侧配了同一台服务器、
   **口令一致**（口令信封 `AHPPOOL1`）。`AGENTHUB_SECRET_KEY` 只管容器内落盘加密，
   与两形态能否互解无关。
2. **容器里天生不可用的能力**：OAuth 网页登录 / 扫码 / 短信 / 人机校验一律诚实拒绝；
   qoder 双区需要本机 wasm 签名，容器首启自动关闭并记日志；技能仓库（skills）仅桌面版。
   界面表现都是"灰 + 原因"，不会给你一个裸 403。

## 功能边界在哪

- **插件**：容器形态只支持 v2 provider 型插件；为什么不做界面型 v1、装完为什么不自动启用、
  feed 该指哪一份 —— 权威说明在 [`../gateway/README.md`](../gateway/README.md)
  的「插件：容器形态只支持 v2 provider 型」一节，本目录**不复述**（两份真值必然漂移）。
- **管理面安全闸四态**（无 token 也能启动、但管理面只绑容器回环）：见
  `remote-access.md` 开头，那里是操作视角的同一件事。

## 内存

`compose.yml` 默认限 `1G`。跑不加插件的最小四模块 + sqlite 时 512M 也够，
但装插件后插件子进程与容器共享同一 cgroup，OOM 会连坐主进程被杀、服务整体不可用。
**实测数据（RSS 曲线）尚未取得 —— 本机无 Docker CLI**，需要在目标机上跑
`docker stats agenthub-gateway` 观察后再收紧，方法写在 `../gateway/README.md` 的待实机清单里。
