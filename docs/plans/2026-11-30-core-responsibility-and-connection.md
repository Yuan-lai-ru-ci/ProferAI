# Core 职责边界与连接方案（dsh / Claude 对照）

> **后续变更（2026-12-01）：** 桌面已改为直接运行本机任务并移除内嵌 Core/桌面管道；本文中「Local = 内嵌 Core」「桌面接入同根独立 Core」与传输矩阵里的 pipe 行不再适用，保留为设计历史。独立 Core、SSH 环境与配对/中继仍按本文方向实现。

**日期：** 2026-11-30
**范围：** 本机 Core 的执行职责拆分 + 桌面/远端连接的产品化。不含 provider 契约、鉴权协议与发布流程的改动。
**阅读顺序：** 本文记录当时的取舍，实施结果见 [P0–P6 审计](./2026-11-30-p0-p6-audit.md)，部署与停服见[独立 Core 指南](../../apps/core/resources/HEADLESS-README.md)。

## 0. 两个实证问题

1. **执行职责越界（机器压力）。** v0.17.19 启动后 20 秒内并行重建 3 个 Pi 会话的「继续」轮次，Core 主线程 100% CPU 约 20 分钟（18:16 CPU / 19:01 墙钟）；期间所有本机管道请求（`/health` 2s、普通 30s 硬顶）全部超时。三个 run 结束的同一秒 CPU 归零。同一 core 二进制 + 干净配置实测协议毫秒级——**不是管道缺陷，是宿主线程承担了执行器与写放大持久化**。
2. **连接方案产品化不足。** 用户连接远端 Core 需要：生成/粘贴邀请 Token、开「通过隧道连接」、手填隧道地址、理解 endpoint 与 TLS pin；跨网络明确要求自备 SSH -L / FRP。对照 Claude：选择一个 environment（Local / SSH / Cloud），Token、端口、pin、隧道一个都不出现。

## 1. 参照系

### 1.1 deepseek-harness（执行侧）

1. 边界先于 Electron：桌面只是壳，独立 Desktop Host 子进程运行完整 Web 应用（`apps/desktop/README.md`）。
2. 宿主线程零重活：工具、终端、LSP、进程外 subagent 统一经 `ctx.subprocess` 走子进程；长任务注册为 `ctx.jobs`；agent loop 在宿主内但只做异步协调。
3. 状态是 append-only 事件日志：Session 事件日志为唯一事实源，模型历史由 `deriveMessages()` 投影。
4. 职责由插件与 profile 显式组装；执行位置本身是 seam（进程内 / ACP / Codex / Claude Code / SDK 可替换，`packages/subagent/`）。

### 1.2 Claude 的连接侧（官方文档）

- **Environment = 执行目标的一等对象**：Local / SSH / Cloud（Windows 另有 WSL）。“records where Claude runs, so you can start later sessions there”；local/SSH 持有 **Folders**，可保存 **Worktree 默认值** 与 **Environment variables**，一个 environment 可被多个会话复用。
- **两个正交轴**：
  - Environment 决定“算力在哪”；
  - Driver 决定“谁驱动、从哪看”：本机 UI / Remote Control（远端驱动本机会话）/ claude.ai（直接驱动云端会话）。
  - Remote Control 不是一种 environment，而是叠加在 local 会话上的连接能力。
- **Local environment（本机实测，非文档）**：桌面主进程经 `Helpers/disclaimer --pgroup` 拉起自带的一份 Claude Code 二进制，**每会话一个子进程**；stdio 为 socketpair，协议是 stream-json + SDK 控制消息（`--input-format stream-json --output-format stream-json --permission-prompt-tool=stdio --await-initialize`），MCP 工具、allowed/denied tools、sandbox 均写在 spawn 参数/初始化消息里；凭证由宿主代管（`CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1` + `CLAUDE_CODE_HOST_AUTH_ENV_VAR`）；执行器位于 `~/Library/Application Support/<app>/claude-code/<version>/<hash>/`，随应用更新；本机实测约 10 组 `disclaimer → claude` 进程对。无端口、无 WS。（本机为 3p 构建 + CC Switch，供应商端点由它们注入；宿主代管机制不变。）
- **SSH environment**：桌面**出站 SSH**（OpenSSH / 内置 client，`~/.ssh/config`），首次连接把 remote server helper 与引擎部署到远端 `~/.claude/remote/`（无需预装、无需 sudo），经 Unix socket 通信、helper 不监听端口；执行与 transcript 都在远端，断连/关桌面后仍可跑完当前 turn；权限提示回桌面；推理凭证会被传到远端引擎（官方警告）。beta，需 `sshHostAllowlist`、Desktop 1.40609.0+。
- **Remote Control**：纯出站注册 + 轮询 + 流式中继（`api.anthropic.com:443`），账号鉴权；连接期间 transcript 存 Anthropic 服务器（多端同步/重连），无 E2E 声明，ZDR/HIPAA 不可用。
- **企业开关**：`disableDesktopLocalSessions`、`sshConfigs`、`sshHostAllowlist`、`disableSshSavedPasswords`。
- 未公开：本地会话进程拉起方式、local 会话退出桌面后是否保活、SSH 会话能否被 Remote Control 驱动、New environment 仅两 tab 的版本差异。

**结论：** Profer 与 Claude 在 Local 档同构，差距集中在（a）没有 Environment 抽象，（b）缺 SSH 与中继两档，（c）把传输细节暴露给用户。执行侧问题则对应 dsh 的四条结构。两侧共用一个根因：**职责没有按对象与轴划分**。

## 2. 目标与非目标

目标（可测）：

| # | 目标 |
|---|---|
| G1 | 同一 agent 任务整机 CPU/内存不高于改造前桌面执行链的同任务水平 |
| G2 | 任意执行压力下，宿主 `/health`、列表请求延迟与空闲同量级 |
| G3 | 启动至桌面首屏完成期间，自动执行的 Run 数为 0 |
| G4 | 派生状态（索引/pi-state/项目镜像）写盘量 O(变更) 且可重建 |
| G5 | 用户侧只呈现 Environment；传输、Token、pin、隧道是内部实现 |
| G6 | 跨网络与远端执行零隧道配置：SSH 直连或中继，用户不手工搭桥 |

非目标：自建账号体系（可复用 edition/team server）；云端执行沙箱（Linux runner）；厂商式 transcript 服务器存储；数据库化存储；删除旧桌面编排器；修改 provider 契约与鉴权协议。

## 3. 目标模型

### 3.1 执行职责（进程内边界）

| 层 | 负责 | 不负责 |
|---|---|---|
| Electron 壳 | 窗口、启动注入、认证转发、显式宿主能力（dialog 等） | 任何业务状态、任何执行 |
| Core 宿主 | 归属/校验/保存、Run 准入、命令与事件、管道/网关/配对 | 长同步计算、全量重写、自主发起执行 |
| 执行 provider | 每会话/Run 一个执行进程（模型/工具循环）；stdio 流与 Core 互联 | 决定归属、直接改宿主状态 |
| 物化 jobs | 索引与投影物化、压缩、扫描 | 决定业务事实 |
| 存储 | append-only 会话日志为事实源；索引/派生态可重建 | 事件热路径上的同步全量重写 |

### 3.2 连接对象（用户可见面）

**Environment**（新域对象）字段：

| 字段 | 说明 |
|---|---|
| id / name | 稳定标识与展示名 |
| kind | `local`（内嵌 Core）/ `ssh`（远端主机）/ `paired`（已配对内核，LAN/中继） |
| targetRef | 内部指向 Core target / SSH 连接 / 配对线路；不暴露给用户 |
| folders | 工作目录绑定（映射 workspace rootPath / attachedDirectories） |
| worktreeDefault | 每会话 git worktree 的默认值（复用既有 worktree repo 配置） |
| envVars | 用户变量；注入会话执行进程环境（local：Core 启动 env；ssh：远端 Core 会话 env） |
| lifecycle | `app`（随桌面退出）| `detached`（常驻，断连续跑） |
| credentials | 仅引用（邀请/设备密钥/SSH 配置），没有明文出现在 UI |

规则：会话创建时绑定 environment；环境可复用开多个会话；**Environment（算力在哪）与 Driver（本机 UI / 配对客户端 / 中继客户端 / 未来云端）正交**。

传输矩阵（内部，用户不可见）：

| environment.kind | 传输 | 鉴权 |
|---|---|---|
| local | stdin/stdout 管道帧（现状） | 进程边界 |
| ssh | 桌面出站 SSH + 远端 independent Core（本地 ephemeral 端口转发，或 SSH stdio） | SSH 凭据 + owner token |
| paired（LAN） | HTTPS + WSS（现状） | 邀请 Token + TLS pin |
| paired（relay） | 盲字节中继 → Core 原始 TLS | 邀请 Token + TLS pin |

### 3.3 桌面无缝连接：端到端流程

目标：用户只做三件事之一——选「这台电脑」（零配置）、填一个 SSH 主机名、或扫/点一次配对链接；线路选择、握手、身份校验、重连、线路降级全部由主进程完成，界面只呈现环境状态。

统一连接器（主进程）：

```text
Environment ──resolveRoutes()──▶ Route[] ──connect(route)──▶ CoreClient
Route = { id, transport: pipe | http-ws | ssh-forward | relay-tls,
          address, authRef, priority, expiresAt? }
```

- `CoreClient` 复用现有 `fetchImpl` / `webSocketFactory` 注入点；每种 transport 只提供这两个实现，业务路由与事件投影不变。
- 身份校验固定在握手：`/identity` 核对 coreId 与版本兼容；paired 另加 TLS pin 与 binding credential。不匹配即整个环境失败，**不降级到其他 Core**。
- 环境状态机：`unconfigured → connecting → ready → degraded（重连/降级线路）→ stopped`。`connecting` 期间后台刷新类请求跳过并重试，用户主动动作等待 `ready` 并显示进度；超时映射为环境状态，不把传输错误抛给用户。

#### Local（零配置）

应用预置「这台电脑」环境；桌面需要时拉起内嵌 Core（宿主：存储/准入/事件，管道帧）。**执行不在宿主线程内**：Core 为每个会话/Run 拉起一个执行进程（Pi/Claude runtime host），stdio 走与 Claude 同型的流协议，initialize 时下发工具、权限、沙箱与代管凭证；进程随 Run 结束/会话关闭回收，崩溃只影响该会话，宿主收敛失败终态并允许显式续跑。Core 与执行器均为应用自带、版本目录化（`~/.profer/runtime/<version>`），随应用更新。

#### SSH（一个主机名）

1. 解析 `~/.ssh/config`（`ssh -G <host>` 得到 HostName/User/Port/ProxyCommand）；未知 host key 显示指纹需用户确认，绝不静默接受。
2. 探测：`ssh <host> 'uname -sm; printf %s "$HOME"'`；失败映射为环境状态与原因（DNS / 认证 / host key / 网络）。
3. 远端准备：校验 `~/.profer/remote/<coreVersion>-<platform>-<arch>/` 下的 Core 产物（sha256），缺则从更新源下载对应平台产物并 sftp 上传，与桌面 Core 版本对齐；远端无需预装任何东西。
4. 启动或复用：后台启动 independent Core（`PROFER_CONFIG_DIR=~/.profer`，执行锁保证单写者）；经 SSH 读取 `~/.profer/core-connection.json` 的 `{port, token, coreId, pid}`；已在运行则直接复用。
5. 连接：本地保留随机端口（`reserveLoopbackPort` 已有），常驻 `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<owner.port> -o ExitOnForwardFailure=yes`；`CoreClient` 连 `http://127.0.0.1:<local>`。SSH 通道自身加密，链路上是 owner HTTP/WS + token，SSH host key 即身份，无需另做 pin。
6. 生命周期：默认 `detached`——退出桌面不停止远端 Core；SSH 掉线→重开转发并按退避重连，远端 run 继续执行，重连后走既有 `resume_agent_events` 快照/补发恢复；「停止环境」是显式动作，走现有 owner 关机协议。
7. 首版范围：仅密钥/agent 登录（不做应用内密码交互）；Windows 目标（OpenSSH / WSL）另排期验收。

#### Paired（扫一次 / 点一次链接）

1. 邀请已是 `profer://core-pair#<base64url(JSON)>` 深链（现有格式），内含 coreId、endpoints、pin、一次性 token、期限；宿主侧新增二维码展示。
2. 桌面注册 protocol handler（`app.setAsDefaultProtocolClient` + 单实例路由）：打开深链即校验并开始连接，不再让用户粘贴输入。
3. 线路计划：LAN endpoints（按最近延迟排序）→ 中继 endpoint（邀请包含时）→ 已保存隧道（legacy）。逐条执行 `POST /connection/pair`（现有 5 秒超时与结果一致性校验），首个通过者写为环境与当前线路。
4. 中继档：宿主 Core 出站注册中继（Core ID + 证书指纹），中继分配 endpoint 并写回邀请；客户端仍以 pin/证书连该 endpoint，Core 原始 TLS 端到端，中继只见密文。
5. 重连按线路优先级重试；LAN 恢复后优先 LAN（把现有「选定隧道后不回落」改为策略驱动）。
6. Pocket/手机对同一邀请走同一流程与同一线路计划。

#### 用户可见面

仅环境列表与选择器：名称、状态点、文件夹、worktree 默认、变量入口。「高级连接」保留 Token/隧道兜底入口；主路径不出现 Token、pin、endpoint、隧道、端口或 transport 字样。

#### 失败与边界

- 未知 host key 必须确认；SSH 密码登录不在首版；中继不可达时保留 LAN 候选并显示环境离线。
- coreId / 版本 / pin 不匹配一律拒绝，不切换到替代 Core。
- 深链含一次性 token：不写日志、不落 localStorage；邀请单次消费与过期由 Core 侧继续保证。

## 4. 改造项

每项含：现状 → 目标 → 关键位置 → 验收。验收均为 BDD（Given/When/Then）在实现阶段细化。

### W1 事件日志事实化，索引/pi-state 降级为投影（对应 dsh 第 3 条）

- 现状：`packages/session-store/src/sync-index-store.ts` 的 `write()` 每次会话元数据更新都 `writePiState`（约 24MB + `.bak`）+ `writeAtomic`（约 3.5MB）；`apps/core/src/runtime.ts` 的 `writeIndex` 同步执行 `mirrorProjectSessionIndexes`。
- 目标：会话侧只追加事实（消息/事件 JSONL）；索引与 pi-state 作为投影，由物化任务在合并窗口生成；项目索引镜像移入物化任务并去重。
- 关键位置：`sync-index-store.ts`、`pi-state-split.ts`、`project-session-index.ts`、`runtime.ts`（`writeIndex`/`update`/`reconcileProjects`）。
- 验收：单会话连续 100 次工具事件，写盘字节数 < 全量状态大小的 2 倍；删除索引后可由日志完整重建；agent 运行中 `/health` P99 与空闲同量级。

### W2 宿主线程零重活（对应 dsh 第 2 条）

- 现状：per-event 回调内做 24MB `JSON.stringify`、备份复制、项目索引镜像，与 agent 流共享同一事件循环。
- 目标：per-event 只做小对象更新与日志追加；全量/合并写交给低频物化队列（合并窗口、空闲、退出 flush）。
- 关键位置：`runtime.ts`、`gateway.ts`、`chat.ts` 的事件发布路径；新增物化调度器（内存队列 + 定时器，形态参考 `ctx.jobs`）。
- 验收：profile 采样中单次事件同步段 < 10ms；agent 运行期间宿主事件循环 lag < 100ms。

### W3 执行进程化：每会话一个执行器（对应 dsh 第 2/4 条与 Claude 本地实测）

- 现状：Claude 已在独立子进程执行——**每会话一个 CLI 进程**，stdio stream-json（实测见 1.2）；Pi 经 `sdk.createAgentSession` 在 Core 进程内（`packages/agent-provider-pi/src/pi-agent-adapter.ts:2385`），三个并发会话即可占满宿主。
- 目标：执行位置成为 seam，**Local 默认形态 = 每会话/每 Run 一个执行进程**：
  - Core 宿主保留 Run 准入、事件转发与保存；模型/工具循环移入执行进程；
  - 宿主↔执行器复用现有 `core-pipe-protocol` 帧（或采纳 stream-json），initialize 下发工具白名单、权限模式、沙箱与代管凭证；
  - 执行器随 Run 结束/会话关闭回收；崩溃只影响该会话，宿主收敛为失败终态并允许显式续跑；
  - provider seam 支持 in-process / child-process / 远程进程三种形态，默认 child-process；in-process 仅作回退与测试替身。
- 关键位置：`packages/agent-provider-pi`（导出进程 host 形态）、`runtime.ts` adapter 装配、Core 生命周期与进程管理、`packages/shared` 的宿主↔执行器帧契约。
- 验收：3 个 Pi 会话并发时宿主 CPU 不随并发增长、`/health` P99 与空闲同量级；杀掉任一执行器只使该会话失败，其他会话与宿主不受影响；同一任务在 in-process 与 child-process 下事件协议与落盘一致。

### W4 profile 化组装与启动零执行（对应 dsh 第 4 条 / G3）

- 现状：内嵌本机 Core 与独立 Core 共用一套启动组装；启动即恢复/续跑（本次三个「继续」轮次）。
- 目标：embedded-desktop / independent / paired 三种组装显式声明职责；embedded 不挂自动恢复、自动调度、Goal 自检续跑；续跑必须由桌面经命令面显式发起；常驻形态才挂接调度职责。
- 关键位置：`apps/core/src/index.ts`（`startOwnedCore` 组装点）、`runtime.ts` 的 goals/automations 绑定、`gateway.ts` 命令面。
- 验收：embedded 启动至首屏 Run 数 = 0；独立形态维持现行为；同一配置根两形态由既有执行锁互斥。

### W5 Environment 抽象层（对应 Claude 1.2 / G5）

- 现状：目标、文件夹、worktree、env vars 分散在 Core target / workspace / worktree 仓库配置 / MCP env 四处；连接设置直接展示邀请 Token、隧道地址、endpoint 与 pin。
- 目标：新增 Environment 域对象（3.2）；会话创建只选 environment；连接设置收敛为「环境列表 + 新建环境」，Token/pin/隧道收进「高级连接」。
- 关键位置：`apps/electron/src/main/lib/core-target-*`（扩展为 environment 存储，保留 target 作为内部连接身份）、`core-invitation`、`renderer/components/settings/CoreConnectionSettings.tsx`、新建会话流程（`useCreateSession.ts`）、`packages/shared` 类型。
- 验收：新用户三步内建立环境并开会话（按 3.3：Local 零字段、SSH 仅主机名、配对仅深链）；同一环境开多个会话；用户界面不出现 Token/pin/endpoint/隧道字样（高级入口除外）；切换环境不触发传输选择。

### W6 SSH environment（对应 Claude SSH / G6）

- 现状：跨网只能自备隧道（SSH -L / FRP）；无「连到某台机器并在其上执行」的一档。
- 目标：桌面**出站 SSH**（系统 OpenSSH client，读取 `~/.ssh/config`，支持 ProxyCommand）连远端；首次连接把 independent Core 部署到远端 `~/.profer/remote/<version>/` 并启动（无需预装、无需 sudo）；桌面经 SSH 端口转发连远端 Core（HTTP+WS，owner token），或复用管道帧走 SSH stdio。轮次执行、transcript、凭证都在远端 Core；断连/关桌面不打断当前 turn，重连续看。
- 生命周期：SSH 环境默认 `detached`；退出桌面不停止远端 Core；「停止环境」是显式操作（复用 `profer core stop` / owner 关机协议）。
- 关键位置：`core-lifecycle.ts`（新增 ssh 传输分支）、`execution-lock` owner 发现（经 SSH 读到 `core-connection.json`）、打包产物（core 二进制按目标平台上传）、`core-target-store`（SSH 凭据引用）、新建环境对话框。
- 验收：按 3.3-SSH 全流程自动化（用户只输入主机名）；空主机（仅 SSH 可登录）完成部署与首个会话；SSH 断开后 run 继续并完成；重连恢复同一会话；远端保存 transcript 与本机不落模型 Key；Windows 目标走 WSL/OpenSSH 分支另行验收。

### W7 可选盲中继 + 邀请深链（对应 Claude Remote Control 的“会合点”，保留 Profer 信任模型）

- 现状：不提供公网中继；邀请为需要手工粘贴的 URL 字符串；无自动线路。
- 目标：可选托管中继做**字节转发**（类似 FRP），Core 出站注册（Core ID + 证书指纹），中继分配 TCP 端点；客户端仍按邀请 Token + TLS pin 直连该端点，Core 原始 TLS 端到端保留，中继无明文、不存 transcript。邀请链接改为 `profer://pair?...` 深链，扫码/点击后按 LAN → 隧道 → 中继顺序自动尝试。中继可挂在 team server 或独立服务，带邀请单次消费、限流与滥用防护。
- 关键位置：`core-invitation` / `core-connection-service`（线路尝试与深链）、`packages/shared` 邀请格式、server 侧（私有仓库）。
- 验收：按 3.3-Paired 深链一键完成配对；中继仅见密文（抓包证明）；pin 不匹配在发送凭据前拒绝；邀请单次消费 + 过期；LAN 可达时不经中继。

### W8 设备与决策推送（后置，可裁剪）

- 目标：设备公钥（Trusted Devices 式，不存生物特征）；权限/AskUser 请求在远端保持等待并在需要决策时推送（复用飞书通道）。
- 验收：新设备首次需在本机确认；未决请求不因超时关闭；推送点击直达会话。

## 5. 分阶段与依赖

| 阶段 | 内容 | 依赖 | 理由 |
|---|---|---|---|
| P0 | 指标化：宿主 lag、per-event 同步耗时、写字节数；启动自动执行入口清单 | 无 | 先有基线，避免凭感觉优化 |
| P1 | W1 + W2 | P0 | 机器压力下降的主来源 |
| P2 | W3 执行进程化（Local 默认 child-process，先做单会话执行器原型） | P1 | 写路径稳定后落地；原型验证宿主↔执行器帧与生命周期 |
| P3 | W4 | P1 | 启动零执行，先于连接层落地（消除自动执行压力） |
| P4 | W5 | P3 | 先把对象立起来，连接 UI 才有落点 |
| P5 | W6 | W4（常驻生命周期）+ W5 | SSH 档依赖 profile 语义 |
| P6 | W7 + W8 | W5；W7 依赖 server 侧支持 | 中继最后做，信任模型需单独评审 |

P1–P2 与 P3–P4 可并行（不同文件域）；W6 与 W7 可并行设计，但 W7 上线晚于 W6 验证。

## 6. 验收矩阵

| 场景 | 必须证明 |
|---|---|
| 3 个 Pi 会话并发运行 | `/health`、`/sessions` P99 与空闲同量级；宿主 CPU 不随并发增长（P2 后） |
| 杀掉单个执行器进程 | 仅该会话失败；其他会话与宿主不受影响；收敛与显式续跑语义正确 |
| 启动即有未完成轮次 | 无自动 Run；桌面显式续跑才产生新 Run |
| 单会话 500 次工具事件 | 写盘量 O(变更)；索引可重建 |
| 进程被强杀后重启 | 索引由日志修复，事实不丢 |
| 同一任务对照改造前链路 | 整机 CPU/内存不高于基线 |
| 新用户建环境开会话 | 三步内完成；界面无 Token/pin/endpoint；同一环境多会话复用 |
| 空 SSH 主机 | 仅凭 SSH 登录完成部署与首会话；断连续跑；重连恢复；本机不落模型 Key |
| 中继链路 | 中继只见密文；pin 错前置拒绝；邀请单次消费；LAN 可用时不走中继 |
| 设备与推送 | 新设备需本机确认；未决请求不超时；推送直达会话 |

## 7. 风险与开放问题

- **Goal 续跑的产品归属**：embedded 是否允许“桌面在场时自动续跑”，需产品拍板；本方案默认仅显式续跑。
- **会话事件日志格式**：是否需要 v2（补事件类型与投影契约）；现有 JSONL 已是追加日志，但缺正式投影 API。
- **执行器进程契约**：宿主↔执行器的帧（复用 `core-pipe-protocol` 或采纳 stream-json）、initialize 字段、代管凭证的下发与回收、崩溃/超时/僵尸进程回收、执行器与宿主版本对齐；W3 设计时定稿，原型先行。
- **SSH 安全边界**：主机白名单（参考 `sshHostAllowlist`）、凭据引用方式、版本部署校验（哈希）；首版仅密钥/agent 登录，host key 确认交互与 Windows 远端（OpenSSH/WSL）另排期。
- **Core 产物分发**：SSH 环境需按平台/架构分发 Core 产物（与桌面版本对齐、sha256 校验、离线安装包策略、更新源可用性）。
- **深链安全**：一次性 token 不写日志/不落 localStorage；protocol handler 需校验单实例与来源，防止任意网页触发配对。
- **中继的成本与滥用**：限流、邀请配额、按 Core 维度的配额；是否需要账号或仅邀请制。
- **兼容**：现有「邀请 Token + 隧道」入口保留为高级连接；旧 target 数据迁移为默认 environment。
- **索引重建冷启动**：3735 会话、42GB 数据根的基线数据需在 P0 采集。

## 8. 实施状态（2026-11-30 夜间批次）

| 阶段 | 内容 | 状态与证据 |
|---|---|---|
| WIP 快照 | 多会话并行改动入库 | `a394a252` |
| 方案 | 本文档 | `cc4fca2c` |
| P0+P1 | 指标化；合并窗口写；单写者收敛 | `0a1095a6`；交付 [P1 记录](./2026-11-30-core-p1-delivery.md)、[P0 盘点](../research/2026-11-30-core-auto-execution-inventory.md) |
| 分页契约 | tail 上限用例对齐实现（≤1000） | `d19cc4e6` |
| P2 | Pi 每会话执行器进程与桥接协议 | `464fae5b`；[P2 记录](./2026-11-30-core-p2a-executor-process.md) |
| P3 | profile 化组装与启动零执行 | `17fcd3f1`；[P3 记录](./2026-11-30-core-p3-profile-assembly.md) |
| P4 | Environment 抽象层 | `3d749cb2`；[P4 记录](./2026-11-30-core-p4-environment.md) |
| P5 | SSH 执行环境 | `75e673a7`；[P5 记录](./2026-11-30-core-p5-ssh-environment.md) |
| P6 | 盲中继与配对深链 | 本批；[P6 记录](./2026-11-30-core-p6-relay-deeplink.md) |

**仍未完成 / 环境受限**：Windows 进程组与深链首启；真实 sshd 与三层网络（中继）现场验收；执行器内后台任务/运行中队列桥接；依赖 `ctx.ui` 的宿主工具逐项验收；W8 设备公钥与决策推送（方案标注后置可裁剪）。分支既有的 Electron 失败（打包版本校验、CoreClient 重连代次、渲染断言）与本批无关。