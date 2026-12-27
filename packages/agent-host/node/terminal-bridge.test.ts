import { expect, test } from 'bun:test'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { serveTerminal, attachTerminal } from './terminal-bridge'
import type { SessionObserver, TerminalHost } from '../src/terminal'
import { createRunService } from '../src/run-operation'

async function isolated(check: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'terminal-test-'))
  try { await check(root) } finally { await rm(root, { recursive: true, force: true }) }
}

test('桌面拒绝授权：不实例化宿主，退出撤销发现文件，客户端不会改为本地启动', () => isolated(async configDir => {
  let displayed = ''
  let opened = false
  const stop = await serveTerminal({ configDir, async approve(code) { displayed = code; return false }, open() { opened = true; throw new Error() } })
  try {
    let seen = ''
    await expect(attachTerminal(configDir, code => { seen = code }, () => {})).rejects.toThrow('未批准')
    expect(seen).toMatch(/^[A-F0-9]{6}$/)
    expect(seen).toBe(displayed)
    expect(opened).toBeFalse()
    if (process.platform !== 'win32') expect((await stat(join(configDir, 'terminal-owner.json'))).mode & 0o077).toBe(0)
  } finally { await stop() }
  await expect(attachTerminal(configDir, () => {}, () => {})).rejects.toThrow('未连接')
}))

test('共享原 ID，跨端可见；事件通知只发当前会话；断连只清理本连接的运行', () => isolated(async configDir => {
  const session = { id: 's', workspaceId: 'w', title: '原会话', createdAt: 1, updatedAt: 1, piSessionFile: 'internal-path' }
  const calls: string[] = []
  let follower!: SessionObserver
  let detached = 0
  let notify!: (id: string) => void
  let closed = 0
  let delivered!: () => void
  const changed = new Promise<void>(resolve => { delivered = resolve })
  const stop = await serveTerminal({ configDir, async approve() { return true },
    subscribe(listener) { notify = listener; return () => {} },
    open(): TerminalHost {
      const runs = createRunService({
        sessions: { get: () => session }, interactivity: 'supported',
        async prepare() {},
        async execute(input, cb) {
          calls.push(input.prompt)
          cb.onAdmitted?.()
          if (input.prompt === '等待') await new Promise<void>(resolve => { unblock = resolve })
          return { status: 'completed' }
        },
        async stop() { unblock?.() }, async respond() { return false },
      })
      let unblock: (() => void) | undefined
      return {
        async follow(id, observer, signal) {
          follower = observer
          signal.addEventListener('abort', () => { detached++ })
          observer.reset({ ...session, id }, [], true)
          observer.interaction({ type: 'permission_request', sessionId: id, runId: 'r', seq: 1, requestId: 'p' })
          return { running: true, async respond(requestId, answer) {
            if (requestId !== 'p' || !('decision' in answer)) return false
            observer.resolved(requestId)
            return true
          } }
        },
        workspaces: { async list() { return [{ id: 'w', name: '测试', slug: 'test' }] } },
        sessions: {
          async list() { return [session] }, async get() { return session }, async create() { throw new Error() },
          async messages() { return calls }, async configure() { throw new Error() }, async catalog() { throw new Error() }, async restartMcp() {},
          async fork() { throw new Error() }, async rewind() { return { remainingMessages: 0 } },
        },
        runs, async close() { closed++; await runs.shutdown() },
      }
    },
  })
  try {
    const seen: string[] = []
    const client = await attachTerminal(configDir, () => {}, id => { seen.push(id); delivered() })
    expect(await client.sessions.list()).toHaveLength(1)
    expect(await client.sessions.get('s')).not.toHaveProperty('piSessionFile')
    await client.sessions.messages('s')
    notify('other'); notify('s'); await changed
    expect(seen).toEqual(['s'])
    const controller = new AbortController()
    const observed: string[] = []
    const done = Promise.withResolvers<void>()
    const watcher = await client.follow!('s', {
      reset(meta) { observed.push(meta.id, String(meta.piSessionFile)) }, metadata() {}, started() {},
      message(text) { observed.push(String(text)) }, interaction(event) { observed.push(event.requestId!) },
      resolved(id) { observed.push(`resolved:${id}`) }, finished(status) { observed.push(status); done.resolve() },
      failed(error) { done.reject(error) },
    }, controller.signal)
    expect(watcher.running).toBeTrue()
    expect(await watcher.respond('p', { decision: 'deny' })).toBeTrue()
    follower.message('流式回复')
    follower.finished('completed')
    await done.promise
    expect(observed).toEqual(['s', 'undefined', 'p', 'resolved:p', '流式回复', 'completed'])
    expect(watcher.running).toBeFalse()
    controller.abort()
    expect(await watcher.respond('p', { decision: 'allow' })).toBeFalse()
    const run = await client.runs.start({ sessionId: 's', prompt: '你好', requestId: '1' })
    const events = []
    for await (const event of run.events) events.push(event.type)
    expect(events).toContain('run_started')
    expect((await run.result()).status).toBe('completed')
    await client.close()
    const next = await attachTerminal(configDir, () => {}, () => {})
    expect(await next.sessions.messages('s')).toEqual(['你好'])
    const active = await next.runs.start({ sessionId: 's', prompt: '等待', requestId: '2' })
    await active.cancel()
    expect((await active.result()).status).toBe('stopped')
    await next.close()
    expect(closed).toBe(2)
    expect(detached).toBe(1)
  } finally { await stop() }
}))
