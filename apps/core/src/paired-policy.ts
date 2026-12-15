import type { CoreChannelConfig } from './config'
import { getChatUnavailableReason } from '@profer/shared'

/** 身份仅来自服务端传输认证方式，绝不读取客户端的 role/host 字段。 */
export type CoreRequestPrincipal = 'owner' | 'paired'

/** 配对是同一Core的执行授权：可管理预设/Skills/MCP 等资源；账号/渠道凭据、宿主与任意系统目录管理仍仅限 owner。新增路由默认拒绝。 */
export function pairedHttpAllowed(method: string | undefined, path: string): boolean {
  if (method === 'GET' && ['/identity', '/channels', '/workspaces', '/execution-preferences', '/sessions', '/automation-project-mirrors', '/profile/access'].includes(path)) return true
  if (method === 'POST' && ['/sessions', '/sessions/configured', '/project-draft-sessions', '/project-draft-sessions/configured', '/workspace-sessions', '/workspaces', '/chat/operations', '/planning/operations', '/domain/operations', '/resources/operations'].includes(path)) return true
  // 会话文件由既有session-root策略约束；这里不授予 /fs/* 系统目录能力。
  // 删除会话与权限应答只走既有 WS 命令，HTTP 没有对应 handler，因此不再放行。
  if (/^\/sessions\/[^/]+$/.test(path)) return method === 'PATCH'
  if (method === 'GET') return /^\/sessions\/[^/]+\/(detail|messages|messages\/page|events|files\/(search|read|roots|preview|entries))$/.test(path)
  if (method === 'POST') return /^\/sessions\/[^/]+\/(attachments|messages|messages\/payload|stop|files\/(rename|move|copy|trash))$/.test(path)
  return false
}

const PAIRED_COMMANDS = new Set([
  'ping', 'resume_agent_events', 'core_snapshot', 'list_sessions', 'create_session', 'session_detail', 'get_sdk_messages',
  'native_snapshot', 'native_operation', 'delete_session', 'generate_title', 'regenerate_title', 'get_task_output', 'stop_task',
  'session_ui_action', 'send_message', 'queue_message', 'list_pending_permissions', 'delegation_operation',
  'automation_mirrors', 'automation_outbox', 'automation_notification_retry', 'automation_feishu_destinations', 'automation_list', 'automation_create',
  'automation_update', 'automation_delete', 'automation_run_now', 'goal_start', 'goal_list', 'goal_history', 'goal_update',
  'goal_clear', 'goal_pause', 'goal_resume', 'goal_stop', 'list_pending_requests', 'pending_requests', 'respond_exit_plan_mode',
  'respond_ask_user', 'respond_permission', 'stop_agent',
])

export function pairedCommandAllowed(type: unknown): boolean {
  return typeof type === 'string' && PAIRED_COMMANDS.has(type)
}

/**
 * 网关额外兼容层：旧桌面（v0.17.x）在发送前会 register/bind 桌面宿主。
 * 这些命令不在白名单里（配对不获得宿主能力），网关按成功空操作回答，
 * 只保证旧客户端能继续发送消息，不 attach 宿主、不绑定会话。
 */

/** 显式展示DTO，避免今后新增provider凭据字段随对象展开泄漏；模型字段也不透传。 */
export function pairedChannelDisplay(channel: Omit<CoreChannelConfig, 'apiKey' | 'codexOAuthCredentials' | 'xaiOAuthCredentials'>) {
  return {
    id: channel.id, name: channel.name, provider: channel.provider, enabled: channel.enabled !== false,
    credentialMode: channel.credentialMode, apiProtocol: channel.apiProtocol,
    agentExperimentalEnabled: channel.agentExperimentalEnabled, agentRuntimes: channel.agentRuntimes,
    serverManaged: channel.serverManaged, directDataPlane: channel.directDataPlane,
    models: (channel.models ?? []).map(model => ({ id: model.id, name: model.name, enabled: model.enabled, context1m: model.context1m, source: model.source })),
    /**
     * Chat 资格由持有完整配置的 Core 权威给出。
     *
     * 这个 DTO 刻意不下发 `baseUrl`，所以桌面无法本地推导「有没有可用的 Chat 端点」；
     * 若不下发结果，桌面只能把渠道当成不可用，选择器里会静默丢掉全部远程渠道。
     */
    chatUnavailableReason: getChatUnavailableReason({ ...channel, enabled: channel.enabled !== false }),
  }
}
