import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { isValidProjectSessionId } from '@profer/session-store/project-session-paths'
import type { RunEvent, SessionObserver } from '@profer/agent-host'
import type { AgentSessionMeta } from '@profer/shared'

// 独立窗口只旁观同一用户、同一个配置根、同一个会话。磁盘信标不含正文；
// 已提交消息从原 store 读取，只有尚未落盘的助手帧通过只读本机管道传递。
const pipe = (id: string, platform: NodeJS.Platform = process.platform) =>
  platform === 'win32' ? `\\\\.\\pipe\\profer-live-${id}` : `/tmp/profer-live-${id}.sock`
function beacon(configDir: string, id: string) {
  if (!isValidProjectSessionId(id)) throw new Error('会话 ID 无效')
  return join(configDir, '.active', `${id}.live`)
}

export function publishLocalRun(configDir: string, sessionId: string) {
  const file = beacon(configDir, sessionId)
  const id = randomUUID()
  const sockets = new Set<Socket>()
  let latest = ''
  let closed = false
  let published = false
  const server = createServer(socket => {
    if (!published || closed) { socket.destroy(); return }
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    if (latest) socket.write(latest)
  })
  function close() {
    if (closed) return
    closed = true
    for (const socket of sockets) socket.destroy()
    server.close()
    if (published) {
      try { if (readFileSync(file, 'utf8') === id) unlinkSync(file) } catch { /* 宿主已结束，信标仅用于发现 */ }
    }
  }
  server.on('error', close)
  server.listen(pipe(id), () => {
    if (closed) { server.close(); return }
    try {
      if (process.platform !== 'win32') chmodSync(pipe(id), 0o600)
      writeFileSync(`${file}.${id}`, id, { flag: 'wx', mode: 0o600 })
      renameSync(`${file}.${id}`, file)
      published = true
    } catch { close() }
  })
  return { close, push(event: RunEvent) {
    if (event.type !== 'message' || closed) return
    const msg = event.data as { type?: string; _partial?: boolean }
    latest = msg.type === 'assistant' && msg._partial ? JSON.stringify(msg) + '\n' : ''
    for (const socket of sockets) {
      if (socket.writableLength > 4 * 1024 * 1024) socket.destroy()
      else socket.write(latest || '\n')
    }
  } }
}

type Snapshot = { meta: AgentSessionMeta; messages: unknown[] }
export async function followLocal(configDir: string, id: string, observer: SessionObserver, signal: AbortSignal,
  snapshot: () => Promise<Snapshot>, ownsRun: () => boolean) {
  const dir = join(configDir, '.active')
  const file = beacon(configDir, id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  let client: Socket | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = false
  let reading = false
  let activeId = ''
  let latest: unknown
  let installed = false
  async function sync() {
    if (signal.aborted || ownsRun()) return
    if (reading) { pending = true; return }
    reading = true
    try {
      const { meta, messages } = await snapshot()
      if (signal.aborted || ownsRun()) return
      observer.reset(meta, messages, !!activeId)
      if (activeId && latest) observer.message(latest)
      installed = true
    } catch (err) {
      if (!installed) throw err
      if (!signal.aborted) observer.failed(err)
    } finally {
      reading = false
      if (pending) { pending = false; refresh() }
    }
  }
  function refresh() {
    if (!installed || signal.aborted || timer || ownsRun()) return
    timer = setTimeout(() => { timer = undefined; void sync() }, 40)
  }
  function discover() {
    if (signal.aborted || ownsRun()) return
    let next = ''
    try {
      const value = readFileSync(file, 'utf8')
      if (/^[a-f0-9-]{36}$/.test(value)) {
        if (process.platform === 'win32') next = value
        else {
          const stat = lstatSync(pipe(value))
          if (stat.isSocket() && stat.uid === process.getuid?.() && !(stat.mode & 0o077)) next = value
        }
      }
    } catch { /* 结束或崩溃后的信标不代表正在运行。 */ }
    if (next === activeId) return
    client?.destroy()
    client = undefined
    latest = undefined
    activeId = next
    if (!next) return
    const socket = client = createConnection(pipe(next))
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      if (socket !== client) return
      activeId = ''; latest = undefined; client = undefined
      refresh()
    })
    socket.on('data', (chunk: string) => {
      if (socket !== client || signal.aborted) return
      buffer += chunk
      if (buffer.length > 16 * 1024 * 1024) { socket.destroy(); return }
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (!line) { latest = undefined; refresh(); continue }
        try {
          const msg = JSON.parse(line)
          if (msg.type !== 'assistant' || !msg._partial) continue
          latest = msg
          if (installed && !reading && !timer) observer.message(msg)
        } catch { socket.destroy(); return }
      }
    })
  }
  signal.throwIfAborted()
  const watcher = watch(dir, (_, name) => {
    if ((name && name !== `${id}.live`) || ownsRun()) return
    discover()
    // 极短运行可能在同一次文件事件中已创建并移除信标。
    refresh()
  })
  watcher.on('error', err => observer.failed(err))
  // macOS 上目录事件可能丢失。只检查信标目录的修改时间，不轮询会话正文；
  // 极短运行即使在两次检查间已移除信标，也能触发一次历史刷新。
  let modified = lstatSync(dir).mtimeMs
  const checkDirectory = process.platform === 'darwin' ? setInterval(() => {
    if (signal.aborted || ownsRun()) return
    try {
      const current = lstatSync(dir).mtimeMs
      if (current === modified) return
      modified = current
      discover()
      refresh()
    } catch (err) { observer.failed(err) }
  }, 300) : undefined
  function dispose() { clearInterval(checkDirectory); watcher.close(); client?.destroy(); clearTimeout(timer) }
  signal.addEventListener('abort', dispose, { once: true })
  try { discover(); await sync() } catch (err) { dispose(); throw err }
  return { get running() { return !!activeId }, async respond() { return false } }
}
