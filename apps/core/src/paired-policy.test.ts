import { expect, test } from 'bun:test'
import { pairedChannelDisplay, pairedCommandAllowed, pairedHttpAllowed } from './paired-policy'

test('paired HTTP能力显式允许执行路由，新管理路由默认拒绝', () => {
  for (const [method, path] of [
    ['GET', '/identity'], ['GET', '/channels'], ['GET', '/workspaces'], ['GET', '/sessions'],
    ['POST', '/sessions'], ['POST', '/sessions/configured'], ['POST', '/workspaces'],
    ['POST', '/workspace-sessions'], ['POST', '/project-draft-sessions/configured'],
    ['GET', '/sessions/fixture/detail'], ['GET', '/sessions/fixture/messages'], ['GET', '/sessions/fixture/events'],
    ['POST', '/sessions/fixture/messages'], ['POST', '/sessions/fixture/stop'], ['POST', '/sessions/fixture/attachments'],
    ['PATCH', '/sessions/fixture'],
    ['GET', '/sessions/fixture/files/read'], ['POST', '/sessions/fixture/files/move'],
    ['POST', '/chat/operations'], ['POST', '/planning/operations'],
  ]) expect(pairedHttpAllowed(method, path!), `${method} ${path}`).toBe(true)
  // 没有 HTTP handler 的删除会话/权限应答不得继续被放行。
  for (const [method, path] of [['DELETE', '/sessions/fixture'], ['POST', '/sessions/fixture/permissions/fixture']] as const) {
    expect(pairedHttpAllowed(method, path), `${method} ${path}`).toBe(false)
  }
  for (const path of ['/debug/state', '/debug/reset', '/account/operations', '/connection/state', '/resources/operations',
    '/channels/discover', '/channels/test', '/channels/fixture', '/fs/roots', '/fs/entries', '/fs/probe', '/fs/dirs',
    '/fs/rename', '/fs/move', '/fs/copy', '/fs/trash', '/fs/preview', '/fs/plan', '/workspaces/projects',
    '/workspaces/projects/relocate', '/workspaces/projects/fixture', '/workspaces/fixture', '/unknown/future']) {
    for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) expect(pairedHttpAllowed(method, path), `${method} ${path}`).toBe(false)
  }
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) expect(pairedHttpAllowed(method, '/channels')).toBe(false)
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
