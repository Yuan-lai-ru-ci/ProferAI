import { terminalClient } from '@profer/agent-host/terminal-bridge'
import type { TerminalHost } from '@profer/agent-host'

/** 仅连接已通过本机 owner 校验的 Core。连接断开不重放请求，也不停止共享进程。 */
export async function attachCoreTerminal(socket: WebSocket, dropped: () => void): Promise<TerminalHost> {
  const ready = Promise.withResolvers<void>()
  let seq = 0
  let connected = false
  let closing = false
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  const timeout = setTimeout(() => ready.reject(new Error('本机服务连接超时，请检查 Core 版本')), 5000)
  socket.addEventListener('message', event => {
    let frame: { id: number; kind?: string; value?: unknown; error?: string }
    try { frame = JSON.parse(String(event.data)) } catch { socket.close(); return }
    if (!connected) {
      if (frame.kind !== 'terminal_ready') { ready.reject(new Error('运行中的 Core 不支持终端共享，请更新 Core 后重试')); return }
      connected = true
      ready.resolve()
      return
    }
    const request = pending.get(frame.id)
    pending.delete(frame.id)
    if (frame.error !== undefined) request?.reject(new Error(frame.error))
    else request?.resolve(frame.value)
  })
  socket.addEventListener('error', () => ready.reject(new Error('无法连接本机 Core')))
  socket.addEventListener('close', () => {
    const error = new Error('本机 Core 连接已关闭，请重新启动终端会话')
    ready.reject(error)
    for (const request of pending.values()) request.reject(error)
    pending.clear()
    if (!closing && connected) dropped()
  })
  try { await ready.promise } catch (error) { socket.close(); throw error } finally { clearTimeout(timeout) }
  function call<T>(method: string, ...args: unknown[]): Promise<T> {
    if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('本机 Core 已断开'))
    const id = ++seq
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: value => resolve(value as T), reject })
      try { socket.send(JSON.stringify({ id, method, args })) } catch (error) { pending.delete(id); reject(error) }
    })
  }
  return terminalClient(call, async () => { closing = true; socket.close() })
}
