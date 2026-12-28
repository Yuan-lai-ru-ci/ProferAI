# Profer 文档索引

## 先按用途找入口

| 要解决的问题 | 从这里开始 | 核对依据 |
| --- | --- | --- |
| 安装、配置、第一次使用 | [中文快速开始](../README.zh-CN.md) · [English](../README.md) · [客户端教程](../apps/electron/resources/tutorial.md) | [设置导航](../apps/electron/src/renderer/components/settings/SettingsPanel.tsx)；[打包同步稿](../tutorial/tutorial-v2.md)不单独编辑 |
| 在哪台机器执行？如何停服？ | [独立 Core 部署与生命周期](../apps/core/resources/HEADLESS-README.md) | [桌面本地启动](../apps/electron/src/main/lib/core-local-bootstrap.ts) · [Core 启动配置](../apps/core/src/config.ts) |
| 用手机连接桌面 | [Pocket 与桌面远程服务](./guides/profer-remote-service.md) | [Remote Service](../apps/electron/src/main/lib/remote-service.ts)，区别于独立 Core |
| 会话和附件如何随项目迁移？ | [客户端教程](../apps/electron/resources/tutorial.md)中的「工作区两态」及备份说明 | [会话路径](../packages/session-store/src/paths.ts) · [项目复制验收](../apps/electron/src/main/lib/project-session-copy-acceptance.test.ts) |
| 开发插件、配置 Skill | [插件 API](./guides/plugins.md) · [Skill 路由与门禁](./guides/skill-routing.md) | [公开类型](../packages/plugin-api/src/index.ts) · [示例](../examples/plugins/) |
| 验收与打包 | [Windows 执行验收](./guides/windows-execution-acceptance-guide.md) · [主进程打包约束](./guides/main-process-bundle-constraints.md) · [开源版 CI 与签名](./guides/oss-ci-packaging-and-signing.md) · [CLI 发行包](./guides/cli-release.md) | [桌面构建命令](../apps/electron/package.json) · [工作流](../.github/workflows/) |
| 查版本或准备发布说明 | [发布说明维护](../release-notes/README.md) · [GitHub Releases](https://github.com/Yuan-lai-ru-ci/ProferAI/releases) | 开发版本查 [Electron](../apps/electron/package.json) / [Core](../apps/core/package.json)；下载查对应平台已发布的资产 |
| 开发与协作 | [项目约定](../AGENTS.md) · [Claude Code 约定](../CLAUDE.md) | 命令与依赖查 [根清单](../package.json) 和各工作区清单，不沿用说明里的版本快照 |

**桌面本地任务由 Electron 直接执行。** 独立 Core 是单独部署的执行端，退出桌面不会将它停掉。不要按旧计划切换内嵌 Core、恢复桌面管道或让两个执行端共写同一数据目录。

## 界面规范

- [滚动区域与滚动条](./design/2026-10-27-scrollbar-spec.md)：统一组件、横向滚动与外观。
- [Rail 全屏页顶栏](./design/2026-11-07-rail-view-header-spec.md)：一级页与二级页布局。
- [浮起标签与防误触](./design/2026-11-22-elevated-tabs-spec.md)：选中态、右栏工作区与命中区域。
- [文件路径标签搜索需求](../specs/gui/file-path-chip-search/requirements.md) · [设计](../specs/gui/file-path-chip-search/design.md)：专项规格。

## 按主题查设计、实施和验收记录

以下是决策过程与当时的证据。计划中的勾选、遗留项和测试数字不代表当前待办、验收结果或已发布能力。

### Agent、权限与任务

| 主题 | 阅读顺序与适用范围 |
| --- | --- |
| 工作策略 | [单轮范围与验收 P1–P7](./plans/2026-12-13-work-policy-p1.md)：公文包、下次直发限制与验收视图；不代表长期授权 |
| 运行时与能力 | [门禁统一](./plans/2026-09-05-capability-gating-unification.md) · [默认执行链方案](./plans/2026-11-09-runtime-default-chain-plan.md) → [交接](./plans/2026-11-09-runtime-default-chain-handoff.md) |
| 行为指导 | [GPT with Taste 调整记录](./guides/agent-taste-behavior.md)：提示词实验和当次验证，不是固定提示词副本 |
| 任务图 | [Agent Fabric](./plans/2026-09-27-profer-agent-fabric-design.md) → [任务图与执行事实](./plans/2026-11-15-task-graph-work-facts-design.md) |
| 任务来源与分发 | [设计](./plans/2026-10-30-task-origins-and-session-dispatch-design.md) → [交付记录](./plans/2026-11-01-task-origins-and-session-dispatch-delivery.md) |
| 主动任务与规划 | [主动中心构想](./design/2026-06-20-proactive-center-design.md) · [规划 Todo 工具](./plans/2026-08-20-agent-planning-todo-tools.md) |

### 工作区、回退与界面

| 主题 | 阅读顺序与适用范围 |
| --- | --- |
| 项目工作区 | [设计](./plans/2026-10-19-workspace-project-mode-design.md) → [实施](./plans/2026-11-03-workspace-project-mode-implementation.md) → [会话自包含](./plans/2026-11-04-project-session-self-contained.md)。早期「会话只留中央目录」已被修订 |
| 会话与文件回退 | [D4](./plans/2026-11-07-agent-rewind-d4.md) → [simple-git](./plans/2026-11-08-rewind-simple-git.md) 已被 [Shadow Git](./plans/2026-11-08-shadow-git-design.md) 取代；另见 [审查清单](./plans/2026-11-09-shadow-git-changes.md) · [交接](./plans/2026-11-09-shadow-git-handoff.md) |
| 桌面入口 | [项目起始页](./design/2026-07-22-project-start-page-design.md) · [早期设置分区](./plans/2026-09-28-settings-subdivision-plan.md)，菜单位置查上方设置导航 |
| 预览 | [Agent 预览设计](./plans/2026-09-03-agent-preview-design.md) → [实施](./plans/2026-09-03-agent-preview-implementation.md) |
| 可视化调研 | [初步对比](./research/2026-10-04-codex-visualize-comparison.md) → [Harness 核验](./research/2026-10-04-codex-open-source-harness.md) → [源码核验](./research/2026-10-04-codex-source-verified-visualize-and-skills.md) → [中文乱码修复](./research/2026-10-05-visualization-charset-fix.md) |

### Core、执行环境与平台

| 主题 | 阅读顺序与适用范围 |
| --- | --- |
| 边界演进 | [CLI 与独立 Core 早期方案](./plans/2026-11-22-core-cli.md) → [职责与连接方案](./plans/2026-11-30-core-responsibility-and-connection.md)。桌面退出、同根接入与管道部分已变更 |
| 运行与存储 | [P0 自动执行盘点](./research/2026-11-30-core-auto-execution-inventory.md) → [P1 合并写与镜像](./plans/2026-11-30-core-p1-delivery.md) → [P2 执行器进程](./plans/2026-11-30-core-p2a-executor-process.md) → [P3 Profile 组装](./plans/2026-11-30-core-p3-profile-assembly.md) |
| 连接与审查 | [P4 执行环境](./plans/2026-11-30-core-p4-environment.md) → [P5 SSH](./plans/2026-11-30-core-p5-ssh-environment.md) → [P6 中继与深链](./plans/2026-11-30-core-p6-relay-deeplink.md) → [P0–P6 审计](./plans/2026-11-30-p0-p6-audit.md) |
| 宿主进程 | [跨平台进程监控](./plans/2026-08-27-cross-platform-process-monitoring.md) |
| Windows 更新 | [快速更新方案](./plans/2026-12-15-windows-fast-update.md)：预安装校验、辅助程序与打包模板补丁；当前沿用原更新流程 |

### 模型与渠道

- 兼容性查 [Provider 能力定义](../packages/shared/src/types/provider-capability.ts)。[推理能力矩阵](./plans/2026-10-27-model-reasoning-capability-matrix.md)与[模型刷新记录](./plans/2026-11-20-model-refresh.md)仅针对当时的型号和请求协议。
- 专项设计：[IM 模型切换](./plans/2026-06-02-im-model-switch-design.md) · [Ollama](./plans/2026-08-30-ollama-local-channel.md) · [xAI / Grok](./plans/2026-09-07-xai-grok-adaptation-design.md)。

## 归档：只用于追溯

- 已移除的本地 Core 路径：[新旧核切换验收](./guides/core-handoff-wip-acceptance-2026-11-23.md) · [内嵌管道设计](./design/2026-11-28-desktop-core-pipe.md)。保留原路径供旧交接引用。
- 已退役的产品线：[平板设置](./archive/2026-08-07-tablet-settings-design.md) · [团队工作区文件管理](./archive/team-workspace-file-management.md)。
- 旧预设和阶段交接：[预设 Phase B](./archive/2026-08-16-agent-preset-phase-b-plan.md) · [会话交接](./archive/2026-08-16-session-handoff.md) · [Goal 流程对齐](./archive/2026-10-05-goal-flow-alignment-handoff.md)。
- 已冻结的学生演示稿方案：[设计](./archive/2026-08-24-student-pptx-design.md) · [实施](./archive/2026-08-24-student-pptx-implementation.md) · [冻结说明](./archive/2026-08-24-student-pptx-v1-freeze.md)。

## 维护方法

1. 用户操作变化，改教程和对应 `guides/` 指南；中英文 README 只写快速开始和必要差异，其他地方链接过去。版本、依赖、测试数量不在索引另记一份。
2. 新指南用稳定文件名；`design/`、`plans/`、`research/` 用 `YYYY-MM-DD-主题.md`。新增或改名时在本页按主题登记。被替代时在旧文开头注明变化和后继入口，保留原始证据。移入 `archive/` 时在开头写明「归档状态」并更新引用。
3. 在仓库根目录运行 `bun test --isolate ./scripts/docs-contract.test.ts ./apps/electron/scripts/tutorial-contract.test.ts`。检查索引覆盖、本地文件链接、归档标记及教程同步与入口。外链、页内锚点和产品语义仍需按变更核对。
