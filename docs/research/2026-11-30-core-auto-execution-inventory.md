# Core 启动自动执行入口盘点与写放大基线（P0）

**日期：** 2026-11-30
**范围：** 本机 Core（`apps/core`）从启动到桌面首屏期间，哪些代码路径能在无用户操作时发起 Run；会话持久化的写放大基线；P0 新增指标的用法。只记录事实与证据，不改行为。

## 1. 启动自动执行入口清单

| 入口 | 触发条件 | 结论 | 证据 |
|---|---|---|---|
| Goal 水合 `GoalController.restore` | Core 启动加载 `core-goals.json` | **不排程**：active/stopping 一律转 `paused(app_restart)`、清空 activeRunId；之后只有显式 resume 或用户轮次结束才续跑 | `packages/agent-runtime/src/goal-controller.ts:89-108` |
| `CoreGoalService.onRunFinished` | 一轮 initiator 为 user/external 的 run 结束 | 条件续跑（可被消息恢复的 Goal 才 resume）；由用户轮次触发，不是启动入口 | `apps/core/src/runtime.ts` 的 `goals.onRunFinished` 调用、`apps/core/src/goal-service.ts` 的 `onRunFinished` |
| Goal 空闲自检（idleCheckin） | Goal active 且一轮结束后按间隔排程 | 依赖进程内 active 排程；restore 不恢复 active，故启动不触发 | `packages/agent-runtime/src/goal-controller.ts:274-298, 427-453` |
| 定时任务 `AutomationService.tick` | 构造即 `setInterval(…, 1000)`；active 且 `nextRunAt <= now` 且无 pending 的 automation → enqueue + dispatch | **启动约 1 秒后即可自动发起 Run，无需用户操作**；本次事故窗口内无到期任务 | `apps/core/src/automation-service.ts:63, 183-198` |
| 委派（delegation） | 重启 | 不自动唤醒旧轮结果；用户显式续跑或读取后才推进 | `apps/core/src/delegation-service.ts:38` |
| 运行台账 `reconcileInterrupted` | 启动 | 只把 running 收敛为 interrupted，不重放执行 | `apps/core/src/runtime.ts` 的 `runLedger.reconcileInterrupted()`、`packages/agent-runtime/src/run-ledger.ts:217` |
| Chat 恢复 | `pendingUserMessageId` | 只属于已受理提交的恢复语义，不自动发起 | `apps/core/src/chat.ts:230, 250, 260` |
| 会话删除恢复 | 桌面启动 `resumePendingSessionDeletions` | 只清理删除，不执行 agent | `apps/electron/src/main/lib/agent-session-deletion-service.ts:223` |
| 客户端提交 `message:<session>:<uuid>` | 需要 gateway/IPC 显式提交命令 | 本次事故三条「继续」为 `kind:user_message` + `authorization:direct`，创建于启动后 20 秒内（00:39:38/49/52）；Core 侧无对应自动入口，**桌面侧提交入口未定位**，列入 P3「启动零执行」门禁待查 | `~/.profer/core-agent-runs.json` 的 triggers/authorization；会话 JSONL 用户消息 `_createdAt` |

**结论：** Core 自身唯一无需用户操作就能发起 Run 的入口是定时任务调度器（启动约 1 秒内可能触发到期任务）；Goal 在启动时被显式暂停，不是本次事故来源。三条「继续」是客户端提交的用户消息，Core 侧自动入口可排除；桌面侧入口留待 P3 定位——门禁应覆盖「任何启动期提交必须出自显式用户意图，或至少推迟到首屏就绪后」。

## 2. 写放大基线（本机 2026-11-30 实测）

- `~/.profer` 总量 42GB；`agent-sessions` 3735 个会话；`agent-workspaces` 31 个。
- 索引文件：`agent-sessions.json` 3.5MB、`agent-sessions-pi-state.json` 24MB；每次成功写盘另复制一份同尺寸 `.bak`。即单次会话元数据更新最多约 **55MB 落盘**（3.5×2 + 24×2），其中 24MB 的 `JSON.stringify` 同步发生在宿主线程。
- 事故窗口：3 个 Pi 会话约 605 条 `tool_fact_recorded`（282/212/111）；宿主 CPU 18:16 / 19:01 墙钟。
- 若每条工具事件都触发一次会话元数据更新，写放大为 55MB × N；P1 以新增的字节计数实测替代该推算。

## 3. 指标用法（P0 交付）

- 开关：`PROFER_CORE_METRICS=1`；或 `PROFER_CORE_DEBUG=1`（同时挂载调试路由）。关闭时观测为空操作。
- 路由（仅 debug 模式）：`GET /debug/metrics` 返回快照；`/debug/state` 内含 `perf` 字段。
- 快照字段：
  - `eventLoop`：`samples / maxMs / p99Ms / over50Ms / over250Ms`（250ms 周期采样，按「超过预期触发时刻」计）。
  - `sync`：`sessions.writeIndex`、`sessions.reconcileProjects`、`sessions.appendMessages` 的 `count / lastMs / maxMs / totalMs / p99Ms`。
  - `writes`：总 `count / bytes / files / ms` 与 `byKind`（`session-index`、`pi-state`、`project-index`、`project-sidecar`、`session-index-recover`）。
  - `memory`、`cpu`（Bun/受限运行时不提供时为零）。
- 观测点：`packages/session-store/src/write-observer.ts`（回调异常被吞掉，不影响写入）；`sync-index-store` 与 `project-session-index` 的写盘已接入；Core 侧在 `createCoreSessionStore` 汇总，见 `apps/core/src/runtime.ts` 与 `apps/core/src/perf-metrics.ts`。

## 4. 与 P1 验收的衔接

方案中 P1 的验收直接引用本指标：单会话 100 次工具事件写盘字节小于全量状态的 2 倍；agent 运行期间 `/health` P99 与空闲同量级；索引删除后可由日志重建。P0 只提供测量，不改变行为。