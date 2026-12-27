import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { CoreClient, connectSessionHost, type CoreWebSocket } from '../../../packages/core-client/src'
import { createCoreAgentRuntime } from './runtime'
import { closeCoreServer, createCoreServer, listenCoreServer } from './server'

// 使用真实 owner HTTP/WS，只让模型在第一帧暂停，显式控制断线窗口。
test.each(['replay', 'snapshot'])('跨端运行：审批只生效一次、断线不取消、%s 恢复同一终态', async mode => {
  const root = await mkdtemp(join(tmpdir(), 'core-client-recover-'))
  const gate = Promise.withResolvers<void>()
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true },
    { mockAgentDelay: () => gate.promise })
  const token = 'fixture-only'
  const server = createCoreServer({ runtime, apiKey: token, version: 'fixture' })
  await listenCoreServer(server, '127.0.0.1', 0)
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('无测试端口')
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const desktop = new CoreClient({ baseUrl, token, recoverEvents: true })
  let socket: WebSocket | undefined
  const closed = Promise.withResolvers<void>()
  let snapshots = 0
  const client = new CoreClient({ baseUrl, token, recoverEvents: true, reconnect: false,
    onStatus: status => { if (status === 'closed') closed.resolve() }, onSnapshot: () => { snapshots++ },
    webSocketFactory(url, opts) {
      socket = new WebSocket(url, opts.protocols, { headers: opts.headers })
      return socket as unknown as CoreWebSocket
    },
  })
  const controller = new AbortController()
  const tui = await connectSessionHost(client, () => {})
  try {
    await desktop.connect()
    const sessionId = runtime.sessions.create({ workspaceId: runtime.workspaces.createManaged('共享').id,
      title: 'fixture', runtime: 'pi', permissionMode: 'auto' }).id
    const input = { sessionId, prompt: '断线恢复标记', requestId: crypto.randomUUID() }
    const run = await tui.runs.start(input)
    const runId = run.runId
    const observed: string[] = []
    const followDone = Promise.withResolvers<void>()
    const follow = await tui.follow!(sessionId, {
      reset(_meta, _messages, running) { observed.push(running ? 'active' : 'idle') },
      metadata() {}, started() { observed.push('start') }, message() {},
      interaction(event) { observed.push(event.requestId!) }, resolved(id) { observed.push(`resolved:${id}`) },
      finished(status) { observed.push(status); followDone.resolve() }, failed(error) { followDone.reject(error) },
    }, controller.signal)
    expect(follow.running).toBeTrue()
    const frames: string[] = []
    const question = Promise.withResolvers<string>()
    const resolved = Promise.withResolvers<void>()
    const drain = (async () => {
      for await (const event of run.events) {
        frames.push(event.type)
        if (event.type === 'permission_request') question.resolve(event.requestId!)
        if (event.type === 'interaction_resolved_elsewhere') resolved.resolve()
      }
    })()
    const permission = runtime.permissions.createCanUseTool({ sessionId, runId,
      sendPermissionRequest: request => runtime.publish({ type: 'runtime', sessionId, payload: { type: 'host_event', sessionId, event: { type: 'permission_request', request } } }),
    })('Execute', { fixture: true }, { signal: controller.signal, toolUseID: 'fixture' })
    const requestId = await question.promise
    expect(await desktop.respondPermission({ sessionId, runId: 'wrong', requestId, behavior: 'allow' })).toBe(false)
    expect(await desktop.respondPermission({ sessionId, runId, requestId, behavior: 'allow' })).toBe(true)
    expect((await permission).behavior).toBe('allow')
    await resolved.promise
    expect(await run.respond(requestId, { decision: 'allow' })).toBe(false)
    const done = Promise.withResolvers<void>()
    desktop.addEventListener(frame => {
      const payload = frame.payload as { event?: { type: string; runId: string } }
      if (payload.event?.type === 'run_completed' && payload.event.runId === runId) done.resolve()
    })
    socket!.terminate()
    await closed.promise
    gate.resolve()
    await done.promise
    if (mode === 'snapshot') {
      for (let i = 0; i < 2001; i++) runtime.publish({ type: 'workspace', sessionId: '', payload: { type: 'changed' } })
    }
    await client.connect()
    await drain
    await followDone.promise
    expect(observed).toEqual(['active', requestId, `resolved:${requestId}`, ...(mode === 'snapshot' ? ['idle'] : []), 'completed'])
    expect(follow.running).toBeFalse()
    const result = await run.result()
    expect(result.runId).toBe(runId)
    expect(result.status).toBe('completed')
    expect(result.text).toContain(input.prompt)
    expect(snapshots).toBe(mode === 'snapshot' ? 2 : 1)
    expect(frames[0]).toBe('run_queued')
    expect(frames.filter(t => t === 'run_started')).toHaveLength(1)
    expect(frames.filter(t => t === 'run_finished')).toHaveLength(1)
    expect(frames.at(-1)).toBe('run_finished')
    const retry = await tui.runs.start(input)
    expect(retry.runId).toBe(runId)
    expect((await retry.result()).text).toBe(result.text)
    await expect(tui.runs.start({ ...input, prompt: '不同内容' })).rejects.toThrow('不同的输入')
    expect(runtime.listRuns()).toHaveLength(1)
  } finally {
    controller.abort(); gate.resolve()
    await tui.close(); desktop.close()
    await closeCoreServer(server); await runtime.shutdown(); await rm(root, { recursive: true, force: true })
  }
}, 15000)

test.skipIf(process.platform === 'win32')('桌面发起，真实 TUI 跟随流式输出；迟加入、反向三类交互和退出不取消', async () => {
  const { acquireCoreExecutionLock, publishLocalCoreOwner } = await import('@profer/session-store/execution-lock')
  const { stripVTControlCharacters } = await import('node:util')
  const root = await mkdtemp(join(tmpdir(), 'core-follow-'))
  const release = acquireCoreExecutionLock(root)
  const gate = Promise.withResolvers<void>()
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true },
    { mockAgentDelay: () => gate.promise })
  const token = 'local-pty-fixture'
  const coreId = 'fixture-core'
  const server = createCoreServer({ runtime, apiKey: token, version: 'fixture', coreId })
  await listenCoreServer(server, '127.0.0.1', 0)
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('无测试端口')
  const remove = publishLocalCoreOwner(root, { version: 1, pid: process.pid, coreId, token, port: addr.port })
  const desktop = new CoreClient({ baseUrl: `http://127.0.0.1:${addr.port}`, token, recoverEvents: true })
  const controller = new AbortController()
  const workspaceId = runtime.workspaces.createManaged('双端').id
  const sessionId = runtime.sessions.create({ workspaceId, title: 'live', runtime: 'pi', permissionMode: 'auto' }).id
  function open() {
    const decoder = new TextDecoder()
    let output = ''
    // 已打包的 CLI 二进制优先（目录清单与体积校验走同一入口）；否则直接跑 TS 入口。
    const entry = process.env.PROFER_CLI_TEST_BINARY ? [process.env.PROFER_CLI_TEST_BINARY] : [process.execPath, '--no-env-file', join(import.meta.dir, '../../cli/src/index.ts')]
    const child = Bun.spawn([...entry, 'tui', '--config-dir', root, '--resume', sessionId], {
      env: { HOME: root, PATH: process.env.PATH, TERM: 'xterm-256color' }, cwd: root,
      terminal: { cols: 130, rows: 40, data(_, bytes) { output += decoder.decode(bytes, { stream: true }) } },
    })
    const text = () => stripVTControlCharacters(output)
    return { text, clear() { output = '' }, type(value: string) { child.terminal!.write(value) }, send(value: string) { child.terminal!.write(value + '\r') }, async until(value: string) {
      const end = Date.now() + 4500
      while (!text().includes(value) && child.exitCode === null && Date.now() < end) await Bun.sleep(15)
      if (!text().includes(value)) throw new Error(`未显示 ${value}：${text().slice(-550)}`)
    }, async close() {
      if (child.exitCode === null) child.kill('SIGTERM')
      await child.exited
      child.terminal?.close()
    } }
  }
  let tty = open()
  try {
    await desktop.connect()
    await tty.until('就绪')
    const rev = runtime.sessions.getMeta(sessionId)?.revision ?? 0
    await desktop.updateSessionMeta(sessionId, { title: '其他端改名', expectedRevision: rev })
    await expect(desktop.updateSessionMeta(sessionId, { title: '过期写入', expectedRevision: rev })).rejects.toThrow()
    expect(runtime.sessions.getMeta(sessionId)?.title).toBe('其他端改名')
    await tty.until('已同步')
    tty.send('/status')
    await tty.until('其他端改名')
    const done = Promise.withResolvers<void>()
    desktop.addEventListener(frame => {
      if (frame.sessionId === sessionId && (frame.payload as { event?: { type: string } }).event?.type === 'run_completed') done.resolve()
    })
    const { runId } = await desktop.sendMessage(sessionId, '桌面发起的任务', { uuid: crypto.randomUUID() })
    if (!runId) throw new Error('未受理')
    await tty.until('正在生成调试回复')
    await tty.until('桌面发起的任务')
    const publish = (type: string, request: unknown) => runtime.publish({ type: 'runtime', sessionId, payload: { kind: 'profer_event', event: { type, request } } })
    const permission = runtime.permissions.createCanUseTool({ sessionId, runId, sendPermissionRequest: req => publish('permission_request', req) })(
      'Execute', { fixture: '终端权限夹具' }, { signal: controller.signal, toolUseID: 'fixture' })
    await tty.until('终端权限夹具')
    expect((await desktop.listPendingRequests(sessionId)).permissions).toHaveLength(1)
    await tty.close()
    tty = open()
    await tty.until('终端权限夹具')
    await tty.until('正在生成调试回复')
    expect((await desktop.listPendingRequests(sessionId)).permissions).toHaveLength(1)
    const away = runtime.sessions.create({ workspaceId, title: '隔离会话', runtime: 'pi', permissionMode: 'auto' })
    tty.send('/sessions 隔离会话')
    await tty.until('隔离会话')
    await tty.until('Enter 确认')
    tty.send('')
    // 状态栏右侧现在是「<N> 轮」+ 会话 id 前缀；旧版的「Pi ·」模型徽标已并入页头。
    // 这里要确认确实切到了新会话：本会话 0 轮且状态栏显示 away 的 id 前缀。
    await tty.until(`0 轮  ·  ${away.id.slice(0, 8)}`)
    tty.send('/reply y')
    await tty.until('没有待答请求')
    expect((await desktop.listPendingRequests(sessionId)).permissions).toHaveLength(1)
    expect(runtime.sessions.readMessages(away.id)).toHaveLength(0)
    tty.clear()
    tty.send('/sessions ' + sessionId)
    await tty.until('Enter 确认')
    tty.send('')
    await tty.until('终端权限夹具')
    tty.send('/reply invalid')
    await tty.until('审批仅接受 y 或 n')
    expect((await desktop.listPendingRequests(sessionId)).permissions).toHaveLength(1)
    tty.send('/reply n')
    expect((await permission).behavior).toBe('deny')
    const ask = runtime.askUser.handleAskUserQuestion(sessionId, { questions: [{ question: '选择测试项', options: [{ label: '甲' }, { label: '乙' }] }] },
      controller.signal, req => publish('ask_user_request', req), { runId })
    await tty.until('选择测试项')
    tty.send('/reply 2')
    expect(await ask).toMatchObject({ behavior: 'allow', updatedInput: { answers: { '选择测试项': '乙' } } })
    const plan = runtime.exitPlan.handleExitPlanMode(sessionId, { plan: '需要审批的计划' }, controller.signal,
      req => publish('exit_plan_mode_request', req), { runId })
    await tty.until('需要审批的计划')
    tty.send('/reply n')
    expect((await plan).behavior).toBe('deny')
    const other = runtime.askUser.handleAskUserQuestion(sessionId, { questions: [{ question: '由桌面回答', options: [] }] },
      controller.signal, req => publish('ask_user_request', req), { runId })
    await tty.until('由桌面回答')
    tty.type('/reply y')
    await tty.until('› /reply y')
    const req = (await desktop.listPendingRequests(sessionId)).askUsers[0]!
    expect(await desktop.respondAskUser({ sessionId, runId, requestId: req.requestId, answers: { '由桌面回答': 'OK' } })).toBe(true)
    await other
    await tty.until('其他客户端已处理')
    const next = runtime.permissions.createCanUseTool({ sessionId, runId, sendPermissionRequest: req => publish('permission_request', req) })(
      'Execute', { fixture: '下一项授权' }, { signal: controller.signal, toolUseID: 'fixture-2' })
    await tty.until('下一项授权')
    tty.send('')
    await tty.until('待答请求已变化')
    expect((await desktop.listPendingRequests(sessionId)).permissions).toHaveLength(1)
    tty.send('/reply n')
    expect((await next).behavior).toBe('deny')
    tty.send('/reply y')
    await tty.until('没有待答请求')
    expect(runtime.listRuns()).toHaveLength(1)
    await tty.close()
    expect(runtime.listRuns()[0]?.status).toBe('running')
    gate.resolve()
    await done.promise
    expect(runtime.listRuns()[0]?.status).toBe('completed')
  } finally {
    controller.abort(); gate.resolve(); await tty.close(); desktop.close()
    remove(); await closeCoreServer(server); await runtime.shutdown(); release()
    await rm(root, { recursive: true, force: true })
  }
}, 25000)

test('HTTP 与 WS 并发：业务 requestId 跨传输去重，其他请求不能抢占、冒充或结束原运行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-client-race-'))
  const gate = Promise.withResolvers<void>()
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true },
    { mockAgentDelay: () => gate.promise })
  const token = 'local-race-fixture'
  const server = createCoreServer({ runtime, apiKey: token, version: 'fixture' })
  await listenCoreServer(server, '127.0.0.1', 0)
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('无测试端口')
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const desktop = new CoreClient({ baseUrl, token, recoverEvents: true })
  const socket = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, ['profer.v1'], { headers: { authorization: `Bearer ${token}` } })
  const sessionId = runtime.sessions.create({ workspaceId: runtime.workspaces.createManaged('双端竞态').id, title: 'race', runtime: 'pi' }).id
  const requestId = crypto.randomUUID()
  const prompt = '竞态测试正文'
  const post = (id: string, text = prompt) => fetch(`${baseUrl}/sessions/${sessionId}/messages`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: id, prompt: text }),
  })
  function send(id: string) {
    const _cmdId = crypto.randomUUID()
    return new Promise<{ ok: boolean; data?: { runId?: string } }>(resolve => {
      const listener = (raw: WebSocket.RawData) => {
        const frame = JSON.parse(raw.toString())
        if (frame.commandId !== _cmdId) return
        socket.off('message', listener)
        resolve(frame)
      }
      socket.on('message', listener)
      socket.send(JSON.stringify({ type: 'send_message', sessionId, prompt, _cmdId, requestId: id, includeRunReceipt: true }))
    })
  }
  const done = Promise.withResolvers<void>()
  const terminals: string[] = []
  try {
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    await desktop.connect()
    desktop.addEventListener(frame => {
      const event = (frame.payload as { event?: { type: string; runId: string } }).event
      if (frame.sessionId === sessionId && event?.type === 'run_completed') { terminals.push(event.runId); done.resolve() }
    })
    const [ws, http] = await Promise.all([send(requestId), post(requestId)])
    expect(ws.ok).toBeTrue()
    expect(http.status).toBe(202)
    const runId = ws.data?.runId
    expect(runId).toBeString()
    expect(await http.json()).toMatchObject({ runId })
    const [busy, conflict, second] = await Promise.all([post(crypto.randomUUID()), post(requestId, '不同正文'), send(crypto.randomUUID())])
    expect(busy.status).toBe(409)
    expect(conflict.status).toBe(409)
    expect(second.ok).toBeFalse()
    expect((await desktop.stopAgent(sessionId, crypto.randomUUID())).stopped).toBeFalse()
    expect(runtime.listRuns()).toMatchObject([{ id: runId, status: 'running' }])
    expect(terminals).toEqual([])
    gate.resolve()
    await done.promise
    expect((await send(requestId)).data?.runId).toBe(runId)
    expect(await (await post(requestId)).json()).toMatchObject({ runId, deduplicated: true })
    expect(runtime.sessions.readMessages(sessionId).filter(row => row.type === 'user')).toHaveLength(1)
    expect(terminals).toEqual([runId!])
  } finally {
    gate.resolve(); desktop.close(); socket.terminate()
    await closeCoreServer(server); await runtime.shutdown(); await rm(root, { recursive: true, force: true })
  }
}, 15000)

test('断线期间旧审批被处理、新审批到达，窗口过期后双端竞答只接受一次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-pending-race-'))
  const gate = Promise.withResolvers<void>()
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true },
    { mockAgentDelay: () => gate.promise })
  const token = 'fixture-approval'
  const server = createCoreServer({ runtime, apiKey: token, version: 'fixture' })
  await listenCoreServer(server, '127.0.0.1', 0)
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('无测试端口')
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const desktop = new CoreClient({ baseUrl, token, recoverEvents: true })
  let socket: WebSocket | undefined
  const closed = Promise.withResolvers<void>()
  const client = new CoreClient({ baseUrl, token, recoverEvents: true, reconnect: false,
    onStatus: state => { if (state === 'closed') closed.resolve() },
    webSocketFactory(url, opts) {
      socket = new WebSocket(url, opts.protocols, { headers: opts.headers })
      return socket as unknown as CoreWebSocket
    },
  })
  const controller = new AbortController()
  const tui = await connectSessionHost(client, () => {})
  try {
    await desktop.connect()
    const sessionId = runtime.sessions.create({ workspaceId: runtime.workspaces.createManaged('竞答').id,
      title: 'pending', runtime: 'pi', permissionMode: 'auto' }).id
    const { runId } = await desktop.sendMessage(sessionId, '竞答测试', { requestId: crypto.randomUUID() })
    if (!runId) throw new Error('无运行身份')
    const request = runtime.permissions.createCanUseTool({ sessionId, runId,
      sendPermissionRequest: item => runtime.publish({ type: 'runtime', sessionId, payload: { type: 'host_event', sessionId, event: { type: 'permission_request', request: item } } }),
    })
    const old = request('Execute', { label: '旧' }, { signal: controller.signal, toolUseID: 'previous' })
    const ids: string[] = []
    let closedOnce = false
    const resumed = Promise.withResolvers<void>()
    const ended = Promise.withResolvers<void>()
    const follower = await tui.follow!(sessionId, {
      reset() { ids.length = 0 }, metadata() {}, started() {}, message() {},
      interaction(event) { ids.push(event.requestId!); if (closedOnce) resumed.resolve() },
      resolved(id) { const index = ids.indexOf(id); if (index >= 0) ids.splice(index, 1) },
      finished() { ended.resolve() }, failed(error) { resumed.reject(error) },
    }, controller.signal)
    const previousId = ids[0]!
    expect(previousId).toBeString()
    socket!.terminate()
    await closed.promise
    closedOnce = true
    expect(await desktop.respondPermission({ sessionId, runId, requestId: previousId, behavior: 'deny' })).toBeTrue()
    expect((await old).behavior).toBe('deny')
    const next = request('Execute', { label: '新' }, { signal: controller.signal, toolUseID: 'current' })
    const requestId = (await desktop.listPendingRequests(sessionId)).permissions[0]!.requestId
    for (let i = 0; i < 2001; i++) runtime.publish({ type: 'workspace', sessionId: '', payload: { type: 'changed' } })
    await client.connect()
    await resumed.promise
    expect(ids).toEqual([requestId])
    expect(await follower.respond(previousId, { decision: 'allow' })).toBeFalse()
    const [viaDesktop, viaTui] = await Promise.all([
      desktop.respondPermission({ sessionId, runId, requestId, behavior: 'deny' }),
      follower.respond(requestId, { decision: 'allow' }),
    ])
    expect(Number(viaDesktop) + Number(viaTui)).toBe(1)
    expect((await next).behavior).toBe(viaDesktop ? 'deny' : 'allow')
    expect((await desktop.listPendingRequests(sessionId)).permissions).toHaveLength(0)
    gate.resolve(); await ended.promise
    expect(runtime.listRuns()).toMatchObject([{ id: runId, status: 'completed' }])
  } finally {
    controller.abort(); gate.resolve(); await tui.close(); desktop.close()
    await closeCoreServer(server); await runtime.shutdown(); await rm(root, { recursive: true, force: true })
  }
}, 15000)
