import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, readFileSync, unlinkSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { createConnection, createServer, type Socket } from 'node:net'
import type { AgentSessionMeta } from '@profer/shared'
import type { AgentHostRun, RunEvent } from '../src/ports'
import type { SessionFollower, SessionObserver, TerminalHost } from '../src/terminal'

// 只在持有桌面执行锁的进程发布，不使用 TCP，不把 Desktop 变成新的 Core 服务。
const endpoint = (dir: string) => join(dir, 'terminal-owner.json')
const pipe = (id: string) => process.platform === 'win32' ? `\\\\.\\pipe\\profer-${id}` : `/tmp/profer-${id}.sock`
const offline = '未连接到桌面，请启动支持终端共享的 Profer，检查配置目录后重试。'
const disconnected = '桌面连接已断开，请在桌面核对执行结果。不会自动重发。'
const maxBytes = 64 * 1024 * 1024
type Notice = { [K in keyof SessionObserver]: { key: string; type: K; args: Parameters<SessionObserver[K]> } }[keyof SessionObserver]
interface Frame { notice?: Notice; id: number; method?: string; args?: unknown[]; value?: unknown; error?: string; changed?: string }

function send(socket: Socket, frame: Frame) {
  if (socket.destroyed) return
  const line = JSON.stringify(frame) + '\n'
  if (Buffer.byteLength(line) > maxBytes) throw new Error('会话内容过大，请在桌面查看')
  if (socket.writableLength > maxBytes) socket.destroy()
  else socket.write(line)
}
function receive(socket: Socket, limit: number, handler: (frame: Frame) => void) {
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('error', () => socket.destroy())
  socket.on('data', (chunk: string) => {
    buffer += chunk
    let end: number
    while ((end = buffer.indexOf('\n')) >= 0) {
      try {
        if (end > limit) throw new Error()
        const frame: Frame = JSON.parse(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        if (!Number.isSafeInteger(frame.id)) throw new Error()
        handler(frame)
      } catch { socket.destroy(); return }
    }
    if (buffer.length > limit) socket.destroy()
  })
}

function summary(meta?: AgentSessionMeta): AgentSessionMeta | undefined {
  if (!meta) return
  const { id, title, workspaceId, revision, archived, draft, createdAt, updatedAt, channelId, modelId, agentRuntime, presetReference, presetId, openAIThinkingLevel, permissionMode } = meta
  return { id, title, workspaceId, revision, archived, draft, createdAt, updatedAt, channelId, modelId, agentRuntime, presetReference, presetId, openAIThinkingLevel, permissionMode }
}
function required(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('缺少有效参数')
  return value
}

/** 一个连接只控制自己启动的一轮；历史同步只发送失效通知，不广播其他会话。 */
export function terminalOperations(host: TerminalHost, watch?: (id: string) => void) {
  let run: AgentHostRun | undefined
  let iterator: AsyncIterator<RunEvent> | undefined
  let starting = false
  let reading = false
  return async (method: string, args: unknown[]) => {
    const [a, b, c] = args
    switch (method) {
      case 'workspaces.list': return (await host.workspaces.list()).map(({ id, slug, name, rootPath }) => ({ id, slug, name, rootPath }))
      case 'sessions.list': return (await host.sessions.list()).map(summary)
      case 'sessions.get': return summary(await host.sessions.get(required(a)))
      case 'sessions.create': {
        const input = a as Parameters<TerminalHost['sessions']['create']>[0]
        return summary(await host.sessions.create({ workspaceId: required(input.workspaceId), channelId: input.channelId, modelId: input.modelId, presetReference: input.presetReference }))
      }
      case 'sessions.messages': {
        const id = required(a)
        const messages = await host.sessions.messages(id)
        watch?.(id)
        return messages
      }
      case 'sessions.catalog': return host.sessions.catalog(required(a))
      case 'sessions.configure': return summary(await host.sessions.configure(required(a), b as Parameters<TerminalHost['sessions']['configure']>[1], typeof c === 'number' ? c : undefined))
      case 'sessions.restartMcp': return host.sessions.restartMcp(required(a), required(b))
      case 'sessions.fork': return summary(await host.sessions.fork(required(a), typeof b === 'string' && b ? b : undefined))
      case 'sessions.rewind': return host.sessions.rewind(required(a), typeof b === 'string' && b ? b : undefined)
      case 'runs.start': {
        if (starting || run) throw new Error('终端已有运行')
        starting = true
        try {
          run = await host.runs.start({ sessionId: required(a), prompt: required(b), requestId: required(c) })
          iterator = run.events[Symbol.asyncIterator]()
          return run.runId
        } finally { starting = false }
      }
      default: {
        if (!run || run.runId !== a) throw new Error('本连接无此运行')
        switch (method) {
          case 'runs.next': {
            if (reading) throw new Error('已有事件读取请求')
            reading = true
            try { return await iterator!.next() } finally { reading = false }
          }
          case 'runs.respond': return run.respond(required(b), c as Parameters<AgentHostRun['respond']>[1])
          case 'runs.cancel': return run.cancel()
          case 'runs.result': {
            const current = run
            const result = await current.result()
            if (current === run) { run = undefined; iterator = undefined }
            return result
          }
          default: throw new Error('不支持的终端请求')
        }
      }
    }
  }
}

interface DesktopOptions {
  configDir: string
  approve(code: string): Promise<boolean>
  open(): TerminalHost
  subscribe?(notify: (sessionId: string) => void): () => void
}

export async function serveTerminal(options: DesktopOptions) {
  const id = randomUUID()
  const token = randomUUID()
  const file = endpoint(options.configDir)
  const connections = new Map<Socket, () => Promise<void>>()
  const closing = new Set<Promise<void>>()
  let confirming = false
  const server = createServer(socket => {
    let host: TerminalHost | undefined
    let watched: string | undefined
    let unsubscribe: (() => void) | undefined
    let dispatch: ReturnType<typeof terminalOperations> | undefined
    // 切换会话时先完成新订阅再释放旧订阅；失败时仍能留在原会话。
    const watches = new Map<string, { controller: AbortController; follower?: SessionFollower }>()
    function detach(key: string) {
      watches.get(key)?.controller.abort()
      watches.delete(key)
    }
    let pending = 0
    let closed: Promise<void> | undefined
    function close() {
      if (closed) return closed
      connections.delete(socket)
      for (const key of watches.keys()) detach(key)
      unsubscribe?.()
      socket.destroy()
      closed = Promise.resolve().then(() => host?.close()).catch(() => { console.error('[终端] 会话清理失败') })
      closing.add(closed)
      void closed.then(() => closing.delete(closed!))
      return closed
    }
    connections.set(socket, close)
    socket.once('close', close)
    socket.setTimeout(90_000, () => socket.destroy())
    async function handle(frame: Frame) {
      const { method, args = [] } = frame
      if (!dispatch) {
        if (method !== 'hello' || args[0] !== token || args[1] !== 1) return socket.destroy()
        if (confirming) throw new Error('已有终端正在等待桌面授权')
        confirming = true
        try {
          const code = randomUUID().slice(0, 6).toUpperCase()
          send(socket, { id: 0, value: code })
          if (!await options.approve(code)) throw new Error('桌面未批准本次连接')
          if (socket.destroyed) return
          socket.setTimeout(0)
          host = options.open()
          dispatch = terminalOperations(host, next => { watched = next })
          unsubscribe = options.subscribe?.(changed => {
            if (changed === watched) send(socket, { id: 0, changed })
          })
          return args[2] === 'follow' && host.follow ? 2 : 1
        } finally { confirming = false }
      }
      if (method === 'follow' && host?.follow) {
        const key = required(args[0])
        const id = required(args[1])
        if (watches.has(key) || watches.size >= 2) throw new Error('请先关闭旧订阅')
        const controller = new AbortController()
        const entry: { controller: AbortController; follower?: SessionFollower } = { controller }
        watches.set(key, entry)
        const push = (notice: Notice) => {
          if (controller.signal.aborted) return
          try { send(socket, { id: 0, notice }) } catch { socket.destroy() }
        }
        try {
          entry.follower = await host.follow(id, {
            reset(meta, messages, running, usage) { push({ key, type: 'reset', args: [summary(meta)!, messages, running, usage] }) },
            metadata(meta) { push({ key, type: 'metadata', args: [summary(meta)!] }) },
            started() { push({ key, type: 'started', args: [] }) },
            message(...args) { push({ key, type: 'message', args }) },
            interaction(...args) { push({ key, type: 'interaction', args }) },
            resolved(...args) { push({ key, type: 'resolved', args }) },
            finished(...args) { push({ key, type: 'finished', args }) },
            failed(error) { push({ key, type: 'failed', args: [String(error)] }) },
          }, controller.signal)
        } catch (error) { detach(key); throw error }
        return
      }
      if (method === 'unfollow') return detach(required(args[0]))
      if (method === 'follow.respond') {
        const follower = watches.get(required(args[0]))?.follower
        return follower?.respond(required(args[1]), args[2] as Parameters<SessionFollower['respond']>[1]) ?? false
      }
      if (method === 'close') {
        for (const key of watches.keys()) detach(key)
        unsubscribe?.(); unsubscribe = undefined
        const current = host
        host = undefined
        dispatch = undefined
        await current?.close()
        return
      }
      return dispatch(required(method), args)
    }
    receive(socket, 2 * 1024 * 1024, frame => {
      if (++pending > 12 || !Array.isArray(frame.args)) { socket.destroy(); return }
      void handle(frame).then(value => {
        if (!socket.destroyed) send(socket, { id: frame.id, value })
      }).catch(error => {
        send(socket, { id: frame.id, error: error instanceof Error ? error.message : '桌面操作失败' })
      }).finally(() => {
        pending--
        if (frame.method === 'close' || !dispatch) socket.end()
      })
    })
  })
  server.maxConnections = 16
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipe(id), () => { server.off('error', reject); resolve() })
  })
  try {
    if (process.platform !== 'win32') chmodSync(pipe(id), 0o600)
    writeFileSync(`${file}.${id}`, JSON.stringify({ id, token }), { mode: 0o600, flag: 'wx' })
    renameSync(`${file}.${id}`, file)
  } catch (error) { server.close(); throw error }
  server.on('error', () => console.error('[终端] 本机连接服务异常'))
  return async () => {
    try { if (JSON.parse(readFileSync(file, 'utf8')).id === id) unlinkSync(file) } catch { /* 已退出或被替换 */ }
    server.close()
    for (const close of connections.values()) void close()
    await Promise.all(closing)
  }
}

export async function attachTerminal(configDir: string, onCode: (code: string) => void, onChanged: (id: string) => void, onDrop?: () => void): Promise<TerminalHost> {
  let owner: { id: string; token: string }
  try {
    const file = endpoint(configDir)
    const stat = lstatSync(file)
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || stat.mode & 0o077))) throw new Error()
    owner = JSON.parse(readFileSync(file, 'utf8'))
    if (![owner.id, owner.token].every(value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value))) throw new Error()
    if (process.platform !== 'win32') {
      const socket = lstatSync(pipe(owner.id))
      if (!socket.isSocket() || socket.uid !== process.getuid?.() || socket.mode & 0o077) throw new Error()
    }
  } catch { throw new Error(offline) }
  const socket = createConnection(pipe(owner.id))
  let seq = 0
  let ready = false
  let closing: Promise<void> | undefined
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  function call<T>(method: string, ...args: unknown[]): Promise<T> {
    if (socket.destroyed || closing) return Promise.reject(new Error(disconnected))
    const id = ++seq
    return new Promise<T>((resolve, reject) => {
      waiting.set(id, { resolve: value => resolve(value as T), reject })
      try { send(socket, { id, method, args }) } catch (error) { waiting.delete(id); reject(error) }
    })
  }
  const listeners = new Map<string, (notice: Notice) => void>()
  receive(socket, maxBytes, frame => {
    if (frame.id === 0) {
      if (!ready && typeof frame.value === 'string' && /^[A-F0-9]{6}$/.test(frame.value)) onCode(frame.value)
      if (ready && frame.notice) listeners.get(frame.notice.key)?.(frame.notice)
      if (ready && frame.changed) onChanged(frame.changed)
      return
    }
    const request = waiting.get(frame.id)
    waiting.delete(frame.id)
    if (frame.error !== undefined) request?.reject(new Error(frame.error))
    else request?.resolve(frame.value)
  })
  socket.once('close', () => {
    for (const request of waiting.values()) request.reject(new Error(ready ? disconnected : offline))
    waiting.clear()
    listeners.clear()
    if (ready && !closing) onDrop?.()
  })
  const timeout = setTimeout(() => socket.destroy(), 90_000)
  let version: number
  try {
    version = await call<number>('hello', owner.token, 1, 'follow')
    if (version !== 1 && version !== 2) throw new Error(offline)
    ready = true
  } catch (error) { socket.destroy(); throw error }
  finally { clearTimeout(timeout) }
  const host = terminalClient(call, () => closing ??= socket.destroyed ? Promise.resolve() : call<void>('close').finally(() => socket.destroy()))
  if (version === 2) host.follow = async (id, observer, signal) => {
    signal.throwIfAborted()
    const key = randomUUID()
    let running = false
    const detach = () => {
      if (listeners.delete(key)) void call('unfollow', key).catch(() => {})
    }
    signal.addEventListener('abort', detach, { once: true })
    listeners.set(key, notice => {
      switch (notice.type) {
        case 'reset': running = notice.args[2]; return observer.reset(...notice.args)
        case 'metadata': return observer.metadata(...notice.args)
        case 'started': running = true; return observer.started()
        case 'message': return observer.message(...notice.args)
        case 'interaction': return observer.interaction(...notice.args)
        case 'resolved': return observer.resolved(...notice.args)
        case 'finished': running = false; return observer.finished(...notice.args)
        case 'failed': return observer.failed(...notice.args)
      }
    })
    try { await call('follow', key, id) }
    catch (error) { detach(); throw error }
    return {
      get running() { return running },
      async respond(requestId, answer) {
        return running && listeners.has(key) && await call<boolean>('follow.respond', key, requestId, answer)
      },
    }
  }
  return host
}

/** 桌面管道和本机 Core 连接共享同一组方法、流和交互语义。 */
export function terminalClient(call: <T>(method: string, ...args: unknown[]) => Promise<T>, close: () => Promise<void>): TerminalHost {
  return {
    workspaces: { list: () => call('workspaces.list') },
    sessions: {
      list: () => call('sessions.list'), get: id => call('sessions.get', id),
      create: input => call('sessions.create', input), messages: id => call('sessions.messages', id),
      catalog: id => call('sessions.catalog', id), configure: (id, change, revision) => call('sessions.configure', id, change, revision),
      restartMcp: (id, name) => call('sessions.restartMcp', id, name),
      fork: (id, upToMessageUuid) => call('sessions.fork', id, upToMessageUuid),
      rewind: (id, assistantMessageUuid) => call('sessions.rewind', id, assistantMessageUuid),
    },
    runs: {
      async start({ sessionId, prompt, requestId }) {
        const runId = await call<string>('runs.start', sessionId, prompt, requestId)
        let result: ReturnType<AgentHostRun['result']> | undefined
        return {
          sessionId, runId,
          events: { async *[Symbol.asyncIterator]() {
            while (true) {
              const frame = await call<IteratorResult<RunEvent>>('runs.next', runId)
              if (frame.done) return
              yield frame.value
            }
          } },
          respond: (id, answer) => call('runs.respond', runId, id, answer),
          cancel: () => call('runs.cancel', runId),
          result: () => result ??= call('runs.result', runId),
        }
      },
    },
    close,
  }
}
