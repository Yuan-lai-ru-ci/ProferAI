import { expect, test } from 'bun:test'
import { pairedChannelDisplay, pairedCommandAllowed, pairedHttpAllowed } from './paired-policy'

test('paired HTTP能力显式允许执行与资源管理，账号/凭据/宿主管理仍拒绝', () => {
  for (const [method, path] of [
    ['GET', '/identity'], ['GET', '/channels'], ['GET', '/workspaces'], ['GET', '/sessions'],
    ['POST', '/sessions'], ['POST', '/sessions/configured'], ['POST', '/workspaces'],
    ['POST', '/workspace-sessions'], ['POST', '/project-draft-sessions/configured'],
    ['GET', '/sessions/fixture/detail'], ['GET', '/sessions/fixture/messages'], ['GET', '/sessions/fixture/events'],
    ['POST', '/sessions/fixture/messages'], ['POST', '/sessions/fixture/stop'], ['POST', '/sessions/fixture/attachments'],
    ['PATCH', '/sessions/fixture'],
    ['GET', '/sessions/fixture/files/read'], ['POST', '/sessions/fixture/files/move'],
    ['POST', '/chat/operations'], ['POST', '/planning/operations'],
    // 预设/Skills/MCP 等资源管理随执行授权对配对开放。
    ['POST', '/resources/operations'],
  ]) expect(pairedHttpAllowed(method, path!), `${method} ${path}`).toBe(true)
  // 没有 HTTP handler 的删除会话/权限应答不得继续被放行。
  for (const [method, path] of [['DELETE', '/sessions/fixture'], ['POST', '/sessions/fixture/permissions/fixture']] as const) {
    expect(pairedHttpAllowed(method, path), `${method} ${path}`).toBe(false)
  }
  for (const path of ['/debug/state', '/debug/reset', '/account/operations', '/connection/state',
    '/channels/discover', '/channels/test', '/channels/fixture', '/fs/roots', '/fs/entries', '/fs/probe', '/fs/dirs',
    '/fs/rename', '/fs/move', '/fs/copy', '/fs/trash', '/fs/preview', '/fs/plan', '/workspaces/projects',
    '/workspaces/projects/relocate', '/workspaces/projects/fixture', '/workspaces/fixture', '/unknown/future']) {
    for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) expect(pairedHttpAllowed(method, path), `${method} ${path}`).toBe(false)
  }
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) expect(pairedHttpAllowed(method, '/channels')).toBe(false)
  for (const method of ['GET', 'PATCH', 'PUT', 'DELETE']) expect(pairedHttpAllowed(method, '/resources/operations')).toBe(false)
})

test('paired WS不把desktop host/渠道同步/系统mirror管理视作执行能力', () => {
  for (const type of ['send_message', 'respond_permission', 'respond_ask_user', 'respond_exit_plan_mode', 'core_snapshot',
    'native_snapshot', 'native_operation', 'create_session', 'stop_agent', 'resume_agent_events', 'automation_create',
    'automation_run_now', 'goal_start', 'delegation_operation']) expect(pairedCommandAllowed(type), type).toBe(true)
  for (const type of ['register_desktop_host', 'bind_desktop_host', 'desktop_host_response', 'desktop_channels_snapshot',
    'import_legacy_deletion', 'automation_mirror_inspect', 'automation_mirror_restore', 'automation_mirror_resolve',
    'automation_mirrors_retry', 'future_command', null, {}, ['send_message']]) expect(pairedCommandAllowed(type)).toBe(false)
})

test('渠道与模型DTO显式选字段，URL/未来凭据/模型扩展均不穿透', () => {
  const channel = {
    id: 'fixture', name: 'Fixture', provider: 'openai' as const, apiKey: 'fixture-api-secret',
    baseUrl: 'https://user:fixture-url-secret@fixture.test', agentBaseUrl: 'https://fixture.test?key=fixture-agent-url-secret',
    codexOAuthCredentials: { accessToken: 'fixture-codex-secret' }, xaiOAuthCredentials: { accessToken: 'fixture-xai-secret' },
    futureCredential: 'fixture-future-secret',
    models: [{ id: 'fixture-model', name: 'Fixture Model', enabled: true, futureToken: 'fixture-model-secret' }],
  }
  const result = pairedChannelDisplay(channel)
  expect(result).toMatchObject({ id: 'fixture', name: 'Fixture', provider: 'openai', enabled: true, models: [{ id: 'fixture-model', name: 'Fixture Model', enabled: true }] })
  const encoded = JSON.stringify(result)
  for (const marker of ['secret', 'apiKey', 'baseUrl', 'agentBaseUrl', 'OAuthCredentials', 'futureCredential', 'futureToken']) expect(encoded).not.toContain(marker)
})

test('渠道 DTO 下发 Chat 资格：脱敏 baseUrl 后桌面仍能判断可用性', () => {
  const base = { id: 'fixture', name: 'Fixture', provider: 'openai' as const, apiKey: 'k' }

  // 自配渠道填了 Chat 端点：可用
  expect(pairedChannelDisplay({ ...base, baseUrl: 'https://api.invalid/v1' }).chatUnavailableReason).toBeNull()
  // 自配渠道没填 Chat 端点：不可用，但必须给出原因而不是让桌面猜
  expect(pairedChannelDisplay({ ...base, baseUrl: '' }).chatUnavailableReason).toBe('no-endpoint')
  // 官方代管渠道走 Relay：可用
  expect(pairedChannelDisplay({ ...base, baseUrl: '', serverManaged: true }).chatUnavailableReason).toBeNull()
  // 官方代管但直连数据面且没有地址：不可用
  expect(pairedChannelDisplay({ ...base, baseUrl: '', serverManaged: true, directDataPlane: true }).chatUnavailableReason).toBe('no-endpoint')
  // 停用渠道：disabled
  expect(pairedChannelDisplay({ ...base, enabled: false, baseUrl: 'https://api.invalid/v1' }).chatUnavailableReason).toBe('disabled')

  // 判定结果可序列化，且不把地址本身带出去
  const encoded = JSON.stringify(pairedChannelDisplay({ ...base, baseUrl: 'https://user:pw@api.invalid/v1' }))
  expect(encoded).toContain('chatUnavailableReason')
  expect(encoded).not.toContain('api.invalid')
  expect(encoded).not.toContain('pw')
})
