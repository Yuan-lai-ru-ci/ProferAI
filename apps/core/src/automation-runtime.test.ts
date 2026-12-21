import { executeCorePlanningOperation } from './planning-operations'
import { writeGlobalExecutionPreferences } from '@profer/session-store'
import { expect, test } from 'bun:test'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreAgentRuntime, type CoreAgentRuntime } from './runtime'
import { createAutomationTriggerId } from '@profer/agent-runtime/automation-dispatch'
import { computeNextRunAt, automationDayKey } from '@profer/agent-runtime/automation-schedule'
import { ModelRuntime, createScriptedTransport } from '../../../packages/agent-provider-pi/test/pi-scripted-transport'

async function waitFor(check: () => boolean) {
  const until = Date.now() + 5000
  while (!check() && Date.now() < until) await Bun.sleep(10)
  expect(check()).toBe(true)
}
async function fixture(run: (runtime: CoreAgentRuntime, root: string) => Promise<void>, mockAgent = true) {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-automation-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent,
    channels: [{ id: 'fixture', name: 'offline', provider: 'anthropic', apiKey: 'unused', baseUrl: 'https://api.anthropic.com', models: [{ id: 'claude-sonnet-4-5', name: 'fixture', enabled: true }] }] }, { mockAgentDelay: async () => {} })
  try { await run(runtime, root) } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
}
function definition(runtime: CoreAgentRuntime) {
  const workspace = runtime.workspaces.createManaged('automation fixture')
  return { name: 'offline automation', prompt: 'return fixture text only', scheduleType: 'interval' as const, intervalMinutes: 10, agentRuntime: 'pi' as const, channelId: 'fixture', modelId: 'claude-sonnet-4-5', workspaceId: workspace.id }
}

const todoModel = { channelId: 'fixture', modelId: 'claude-sonnet-4-5' }

test('日程授权只预约 Todo，改期后原时刻不运行，关闭和完成均取消', async () => fixture(async runtime => {
  const workspace = runtime.workspaces.createManaged('calendar fixture')
  runtime.workspaces.update(workspace.id, { executionPreferences: { todoModel, todoSession: 'fresh' } })
  const todo = runtime.planning.createTodo({ title: 'Ship the feature', workspaceId: workspace.id, reminders: [] })
  const startAt = Date.now()
  const input = { title: 'Feature work', startAt, workspaceId: workspace.id, todoId: todo.id }
  const event = runtime.planning.createCalendarEvent(input)
  expect(event.autoExecuteAutomationId).toBeUndefined()
  const pending = () => runtime.planning.listTodoExecutions('pending')
  expect(pending()).toHaveLength(0)
  const authorized = runtime.planning.updateCalendarEvent({ id: event.id, autoExecuteTodo: true,
    todoPlan: { expectedUpdatedAt: runtime.planning.getTodo(todo.id)!.updatedAt, remind: false, target: todoModel } })
  expect(authorized?.autoExecuteAutomationId).toBeUndefined()
  expect(pending()[0]).toMatchObject({ eventId: event.id, todoId: todo.id, startAt, target: todoModel })
  const movedAt = startAt + 90 * 60_000
  runtime.planning.updateCalendarEvent({ id: event.id, startAt: movedAt,
    todoPlan: { expectedUpdatedAt: runtime.planning.getTodo(todo.id)!.updatedAt, remind: false, target: todoModel } })
  runtime.todoScheduler.tick()
  expect(pending()[0]?.startAt).toBe(movedAt)
  runtime.planning.updateCalendarEvent({ id: event.id, autoExecuteTodo: false,
    todoPlan: { expectedUpdatedAt: runtime.planning.getTodo(todo.id)!.updatedAt, remind: false } })
  expect(pending()).toHaveLength(0)
  runtime.planning.createCalendarEvent({ title: 'Second event', startAt, workspaceId: workspace.id, todoId: todo.id, autoExecuteTodo: true,
    todoPlan: { expectedUpdatedAt: runtime.planning.getTodo(todo.id)!.updatedAt, remind: false, target: todoModel } })
  runtime.planning.updateTodo({ id: todo.id, status: 'completed' })
  runtime.todoScheduler.tick()
  expect(pending()).toHaveLength(0)
  expect(runtime.listRuns()).toHaveLength(0)
  expect(runtime.automations.list()).toHaveLength(0)
}))

test('无窗口到点只发一轮最新 Todo，真实 mockAgent 回答与账本终态关联，不代勾完成', async () => fixture(async runtime => {
  const { workspaceId } = definition(runtime)
  const todo = runtime.planning.createTodo({ title: 'Ship', workspaceId, execution: { startAt: Date.now(), target: todoModel } })
  runtime.planning.updateTodo({ id: todo.id, notes: 'latest-snapshot' })
  for (let i = 0; i < 4; i++) runtime.todoScheduler.tick()
  await waitFor(() => runtime.planning.getTodo(todo.id)?.execution?.status === 'succeeded')
  const latest = runtime.planning.getTodo(todo.id)!
  const execution = latest.execution!
  expect(latest.status).toBe('open')
  expect(execution.finishedAt).toBeNumber()
  expect(runtime.listRuns()).toHaveLength(1)
  expect(runtime.listRuns()[0]).toMatchObject({ id: execution.runId, triggerId: execution.id, taskId: `todo:${todo.id}`, sessionRef: execution.sessionId, status: 'completed' })
  const messages = runtime.sessions.readMessages(execution.sessionId!)
  expect(messages.filter(m => m.type === 'user')).toHaveLength(1)
  expect(JSON.stringify(messages.find(m => m.type === 'user'))).toContain('latest-snapshot')
  expect(JSON.stringify(messages.filter(m => m.type === 'assistant'))).toContain('latest-snapshot')
  expect(runtime.automations.list()).toHaveLength(0)
}))

test('手动提前处理消费本次预约，Core 不代 Renderer 发信', async () => fixture(async runtime => {
  const { workspaceId } = definition(runtime)
  const todo = runtime.planning.createTodo({ title: 'Early', workspaceId, execution: { startAt: Date.now(), target: todoModel } })
  executeCorePlanningOperation(runtime, { operation: 'startTodoAgent', args: [{ todoId: todo.id, workspaceId, expectedUpdatedAt: todo.updatedAt, ...todoModel }] })
  runtime.todoScheduler.tick()
  expect(runtime.planning.listTodoExecutions('pending')).toHaveLength(0)
  expect(runtime.listRuns()).toHaveLength(0)
  expect(runtime.sessions.list()).toHaveLength(1)
}))

test('原生提前执行按版本消费，旧时间不能再次派发，打开结果不产生新消息', async () => fixture(async runtime => {
  const { workspaceId } = definition(runtime)
  const startAt = Date.now() + 60_000
  const todo = runtime.planning.createTodo({ title: '提前执行', workspaceId, execution: { startAt, target: todoModel } })
  const input = { id: todo.id, expectedUpdatedAt: todo.updatedAt, runNow: true, execution: { startAt: Date.now(), target: todoModel } }
  executeCorePlanningOperation(runtime, { operation: 'updateTodo', args: [input] })
  expect(() => executeCorePlanningOperation(runtime, { operation: 'updateTodo', args: [input] })).toThrow()
  await waitFor(() => runtime.planning.getTodo(todo.id)?.execution?.status === 'succeeded')
  const saved = runtime.planning.getTodo(todo.id)!
  expect(saved.arrangement?.startAt).toBe(startAt)
  expect(runtime.planning.claimTodoExecution(todo.execution!.id, startAt, 'old')).toBeUndefined()
  expect(saved.sessionLinks.map(link => link.sessionId)).toContain(saved.execution!.sessionId!)
  expect(runtime.sessions.readMessages(saved.execution!.sessionId!).filter(message => message.type === 'user')).toHaveLength(1)
  expect(runtime.listRuns()).toHaveLength(1)
}))

test('既有 Automation 与原生预约双向互斥，完成 Todo 仍关闭旧关联', async () => fixture(async runtime => {
  const config = definition(runtime)
  const todo = runtime.planning.createTodo({ title: 'Legacy', workspaceId: config.workspaceId })
  const legacy = runtime.automations.create({ ...config, linkedTodoId: todo.id })
  const execution = { startAt: Date.now() + 60_000, target: todoModel }
  expect(() => runtime.planning.updateTodo({ id: todo.id, execution })).toThrow('定时任务')
  runtime.automations.update({ id: legacy.id, active: false })
  runtime.planning.updateTodo({ id: todo.id, execution })
  expect(() => runtime.automations.update({ id: legacy.id, active: true })).toThrow('执行安排')
  runtime.planning.updateTodo({ id: todo.id, execution: null })
  runtime.automations.update({ id: legacy.id, active: true })
  runtime.planning.updateTodo({ id: todo.id, status: 'completed' })
  expect(runtime.automations.list()[0]?.active).toBe(false)
}))

test('绑定会话在到点前归档则阻塞，不另建会话或改权限', async () => fixture(async runtime => {
  const { workspaceId } = definition(runtime)
  const session = runtime.sessions.create({ title: 'bound', workspaceId, ...todoModel, runtime: 'pi', permissionMode: 'plan' })
  const todo = runtime.planning.createTodo({ title: 'Bound', workspaceId, execution: { startAt: Date.now(), target: { ...todoModel, targetSessionId: session.id } } })
  runtime.sessions.updateMeta(session.id, { archived: true })
  runtime.todoScheduler.tick()
  expect(runtime.planning.getTodo(todo.id)?.execution?.status).toBe('blocked')
  expect(runtime.sessions.getMeta(session.id)?.permissionMode).toBe('plan')
  expect(runtime.listRuns()).toHaveLength(0)
}))

test('Core Automation到期执行、重复tick去重、真实Run原子结算与自动停用', async () => fixture(async (runtime, root) => {
  const task = runtime.automations.create({ ...definition(runtime), maxRuns: 1 })
  runtime.automations.manager.setNextRunAt(task.id, Date.now() - 1000)
  for (let i = 0; i < 4; i++) runtime.automations.tick()
  await waitFor(() => runtime.automations.list()[0]?.runCount === 1)
  const result = runtime.automations.list()[0]!
  expect(result.active).toBe(false)
  expect(result.completedAt).toBeNumber()
  expect(result.runHistory[0]?.status).toBe('success')
  expect(result.runHistory[0]?.runId).toBeTruthy()
  expect(runtime.automations.manager.listAutomationTriggers()).toHaveLength(1)
  const ledger = JSON.parse(await readFile(join(root, 'core-agent-runs.json'), 'utf8'))
  expect(ledger.runs).toHaveLength(1)
  expect(ledger.triggers[0].actor).toEqual({ type: 'automation', id: task.id })
  expect(ledger.triggers[0].authorization.kind).toBe('scheduled')
  expect(ledger.runs[0].taskId).toBe(`automation:${task.id}`)
  expect(ledger.runs[0].status).toBe('completed')
  const saved = JSON.parse(await readFile(join(root, 'core-automations.json'), 'utf8'))
  expect(saved.automations[0].runCount).toBe(1)
  expect(saved.triggers[0].status).toBe('completed')
}))

test('Core Automation手动运行暂停定义但不重新启用、绑定会话忙时排队', async () => fixture(async runtime => {
  const input = definition(runtime)
  const session = runtime.sessions.create({ title: 'bound', runtime: 'pi', workspaceId: input.workspaceId, channelId: input.channelId, modelId: input.modelId, permissionMode: 'bypassPermissions' })
  const task = runtime.automations.create({ ...input, boundSessionId: session.id, active: false })
  const token = Symbol('fixture busy')
  expect(runtime.coordinator.ownership.claim({ sessionId: session.id, runtime: 'pi', token }).ok).toBe(true)
  const trigger = runtime.automations.runNow(task.id)
  expect(trigger.status).toBe('queued')
  expect(runtime.automations.list()[0]?.runCount).toBe(0)
  runtime.coordinator.ownership.release(session.id, token)
  runtime.automations.tick()
  await waitFor(() => runtime.automations.list()[0]?.runCount === 1)
  expect(runtime.automations.list()[0]?.active).toBe(false)
  expect(runtime.automations.list()[0]?.runHistory[0]?.sessionId).toBe(session.id)
}))

test('Core Automation绑定会话auto模式明确blocked而不静默提权或回落', async () => fixture(async runtime => {
  const input = definition(runtime)
  const session = runtime.sessions.create({ title: 'bound', runtime: 'pi', workspaceId: input.workspaceId, channelId: input.channelId, modelId: input.modelId, permissionMode: 'auto' })
  const task = runtime.automations.create({ ...input, boundSessionId: session.id })
  const trigger = runtime.automations.runNow(task.id)
  expect(trigger.status).toBe('blocked')
  expect(trigger.error).toContain('未授权无人值守')
  expect(runtime.sessions.getMeta(session.id)?.permissionMode).toBe('auto')
  expect(runtime.automations.list()[0]?.runCount).toBe(0)
}))

test('Core Automation重启：已完成Run补结算一次；派发窗口无Run不重放', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-automation-restart-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true, channels: [{ id: 'fixture', name: 'offline', provider: 'anthropic' as const, apiKey: 'unused' }] }
  let runtime = createCoreAgentRuntime(config, { mockAgentDelay: async () => {} })
  try {
    const task = runtime.automations.create(definition(runtime))
    runtime.automations.runNow(task.id)
    await waitFor(() => runtime.automations.list()[0]?.runCount === 1)
    await runtime.shutdown()
    const path = join(root, 'core-automations.json')
    const index = JSON.parse(await readFile(path, 'utf8'))
    index.automations[0].runCount = 0; index.automations[0].runHistory = []
    index.triggers[0].status = 'running'
    await writeFile(path, JSON.stringify(index))
    runtime = createCoreAgentRuntime(config)
    expect(runtime.automations.list()[0]?.runCount).toBe(1)
    await runtime.shutdown()
    runtime = createCoreAgentRuntime(config)
    expect(runtime.automations.list()[0]?.runCount).toBe(1)
    const at = Date.now() - 1000, id = createAutomationTriggerId(task.id, at)
    runtime.automations.manager.setNextRunAt(task.id, at)
    runtime.automations.manager.enqueueAutomationTrigger({ triggerId: id, occurrenceId: id, automationId: task.id, scheduledAt: at, status: 'queued', createdAt: at, updatedAt: at })
    runtime.automations.manager.transitionAutomationTriggerRecord(id, 'running', { runId: crypto.randomUUID() })
    await runtime.shutdown()
    runtime = createCoreAgentRuntime(config)
    expect(runtime.automations.manager.getAutomationTrigger(id)?.status).toBe('interrupted')
    runtime.automations.tick()
    expect(runtime.automations.list()[0]?.runCount).toBe(1)
    expect(runtime.automations.manager.listAutomationTriggers()).toHaveLength(2)
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})

test('日程按真实计时器唤醒 Pi SDK，读取最新 Todo 且不创建 Automation', async () => {
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  try {
    await fixture(async runtime => {
      const { workspaceId } = definition(runtime)
      runtime.workspaces.update(workspaceId, { executionPreferences: { todoModel } })
      const todo = runtime.planning.createTodo({ title: '材料汇总', workspaceId })
      const transport = createScriptedTransport([{ textChunks: ['offline todo done'] }])
      prototype.stream = transport.streamSimple
      prototype.streamSimple = transport.streamSimple
      expect(runtime.automations.list()).toHaveLength(0)
      expect(runtime.automations.manager.listAutomationTriggers()).toHaveLength(0)
      const startAt = Date.now() + 120
      const event = runtime.planning.createCalendarEvent({ title: '评审前准备', startAt, todoId: todo.id, workspaceId,
        todoPlan: { expectedUpdatedAt: todo.updatedAt, remind: false, target: todoModel } })
      const movedAt = startAt + 450
      runtime.planning.updateCalendarEvent({ id: event.id, expectedUpdatedAt: event.updatedAt, startAt: movedAt })
      expect(runtime.planning.listTodoExecutions('pending')[0]?.startAt).toBe(movedAt)
      await waitFor(() => Date.now() > startAt + 30)
      expect(transport.calls).toHaveLength(0)
      expect(runtime.listRuns()).toHaveLength(0)
      runtime.planning.updateTodo({ id: todo.id, notes: 'latest-before-timer' })
      // 不手调 tick：验证事务提交会主动重设计时器，且无窗口也能派发。
      await waitFor(() => runtime.planning.getTodo(todo.id)?.execution?.finishedAt !== undefined)
      const result = runtime.planning.getTodo(todo.id)!
      expect(result.execution).toMatchObject({ status: 'succeeded', eventId: event.id, summary: 'offline todo done', waitingForUser: false })
      expect(result.lastExecution).toMatchObject({ status: 'succeeded', summary: 'offline todo done', waitingForUser: false })
      expect(result.status).toBe('open')
      expect(result.sessionLinks.map(link => link.sessionId)).toContain(result.execution!.sessionId!)
      expect(transport.calls).toHaveLength(1)
      expect(runtime.listRuns()[0]?.id).toBe(result.execution?.runId)
      expect(transport.calls[0]?.userTexts.join(' ')).toContain('latest-before-timer')
      expect(transport.calls[0]?.toolNames).toContain('mcp__planning__get_todo')
      expect(runtime.listRuns()).toHaveLength(1)
      expect(runtime.automations.list()).toHaveLength(0)
      expect(runtime.automations.manager.listAutomationTriggers()).toHaveLength(0)
      expect(JSON.stringify(runtime.sessions.readMessages(result.execution!.sessionId!))).toContain('offline todo done')
    }, false)
  } finally { Object.assign(prototype, original) }
})

test('Core Automation真实Pi SDK离线transport执行且共享Run落终态', async () => {
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  const transport = createScriptedTransport([{ textChunks: ['offline automation done'] }])
  prototype.stream = transport.streamSimple; prototype.streamSimple = transport.streamSimple
  try {
    await fixture(async runtime => {
      const task = runtime.automations.create(definition(runtime))
      runtime.automations.runNow(task.id)
      await waitFor(() => runtime.automations.list()[0]?.runCount === 1)
      const history = runtime.automations.list()[0]?.runHistory[0]
      expect(history?.error ?? 'success').toBe('success')
      expect(transport.calls).toHaveLength(1)
    }, false)
  } finally { prototype.stream = original.stream; prototype.streamSimple = original.streamSimple }
})

test('任务时区在异地Core保持墙上时间、DST缺失/重复时刻和月底规则', () => {
  expect(computeNextRunAt({ scheduleType: 'daily', timeOfDay: ['09:00'], timeZone: 'Asia/Shanghai' }, Date.parse('2026-11-12T00:00:00Z'))).toBe(Date.parse('2026-11-12T01:00:00Z'))
  expect(computeNextRunAt({ scheduleType: 'daily', timeOfDay: ['02:30'], timeZone: 'America/New_York' }, Date.parse('2026-03-08T05:00:00Z'))).toBe(Date.parse('2026-03-09T06:30:00Z'))
  expect(computeNextRunAt({ scheduleType: 'daily', timeOfDay: ['01:30'], timeZone: 'America/New_York' }, Date.parse('2026-11-01T05:45:00Z'))).toBe(Date.parse('2026-11-01T06:30:00Z'))
  expect(computeNextRunAt({ scheduleType: 'monthly', dayOfMonth: [31], timeOfDay: ['09:00'], timeZone: 'Asia/Shanghai' }, Date.parse('2026-02-01T00:00:00Z'))).toBe(Date.parse('2026-02-28T01:00:00Z'))
  expect(automationDayKey(Date.parse('2026-11-12T01:00:00Z'), 'America/New_York')).toBe('2026-11-11')
})

test('每次新建使用工作区模型、记录派发目标，不对已完成待办重复执行', async () => fixture(async runtime => {
  const input = definition(runtime)
  const route = { channelId: input.channelId, modelId: input.modelId }
  runtime.workspaces.update(input.workspaceId, { executionPreferences: { automationModel: route } })
  const todo = runtime.planning.createTodo({ title: '关联任务', workspaceId: input.workspaceId })
  const task = runtime.automations.create({ ...input, modelPolicy: 'workspace', linkedTodoId: todo.id, sessionMode: 'fresh', childModelPolicy: { mode: 'parent' } })
  expect(() => runtime.automations.create({ ...input, linkedTodoId: todo.id })).toThrow('已有')
  for (const count of [1, 2]) {
    runtime.automations.runNow(task.id)
    await waitFor(() => runtime.automations.list()[0]?.runCount === count)
  }
  const runs = runtime.automations.list()[0]!.runHistory
  expect(runs[0]!.sessionId).not.toBe(runs[1]!.sessionId)
  expect(runs[0]!.execution).toMatchObject({ ...route, sessionReason: '每次新建', linkedTodoId: todo.id })
  runtime.planning.updateTodo({ id: todo.id, status: 'completed', expectedUpdatedAt: todo.updatedAt })
  expect(runtime.automations.list()[0]?.active).toBe(false)
  expect(runtime.automations.runNow(task.id).status).toBe('blocked')
  expect(runtime.automations.list()[0]?.runCount).toBe(2)
}))

test('绑定会话中的子代理路由只对执行中的指定 Run 生效', async () => fixture(async (runtime, root) => {
  const input = definition(runtime)
  const session = runtime.sessions.create({ title: 'bound policy', runtime: 'pi', workspaceId: input.workspaceId, channelId: input.channelId, modelId: input.modelId, permissionMode: 'bypassPermissions' })
  runtime.createChannel({ id: 'worker', name: 'other', provider: 'anthropic', apiKey: 'unused', models: [{ id: 'lite', name: 'Lite', enabled: true }] })
  const task = runtime.automations.create({ ...input, boundSessionId: session.id, active: false, childModelPolicy: { mode: 'fixed', route: { channelId: 'worker', modelId: 'lite' } } })
  const trigger = runtime.automations.runNow(task.id)
  const ctx = { sessionId: session.id, workspaceId: input.workspaceId, channelId: input.channelId, modelId: input.modelId, sourceRunId: trigger.runId }
  expect(runtime.delegations.listAvailableModels({ ...ctx, triggeredBy: 'automation' })).toMatchObject({ channelId: 'worker', currentModelId: 'lite', source: 'task' })
  expect(runtime.delegations.listAvailableModels({ ...ctx, triggeredBy: 'user' })).toMatchObject({ channelId: 'fixture', source: 'parent' })
  await waitFor(() => runtime.automations.list()[0]?.runCount === 1)
  expect(runtime.sessions.getMeta(session.id)?.childModelPolicy).toBeUndefined()
  writeGlobalExecutionPreferences(root, { childModel: { channelId: 'worker', modelId: 'lite' } }, 0)
  expect(runtime.delegations.listAvailableModels(ctx)).toMatchObject({ channelId: 'worker', currentModelId: 'lite', source: 'global' })
  runtime.workspaces.update(input.workspaceId, { executionPreferences: { childModel: { channelId: 'worker', modelId: 'lite' } } })
  expect(runtime.delegations.listAvailableModels(ctx)).toMatchObject({ source: 'workspace' })
  runtime.workspaces.update(input.workspaceId, { executionPreferences: { childModel: null } })
  expect(runtime.delegations.listAvailableModels(ctx)).toMatchObject({ channelId: 'fixture', source: 'parent' })
}))

test('失效的协作默认模型不启动 Worker；前台引导询问，后台报告受阻，确认后只覆盖本次', async () => fixture(async (runtime, root) => {
  const { channelId, modelId, workspaceId } = definition(runtime)
  const parent = runtime.sessions.create({ title: 'parent', runtime: 'pi', channelId, modelId, workspaceId, permissionMode: 'bypassPermissions' })
  runtime.sessions.updateMeta(parent.id, { stoppedByUser: true })
  const ctx = { sessionId: parent.id, workspaceId, channelId, modelId, agentRuntime: 'pi' as const }
  const request = { task: '测试换模', presetReference: { presetId: 'standard', presetScope: 'builtin-meta' as const } }
  const prefs = { childModel: { channelId, modelId: 'removed' } }
  writeGlobalExecutionPreferences(root, prefs, 0)
  await expect(runtime.delegations.delegate({ ...ctx, triggeredBy: 'user' }, request)).rejects.toThrow(/claude-sonnet-4-5.*AskUserQuestion/)
  await expect(runtime.delegations.delegate({ ...ctx, triggeredBy: 'automation' }, request)).rejects.toThrow('不等待问答')
  expect(runtime.delegations.snapshot()).toHaveLength(0)
  expect(runtime.askUser.getPendingRequests()).toHaveLength(0)
  const created = await runtime.delegations.delegate(ctx, { ...request, channelId, modelId })
  expect(created.effectiveModelId).toBe(modelId)
  expect(runtime.workspaces.getGlobalExecutionPreferences?.().preferences).toEqual(prefs)
  await waitFor(() => runtime.delegations.snapshot()[0]?.status !== 'running')
}))

test('跟随任务下次派发读取全局；无效模型和显式清空均阻断，固定任务不受影响', async () => fixture(async (runtime, root) => {
  const input = definition(runtime)
  let route = { channelId: input.channelId, modelId: input.modelId }
  let global = writeGlobalExecutionPreferences(root, { automationModel: route }, 0)
  const task = runtime.automations.create({ ...input, modelPolicy: 'workspace' })
  runtime.createChannel({ id: 'other', name: 'other', provider: 'anthropic', apiKey: 'unused', models: [{ id: 'lite', name: 'Lite', enabled: true }] })
  route = { channelId: 'other', modelId: 'lite' }
  global = writeGlobalExecutionPreferences(root, { automationModel: route }, global.updatedAt)
  runtime.automations.runNow(task.id)
  await waitFor(() => runtime.automations.list()[0]?.runCount === 1)
  expect(runtime.automations.list()[0]?.runHistory[0]?.execution).toMatchObject(route)
  global = writeGlobalExecutionPreferences(root, { automationModel: { ...route, modelId: 'removed' } }, global.updatedAt)
  expect(runtime.automations.runNow(task.id).status).toBe('blocked')
  writeGlobalExecutionPreferences(root, { automationModel: route }, global.updatedAt)
  runtime.workspaces.update(input.workspaceId, { executionPreferences: { automationModel: null } })
  expect(runtime.automations.runNow(task.id).status).toBe('blocked')
  const fixed = runtime.automations.create({ ...input, modelPolicy: 'fixed' })
  runtime.automations.runNow(fixed.id)
  await waitFor(() => runtime.automations.list().find(item => item.id === fixed.id)?.runCount === 1)
}))

test('旧任务（缺 agentRuntime）与 claude 任务在 Core 到点、手动运行和创建时都被拒绝且不新建会话', async () => fixture(async (runtime, root) => {
  const input = definition(runtime)
  const { agentRuntime: _previous, ...withoutRuntime } = input
  const legacy = { ...withoutRuntime, id: 'legacy-task', name: '旧任务', active: true, scheduleType: 'interval' as const, intervalMinutes: 10,
    nextRunAt: Date.now() - 1000, runHistory: [], createdAt: 1, updatedAt: 1 }
  const store = runtime.automations['store'] as { read(): { automations: unknown[]; triggers?: unknown[] }; write(index: unknown): void }
  const index = store.read()
  index.automations.push(legacy)
  store.write(index)
  const before = runtime.sessions.list().length
  runtime.automations.tick()
  expect(runtime.planning.listTodoExecutions('pending')).toEqual([])
  expect(runtime.sessions.list()).toHaveLength(before)
  expect(runtime.listRuns()).toHaveLength(0)
  const trigger = runtime.automations.listTriggers().find(item => item.automationId === 'legacy-task')
  expect(trigger).toMatchObject({ status: 'blocked' })
  expect(trigger?.error).toContain('仅可查看或导出')
  // 手动运行同样不新建会话
  runtime.automations.runNow('legacy-task')
  expect(runtime.sessions.list()).toHaveLength(before)
  expect(runtime.listRuns()).toHaveLength(0)
  // 新建 claude 任务在 validateRoute 拒绝（不落盘）
  const count = runtime.automations.list().length
  expect(() => runtime.automations.create({ ...input, agentRuntime: 'claude' })).toThrow('仅可查看或导出')
  expect(runtime.automations.list()).toHaveLength(count)
}))

test('旧任务可保留只读，也可通过显式更新 agentRuntime=pi 修复后执行', async () => fixture(async runtime => {
  const input = definition(runtime)
  const store = runtime.automations['store'] as { read(): { automations: unknown[]; triggers?: unknown[] }; write(index: unknown): void }
  const index = store.read()
  index.automations.push({ ...input, id: 'legacy-task', name: '旧任务', active: false, scheduleType: 'interval', intervalMinutes: 10,
    nextRunAt: 1, runHistory: [], createdAt: 1, updatedAt: 1, agentRuntime: undefined })
  store.write(index)
  expect(runtime.automations.list().find(item => item.id === 'legacy-task')?.agentRuntime).toBeUndefined()
  // 修复前启用被拒绝
  expect(() => runtime.automations.update({ id: 'legacy-task', active: true })).toThrow('仅可查看或导出')
  // 显式声明 Pi 后可启用并派发
  const fixed = runtime.automations.update({ id: 'legacy-task', agentRuntime: 'pi', active: true })
  expect(fixed?.agentRuntime).toBe('pi')
  runtime.automations.manager.setNextRunAt('legacy-task', Date.now() - 1000)
  runtime.automations.tick()
  await waitFor(() => runtime.automations.list().find(item => item.id === 'legacy-task')?.runCount === 1)
}))


test('新建任务可省略引擎，持久化为 Pi，不改变 Claude 模型 ID', async () => fixture(async runtime => {
  const { agentRuntime: _previous, ...input } = definition(runtime)
  expect(runtime.automations.create(input)).toMatchObject({ agentRuntime: 'pi', modelId: input.modelId })
}))

test('旧 Automation 的省略引擎更新不被隐式升级为 Pi，修复前只可暂停或只读', async () => fixture(async (runtime, root) => {
  const input = definition(runtime)
  const store = runtime.automations['store']
  const index = store.read()
  const before = index.automations.length
  index.automations.push({ ...input, id: 'legacy-update', name: '旧更新任务', active: false, scheduleType: 'interval', intervalMinutes: 10,
    nextRunAt: 1, runHistory: [], createdAt: 1, updatedAt: 1, agentRuntime: undefined })
  store.write(index)
  expect(() => runtime.automations.update({ id: 'legacy-update', name: '改名但未选引擎' })).toThrow('仅可查看或导出')
  expect(() => runtime.automations.update({ id: 'legacy-update', channelId: 'fixture', modelId: 'claude-sonnet-4-5' })).toThrow('仅可查看或导出')
  expect(runtime.automations.list().find(item => item.id === 'legacy-update')?.name).toBe('旧更新任务')
  expect(runtime.automations.list().find(item => item.id === 'legacy-update')?.agentRuntime).toBeUndefined()
  expect(runtime.automations.listTriggers()).toEqual([])
  expect(runtime.automations.manager.updateAutomation({ id: 'legacy-update', active: false })).toBeDefined()
  const fixed = runtime.automations.update({ id: 'legacy-update', name: '显式修复', agentRuntime: 'pi' })
  expect(fixed).toMatchObject({ name: '显式修复', agentRuntime: 'pi' })
  const persisted = JSON.parse(await readFile(join(root, 'core-automations.json'), 'utf8')) as { automations: Array<{ id: string; agentRuntime?: string; runHistory: unknown[] }> }
  expect(persisted.automations.find(item => item.id === 'legacy-update')?.agentRuntime).toBe('pi')
  expect(persisted.automations.find(item => item.id === 'legacy-update')?.runHistory).toEqual([])
  expect(runtime.listRuns()).toHaveLength(0)
  expect(runtime.automations.list()).toHaveLength(before + 1)
}))
