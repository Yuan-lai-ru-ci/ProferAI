import { followLocal, publishLocalRun } from './local-follow'
import type { TerminalHost } from '@profer/agent-host'
import type { openTerminal } from '@profer/sdk/embedded'

type LocalHost = Awaited<ReturnType<typeof openTerminal>>

/** 空闲 TUI 不挡住桌面启动。每次操作重开原 SDK，在整轮（包括审批、落盘）结束后才释放写入权。 */
export function localSessionHost(open: () => Promise<LocalHost>, configDir: string): TerminalHost {
  let publishing: { sessionId: string } | undefined
  const active = new Set<LocalHost>()
  let closed = false
  async function acquire() {
    if (closed) throw new Error('终端已关闭')
    let host: LocalHost
    try { host = await open() } catch (e) {
      if (e instanceof Error && e.message.includes('同一配置根已有 Core')) {
        throw new Error('桌面或 Core 已接管，未发送。请重新运行 profer -r 接入当前会话。')
      }
      throw e
    }
    if (closed) { await host.close(); throw new Error('终端已关闭') }
    active.add(host)
    return host
  }
  async function release(host: LocalHost) {
    await host.close()
    active.delete(host)
  }
  async function use<T>(fn: (host: LocalHost) => Promise<T>) {
    const host = await acquire()
    try { return await fn(host) } finally { await release(host) }
  }
  return {
    follow(id, observer, signal) {
      return followLocal(configDir, id, observer, signal, () => use(async h => {
        const meta = await h.sessions.get(id)
        if (!meta) throw new Error('会话不存在')
        return { meta, messages: await h.sessions.messages(id) }
      }), () => publishing?.sessionId === id)
    },
    workspaces: { list: () => use(h => h.workspaces.list()) },
    sessions: {
      list: () => use(h => h.sessions.list()),
      get: id => use(h => h.sessions.get(id)),
      create: input => use(h => h.sessions.create({ ...input, storageLayout: 'managed' })),
      messages: id => use(h => h.sessions.messages(id)),
      catalog: id => use(h => h.sessions.catalog(id)),
      configure: (id, change, rev) => use(h => h.sessions.configure(id, change, rev)),
      restartMcp: (id, name) => use(h => h.sessions.restartMcp(id, name)),
      fork: (id, anchor) => use(h => h.sessions.fork(id, anchor)),
      rewind: (id, anchor) => use(h => h.sessions.rewind(id, anchor)),
    },
    runs: {
      async start(input) {
        const host = await acquire()
        try {
          const run = await host.runs.start(input)
          const result = run.result().finally(() => release(host))
          const events = { async *[Symbol.asyncIterator]() {
            let stream: ReturnType<typeof publishLocalRun> | undefined
            try {
              for await (const event of run.events) {
                if (event.type === 'run_started') {
                  publishing = run
                  stream = publishLocalRun(configDir, input.sessionId)
                }
                stream?.push(event)
                yield event
              }
            } finally {
              stream?.close()
              if (stream) setImmediate(() => { if (publishing === run) publishing = undefined })
            }
          } }
          return { ...run, events, result: () => result }
        } catch (e) { await release(host); throw e }
      },
    },
    async close() { closed = true; await Promise.all([...active].map(release)) },
  }
}
