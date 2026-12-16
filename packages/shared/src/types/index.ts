/**
 * Shared type definitions for profer
 */

// Placeholder types - will be expanded as needed
export interface Workspace {
  id: string
  name: string
  path: string
}

// 运行时相关类型
export * from './runtime'

// 渠道（AI 供应商）相关类型
export * from './channel'

// per-provider 能力描述符（模型配置单一事实源）
export * from './provider-capability'

// 代理配置相关类型
export * from './proxy'

// Chat 相关类型
export * from './chat'

// Agent 相关类型
export * from './agent'
export * from './execution-environment'
export * from './agent-rewind'
export * from './remote-sync'
export * from './agent-preview'
export * from './visualization'
export * from './global-skill'
export * from './skill-manifest'
export * from './browser'
export * from './terminal'
export * from './pi-harness'

// Lark 集成相关类型
export * from './lark'

// 推理 profile 相关类型
export * from './reasoning-profile'

// 模型能力家族 tag（推理档位的家族判定单一事实源）
export * from './reasoning-model-tag'

// DeepSeek 官方短名 ↔ 正式 ID 别名
export * from './deepseek-model-alias'

// Agent Provider 适配器接口
export * from './agent-provider'

// 环境检测相关类型
export * from './environment'

// 第三方安装包（Git、Node.js 等）相关类型
export * from './installer'

// GitHub Release 相关类型
export * from './github'

// 版本更新日志（CHANGELOG）相关类型
export * from './changelog'

// 系统提示词相关类型
export * from './system-prompt'
export * from './agent-preset'
export * from './agent-preset-policy'
export * from './agent-preset-resolution'
export * from './task-graph-tools'

// Chat 工具（function calling）相关类型
export * from './chat-tool'

// 飞书集成相关类型
export * from './feishu'

// 钉钉集成相关类型
export * from './dingtalk'

// 微信集成相关类型
export * from './wechat'

// 定时任务（Automation）相关类型
export * from './automation'
export * from './recommendation'

// 本地任务与日程（Planning）相关类型
export * from './planning'
export * from './todo-agent-prompt'

// 文档布局 AST 契约（PDF / Office 共用，见 document-layout.ts 头部说明）
export * from './document-layout'

// Core 文件系统浏览（选择项目目录、侧栏文件面板共用）
export * from './core-fs'
