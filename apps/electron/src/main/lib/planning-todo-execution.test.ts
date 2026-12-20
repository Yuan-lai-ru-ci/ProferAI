import { expect, mock, test } from 'bun:test'
import { AgentEventBus } from './agent-event-bus'
import type { AgentSendInput, Todo } from '@profer/shared'
const todo = { id: 't', workspaceId: 'w', title: '处理材料', updatedAt: 10 } as Todo
const target = { channelId: 'channel', modelId: 'model', agentRuntime: 'pi' as const }
const execution = { id: 'e', todoId: 't', workspaceId: 'w', startAt: 7, target, status: 'running' as const, sessionId: 's', runId: 'planned' }
const completed = { id: 'planned', triggerId: 'e', taskId: 'todo:t', sessionRef: 's', status: 'completed', finishedAt: 50, summary: 'ledger 摘要' }
let ledger: typeof completed | undefined
import { legacyTodoLinks } from './planning-legacy-links'
let busy = false
const takeTodoWrapUp = async () => '仅原任务可读取'
let forwarded: typeof takeTodoWrapUp | undefined
const sent: AgentSendInput[] = []
const waitingStates: Array<{ id: string; waiting: boolean }> = []
mock.module('./agent-workspace-manager', () => ({ getAgentWorkspace: () => ({ id: 'w', slug: 'work' }) }))
mock.module('./agent-session-manager', () => ({
  getAgentSessionMeta: () => ({ ...target, presetId: 'default', id: 's', workspaceId: 'w' }),
  createAgentSession: () => ({ id: 'new' }), updateAgentSessionMeta: () => ({}),
}))
const testBus = new AgentEventBus()
mock.module('./agent-service', () => ({
  agentEventBus: testBus,
  isAgentSessionActive: () => busy, findAgentRunForTrigger: () => ledger,
  runAgentRuntimeHeadless: async (input: AgentSendInput, callbacks: { takeTodoWrapUp?: typeof takeTodoWrapUp; onComplete(messages?: { role: string; content: string }[], fields?: { runId?: string }): void }) => {
    forwarded = callbacks.takeTodoWrapUp
    sent.push(input)
    callbacks.onComplete([{ role: 'assistant', content: '这是任务摘要' }], { runId: input.runId })
    testBus.emit('s', { kind: 'profer_event', event: { type: 'ask_user_request', request: { sessionId: 's', requestId: 'ask', questions: [], toolInput: {} } } })
  },
}))
mock.module('./agent-model-selection', () => ({ assertEnabledModelForChannel: () => {} }))
mock.module('./agent-preset-manager', () => ({ listAgentPresets: () => [{ id: 'default' }], resolveFallbackPresetReference: () => ({ presetId: 'default' }) }))
mock.module('./execution-preferences', () => ({ effectiveExecutionPreferences: () => ({ todoModel: target, todoSession: 'last' }) }))
mock.module('./settings-service', () => ({ getSettings: () => ({ agentRuntime: 'pi' }) }))
mock.module('./planning-manager', () => ({ listCalendarEvents: () => [{ todoId: 't', autoExecuteAutomationId: 'legacy' }], setTodoExecutionWaiting: (id: string, waiting: boolean) => waitingStates.push({ id, waiting }) }))

const { desktopTodoExecution: host, resolveDesktopTodoTarget } = await import('./planning-todo-execution')

test('继承 Todo 偏好；旧关联、会话忙或已失效的预设阻止执行', () => {
  expect(resolveDesktopTodoTarget(todo)).toMatchObject({ ...target, presetId: 'default' })
  expect(host.prepare(todo, execution)).toBe('new')
  expect(resolveDesktopTodoTarget({ ...todo, lastExecutionSessionId: 's' }).targetSessionId).toBe('s')
  expect(() => resolveDesktopTodoTarget(todo, { ...target, presetId: 'deleted' })).toThrow('预设')
  busy = true
  expect(() => host.prepare(todo, { ...execution, target: { ...target, targetSessionId: 's' } })).toThrow('正在运行')
  busy = false
  legacyTodoLinks.replace({ automations: [{ id: 'legacy', active: true }] })
  expect(() => resolveDesktopTodoTarget(todo)).toThrow('旧定时任务')
  legacyTodoLinks.replace({ automations: [] })
})

test('直接发送且不提权，Promise 正常返回不等于成功；已有账本不重放', async () => {
  expect((await host.dispatch(todo, execution, '执行', takeTodoWrapUp))).toMatchObject({ status: 'interrupted', summary: '这是任务摘要' })
  expect(forwarded).toBe(takeTodoWrapUp)
  expect(sent[0]).not.toHaveProperty('takeTodoWrapUp')
  expect(waitingStates.at(-1)).toEqual({ id: 'e', waiting: true })
  expect(sent[0]).toMatchObject({ initiator: 'todo', taskId: 'todo:t', triggerId: 'e', runId: 'planned', userMessage: '执行', sessionId: 's' })
  expect(sent[0]?.permissionModeOverride).toBeUndefined()
  ledger = { ...completed, sessionRef: 'other' }
  expect(host.recover(execution)).toBeUndefined()
  ledger = { ...completed, status: 'waiting' }
  expect(host.recover(execution)).toMatchObject({ status: 'blocked', error: '等你处理' })
  expect(waitingStates.at(-1)).toEqual({ id: 'e', waiting: true })
  ledger = { ...completed, status: 'failed' }
  expect(host.recover(execution)?.status).toBe('failed')
  expect(waitingStates.at(-1)).toEqual({ id: 'e', waiting: false })
  ledger = { ...completed, id: 'other' }
  expect(host.recover(execution)).toBeUndefined()
  ledger = completed
  expect(await host.dispatch(todo, execution, '执行', takeTodoWrapUp)).toMatchObject({ status: 'succeeded', finishedAt: 50, summary: 'ledger 摘要' })
  expect(sent).toHaveLength(1)
})
