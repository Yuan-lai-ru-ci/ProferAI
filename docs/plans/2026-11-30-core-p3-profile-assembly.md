# Core P3 实施记录：profile 化组装与启动零执行

**日期：** 2026-11-30
**对应方案：** [2026-11-30-core-responsibility-and-connection.md](./2026-11-30-core-responsibility-and-connection.md) 的 P3（W4）。
**状态：** 已实现并通过定向测试；apps/core 与 apps/electron 全量回归结果见下（若数字与提交不一致以提交记录为准）。

## 1. 设计

- `CoreConfig` 新增 `profile: 'embedded' | 'independent'`，由 `parseCoreConfig` 派生：
  - `--desktop-independent` 或显式 `PROFER_CORE_PROFILE=independent` → `independent`（独立常驻形态优先）；
  - `PROFER_CORE_PROFILE=embedded`、或桌面伴随标志（`PROFER_CORE_DESKTOP_PARENT_PIPE` / `PROFER_CORE_DESKTOP_PIPE`）→ `embedded`；
  - 缺省 `independent`（CLI/测试与既有行为不变）；非法值直接报错。
- **embedded = 启动零执行**：
  - 自动化调度器不挂 1 秒时钟；`tick()` 不排到期任务、不派发 `scheduled` 触发；手动 `runNow` 仍执行（`manual` 触发）。
  - Goal 启动水合本就转 `paused(app_restart)`（P0 盘点），无自动续跑；Core 未启用 Goal 空闲自检。
  - 委派、运行台账、删除恢复均不自动执行（P0 清单，本次未改动）。
- **independent = 维持原行为**：自动时钟与到期派发不变。
- 桌面侧组装：`core-lifecycle` 对桌面拉起的 Core（管道与 HTTP 两种通道）注入 `PROFER_CORE_PROFILE=embedded`；独立接入路径显式注入 `independent`。
- 可观测：`/debug/state` 增加 `profile` 字段。

## 2. 验收

- 新增 `automation-profile.test.ts`：
  - embedded：到期任务 1.5 秒内不派发、直接 `tick` 也不派发、运行台账 0 条；`runNow` 手动运行正常完成。
  - independent：到期任务由自动时钟在超时内派发并完成。
- `config.test.ts`：profile 派生 7 组断言（默认/桌面标志推断/显式覆盖/独立优先/非法值报错），既有默认契约同步。
- `core-lifecycle.test.ts` 全量通过（桌面环境注入未破坏既有断言）。
- 类型检查：`@profer/core-daemon`、`@profer/electron` 通过。
- `apps/core` 全量：**731 通过 / 1 skip / 1 fail**；唯一失败为基线既有的分页契约用例（`tail=201` vs 实现允许 ≤1000）。
- `apps/electron` 全量：7341 项中 9 fail / 1 error；隔离重跑涉及的 5 个文件在 **stash 基线**上同样 8 项失败，确认全部为分支既有 WIP/发布状态遗留（打包版本校验、CoreClient 重连代次、渲染断言），与 P3 无关。

## 3. 产品语义变化（需要知晓）

- embedded 形态下，桌面在线期间**到期自动化不再自动执行**，只能手动运行；automations 的查看/编辑/手动执行不受影响。若产品希望“桌面在场时允许调度”，应作为显式开关在桌面就绪后再启用（后续决策）。

## 4. 未完成 / 开放

- 事故中的三条「继续」为**用户消息客户端提交**（`kind:user_message`、`authorization:direct`，启动后 20 秒内），Core 侧无对应自动入口；**桌面侧“启动自动重放”入口仍未定位**（P0 清单待查项）。P3 消除了 Core 自发的启动执行，客户端提交路径需在桌面侧继续排查并加门禁。
- 同一配置根两形态互斥依赖既有执行锁（本次未新增改动）。

## 5. 改动文件

- `apps/core/src/config.ts`（profile 类型与派生）、`automation-service.ts`（embedded 调度门禁）、`debug.ts`、`index.ts`（debug 暴露 profile）
- `apps/electron/src/main/lib/core-lifecycle.ts`（桌面/独立环境注入）
- `apps/core/src/config.test.ts`、`apps/core/src/automation-profile.test.ts`（新增）