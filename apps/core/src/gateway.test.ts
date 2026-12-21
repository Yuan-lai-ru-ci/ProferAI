import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'
import type { AgentRunOutcome } from '@profer/agent-runtime'
import { createCoreAgentRuntime } from './runtime'
import { closeCoreServer, createCoreServer, listenCoreServer } from './server'
import { capturePiQueries } from './pi-query-fixture'

describe('Core WebSocket 终态协议', () => {
  test.each([
    { status: 'completed' },
    { status: 'failed', error: 'provider rejected request' },
    { status: 'stopped' },
  ] satisfies AgentRunOutcome[])('runtime_finished %s 通过真实 WS 保持桌面语义', async outcome => {
    const root = await mkdtemp(join(tmpdir(), 'profer-core-ws-terminal-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
    const server = createCoreServer({ version: 'test', runtime, apiKey: 'test-only' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer test-only' } })
    try {
      const received = new Promise<Record<string, unknown>>((resolve, reject) => {
        socket.on('message', raw => {
          const frame = JSON.parse(raw.toString())
          if (frame.kind === 'agent_event') resolve(frame)
        })
        socket.on('error', reject)
      })
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      runtime.publish({ type: 'runtime', sessionId: 'agent-session', payload: { type: 'runtime_finished', sessionId: 'agent-session', outcome, finishedAt: 12345 } })
      const frame = await received
      expect(frame.sessionId).toBe('agent-session')
      const payload = frame.payload as { kind: string; event: Record<string, unknown> }
      expect(payload.kind).toBe('profer_event')
      expect(payload.event.type).toBe('run_completed')
      expect(payload.event.startedAt).toBeUndefined()
      if (outcome.status === 'completed') {
        expect(payload.event.resultSubtype).toBe('success')
        expect(payload.event.stoppedByUser).toBe(false)
        expect(payload.event.resultErrors).toBeUndefined()
      } else if (outcome.status === 'failed') {
        expect(payload.event.resultSubtype).toBe('error_during_execution')
        expect(payload.event.resultErrors).toEqual([outcome.error])
        expect(payload.event.stoppedByUser).toBe(false)
      } else {
        expect(payload.event.stoppedByUser).toBe(true)
        expect(payload.event.resultErrors).toBeUndefined()
        expect(payload.event.resultSubtype).toBeUndefined()
      }
    } finally {
      socket.terminate()
      await closeCoreServer(server)
      runtime.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  test('Planning uses authenticated WebSocket events separate from session lifecycle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'profer-core-ws-planning-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
    const server = createCoreServer({ version: 'test', runtime, apiKey: 'test-only' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer test-only' } })
    try {
      const received = new Promise<Record<string, unknown>>((resolve, reject) => {
        socket.on('message', raw => { const frame = JSON.parse(raw.toString()); if (frame.kind === 'planning_event') resolve(frame) })
        socket.on('error', reject)
      })
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      runtime.publish({ type: 'planning', sessionId: '', payload: { type: 'changed', resources: ['todos'] } })
      expect(await received).toEqual({ kind: 'planning_event', eventId: expect.stringMatching(/^[a-f0-9-]+:\d+$/), payload: { type: 'changed', resources: ['todos'] } })
    } finally { socket.terminate(); await closeCoreServer(server); runtime.dispose(); await rm(root, { recursive: true, force: true }) }
  })

  test('permission approval round-trips through authenticated WebSocket and resolves the Core gate', async () => {
    const root = await mkdtemp(join(tmpdir(), 'profer-core-ws-permission-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
    const server = createCoreServer({ version: 'test', runtime, apiKey: 'test-only' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer test-only' } })
    const frames: Record<string, unknown>[] = []
    let nextId = 1
    const pending = new Map<string, (value: Record<string, unknown>) => void>()
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>
      frames.push(frame)
      if (frame.kind === 'command_result') {
        const id = String(frame.commandId ?? frame.requestId)
        pending.get(id)?.(frame)
        pending.delete(id)
      }
    })
    const command = async (value: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const id = `permission-test-${nextId++}`
      const result = new Promise<Record<string, unknown>>(resolve => pending.set(id, resolve))
      socket.send(JSON.stringify({ ...value, _cmdId: id }))
      return result
    }
    try {
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'Approval test', runtime: 'pi', permissionMode: 'auto' })
      const controller = new AbortController()
      const resultPromise = runtime.permissions.createCanUseTool({ sessionId: session.id, runId: 'ws-run-1', sendPermissionRequest: request => runtime.publish({ type: 'runtime', sessionId: session.id, payload: { type: 'host_event', sessionId: session.id, event: { type: 'permission_request', request } } }) })('Execute', { fixture: 'isolated' }, { signal: controller.signal, toolUseID: 'tool-1' })
      let requestId = ''
      for (let attempt = 0; attempt < 20 && !requestId; attempt++) {
        requestId = runtime.permissions.listPending(session.id)[0]?.requestId ?? ''
        if (!requestId) await new Promise(resolve => setTimeout(resolve, 5))
      }
      expect(requestId).not.toBe('')
      const listed = await command({ type: 'list_pending_permissions', sessionId: session.id })
      expect(listed).toMatchObject({ ok: true, data: [expect.objectContaining({ sessionId: session.id, requestId })] })
      expect(await command({ type: 'respond_permission', sessionId: session.id, requestId, runId: 'ws-run-2', behavior: 'allow' })).toMatchObject({ ok: true, data: false })
      expect(await command({ type: 'respond_permission', sessionId: session.id, requestId, behavior: 'allow' })).toMatchObject({ ok: true, data: false })
      const responseFrame = await command({ type: 'respond_permission', sessionId: session.id, requestId, runId: 'ws-run-1', behavior: 'allow' })
      expect(responseFrame).toMatchObject({ ok: true, data: true })
      expect(await command({ type: 'respond_permission', sessionId: session.id, requestId, runId: 'ws-run-1', behavior: 'allow' })).toMatchObject({ ok: true, data: false })
      await expect(resultPromise).resolves.toMatchObject({ behavior: 'allow', updatedInput: { fixture: 'isolated' }, toolUseID: 'tool-1' })
    } finally {
      socket.terminate()
      await closeCoreServer(server)
      runtime.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  test('Goal命令在所属Core持久化并从WS恢复状态，非法预算不启动', async () => {
    const root = await mkdtemp(join(tmpdir(), 'profer-core-goal-ws-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true })
    const server = createCoreServer({ version: 'goal-ws-test', runtime, apiKey: 'goal-test-only' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer goal-test-only' } })
    let commandId = 0
    const command = (body: Record<string, unknown>): Promise<{ ok: boolean; data: unknown }> => new Promise((resolve, reject) => {
      const id = `goal:${++commandId}`
      const receive = (raw: WebSocket.RawData) => {
        const frame = JSON.parse(raw.toString())
        if (frame.commandId !== id) return
        clearTimeout(timer); socket.off('message', receive); resolve(frame)
      }
      const timer = setTimeout(() => { socket.off('message', receive); reject(new Error('Goal WS fixture timeout')) }, 2000)
      socket.on('message', receive)
      socket.send(JSON.stringify({ ...body, _cmdId: id }))
    })
    try {
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'Goal WS fixture', runtime: 'pi', permissionMode: 'plan' })
      expect(await command({ type: 'goal_start', sessionId: session.id, goal: 'fixture', limits: { maxConsecutiveFailures: 0 } })).toMatchObject({ ok: false })
      const created = await command({ type: 'goal_start', sessionId: session.id, goal: 'fixture', limits: { maxConsecutiveFailures: 3, maxIterations: 2 } })
      expect(created).toMatchObject({ ok: true, data: { sessionId: session.id, status: 'active' } })
      const id = (created.data as { id: string }).id
      expect(await command({ type: 'goal_list', sessionId: session.id })).toMatchObject({ ok: true, data: [expect.objectContaining({ id })] })
      expect(await command({ type: 'goal_pause', goalId: id })).toMatchObject({ ok: true, data: { status: 'paused' } })
      expect(await command({ type: 'goal_update', goalId: id, patch: { limits: { maxIterations: 4 } } })).toMatchObject({ ok: true, data: { limits: { maxIterations: 4 } } })
      expect(await command({ type: 'goal_resume', goalId: id })).toMatchObject({ ok: true, data: { status: 'active' } })
      expect(await command({ type: 'goal_stop', goalId: id })).toMatchObject({ ok: true, data: { status: 'stopped' } })
      expect(await command({ type: 'goal_clear', goalId: id })).toMatchObject({ ok: true, data: true })
      expect(await command({ type: 'goal_history', sessionId: session.id })).toMatchObject({ ok: true, data: [expect.objectContaining({ id, reasonCode: 'cleared' })] })
      expect(runtime.coordinator.isRunning(session.id)).toBe(false)
    } finally {
      socket.terminate(); await closeCoreServer(server); runtime.dispose(); await rm(root, { recursive: true, force: true })
    }
  })

  test('run_completed carries the startedAt of the same run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'profer-core-ws-started-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
    const server = createCoreServer({ version: 'test', runtime, apiKey: 'test-only' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer test-only' } })
    try {
      const completed = new Promise<Record<string, unknown>>((resolve, reject) => {
        socket.on('message', raw => {
          const frame = JSON.parse(raw.toString())
          if (frame.kind !== 'agent_event') return
          const payload = frame.payload as { event?: { type?: string } }
          if (payload.event?.type === 'run_completed') resolve(frame)
        })
        socket.on('error', reject)
      })
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      runtime.publish({ type: 'runtime', sessionId: 'agent-session', payload: { type: 'runtime_started', sessionId: 'agent-session', runtime: 'pi', startedAt: 1760000000123 } })
      runtime.publish({ type: 'runtime', sessionId: 'agent-session', payload: { type: 'runtime_finished', sessionId: 'agent-session', runtime: 'pi', outcome: { status: 'stopped' }, finishedAt: 1760000000456 } })
      const frame = await completed
      const payload = frame.payload as { kind: string; event: Record<string, unknown> }
      expect(payload.kind).toBe('profer_event')
      expect(payload.event).toMatchObject({ type: 'run_completed', startedAt: 1760000000123, stoppedByUser: true })
    } finally {
      socket.terminate()
      await closeCoreServer(server)
      runtime.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('活跃会话的桌面宿主不能被另一连接改派', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-host-binding-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
  const session = runtime.sessions.create({ title: 'host-owner', workspaceId: runtime.workspaces.createManaged('host-owner').id })
  const detachA = runtime.desktopHosts.attach('client-a', () => {})
  const detachB = runtime.desktopHosts.attach('client-b', () => {})
  const original = runtime.coordinator.ownership.getOwner.bind(runtime.coordinator.ownership)
  try {
    runtime.bindDesktopHost(session.id, 'client-a')
    // 只需真实 ownership 的有无；具体 token 不参与绑定判定。
    const { spyOn } = await import('bun:test')
    const spy = spyOn(runtime.coordinator.ownership, 'getOwner').mockImplementation(() => ({ token: 'fixture' }) as ReturnType<typeof original>)
    try {
      expect(() => runtime.bindDesktopHost(session.id, 'client-b')).toThrow('不能改派')
      expect(() => runtime.bindDesktopHost(session.id, 'client-a')).not.toThrow()
    } finally { spy.mockRestore() }
  } finally { detachA(); detachB(); runtime.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('会话列表与快照剔除 Pi 旁路状态，聚合待处理请求单次返回', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-session-transport-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
  const server = createCoreServer({ version: 'test', runtime, apiKey: 'test-only' })
  await listenCoreServer(server, '127.0.0.1', 0)
  const port = (server.address() as AddressInfo).port
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer test-only' } })
  try {
    const workspace = runtime.workspaces.createManaged('projection')
    const session = runtime.sessions.create({ title: '带 Pi 状态的会话', workspaceId: workspace.id })
    runtime.sessions.updateMeta(session.id, { piEntryBindings: { message: 'entry' }, piFileCheckpoints: { message: 'checkpoint' } })

    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    const command = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const id = crypto.randomUUID()
      const received = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => { socket.off('message', onMessage); reject(new Error('WS command timeout')) }, 5_000)
        function onMessage(raw: unknown): void {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>
          if (frame.kind !== 'command_result' || frame.commandId !== id) return
          clearTimeout(timer); socket.off('message', onMessage); resolve(frame)
        }
        socket.on('message', onMessage)
      })
      socket.send(JSON.stringify({ ...payload, _cmdId: id }))
      return received
    }

    const snapshot = await command({ type: 'core_snapshot' }) as { ok: boolean; data: { sessions: Array<Record<string, unknown>> } }
    expect(snapshot.ok).toBe(true)
    const fromSnapshot = snapshot.data.sessions.find(item => item.id === session.id)!
    expect(fromSnapshot.title).toBe('带 Pi 状态的会话')
    expect(fromSnapshot.piEntryBindings).toBeUndefined()
    expect(fromSnapshot.piFileCheckpoints).toBeUndefined()

    const list = await command({ type: 'list_sessions' }) as { ok: boolean; data: Array<Record<string, unknown>> }
    const fromList = list.data.find(item => item.id === session.id)!
    expect(fromList.piEntryBindings).toBeUndefined()
    expect(fromList.piFileCheckpoints).toBeUndefined()

    const pending = await command({ type: 'pending_requests' }) as { ok: boolean; data: Record<string, unknown> }
    expect(pending.ok).toBe(true)
    expect(pending.data).toEqual({ permissions: [], askUsers: [], exitPlans: [], goalProposals: [] })

    const response = await fetch(`http://127.0.0.1:${port}/sessions`, { headers: { authorization: 'Bearer test-only' } })
    const body = await response.json() as { sessions: Array<Record<string, unknown>> }
    const fromHttp = body.sessions.find(item => item.id === session.id)!
    expect(fromHttp.title).toBe('带 Pi 状态的会话')
    expect(fromHttp.piEntryBindings).toBeUndefined()
    expect(fromHttp.piFileCheckpoints).toBeUndefined()
  } finally {
    socket.terminate()
    await closeCoreServer(server)
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

// 桌面端要等 command_result 才收起问答横幅；若先恢复 Agent 再回包，
// SDK 恢复链会抢在回包前执行，表现为「点了确认十来秒没反应」。
test('问答回包先于 Agent 恢复事件，桌面不必等恢复链', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-ask-user-order-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
  const server = createCoreServer({ version: 'test', runtime, apiKey: 'test-only' })
  await listenCoreServer(server, '127.0.0.1', 0)
  const port = (server.address() as AddressInfo).port
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer test-only' } })
  const frames: Record<string, unknown>[] = []
  socket.on('message', raw => { frames.push(JSON.parse(raw.toString()) as Record<string, unknown>) })
  const waitFor = async (check: () => boolean): Promise<void> => {
    const deadline = Date.now() + 4000
    while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  }
  try {
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    const resolvedEvent = (frame: Record<string, unknown>): boolean => {
      const payload = frame.payload as { kind?: string; event?: { type?: string } } | undefined
      return frame.kind === 'agent_event' && payload?.kind === 'profer_event' && payload.event?.type === 'ask_user_resolved'
    }
    const gate = runtime.askUser.handleAskUserQuestion('agent-ask-user-order', { questions: [{ question: 'Q', options: [{ label: 'A' }] }] },
      new AbortController().signal, () => {}, { runId: 'run-order' })
    const request = runtime.askUser.getPendingRequests()[0]!
    socket.send(JSON.stringify({ type: 'respond_ask_user', sessionId: 'agent-ask-user-order', requestId: request.requestId, runId: 'run-order', answers: { Q: 'A' }, _cmdId: 'ask-order-1' }))
    await waitFor(() => frames.some(frame => frame.kind === 'command_result' && frame.commandId === 'ask-order-1') && frames.some(resolvedEvent))

    const resultIndex = frames.findIndex(frame => frame.kind === 'command_result' && frame.commandId === 'ask-order-1')
    const resolvedIndex = frames.findIndex(resolvedEvent)
    expect(resultIndex).toBeGreaterThanOrEqual(0)
    expect(resolvedIndex).toBeGreaterThanOrEqual(0)
    expect(resultIndex).toBeLessThan(resolvedIndex)
    expect(frames[resultIndex]).toMatchObject({ ok: true, data: true })
    await expect(gate).resolves.toMatchObject({ behavior: 'allow' })
  } finally {
    socket.terminate()
    await closeCoreServer(server)
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

describe('单引擎 WS 入口：旧历史不可执行、旧引擎创建拒绝且无副作用', () => {
  test('显式旧引擎 create_session 拒绝；旧 Claude 历史 send_message/queue_message/原生操作全部拒绝，不产生 run 或消息', async () => {
    const { importClaudeHistory } = await import('./pi-query-fixture')
    const root = await mkdtemp(join(tmpdir(), 'profer-core-ws-single-engine-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true })
    const server = createCoreServer({ version: '3x', runtime, apiKey: 'test-only' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer test-only' } })
    let sequence = 0
    const command = (body: Record<string, unknown>) => new Promise<{ ok: boolean; data?: unknown; error?: string }>(resolve => {
      const id = `3x:${++sequence}`
      const listener = (raw: WebSocket.RawData) => { const frame = JSON.parse(raw.toString()); if (frame.commandId === id) { socket.off('message', listener); resolve(frame) } }
      socket.on('message', listener)
      socket.send(JSON.stringify({ ...body, _cmdId: id }))
    })
    const capture = capturePiQueries()
    try {
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      const workspace = runtime.workspaces.createManaged('WS 单引擎')
      // 先落一次空索引，避免历史导入误判「索引缺失但历史存在」为损坏。
      runtime.sessions.create({ workspaceId: workspace.id, title: 'Pi 对照' })
      runtime.sessions.flushSync()
      const legacy = await importClaudeHistory(runtime, workspace.id, { title: '旧历史', messages: [
        { type: 'user', uuid: 'ws-legacy-u1', session_id: 'legacy-ws', parent_tool_use_id: null, message: { role: 'user', content: 'old' } } as never,
      ] })
      const before = runtime.sessions.getMeta(legacy.id)!
      const queriesBefore = capture.calls.length
      // create_session：显式旧引擎或未知值拒绝，不落会话。
      for (const runtimeValue of ['claude', 'unknown', null]) {
        expect(await command({ type: 'create_session', workspaceId: workspace.id, runtime: runtimeValue })).toMatchObject({ ok: false })
      }
      expect(runtime.sessions.list()).toHaveLength(2)
      // 旧历史：发消息、追加队列与 fork 类修改/执行申请都拒绝，无副作用；只读查询仍可看。
      expect(await command({ type: 'send_message', sessionId: legacy.id, userMessage: 'must not run' })).toMatchObject({ ok: false })
      expect(await command({ type: 'queue_message', sessionId: legacy.id, prompt: 'must not queue' })).toMatchObject({ ok: false })
      // fork/rewind 的临时申请：旧引擎历史不得创建 Pi 分支（拒绝，不建会话不改归属）。
      expect(await command({ type: 'delegation_operation', sessionId: legacy.id, operation: 'create', operationId: 'legacy-delegation', input: { prompt: 'legacy must not delegate' } })).toMatchObject({ ok: false })
      // Goal：旧来源历史不得创建 Goal（前置拒绝，不落 active、不起轮）。
      expect(await command({ type: 'goal_start', sessionId: legacy.id, goal: 'legacy goal' })).toMatchObject({ ok: false, error: expect.stringContaining('仅可查看或导出') })
      expect(runtime.goals.list(legacy.id)).toEqual([])
      expect(runtime.coordinator.isRunning(legacy.id)).toBe(false)
      expect(runtime.sessions.readMessages(legacy.id)).toHaveLength(1)
      expect(runtime.sessions.getMeta(legacy.id)).toMatchObject({ agentRuntime: 'claude', title: before.title, updatedAt: before.updatedAt, revision: before.revision })
      expect(capture.calls.length).toBe(queriesBefore)
      // 对照：新建 Pi 会话可正常创建并发送（合成回复，无真实模型调用）。
      const created = await command({ type: 'create_session', workspaceId: workspace.id, title: '新 Pi' })
      expect(created).toMatchObject({ ok: true })
      expect(runtime.sessions.getMeta((created.data as { id: string }).id)?.agentRuntime).toBe('pi')
    } finally {
      capture.restore()
      socket.terminate()
      await closeCoreServer(server)
      runtime.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 20000)
})
