# Core P4 实施记录：Environment 抽象层（桌面执行目标）

**日期：** 2026-11-30
**对应方案：** [2026-11-30-core-responsibility-and-connection.md](./2026-11-30-core-responsibility-and-connection.md) 的 P4（W5）。
**状态：** 环境域对象、持久化/迁移、校验、IPC/preload 与设置页已实现并通过定向测试；Electron 全量与渲染构建结果见验证节。命名以 `execution-environment` 与既有“环境检测”（Node/Git）区分。

## 1. 设计

- 新增共享类型（`@profer/shared`）：`ProferEnvironment`（kind `local|paired|ssh`、targetId/sshHost、folders、worktreeDefault、envVars、lifecycle、时间戳）与 IPC 通道 `EXECUTION_ENVIRONMENT_IPC_CHANNELS`。
- 主进程：
  - `execution-environment-store`：`userData/environments.json` 原子读写；缺失返回空；损坏文件阻止覆盖。
  - 首次启动迁移：把现有 Core target 迁移为环境——本机 → 「这台电脑」（unmanaged 生命周期 app；独立本机 Core 迁为 detached），每个远程内核 → 同名 paired 环境（detached）；当前环境跟随当前 target。
  - `execution-environment-rules`：纯校验（名称 1-80、文件夹 ≤20 且绝对/`~/`、env vars ≤32 且 KEY 规则、SSH 主机名、kind 不可变、生命周期缺省 app/detached）。
  - `execution-environment-service`：list/create/update/delete/open；**打开 local/paired 环境 = 切换其关联内核并记为当前环境**；主路径不经过 Token/pin/线路。
  - IPC 注册与 preload 暴露 `list/create/update/delete/openEnvironment`。
- 渲染层：
  - 设置新增「环境」页（连接分组）：环境卡片（名称/类型/生命周期/文件夹数/变量数、当前标记）+ 新建/编辑表单（名称、类型、关联内核、SSH 主机、文件夹、worktree 默认、环境变量）；打开/删除；**界面不出现 Token/pin/endpoint/隧道字样**。
  - 表单文本解析（`execution-environment-form`）与主进程校验同一契约。

## 2. 明确未接线（P4-b / P5）

- 会话创建流程尚未按环境绑定文件夹/worktree/env vars（当前环境只负责切换内核目标）；执行侧注入留待与 SSH 环境一并接入。
- `ssh` 环境可创建与查看，打开时明确提示“尚未启用”，由 P5 的 SSH 传输接线。
- 中继 endpoint、设备与推送（W7/W8）不在本切片。

## 3. 验证

- 定向测试 17 项通过：存储往返/迁移/损坏保护、规则校验（创建/更新/跨类字段）、表单解析、以及恢复后的环境检测 IPC 测试。
- `@profer/shared`、`@profer/electron` typecheck 通过。
- Electron 全量：7354 项中 9 fail / 1 error，失败集合与 stash 基线**逐一相同**（打包版本校验、CoreClient 重连代次、渲染断言），无 P4 新增失败。
- 渲染层构建通过（含启动预算检查）。