/**
 * T09 · `profer rpc` 的隔离集成测试（B3）。
 *
 * 目标：在不启动 Core、不触碰桌面、不访问真实用户数据与线上模型的前提下，
 * 验证双向 JSONL 的协议行为：分片、多帧、错误帧、慢读、EOF、首轮订阅后立即完成、
 * 审批 / 提问 / 取消、关联 ID、runId 精确取消与关闭收尾。
 *
 * 夹具：真实 `RpcSession` + 真实 `LineReader`（apps/cli/src/rpc-frames.ts），
 * 宿主用可注入的假实现（满足 RpcHostApp 接口），不启动任何执行链。
 * 装配就绪后，真实客户端脚本（见文末注释）用同一份帧协议跑真宿主。
 */

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LineReader, parseLine, wireOf, type RpcFrame } from '../apps/cli/src/rpc-frames'
import { RPC_PROTOCOL_VERSION, createRpcSession, type RpcHostApp, type RpcHostRun, type RpcSession } from '../apps/cli/src/rpc-session'

type Written = { id?: string; result?: unknown; error?: { code: string; message: string }; event?: string; data?: any }

/** 一个可控的假 run：手工推事件、手工结算。 */
function makeFakeRun(runId: string, sessionId: string, options: { interactive?: boolean } = {}) {
  const queue: unknown[] = []
  const waiters: Array<() => void> = []
  let settled = false
  let resolveResult!: (value: { sessionId: string; runId: string; status: string; text: string; error?: string }) => void
  const resultPromise = new Promise<{ sessionId: string; runId: string; status: string; text: string; error?: string }>(
    (resolve) => { resolveResult = resolve },
  )
  let seq = 0
  const push = (event: { type: string; requestId?: string; data?: unknown }) => {
    queue.push({ ...event, sessionId, runId, seq: ++seq })
    for (const wake of waiters.splice(0)) wake()
  }
  const run: RpcHostRun = {
    runId,
    sessionId,
    events: {
      async *[Symbol.asyncIterator]() {
        let cursor = 0
        while (true) {
          while (cursor < queue.length) yield queue[cursor++] as never
          if (settled) return
          await new Promise<void>((resolve) => waiters.push(resolve))
        }
      },
    },
    respond: async () => true,
    cancel: async () => {
      settled = true
      for (const wake of waiters.splice(0)) wake()
      resolveResult({ sessionId, runId, status: 'stopped', text: '' })
    },
    result: () => resultPromise,
  }
  return {
    run,
    push,
    finish: (status: string, text: string) => {
      settled = true
      for (const wake of waiters.splice(0)) wake()
      resolveResult({ sessionId, runId, status, text })
    },
  }
}

interface Fixture {
  session: RpcSession
  frames: Written[]
  runs: Map<string, ReturnType<typeof makeFakeRun>>
  app: RpcHostApp
  feed(line: string | Uint8Array): Promise<void>
  end(): Promise<void>
  waitFor(predicate: (frame: Written) => boolean, timeoutMs?: number): Promise<Written>
}

function createFixture(options: { interactive?: boolean; openError?: Error } = {}): Fixture {
  const frames: Written[] = []
  const runs = new Map<string, ReturnType<typeof makeFakeRun>>()
  const listeners: Array<() => void> = []
  const notify = () => { for (const wake of listeners.splice(0)) wake() }

  const app: RpcHostApp = {
    workspaces: {
      list: async () => [{ id: 'ws-1', name: 'fixture' }],
      createManaged: async (name: string) => ({ id: `ws-${name}`, name }),
    },
    sessions: {
      create: async (input: unknown) => ({ id: 'sess-1', ...(input as object) }),
      get: async (sessionId: string) => ({ id: sessionId }),
      messages: async (sessionId: string) => [{ role: 'user', sessionId }],
    },
    runs: {
      start: async ({ sessionId, prompt, requestId }) => {
        const fake = makeFakeRun(`run-${runs.size + 1}`, sessionId, options)
        runs.set(fake.run.runId, fake)
        // 首帧：run_started（与真实 run 服务一致，先注册后启动）。
        fake.push({ type: 'run_started' })
        return fake.run
      },
      get: async (runId: string) => runs.get(runId)?.run,
    },
    close: async () => { /* fixture 无资源 */ },
  }

  const session = createRpcSession(
    {
      configDir: '/tmp/fixture-config',
      openHost: async (_configDir, _options) => {
        if (options.openError) throw options.openError
        return app
      },
      handshakeTimeoutMs: 0,
      diagnose: () => {},
    },
    (frame: RpcFrame) => {
      frames.push(wireOf(frame) as Written)
      notify()
    },
  )

  return {
    session,
    frames,
    runs,
    app,
    feed: async (line) => { await session.feed(typeof line === 'string' ? line : line) },
    end: () => session.end(),
    waitFor: (predicate, timeoutMs = 2000) =>
      new Promise<Written>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const check = () => {
          const hit = frames.find(predicate)
          if (!hit) return false
          if (timer) clearTimeout(timer)
          resolve(hit)
          return true
        }
        if (check()) return
        timer = setTimeout(() => reject(new Error('waitFor 超时')), timeoutMs)
        // notify() 会清空监听列表，未命中的等待必须重新挂上。
        const wake = () => { if (!check()) listeners.push(wake) }
        listeners.push(wake)
      }),
  }
}

const hello = (id = 'h1', version = RPC_PROTOCOL_VERSION) =>
  JSON.stringify({ id, method: 'hello', params: { protocolVersion: version, capabilities: ['interactive'] } }) + '\n'

describe('T09 · 帧编解码', () => {
  test('分片：一条记录跨多个 chunk 才成帧', () => {
    const reader = new LineReader()
    const line = JSON.stringify({ id: '1', method: 'hello', params: {} }) + '\n'
    expect(reader.push(line.slice(0, 10))).toHaveLength(0)
    expect(reader.push(line.slice(10, 20))).toHaveLength(0)
    const events = reader.push(line.slice(20))
    expect(events).toHaveLength(1)
    expect(events[0]!.kind).toBe('line')
    const parsed = (events[0] as { kind: 'line'; parsed: { ok: true; frame: RpcFrame } }).parsed
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.frame).toMatchObject({ kind: 'request', id: '1', method: 'hello' })
  })

  test('多帧：一个 chunk 内的多条记录逐条派发', () => {
    const reader = new LineReader()
    const chunk = ['{"id":"a","method":"hello","params":{}}', '{"id":"b","method":"close"}'].join('\n') + '\n'
    const events = reader.push(chunk)
    expect(events).toHaveLength(2)
    expect(events.map(e => (e as { parsed: { frame: RpcFrame } }).parsed.frame.id)).toEqual(['a', 'b'])
  })

  test('错误帧：非法 JSON / 非对象 / 无 id 请求 → 可关联的 error', () => {
    expect(parseLine('{not json')).toMatchObject({ ok: false })
    const bad = parseLine('{not json') as { ok: false; error: { code: string } }
    expect(bad.error.code).toBe('invalid_json')
    const arr = parseLine('[]') as { ok: false; error: { code: string } }
    expect(arr.error.code).toBe('invalid_frame')
    const noId = parseLine('{"method":"hello"}') as { ok: false; error: { code: string } }
    expect(noId.error.code).toBe('invalid_frame')
  })

  test('EOF：残行判错并结束', () => {
    const reader = new LineReader()
    expect(reader.push('{"id":"x","method":"hello"')).toHaveLength(0)
    const events = reader.end()
    expect(events[0]).toMatchObject({ kind: 'line', parsed: { ok: false } })
    expect(events.at(-1)).toEqual({ kind: 'eof' })
  })

  test('有界：单行超限判错并丢弃该行', () => {
    const reader = new LineReader({ maxLineBytes: 16 })
    // 超限在换行到来前就触发（推送不含换行的超长片段）。
    const events = reader.push('x'.repeat(64))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'line', parsed: { ok: false, error: { code: 'line_too_long' } } })
    // 该行残余到下一个换行为止全部丢弃（不当作记录）。
    expect(reader.push('yyyy\n')).toHaveLength(0)
    expect(reader.push('{"id":"a","method":"hello"}\n')).toHaveLength(1)
  })
})

describe('T09 · 协商与命令关联', () => {
  test('未协商前拒绝命令，hello 之后才放行', async () => {
    const f = createFixture()
    await f.feed(JSON.stringify({ id: 'c1', method: 'workspaces.list' }) + '\n')
    const error = await f.waitFor(x => x.id === 'c1')
    expect(error.error).toMatchObject({ code: 'not_negotiated' })

    await f.feed(hello())
    const ok = await f.waitFor(x => x.id === 'h1')
    expect(ok.result).toMatchObject({ protocolVersion: RPC_PROTOCOL_VERSION })
    expect((ok.result as { capabilities: string[] }).capabilities).toContain('runs.start')
    // 客户端声明了 interactive → 握手回显 interactive: true
    expect((ok.result as { interactive: boolean }).interactive).toBe(true)

    await f.feed(JSON.stringify({ id: 'c2', method: 'workspaces.list' }) + '\n')
    const listed = await f.waitFor(x => x.id === 'c2')
    expect(listed.result).toEqual([{ id: 'ws-1', name: 'fixture' }])
    await f.end()
  })

  test('客户端未声明 interactive → 握手回显 false（不扩权）', async () => {
    const f = createFixture()
    await f.feed(JSON.stringify({ id: 'h1', method: 'hello', params: { protocolVersion: RPC_PROTOCOL_VERSION } }) + '\n')
    const ok = await f.waitFor(x => x.id === 'h1')
    expect((ok.result as { interactive: boolean }).interactive).toBe(false)
    await f.end()
  })

  test('版本不符 → version_unsupported，且不开宿主', async () => {
    const f = createFixture({ openError: new Error('should not open') })
    await f.feed(hello('h1', 999))
    const res = await f.waitFor(x => x.id === 'h1')
    expect(res.error).toMatchObject({ code: 'version_unsupported' })
    await f.end()
  })

  test('未知方法 → unknown_method（不反射任意调度）', async () => {
    const f = createFixture()
    await f.feed(hello())
    await f.waitFor(x => x.id === 'h1')
    await f.feed(JSON.stringify({ id: 'm1', method: 'app.close' }) + '\n')
    const res = await f.waitFor(x => x.id === 'm1')
    expect(res.error).toMatchObject({ code: 'unknown_method' })
    await f.end()
  })

  test('每条命令响应都能按 id 关联；缺参数报 bad_request', async () => {
    const f = createFixture()
    await f.feed(hello())
    await f.waitFor(x => x.id === 'h1')
    await f.feed(JSON.stringify({ id: 's1', method: 'sessions.create', params: { workspaceId: 'ws-1' } }) + '\n')
    await f.feed(JSON.stringify({ id: 's2', method: 'sessions.get' }) + '\n')
    await f.feed(JSON.stringify({ id: 'w1', method: 'workspaces.createManaged', params: { name: 'demo' } }) + '\n')
    const created = await f.waitFor(x => x.id === 's1')
    expect(created.result).toMatchObject({ id: 'sess-1' })
    const missing = await f.waitFor(x => x.id === 's2')
    expect(missing.error).toMatchObject({ code: 'bad_request' })
    const ws = await f.waitFor(x => x.id === 'w1')
    expect(ws.result).toEqual({ id: 'ws-demo', name: 'demo' })
    await f.end()
  })
})

describe('T09 · runs.start / events / 交互 / 取消', () => {
  test('runs.start 立即响应 runId，随后事件以通知推回（首帧不丢）', async () => {
    const f = createFixture()
    await f.feed(hello())
    await f.waitFor(x => x.id === 'h1')
    await f.feed(JSON.stringify({ id: 'r1', method: 'runs.start', params: { sessionId: 'sess-1', prompt: 'hi', requestId: 'req-1' } }) + '\n')
    const started = await f.waitFor(x => x.id === 'r1')
    expect(started.result).toMatchObject({ runId: 'run-1', sessionId: 'sess-1' })

    const first = await f.waitFor(x => x.event === 'event' && x.data?.runId === 'run-1' && x.data?.seq === 1)
    expect(first.data).toMatchObject({ type: 'run_started', sessionId: 'sess-1', runId: 'run-1', seq: 1 })

    // 快读/慢读都由 frames 缓冲：终态后 run_result 一定到达。
    f.runs.get('run-1')!.finish('completed', 'answer')
    const result = await f.waitFor(x => x.event === 'run_result' && x.data?.runId === 'run-1')
    expect(result.data).toMatchObject({ status: 'completed', text: 'answer' })
    await f.end()
  })

  test('审批 / 提问交互请求以事件通知派发，respond 可关联', async () => {
    const f = createFixture()
    await f.feed(hello())
    await f.waitFor(x => x.id === 'h1')
    await f.feed(JSON.stringify({ id: 'r1', method: 'runs.start', params: { sessionId: 'sess-1', prompt: 'p', requestId: 'req-1' } }) + '\n')
    await f.waitFor(x => x.id === 'r1')
    const fake = f.runs.get('run-1')!
    fake.push({ type: 'permission_request', requestId: 'perm-1', data: { tool: 'write' } })
    const perm = await f.waitFor(x => x.event === 'event' && x.data?.type === 'permission_request')
    expect(perm.data).toMatchObject({ requestId: 'perm-1' })

    await f.feed(JSON.stringify({ id: 'a1', method: 'requests.respond', params: { runId: 'run-1', requestId: 'perm-1', answer: { decision: 'allow' } } }) + '\n')
    const answered = await f.waitFor(x => x.id === 'a1')
    expect(answered.result).toEqual({ runId: 'run-1', requestId: 'perm-1', accepted: true })
    // 先结束该轮（事件流耗尽），否则关闭会等待在飞 run 收尾。
    fake.finish('completed', 'done')
    await f.waitFor(x => x.event === 'run_result' && x.data?.runId === 'run-1')
    await f.end()
  })

  test('runs.cancel 精确到 runId：只停指定 run', async () => {
    const f = createFixture()
    await f.feed(hello())
    await f.waitFor(x => x.id === 'h1')
    await f.feed(JSON.stringify({ id: 'r1', method: 'runs.start', params: { sessionId: 'sess-1', prompt: 'p', requestId: 'req-1' } }) + '\n')
    await f.waitFor(x => x.id === 'r1')
    await f.feed(JSON.stringify({ id: 'k1', method: 'runs.cancel', params: { runId: 'run-1' } }) + '\n')
    const cancelled = await f.waitFor(x => x.id === 'k1')
    expect(cancelled.result).toMatchObject({ runId: 'run-1', cancelled: true })
    const result = await f.waitFor(x => x.event === 'run_result' && x.data?.runId === 'run-1')
    expect(result.data).toMatchObject({ status: 'stopped' })

    // 旧取消不能停新一轮：不存在的 runId 直接报 run_missing。
    await f.feed(JSON.stringify({ id: 'k2', method: 'runs.cancel', params: { runId: 'run-99' } }) + '\n')
    const missing = await f.waitFor(x => x.id === 'k2')
    expect(missing.error).toMatchObject({ code: 'run_missing' })
    await f.end()
  })

  test('close 命令：响应后关闭，重复 close 幂等', async () => {
    const f = createFixture()
    await f.feed(hello())
    await f.waitFor(x => x.id === 'h1')
    await f.feed(JSON.stringify({ id: 'x1', method: 'close' }) + '\n')
    const closed = await f.waitFor(x => x.id === 'x1')
    expect(closed.result).toEqual({ closed: true })
    expect(f.session.isClosed).toBe(true)
    await f.session.shutdown('again')
    await f.end()
  })

  test('EOF：等待在飞 run 收尾后关闭', async () => {
    const f = createFixture()
    await f.feed(hello())
    await f.waitFor(x => x.id === 'h1')
    await f.feed(JSON.stringify({ id: 'r1', method: 'runs.start', params: { sessionId: 'sess-1', prompt: 'p', requestId: 'req-1' } }) + '\n')
    await f.waitFor(x => x.id === 'r1')
    const ending = f.end()
    f.runs.get('run-1')!.finish('completed', 'done')
    await ending
    expect(f.session.isClosed).toBe(true)
  })

  test('宿主打开失败 → host_open_failed', async () => {
    const f = createFixture({ openError: new Error('无法打开配置根') })
    await f.feed(hello())
    const res = await f.waitFor(x => x.id === 'h1')
    expect(res.error).toMatchObject({ code: 'host_open_failed' })
    await f.end()
  })

  test('错误帧不中断连接：坏行之后仍能正常处理命令', async () => {
    const f = createFixture()
    await f.feed(hello())
    await f.waitFor(x => x.id === 'h1')
    await f.feed('{broken\n')
    const err = await f.waitFor(x => x.error !== undefined)
    expect(err.error!.code).toBe('invalid_json')
    await f.feed(JSON.stringify({ id: 'w1', method: 'workspaces.list' }) + '\n')
    const ok = await f.waitFor(x => x.id === 'w1')
    expect(ok.result).toEqual([{ id: 'ws-1', name: 'fixture' }])
    await f.end()
  })
})

/**
 * 真实 CLI 入口层：`profer rpc` 的自注册与参数校验（不依赖宿主装配）。
 *
 * 装配（@profer/core-daemon/programmatic-host）就绪前的安全断言：命令已注册为
 * 顶层 `rpc`，且缺 `--config-dir` 时按用法错误拒绝，不会隐式占用桌面默认目录。
 */
describe('T09 · CLI 入口（自注册）', () => {
  test('rpc 注册为顶层命令，usage 要求显式 --config-dir', async () => {
    const { getCommand } = await import('../apps/cli/src/registry')
    await import('../apps/cli/src/commands/rpc')
    const cmd = getCommand('rpc')
    expect(cmd).toBeDefined()
    expect(cmd!.namespace).toBeUndefined()
    expect(cmd!.usage).toContain('--config-dir')
  })

  test('缺 --config-dir 抛 UsageError（不隐式用桌面默认目录）', async () => {
    const { getCommand } = await import('../apps/cli/src/registry')
    await import('../apps/cli/src/commands/rpc')
    const cmd = getCommand('rpc')!
    const { UsageError } = await import('../apps/cli/src/output')
    await expect(
      cmd.run({ args: { positionals: [], flags: {} }, pathOpts: {}, json: false }),
    ).rejects.toBeInstanceOf(UsageError)
  })

  test('位置参数被拒（rpc 只吃 --config-dir）', async () => {
    const { getCommand } = await import('../apps/cli/src/registry')
    await import('../apps/cli/src/commands/rpc')
    const cmd = getCommand('rpc')!
    const { UsageError } = await import('../apps/cli/src/output')
    await expect(
      cmd.run({ args: { positionals: ['extra'], flags: {} }, pathOpts: { configDir: '/tmp/x' }, json: false }),
    ).rejects.toBeInstanceOf(UsageError)
  })
})

/**
 * 真实客户端验证方法（装配就绪后由主会话联调时使用；此处仅留可复跑命令，不自动执行）：
 *
 *   # 终端 A：启动 RPC 宿主（需要 @profer/core-daemon/programmatic-host 与配置根）
 *   PROFER_CORE_CHANNELS_JSON='[{"provider":"anthropic","apiKey":"fixture-only"}]' \
 *     bun apps/cli/src/index.ts rpc --config-dir ./ci-state
 *
 *   # 终端 B：独立客户端（纯 stdin/stdout，不共享进程）
 *   printf '%s\n' \
 *     '{"id":"h","method":"hello","params":{"protocolVersion":1,"capabilities":["interactive"]}}' \
 *     '{"id":"w","method":"workspaces.list"}' \
 *     '{"id":"s","method":"sessions.create","params":{"workspaceId":"<wsId>"}}' \
 *     '{"id":"r","method":"runs.start","params":{"sessionId":"<sid>","prompt":"审查当前项目","requestId":"req-1"}}' \
 *     '{"id":"c","method":"close"}' \
 *     | bun apps/cli/src/index.ts rpc --config-dir ./ci-state
 *
 * 预期：stdout 只有 JSON 记录（响应带 id，事件为 {"event":"event","data":{...seq}}），
 * 诊断在 stderr；对 permission_request 发 requests.respond {decision:'allow'} 后
 * 收到 permission_request_resolved 与 run_result；发 runs.cancel 后收到 run_result
 * status=stopped。EOF 后进程退出、无残留子进程。
 */

/**
 * 真实宿主 + 脚本模型 + 真实 `profer rpc` 命令的离线回环（子进程）。
 *
 * 只替换模型传输（ScriptedTransport），工作区、会话、Pi、工具、权限、写锁、
 * RPC 帧编解码都是真实装配。验证：握手、双向问答（AskUserQuestion）、取消、
 * EOF 收尾、无效输入被拒、事件与 run_result 不重复派发。
 */

const REPO_ROOT = join(import.meta.dir, '..')
const CHANNELS = [{
  id: 'fixture', name: 'offline', provider: 'anthropic' as const, apiKey: 'unused',
  baseUrl: 'http://127.0.0.1:1',
  models: [{ id: 'claude-sonnet-4-5', name: 'fixture', enabled: true }],
}]

/** 子进程夹具：先给真实 ModelRuntime 打上脚本传输，再跑真实 CLI rpc 命令。 */
function writeRpcFixture(dir: string): string {
  const file = join(dir, 'rpc-fixture-entry.ts')
  writeFileSync(file, `
import { ModelRuntime, createScriptedTransport } from ${JSON.stringify(join(REPO_ROOT, 'packages/agent-provider-pi/test/pi-scripted-transport.ts'))}
const turns = JSON.parse(process.env.RPC_FIXTURE_TURNS ?? '[]')
const transport = createScriptedTransport(turns)
const proto = ModelRuntime.prototype as unknown as Record<string, unknown>
const { stream, streamSimple } = proto
proto.stream = proto.streamSimple = (...args: any[]) => transport.streamSimple(...args)
// 模型替换完成后再加载真实 CLI 入口（rpc 命令内部动态 import 真实宿主）。
await import(${JSON.stringify(join(REPO_ROOT, 'apps/cli/src/index.ts'))})
`)
  return file
}

interface RpcChild {
  send(frame: unknown): void
  sendRaw(line: string): void
  lines(): any[]
  waitFor(predicate: (line: any) => boolean, timeoutMs?: number): Promise<any>
  close(): void
  exited: Promise<number>
  stderr(): Promise<string>
}

function spawnRpc(root: string, turns: unknown[], env: Record<string, string> = {}): RpcChild {
  const dir = join(root, 'fixture')
  mkdirSync(dir, { recursive: true })
  const entry = writeRpcFixture(dir)
  const child = Bun.spawn([process.execPath, entry, 'rpc', '--config-dir', root], {
    cwd: REPO_ROOT,
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    env: {
      PATH: process.env.PATH, HOME: root, USERPROFILE: root,
      PROFER_CORE_CHANNELS_JSON: JSON.stringify(CHANNELS),
      RPC_FIXTURE_TURNS: JSON.stringify(turns),
      ...env,
    },
  })
  const seen: any[] = []
  const listeners: Array<() => void> = []
  const notify = () => { for (const w of listeners.splice(0)) w() }
  let buffer = ''
  const pump = (async () => {
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      buffer += new TextDecoder().decode(chunk, { stream: true })
      let nl: number
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1)
        if (!line.trim()) continue
        seen.push(JSON.parse(line)); notify()
      }
    }
  })()
  const stderrPromise = (async () => {
    let text = ''
    for await (const chunk of child.stderr as ReadableStream<Uint8Array>) text += new TextDecoder().decode(chunk, { stream: true })
    return text
  })()
  return {
    send(frame) { child.stdin.write(JSON.stringify(frame) + '\n') },
    sendRaw(line) { child.stdin.write(line + '\n') },
    lines: () => seen,
    waitFor(predicate, timeoutMs = 20_000) {
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const check = () => {
          const hit = seen.find(predicate)
          if (!hit) return false
          if (timer) clearTimeout(timer)
          resolve(hit)
          return true
        }
        if (check()) return
        timer = setTimeout(() => reject(new Error('waitFor timeout')), timeoutMs)
        // 每次被唤醒都重新登记：notify() 会清空监听列表，未命中的等待必须重新挂上。
        const wake = () => { if (!check()) listeners.push(wake) }
        listeners.push(wake)
      })
    },
    close() { child.stdin.end() },
    exited: child.exited as Promise<number>,
    stderr: () => stderrPromise,
  }
}

const HELLO = (caps: string[] = ['interactive']) =>
  ({ id: 'h', method: 'hello', params: { protocolVersion: 1, capabilities: caps } })

describe('T09 · 真实宿主离线回环（子进程）', () => {
  test('握手 → 建工作区/会话 → 一轮完成 → EOF 关闭，事件与 run_result 不重复', async () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-rpc-loopback-'))
    const rpc = spawnRpc(root, [{ textChunks: ['LOOPBACK_OK'] }])
    try {
      rpc.send(HELLO())
      const hello = await rpc.waitFor(l => l.id === 'h')
      expect(hello.result.protocolVersion).toBe(1)
      expect(hello.result.interactive).toBe(true)
      expect(hello.result.capabilities).toContain('runs.start')
      expect(hello.result.capabilities).not.toContain('events') // 未实现的假订阅已删除

      rpc.send({ id: 'w', method: 'workspaces.createManaged', params: { name: 'loopback' } })
      const ws = await rpc.waitFor(l => l.id === 'w')
      expect(ws.result.id).toBeTruthy()

      rpc.send({ id: 's', method: 'sessions.create', params: { workspaceId: ws.result.id } })
      const sess = await rpc.waitFor(l => l.id === 's')
      expect(sess.result.id).toBeTruthy()

      rpc.send({ id: 'r', method: 'runs.start', params: { sessionId: sess.result.id, prompt: 'hi', requestId: 'req-1' } })
      const started = await rpc.waitFor(l => l.id === 'r')
      expect(started.result.runId).toBeTruthy()
      const runId = started.result.runId

      const done = await rpc.waitFor(l => l.event === 'run_result' && l.data?.runId === runId)
      expect(done.data.status).toBe('completed')
      expect(done.data.text).toContain('LOOPBACK_OK')

      // 事件与 run_result 不重复派发：每个 seq 只一次；run_result 只一条。
      const events = rpc.lines().filter(l => l.event === 'event' && l.data?.runId === runId)
      const seqs = events.map(e => e.data.seq)
      expect(new Set(seqs).size).toBe(seqs.length)
      expect(rpc.lines().filter(l => l.event === 'run_result' && l.data?.runId === runId)).toHaveLength(1)
      // 终态事件（run_finished）在事件流里出现一次。
      expect(events.filter(e => e.data.type === 'run_finished')).toHaveLength(1)

      rpc.close()
      expect(await rpc.exited).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  test('双向问答：AskUserQuestion 事件带真实 requestId，respond 后本轮完成', async () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-rpc-ask-'))
    const rpc = spawnRpc(root, [
      { toolCall: { id: 'ask', name: 'AskUserQuestion', arguments: { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] } } },
      { textChunks: ['ANSWERED'] },
    ])
    try {
      rpc.send(HELLO())
      await rpc.waitFor(l => l.id === 'h')
      rpc.send({ id: 'w', method: 'workspaces.createManaged', params: { name: 'ask' } })
      const ws = await rpc.waitFor(l => l.id === 'w')
      rpc.send({ id: 's', method: 'sessions.create', params: { workspaceId: ws.result.id } })
      const sess = await rpc.waitFor(l => l.id === 's')
      rpc.send({ id: 'r', method: 'runs.start', params: { sessionId: sess.result.id, prompt: 'ask me', requestId: 'req-ask' } })
      const started = await rpc.waitFor(l => l.id === 'r')
      const runId = started.result.runId

      const ask = await rpc.waitFor(l => l.event === 'event' && l.data?.type === 'ask_user_request')
      expect(ask.data.runId).toBe(runId)
      expect(typeof ask.data.requestId).toBe('string') // 真实待答 ID 在 event.requestId

      rpc.send({ id: 'a', method: 'requests.respond', params: { runId, requestId: ask.data.requestId, answer: { answers: { 'Which?': 'B' } } } })
      const answered = await rpc.waitFor(l => l.id === 'a')
      expect(answered.result.accepted).toBe(true)

      const done = await rpc.waitFor(l => l.event === 'run_result' && l.data?.runId === runId)
      expect(done.data.status).toBe('completed')
      expect(done.data.text).toContain('ANSWERED')

      rpc.close()
      expect(await rpc.exited).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  test('取消：runs.cancel 停住挂起的一轮，终态 stopped', async () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-rpc-cancel-'))
    const rpc = spawnRpc(root, [{ pending: true }])
    try {
      rpc.send(HELLO())
      await rpc.waitFor(l => l.id === 'h')
      rpc.send({ id: 'w', method: 'workspaces.createManaged', params: { name: 'cancel' } })
      const ws = await rpc.waitFor(l => l.id === 'w')
      rpc.send({ id: 's', method: 'sessions.create', params: { workspaceId: ws.result.id } })
      const sess = await rpc.waitFor(l => l.id === 's')
      rpc.send({ id: 'r', method: 'runs.start', params: { sessionId: sess.result.id, prompt: 'hang', requestId: 'req-hang' } })
      const started = await rpc.waitFor(l => l.id === 'r')
      const runId = started.result.runId
      await rpc.waitFor(l => l.event === 'event' && l.data?.runId === runId && l.data?.type === 'run_started')

      rpc.send({ id: 'k', method: 'runs.cancel', params: { runId } })
      const cancelled = await rpc.waitFor(l => l.id === 'k')
      expect(cancelled.result.cancelled).toBe(true)
      const done = await rpc.waitFor(l => l.event === 'run_result' && l.data?.runId === runId)
      expect(done.data.status).toBe('stopped')

      rpc.close()
      expect(await rpc.exited).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  test('拒绝无效输入：坏 JSON / 未知方法 / 缺参数都回错误帧，不中断连接', async () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-rpc-invalid-'))
    const rpc = spawnRpc(root, [])
    try {
      rpc.send(HELLO())
      await rpc.waitFor(l => l.id === 'h')
      rpc.send({ id: 'bad1', method: 'nope.method' })
      rpc.send({ id: 'bad2', method: 'sessions.get' })
      rpc.send({ id: 'bad3', method: 'workspaces.createManaged', params: { name: '' } })
      // 坏 JSON：直接写原始行
      rpc.sendRaw('{not json')
      expect((await rpc.waitFor(l => l.id === 'bad1')).error.code).toBe('unknown_method')
      expect((await rpc.waitFor(l => l.id === 'bad2')).error.code).toBe('bad_request')
      expect((await rpc.waitFor(l => l.id === 'bad3')).error.code).toBe('bad_request')
      expect((await rpc.waitFor(l => l.error?.code === 'invalid_json')).error.code).toBe('invalid_json')
      // 连接仍可用
      rpc.send({ id: 'ok', method: 'workspaces.list' })
      expect(Array.isArray((await rpc.waitFor(l => l.id === 'ok')).result)).toBe(true)
      rpc.close()
      expect(await rpc.exited).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('T09 · 慢读背压', () => {
  test('写出被背压阻塞时，事件泵不提前拉取下一条', async () => {
    // 一个可控的慢消费者：写请求先挂起，直到 release() 才放行。
    const frames: Written[] = []
    const gates: Array<() => void> = []
    let blocked = 0
    const write = (frame: RpcFrame) => {
      frames.push(wireOf(frame) as Written)
      if (blocked > 0) {
        blocked -= 1
        return new Promise<void>((resolve) => { gates.push(() => resolve()) })
      }
      return undefined
    }
    const run = makeFakeRun('run-slow', 'sess-1')
    const app: RpcHostApp = {
      workspaces: { list: async () => [], createManaged: async (n) => ({ id: n }) },
      sessions: { create: async () => ({}), get: async () => ({}), messages: async () => [] },
      runs: { start: async () => run.run, get: async () => run.run },
      close: async () => {},
    }
    const session = createRpcSession(
      { configDir: '/tmp/slow', openHost: async () => app, handshakeTimeoutMs: 0, diagnose: () => {} },
      write,
    )
    session.begin()
    await session.feed(JSON.stringify({ id: 'h', method: 'hello', params: { protocolVersion: 1 } }) + '\n')
    await session.feed(JSON.stringify({ id: 'r', method: 'runs.start', params: { sessionId: 'sess-1', prompt: 'p', requestId: 'q' } }) + '\n')
    await Bun.sleep(20)
    const eventCount = () => frames.filter(f => f.event === 'event').length
    const before = eventCount()
    // 之后的写出全部被阻塞：第一条（a）写出后挂起，b、c 必须等 drain。
    blocked = 1
    run.push({ type: 'a' })
    run.push({ type: 'b' })
    run.push({ type: 'c' })
    await Bun.sleep(50)
    expect(eventCount()).toBe(before + 1) // 只有 a 被拉取写出；b、c 不提前拉取
    // 放行排空：后续事件继续流出。
    for (let i = 0; i < 5 && gates.length > 0; i++) gates.shift()!()
    await Bun.sleep(50)
    expect(eventCount()).toBeGreaterThanOrEqual(2)
    run.finish('completed', 'x')
    await session.end()
  })
})

describe('T09 · 关闭顺序与有界退出（修复回归）', () => {
  test('挂起的 run 下 EOF 必须在有限时间退出：先 close 宿主再等事件', async () => {
    const frames: Written[] = []
    // 一个永不结束的假 run：只有宿主 close 才能让它收尾（真实宿主行为）。
    let stopHung!: () => void
    const hung = new Promise<void>((resolve) => { stopHung = resolve })
    let closed = false
    const hungRun: RpcHostRun = {
      runId: 'run-hung',
      sessionId: 'sess-1',
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: 'run_started', sessionId: 'sess-1', runId: 'run-hung', seq: 1 }
          // 模型永不产出终态：等宿主 close 才结束。
          await hung
        },
      },
      respond: async () => true,
      cancel: async () => {},
      result: async () => { await hung; return { sessionId: 'sess-1', runId: 'run-hung', status: 'stopped', text: '' } },
    }
    const app: RpcHostApp = {
      workspaces: { list: async () => [], createManaged: async (n) => ({ id: n }) },
      sessions: { create: async () => ({ id: 'sess-1' }), get: async () => ({}), messages: async () => [] },
      runs: { start: async () => hungRun, get: async () => hungRun },
      close: async () => { closed = true; stopHung() }, // 关宿主即停掉运行
    }
    const session = createRpcSession(
      { configDir: '/tmp/hung', openHost: async () => app, handshakeTimeoutMs: 0, diagnose: () => {} },
      (frame: RpcFrame) => { frames.push(wireOf(frame) as Written) },
    )
    session.begin()
    await session.feed(JSON.stringify({ id: 'h', method: 'hello', params: { protocolVersion: 1 } }) + '\n')
    await session.feed(JSON.stringify({ id: 'r', method: 'runs.start', params: { sessionId: 'sess-1', prompt: 'p', requestId: 'q' } }) + '\n')
    // EOF：必须在有限时间内退出（先 close 宿主 → 停掉 hung → 事件流结束）。
    const ended = await Promise.race([
      session.end().then(() => 'ended' as const),
      Bun.sleep(3000).then(() => 'timeout' as const),
    ])
    expect(ended).toBe('ended')
    expect(closed).toBe(true)
    expect(session.isClosed).toBe(true)
  })

  test('close 命令在挂起 run 下也有限时间完成', async () => {
    const frames: Written[] = []
    let stopHung!: () => void
    const hung = new Promise<void>((resolve) => { stopHung = resolve })
    const hungRun: RpcHostRun = {
      runId: 'run-hung2', sessionId: 'sess-1',
      events: { async *[Symbol.asyncIterator]() { yield { type: 'run_started', sessionId: 'sess-1', runId: 'run-hung2', seq: 1 }; await hung } },
      respond: async () => true, cancel: async () => {}, result: async () => { await hung; return { sessionId: 'sess-1', runId: 'run-hung2', status: 'stopped', text: '' } },
    }
    const app: RpcHostApp = {
      workspaces: { list: async () => [], createManaged: async (n) => ({ id: n }) },
      sessions: { create: async () => ({ id: 'sess-1' }), get: async () => ({}), messages: async () => [] },
      runs: { start: async () => hungRun, get: async () => hungRun },
      close: async () => { stopHung() },
    }
    const session = createRpcSession(
      { configDir: '/tmp/hung2', openHost: async () => app, handshakeTimeoutMs: 0, diagnose: () => {} },
      (frame: RpcFrame) => { frames.push(wireOf(frame) as Written) },
    )
    session.begin()
    await session.feed(JSON.stringify({ id: 'h', method: 'hello', params: { protocolVersion: 1 } }) + '\n')
    await session.feed(JSON.stringify({ id: 'r', method: 'runs.start', params: { sessionId: 'sess-1', prompt: 'p', requestId: 'q' } }) + '\n')
    const raced = await Promise.race([
      session.feed(JSON.stringify({ id: 'c', method: 'close' }) + '\n').then(() => 'closed' as const),
      Bun.sleep(3000).then(() => 'timeout' as const),
    ])
    expect(raced).toBe('closed')
    expect(session.isClosed).toBe(true)
  })

  test('关闭失败：shutdownFailed 为真（调用方据此非零退出），不谎称成功', async () => {
    const app: RpcHostApp = {
      workspaces: { list: async () => [], createManaged: async (n) => ({ id: n }) },
      sessions: { create: async () => ({ id: 'sess-1' }), get: async () => ({}), messages: async () => [] },
      runs: { start: async () => { throw new Error('no run') }, get: async () => undefined },
      close: async () => { throw new Error('仍有运行资源未退出，保留写锁') },
    }
    const responses: RpcFrame[] = []
    const session = createRpcSession(
      { configDir: '/tmp/close-fail', openHost: async () => app, handshakeTimeoutMs: 0, diagnose: () => {} },
      frame => { responses.push(frame) },
    )
    session.begin()
    await session.feed(JSON.stringify({ id: 'h', method: 'hello', params: { protocolVersion: 1 } }) + '\n')
    await session.feed(JSON.stringify({ id: 'c', method: 'close' }) + '\n')
    expect(responses.at(-1)).toMatchObject({ id: 'c', kind: 'error', error: { code: 'close_failed' } })
    await session.end()
    expect(session.shutdownFailed).toBe(true)
    expect(session.shutdownError).toContain('保留写锁')
  })

  test('hello 超时后不阻塞读取：openHost 永不返回也能有限时间退出', async () => {
    const session = createRpcSession(
      {
        configDir: '/tmp/hello-timeout',
        // openHost 永不 resolve：模拟写锁/初始化阻塞。
        openHost: () => new Promise<RpcHostApp>(() => {}),
        handshakeTimeoutMs: 50,
        diagnose: () => {},
      },
      () => {},
    )
    session.begin()
    const fed = await Promise.race([
      session.feed(JSON.stringify({ id: 'h', method: 'hello', params: { protocolVersion: 1 } }) + '\n').then(() => 'returned' as const),
      Bun.sleep(3000).then(() => 'blocked' as const),
    ])
    expect(fed).toBe('returned')
    expect(session.isClosed).toBe(true)
  })

  test('runs.cancel 对已结束的 run 不谎称取消成功', async () => {
    const frames: Written[] = []
    const finishedRun: RpcHostRun = {
      runId: 'run-done', sessionId: 'sess-1',
      events: { async *[Symbol.asyncIterator]() { yield { type: 'run_started', sessionId: 'sess-1', runId: 'run-done', seq: 1 } } },
      respond: async () => false,
      cancel: async () => {}, // 已结束，cancel 无效
      result: async () => ({ sessionId: 'sess-1', runId: 'run-done', status: 'completed', text: 'ok' }),
    }
    const app: RpcHostApp = {
      workspaces: { list: async () => [], createManaged: async (n) => ({ id: n }) },
      sessions: { create: async () => ({ id: 'sess-1' }), get: async () => ({}), messages: async () => [] },
      runs: { start: async () => finishedRun, get: async () => finishedRun },
      close: async () => {},
    }
    const session = createRpcSession(
      { configDir: '/tmp/cancel-done', openHost: async () => app, handshakeTimeoutMs: 0, diagnose: () => {} },
      (frame: RpcFrame) => { frames.push(wireOf(frame) as Written) },
    )
    session.begin()
    await session.feed(JSON.stringify({ id: 'h', method: 'hello', params: { protocolVersion: 1 } }) + '\n')
    await session.feed(JSON.stringify({ id: 'r', method: 'runs.start', params: { sessionId: 'sess-1', prompt: 'p', requestId: 'q' } }) + '\n')
    await session.feed(JSON.stringify({ id: 'k', method: 'runs.cancel', params: { runId: 'run-done' } }) + '\n')
    const cancelled = frames.find(f => f.id === 'k')!
    expect(cancelled.result).toMatchObject({ runId: 'run-done', cancelled: false, status: 'completed' })
    await session.end()
  })
})
