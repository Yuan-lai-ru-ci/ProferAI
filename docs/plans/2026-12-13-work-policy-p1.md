# 工作策略：单轮任务范围与验收（P1 至 P7）

**Goal:** 用户从 Agent 输入框的公文包打开策略面板，查看预设权限、运行限制、逐项工具原因及 Skill/MCP 范围。

**Architecture:** Renderer 按会话和 Core 代次保存下一次手动直发的选择。Main/Core 在已有策略上收紧并冻结本轮范围。工具明细由能力注册表生成，允许范围不代表实际连接、调用或批准。验收视图从现有转录提取结果，不新增持久化记录。

**Tech Stack:** Bun、TypeScript、Core、Electron、React、Jotai、Radix UI。

**Status (2026-12-13 GMT+8):** 已完成单轮范围、五页工作策略面板与桌面空闲交互验收。未接入线上模型。当前范围不涉及跨轮合同、文件权限隔离或长期审计。

### 1. 共享摘要和两条宿主路径
- 先在 `packages/shared/src/types/agent-preset-policy.test.ts` 写白名单三态、显式禁用与分组去重、只传展示字段的用例，再在同目录 `agent-preset-policy.ts` 实现投影。
- `apps/core/src/runtime.ts` 读取 presetRuns 或 resolveResources，复用当前审批模式；`server.ts` 提供按会话请求的只读结果。`apps/electron/src/main/lib/agent-service.ts` 和 `agent-orchestrator.ts` 读取桌面快照。运行中没有快照时不拿预览冒充。
- `apps/electron/src/main/lib/core-client.ts`、`main/ipc.ts` 经会话路由读取，切换目标丢弃旧响应；`packages/shared/src/types/agent.ts`、`apps/electron/src/preload/{composer-api,index}.ts` 提供统一入口。验证 Core 实际请求与 preload 参数。

### 2. 同步交付可操作界面
- `apps/electron/src/renderer/domains/composer/composer-api.ts` 与 `components/agent/{PresetSelector,WorkPolicyPanel}.tsx`：按需进入子页、返回、刷新，切会话和切 Core 不沿用旧数据。不把 Skill/MCP 允许名单称为已装载工具。
- 运行 `bun test --isolate` 覆盖共享、宿主和渲染层；复跑既有 25 文件，分别在 Core、Electron 执行 `bun run typecheck`。检查真实组件渲染、窄宽度和长名单、加载失败与重试。

### 3. 验收步骤（2026-12-13，GMT+8）

1. 空闲会话进入「公文包 → 查看工作策略」，在底栏分别选 Skill、用户 MCP 或两项。预览摘要显示本次影响的资源；运行会话显示本轮快照而非用下次选择覆盖名单。
2. 关闭其中一项时另一项保持。用户 MCP 只指工作区用户 MCP，Profer 内置工具仍按自身策略加载；概览与资源列表将被跳过资源明确标作「下次直发跳过」。
3. 直接发送时输入框显示受限资源，单轮选择被消费。任务繁忙时保留草稿、不入队；发送失败时仅当选项期间未被改动才恢复。第二条普通消息不携带上一条限制。
4. Core 接受限制仅用于手动用户消息。普通宿主须提供已鉴权的用户上下文，已认证配对设备的用户来源由服务端生成；非用户触发拒绝。不支持所需能力的旧 Core 在创建镜像之前拒绝发送，组合选项只请求一次 `/identity`。
5. 打开 Skill 与 MCP 明细核对资源和状态，窗口尺寸从 320×360 到 1000×800 时无横向溢出或底栏换行。

P2 验证：42 个文件、555 项通过；Core / Electron 类型检查和 `git diff --check` 通过。离线 Core 测试确认跳过用户 MCP 的轮次不发起连接，随后普通轮次会恢复尝试。远程旧 Core 能力测试确认发送前拒绝且不启动镜像。模拟宿主的两开关交互及 6 组尺寸已实测。无模型渠道的完整 Electron 开发版已分别启动；尚未端到端执行模型发送，也未通过桌面 app 对话制造运行中快照。


### P2 至 P7 实施及交叉验收

1. shared `agent-preset-policy` 定义七项只收紧的单轮选择；`AgentView` 直发按对象身份消费和恢复。先测仅勾选一项、同时改动、忙碌与失败。
2. `message-input`、`server`、`core-client` 和桥接校验触发来源、能力版本、镜像顺序。旧版兼容原两项，新增选项必须显式支持。
3. `runtime`、`agent-orchestrator` 核验读关闭时不注入记忆索引，单关追加不阻止查阅。委派、定时与 Goal 提议独立限制，不改变已运行任务、Todo 或日历。
4. `WorkPolicyPanel`、`WorkPolicyDetails` 显示操作、限制来源、下次与本轮差异；`WorkPolicyReceipt` 从当前会话最近一轮消息核对实际工具结果，缺证据不宣称成功。
5. 离线回归、两端类型与构建检查、窄窗和隔离 Electron 验收。不提交或发布。

### 最终验收记录（2026-12-13，GMT+8）

- 「任务范围」下的记忆读取、全局记忆追加、子任务委派、定时任务和 Goal 提议可与底栏两项同时使用。记忆读取只约束产品记忆注入与工具，不清除已存在的对话或影响一般文件操作。关闭 Goal 提议不停止运行中的目标。
- 隔离 Electron：七项同时开启，关闭面板核对输入框摘要，撤销后确认提示消失。已检查主进程和 preload 构建，Core、Electron 类型检查与 `git diff --check` 通过。专项回归 52 文件、638 项通过，3108 条断言，含配对 TLS、旧 Core、Pi 脚本化请求、Claude SDK 替身和来源反例。
- 模拟宿主：320×360、356×564、480×320、540×460、640×680、1000×800。五页无横向溢出，七项快速点选全部保留，验收页三条样例分别显示已返回、报错、无结果。
- 「验收」核对当前转录中最近一次输入之后的工具调用和终态。发送时的选择按消息 UUID 匹配，只在当前会话视图有效。运行结束不代表业务验收通过。隔离配置无 Agent 渠道，未使用真实模型连续发送。
