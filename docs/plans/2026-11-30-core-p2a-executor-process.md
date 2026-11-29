# Core P2 实施记录：Pi 每会话执行器进程（协议、桥接与端到端）

**日期：** 2026-11-30
**对应方案：** [2026-11-30-core-responsibility-and-connection.md](./2026-11-30-core-responsibility-and-connection.md) 的 P2（W3）。
**状态：** 执行器进程、桥接、运行中权限模式帧与回环模型端到端已实现并通过测试；env 开关默认关闭；打包二进制冒烟与 Windows 待完成。

## 1. 目标与边界

- 每次 Pi query 由 Core 宿主拉起一个**独立执行器子进程**运行模型/工具循环；宿主保留 Run 准入、事件转发、持久化与全部宿主闭包。
- 无法桥接的查询自动回退进程内 `PiAgentAdapter`（日志说明原因），保证能力不倒退。
- 开关：`PROFER_CORE_PI_EXECUTOR=1`（默认关闭）。关闭时行为与 P1 完全一致。

## 2. 设计

### 2.1 宿主侧先完成装配，再序列化

`PiExecutorAdapter.query(input)`（`apps/core/src/pi-executor-host.ts`）：

1. 在宿主进程内调用 `resolvePiPreparedToolAssembly` + `applyPiPreparedQuery`，把 `prepared`（凭证、系统提示词、工具、`canUseTool`）折叠进顶层查询——与进程内 adapter 完全同源，工具闭包、MCP 装配与预设策略都留在宿主。
2. 把**纯数据查询**逐字段序列化：函数字段分两类处理，其余不可序列化字段触发回退。
3. 自定义工具转为**描述符**（name/label/description/promptSnippet/promptGuidelines/executionMode/parameters JSON）；`prepareArguments` 等无法桥接的工具触发回退。
4. 生成桥接清单 `ExecutorBridgeManifest`：`canUseTool` / `preparePromptForTools` / `getPermissionMode`（快照）/ 事件回调名 / 请求型回调名 / `goalReport`。
5. 拉起子进程（同运行时入口 + `PROFER_CORE_PI_EXECUTOR_MODE=1`，独立进程组），发送 `executor.init`。

### 2.2 子进程复用同一 adapter

`apps/core/src/pi-executor-child.ts`：

- 用宿主快照重建查询：自定义工具注册为**代理 ToolDefinition**（执行与 `onUpdate` 均回宿主）、`canUseTool`/`preparePromptForTools` 走请求帧、事件回调按清单重建。
- 直接实例化 `PiAgentAdapter` 运行 `query()`，`SDKMessage` 逐条以 `executor.message` 回传。
- `executor.stop` → 本地 AbortController；宿主断开 → 中止并退出。

### 2.3 帧协议

`packages/shared/src/executor-protocol.ts`（v1）：

- 宿主→执行器：`executor.init` / `executor.stop` / `executor.permission_mode`（运行中权限模式推送）/ `executor.tool_update` / result 帧。
- 执行器→宿主：`executor.hello/message/event/done/error`，以及 `executor.tool` / `executor.permission` / `executor.prompt` / `executor.hook` 四类请求。
- 物理层复用通用 NUL-JSON 帧（`json-frame.ts`）；`CorePipeFrameDecoder` 已改为基于该通用实现，导出 API 与测试不变。

### 2.4 生命周期

- 子进程独立进程组；stop 先发帧、200ms 后 SIGTERM、1.5s 后 SIGKILL（进程组，覆盖工具子进程）。
- 子进程崩溃/退出只让本次 query 失败；其他会话与宿主不受影响（测试覆盖）。
- 同一 session 新 query 会先停旧执行器。
- **运行中权限模式**：宿主每 500ms 轮询权威 `getPermissionMode`，变化即推 `executor.permission_mode`；子进程的同步读取器改用最新快照（最终批准仍由宿主 `canUseTool` 把关）。

## 3. 明确不支持（P2-a）

| 能力 | 现状 |
|---|---|
| `TaskOutput` / `TaskStop` | 执行器内任务不在宿主进程表；能力位关闭，查询/停止明确报错 |
| 运行中追加消息队列 | `sendQueuedMessage` 明确拒绝；下一轮以新 query 发送 |
| 动态 `getPermissionMode` | 已支持：初始快照 + 500ms 轮询推送；切换窗口小于轮询间隔，批准始终走宿主 |
| `prepareArguments` 工具 | 回退进程内 |
| 宿主工具 `ExtensionContext` | 传最小 stub；依赖 ctx.ui 的工具需逐项验收 |
| Windows | 进程组与信号语义未适配，暂只建议 macOS/Linux 开启 |

## 4. 验证

- `packages/shared`：`executor-protocol.test.ts` 3 项（帧往返、请求/应答、非法帧）；全量 290 通过。
- `apps/core/pi-executor-host.test.ts` 8 项：消息流、权限 RPC、工具 RPC、事件回调、运行中权限模式推送、崩溃隔离、stop 结束、不可桥接回退。
- `apps/core/pi-executor-e2e.test.ts`（回环 OpenAI-compatible SSE 假模型）：执行器子进程内真实 Pi adapter 完成两轮模型调用、宿主工具 RPC 往返与 `onSessionId` 事件桥。
- `@profer/shared`、`@profer/core-daemon` typecheck 通过。
- `apps/core` 全量：**728 通过 / 1 skip / 1 fail**；唯一失败为基线既有的分页契约用例（`tail=201` vs 实现允许 ≤1000），与 P2 无关。
- 打包冒烟：重建 `apps/core/dist`（未纳入版本控制）后，`dist/profer-core dist/core.js` + executor 开关 → `executor.hello` → 空查询快速 `executor.error` 退出，与源码入口一致。
- **未验证**：Windows 进程组/信号语义；宿主工具 `ExtensionContext` 依赖 `ctx.ui` 的逐项验收。

## 5. 下一步（P2 收尾项）

1. 执行器内后台任务与队列消息的桥接，或按产品决定明确降级。
2. 宿主工具 `ExtensionContext` 逐项验收（依赖 `ctx.ui` 的工具）。
3. Windows 进程组/信号适配与成品验收。
4. 达标后考虑默认开启，并用 `/debug/metrics` 观察宿主 CPU 与 `sessions.*` 指标。