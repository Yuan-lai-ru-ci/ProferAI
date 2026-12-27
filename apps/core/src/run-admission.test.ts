import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { createCoreAgentRuntime, type CoreAgentRuntime } from './runtime'
import { admitCoreRun, CoreRunAdmissionRejectedError } from './run-admission'
import { closeCoreServer, createCoreServer, listenCoreServer } from './server'

/**
 * B4：Core 运行准入的共同步骤（`admitCoreRun`）。
 *
 * 覆盖三件事：
 * 1. 函数本身：受理 resolve、准备失败 reject、被拒 reject，且拒绝不是终态（无 run、无消息）。
 * 2. HTTP 入口沿用原语义：202 accepted / 409 占用 / 400 准备失败。
 * 3. WS 入口沿用原语义：`ok:true` / `ok:false`。
 *
 * 全部在隔离的临时数据根里跑，`mockAgent: true` 不接触任何模型服务。
 */

const roots: string[] = []

async function fixture(mockAgent = true, mockAgentDelay?: (ms: number) => Promise<void>): Promise<{ runtime: CoreAgentRuntime; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'core-run-admission-'))
  roots.push(root)
  const runtime = createCoreAgentRuntime(
    { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent },
    mockAgentDelay ? { mockAgentDelay } : undefined,
  )
  return { runtime, root }
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('admitCoreRun · 函数语义', () => {
  test('Given 空闲会话 When 受理 Then admitted resolve 且句柄给出 completed 终态', async () => {
    const { runtime } = await fixture()
    const workspace = runtime.workspaces.createManaged('admit-ok')
    const session = runtime.ensureWorkspaceSession({ workspaceId: workspace.id })
    const started: unknown[] = []
    try {
      const { handle, admitted } = admitCoreRun(
        runtime,
        { ...runtime.createQuery(session, '你好'), initiator: 'user' },
        { onEvent() {}, onError() {}, onRunStarted(input) { started.push(input) } },
      )
      expect(await admitted).toBeUndefined()
      expect(started).toHaveLength(1)
      expect(await handle.promise).toEqual({ status: 'completed' })
    } finally { await runtime.shutdown() }
  }, 20000)

  test('Given 会话已被占用 When 同一会话再来一次 Then 拒绝不是终态，不落盘不发事件', async () => {
    const { runtime } = await fixture()
    const workspace = runtime.workspaces.createManaged('admit-busy')
    const session = runtime.ensureWorkspaceSession({ workspaceId: workspace.id })
    try {
      const token = Symbol('fixture-owner')
      runtime.coordinator.ownership.claim({ sessionId: session.id, runtime: 'pi', token })
      const before = runtime.sessions.readMessages(session.id)
      const events: string[] = []
      const unsubscribe = runtime.subscribe(event => { events.push(event.type) })
      const { handle, admitted } = admitCoreRun(runtime, { ...runtime.createQuery(session, '占用中'), initiator: 'user' }, { onEvent() {} })
      // 拒绝走 reject，而不是给一个 failed 伪终态。
      const error = await admitted.then(() => undefined, (reason: unknown) => reason)
      expect(error).toBeInstanceOf(CoreRunAdmissionRejectedError)
      expect((error as Error).message).toContain('AGENT_RUN_ALREADY_ACTIVE')
      expect(runtime.listRuns().filter(run => run.sessionRef === session.id)).toHaveLength(0)
      expect(runtime.sessions.readMessages(session.id)).toEqual(before)
      // 句柄自身也只是拒绝，不产生新的 owner / run。
      const handleError = await handle.promise.then(() => undefined, (reason: unknown) => reason)
      expect(handleError).toBeInstanceOf(Error)
      expect(runtime.coordinator.ownership.getOwner(session.id)?.token).toBe(token)
      unsubscribe()
      expect(events.some(type => type === 'complete')).toBe(false)
      runtime.coordinator.ownership.release(session.id, token)
    } finally { await runtime.shutdown() }
  }, 20000)

  test('Given 缺凭据 When 准备失败 Then admitted reject 且不虚报受理', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-run-admission-cred-'))
    roots.push(root)
    const runtime = createCoreAgentRuntime({
      host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
      channels: [{ id: 'offline', name: '离线无凭据', provider: 'anthropic', apiKey: '' }],
    })
    const workspace = runtime.workspaces.createManaged('admit-cred')
    const session = runtime.sessions.create({ title: 'cred', workspaceId: workspace.id, runtime: 'pi', channelId: 'offline', modelId: 'fixture' })
    try {
      let startedCount = 0
      const { admitted } = admitCoreRun(runtime, { ...runtime.createQuery(session, '离线'), initiator: 'user' }, {
        onEvent() {}, onError() {}, onRunStarted() { startedCount++ },
      })
      const error = await admitted.then(() => undefined, (reason: unknown) => reason)
      expect(error).toBeInstanceOf(CoreRunAdmissionRejectedError)
      expect(startedCount).toBe(0)
    } finally { await runtime.shutdown() }
  }, 20000)

  test('Given 运行时已开始关闭 When 准入 Then 同步抛错且不产生 run', async () => {
    const { runtime } = await fixture()
    const workspace = runtime.workspaces.createManaged('admit-closing')
    const session = runtime.ensureWorkspaceSession({ workspaceId: workspace.id })
    try {
      runtime.beginShutdown()
      expect(() => admitCoreRun(runtime, { ...runtime.createQuery(session, '关闭中'), initiator: 'user' })).toThrow('Core 正在关闭')
      expect(runtime.listRuns()).toHaveLength(0)
    } finally { await runtime.shutdown() }
  }, 20000)

  test('Given 调用方只看句柄不看 admitted When 准入被拒 Then 不出现 unhandled rejection', async () => {
    const { runtime } = await fixture()
    const workspace = runtime.workspaces.createManaged('admit-handle-only')
    const session = runtime.ensureWorkspaceSession({ workspaceId: workspace.id })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const token = Symbol('fixture-owner')
      runtime.coordinator.ownership.claim({ sessionId: session.id, runtime: 'pi', token })
      // 只取句柄（不 await admitted），它们自己不能变成进程级异常。
      const { handle } = admitCoreRun(runtime, { ...runtime.createQuery(session, '只看句柄'), initiator: 'user' }, { onEvent() {} })
      await handle.promise.then(() => undefined, () => undefined)
      await Bun.sleep(30)
      expect(unhandled).toEqual([])
      runtime.coordinator.ownership.release(session.id, token)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await runtime.shutdown()
    }
  }, 20000)
})

describe('admitCoreRun · HTTP 与 WS 入口保持原语义', () => {
  test('Given HTTP/WS 两种发送 When 受理/占用/准备失败 Then 202-accepted、409 与 400 语义不变', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-run-admission-http-'))
    roots.push(root)
    const runtime = createCoreAgentRuntime({
      host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
      channels: [{ id: 'offline', name: '离线无凭据', provider: 'anthropic', apiKey: '' }],
    })
    const workspace = runtime.workspaces.createManaged('admit-http')
    const session = runtime.sessions.create({ title: 'http', workspaceId: workspace.id, runtime: 'pi', channelId: 'offline', modelId: 'fixture' })
    const server = createCoreServer({ version: 'test', runtime, apiKey: 'fixture-admit' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as { port: number }).port
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer fixture-admit' } })
    let sequence = 0
    const command = (input: object) => new Promise<Record<string, unknown>>(resolve => {
      const id = `admit:${++sequence}`
      const listener = (raw: WebSocket.RawData) => {
        const frame = JSON.parse(raw.toString())
        if (frame.commandId === id) { socket.off('message', listener); resolve(frame) }
      }
      socket.on('message', listener)
      socket.send(JSON.stringify({ ...input, _cmdId: id }))
    })
    const post = (next: string, body: object) => fetch(`http://127.0.0.1:${port}${next}`, {
      method: 'POST', headers: { authorization: 'Bearer fixture-admit', 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    try {
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      // 缺凭据：准备失败，provider 启动前就失败，不虚报 accepted。
      expect((await post(`/sessions/${session.id}/messages`, { prompt: '离线' })).status).toBeGreaterThanOrEqual(400)
      expect((await command({ type: 'send_message', sessionId: session.id, prompt: '离线' })).ok).toBe(false)
      // 占用：HTTP 409、WS ok:false，且都不产生新的 run。
      const token = Symbol('占用夹具')
      runtime.coordinator.ownership.claim({ sessionId: session.id, runtime: 'pi', token })
      const runsBefore = runtime.listRuns().length
      expect((await post(`/sessions/${session.id}/messages`, { prompt: '占用' })).status).toBe(409)
      expect((await command({ type: 'send_message', sessionId: session.id, prompt: '占用' })).ok).toBe(false)
      // 被拒的请求不是一次运行：账本不新增记录。
      expect(runtime.listRuns()).toHaveLength(runsBefore)
      runtime.coordinator.ownership.release(session.id, token)
      // 缺提示词仍是 400，与原入口一致。
      expect((await post(`/sessions/${session.id}/messages`, { prompt: '   ' })).status).toBe(400)
    } finally {
      socket.terminate()
      await closeCoreServer(server)
      await runtime.shutdown()
    }
  }, 20000)

  test('Given 空闲 mock 会话 When HTTP 与 WS 各发送一条 Then 都回 accepted 且终态可等', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-run-admission-accepted-'))
    roots.push(root)
    const runtime = createCoreAgentRuntime(
      { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true },
      { mockAgentDelay: async () => {} },
    )
    const workspace = runtime.workspaces.createManaged('admit-accepted')
    const session = runtime.ensureWorkspaceSession({ workspaceId: workspace.id })
    const server = createCoreServer({ version: 'test', runtime, apiKey: 'fixture-admit' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as { port: number }).port
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer fixture-admit' } })
    let sequence = 0
    const command = (input: object) => new Promise<Record<string, unknown>>(resolve => {
      const id = `accepted:${++sequence}`
      const listener = (raw: WebSocket.RawData) => {
        const frame = JSON.parse(raw.toString())
        if (frame.commandId === id) { socket.off('message', listener); resolve(frame) }
      }
      socket.on('message', listener)
      socket.send(JSON.stringify({ ...input, _cmdId: id }))
    })
    const waitIdle = async () => {
      for (let i = 0; i < 100; i++) {
        if (runtime.coordinator.ownership.getOwner(session.id) === undefined) return
        await Bun.sleep(20)
      }
      throw new Error('会话一直占用')
    }
    try {
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      // HTTP：受理后回 202 accepted；终态由账本给出 completed。
      const response = await fetch(`http://127.0.0.1:${port}/sessions/${session.id}/messages`, {
        method: 'POST', headers: { authorization: 'Bearer fixture-admit', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'HTTP 受理夹具' }),
      })
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ accepted: true, sessionId: session.id })
      await waitIdle()
      expect(runtime.listRuns().filter(run => run.sessionRef === session.id).some(run => run.status === 'completed')).toBe(true)
      // WS：受理后回 ok:true。
      expect((await command({ type: 'send_message', sessionId: session.id, prompt: 'WS 受理夹具' })).ok).toBe(true)
      await waitIdle()
    } finally {
      socket.terminate()
      await closeCoreServer(server)
      await runtime.shutdown()
    }
  }, 20000)
})
