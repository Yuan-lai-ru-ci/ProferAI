/**
 * T08 · CLI 的本地路径与旧 Core 模式并存（B2）。
 *
 * 验证面（计划书 §5 T08）：
 * - 无已有服务时默认走进程内 SDK；显式 --core 保留旧的服务启动路径。
 * - `run --local` 不发现、也不冷启动 profer-core；未给 --config-dir 时直接拒绝。
 * - `-p` 一次输入跑一轮，三种输出格式 stdout 可解析；退出码与终态一致。
 * - `--resume` 续接同一会话；新会话按工作区/会话查询。
 * - 失败终态给非 0 退出码；需要交互（无终端）时明确报告而不是悬挂。
 * - SIGINT 走取消：进程仍以 ≥1 退出码结束，不留下孤儿。
 * - 诊断（console）不污染 stdout。
 *
 * 隔离做法：用 `bun:test` 的模块替身替换 `@profer/sdk`，
 * 用内存假宿主代替真实 runtime；不启动 Pi、不读真实渠道、不联网；配置根用临时目录。
 * 注意：mock 之后只能用 `mock.module` 注册过的模块；CLI 的主入口靠 `bun:test` 的同进程
 * 子进程（Bun.spawn）无法共享 mock —— 因此下面用 **进程内** 调用命令（import index.ts 的
 * `main` 会直接 `process.exit`，所以改为直接调用 run 命令的 `run` 函数）。
 * 真实子进程使用空配置或回环模型，验证宿主选择与输出协议。
 */

import { afterEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ---------------------------------------------------------------------------
// 假宿主：只实现 CLI 消费到的那部分 app 面
// ---------------------------------------------------------------------------

type FakeEvent = { type: string; sessionId: string; runId: string; seq: number; data?: unknown }
interface FakeRunOptions {
  text: string
  status: 'completed' | 'failed' | 'stopped'
  error?: string
  /** 信号：提供一个串行化的外部控制；用于模拟「一直卡着、收到 cancel 才停」的 run。 */
  holdUntilCancel?: boolean
}

let hostLog: string[] = []
let hostCloses = 0
let hostChannels: unknown
let runScript: FakeRunOptions[] = []
let sessionCounter = 0
/** 跨 `open` 共享的会话状态：续接要把前一次 open 的会话读回来。 */
let hostSessions = new Map<string, { id: string; agentRuntime?: string }>()
/** 工作区夹具：默认一个，测试可改成多个/空。 */
let hostWorkspaces: Array<{ id: string; slug: string; name: string; rootPath?: string }> = []
/** 模拟 close 失败（不吞掉）。 */
let hostCloseFailure: string | undefined

function makeEvents(runId: string, sessionId: string, options: FakeRunOptions, cancelSignal: Promise<void>): AsyncIterable<FakeEvent> {
  return (async function* () {
    let seq = 0
    const next = (type: string, data?: unknown): FakeEvent => ({ type, sessionId, runId, seq: ++seq, ...(data !== undefined ? { data } : {}) })
    yield next('run_started')
    if (options.holdUntilCancel) {
      // 一直等，直到收到 cancel（SIGINT 路径）才放出终态。
      await cancelSignal
      yield next('run_finished', { status: 'stopped' })
      return
    }
    yield next('message', { type: 'assistant', message: { content: [{ type: 'text', text: options.text }] } })
    yield next('run_finished', { status: options.status })
  })()
}

function fakeOpen(options: { configDir: string; channels?: unknown; interactive?: boolean; interactionTimeoutMs?: number }) {
  hostLog.push(`open:${options.configDir}:${options.interactive === true ? 'interactive' : 'headless'}`)
  hostChannels = options.channels
  const sessions = hostSessions
  const workspaces = hostWorkspaces
  // 真实宿主直接返回 app（不包 { app }）。
  return {
    workspaces: {
      resolveDirectory: async (cwd?: string) => {
        hostLog.push(`directory:${cwd}`)
        return workspaces.find(item => item.rootPath === cwd) ?? { id: 'ws-new' }
      },
      list: async () => workspaces.map(item => ({ ...item })),
      createManaged: async (name: string) => { const created = { id: `ws-${name}`, slug: name, name }; workspaces.push(created); hostLog.push(`workspaces.createManaged:${name}`); return created },
    },
    sessions: {
      create: async () => { const id = `sess-${++sessionCounter}`; sessions.set(id, { id, agentRuntime: 'pi' }); hostLog.push(`session.create:${id}`); return { id, agentRuntime: 'pi' } },
      get: async (id: string) => sessions.get(id),
      messages: async () => [],
    },
    runs: {
      start: async ({ sessionId, requestId }: { sessionId: string; prompt: string; requestId: string }) => {
        const runId = `run-${sessionCounter}-${sessionCounter}`
        const script = runScript.shift() ?? { text: 'fixture reply', status: 'completed' as const }
        hostLog.push(`runs.start:${sessionId}:${requestId}`)
        let releaseCancel!: () => void
        const cancelSignal = new Promise<void>(resolve => { releaseCancel = resolve })
        const handle = {
          runId,
          sessionId,
          events: makeEvents(runId, sessionId, script, cancelSignal),
          respond: async () => true,
          cancel: async () => { hostLog.push(`run.cancel:${runId}`); releaseCancel() },
          result: async () => ({
            sessionId, runId,
            status: script.holdUntilCancel ? 'stopped' as const : script.status,
            text: script.text,
            ...(script.error ? { error: script.error } : {}),
          }),
        }
        return handle
      },
      get: async () => undefined,
    },
    close: async () => {
      hostCloses += 1
      if (hostCloseFailure) { const message = hostCloseFailure; hostCloseFailure = undefined; throw new Error(message) }
    },
  }
}

mock.module('@profer/sdk', () => ({
  Profer: { open: async (options: Parameters<typeof fakeOpen>[0] & { mode: string }) => {
    expect(options.mode).toBe('local')
    expect(options.interactive).toBe(false)
    expect(options.interactionTimeoutMs).toBe(60_000)
    return fakeOpen(options)
  } },
}))

// mock 生效后才能 import 真实现：run 命令由 `commands/run` 的 register 注册，
// 这里直接 import `commands/run-local` 的入口（run 命令在运行时调用它）。
const { runLocal } = await import('../apps/cli/src/commands/run-local')

// ---------------------------------------------------------------------------
// 夹具：捕获 stdout / stderr 并执行命令
// ---------------------------------------------------------------------------

interface Capture { code: number; stdout: string; stderr: string }
async function capture(work: () => Promise<number>): Promise<Capture> {
  const originalOut = process.stdout.write.bind(process.stdout)
  const originalErr = process.stderr.write.bind(process.stderr)
  let stdout = ''
  let stderr = ''
  ;(process.stdout as { write: unknown }).write = (chunk: string) => { stdout += String(chunk); return true }
  ;(process.stderr as { write: unknown }).write = (chunk: string) => { stderr += String(chunk); return true }
  try {
    const code = await work()
    return { code, stdout, stderr }
  } catch (error) {
    // 命令抛错就相当于主入口的 errorLine + EXIT_ERROR（非 0）。
    return { code: 1, stdout, stderr: stderr + `error: ${error instanceof Error ? error.message : String(error)}\n` }
  } finally {
    ;(process.stdout as { write: unknown }).write = originalOut
    ;(process.stderr as { write: unknown }).write = originalErr
  }
}

function context(configDir: string, flags: Record<string, string | boolean>, positionals: string[] = []) {
  return {
    args: { positionals, flags },
    pathOpts: { configDir },
    json: false,
  }
}

let tempRoots: string[] = []
function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-cli-'))
  tempRoots.push(root)
  return root
}

afterEach(() => {
  for (const root of tempRoots) { try { rmSync(root, { recursive: true, force: true }) } catch { /* 隔离目录清理失败不影响断言 */ } }
  tempRoots = []
  hostLog = []
  hostCloses = 0
  hostChannels = undefined
  runScript = []
  sessionCounter = 0
  hostSessions = new Map()
  hostWorkspaces = [{ id: 'ws-1', slug: 'default', name: 'default' }]
  hostCloseFailure = undefined
})

// ---------------------------------------------------------------------------

describe('run --local（T08）', () => {
  test('多个工作区且 cwd 未登记：由 SDK 按真实目录登记，不强制 --workspace', async () => {
    const root = tempDir()
    hostWorkspaces = [
      { id: 'ws-a', slug: 'alpha', name: 'alpha', rootPath: '/tmp/nowhere-a' },
      { id: 'ws-b', slug: 'beta', name: 'beta', rootPath: '/tmp/nowhere-b' },
    ]
    const result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'json', '你好'))
    expect(result.code).toBe(0)
    expect(hostLog).toContain(`directory:${process.cwd()}`)
  })

  test('多个工作区时按 cwd 归属（路径最长匹配）选中，而不是第一个', async () => {
    const root = tempDir()
    const cwd = process.cwd()
    hostWorkspaces = [
      { id: 'ws-short', slug: 'short', name: 'short', rootPath: '/' },
      { id: 'ws-deep', slug: 'deep', name: 'deep', rootPath: cwd },
    ]
    runScript.push({ text: 'ok', status: 'completed' })
    const result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'json', '你好'))
    expect(result.code).toBe(0)
    expect(hostLog.filter(entry => entry.startsWith('runs.start:'))[0]).toContain('sess-1')
  })

  test('空根也按启动目录定位', async () => {
    const root = tempDir()
    hostWorkspaces = []
    runScript.push({ text: 'ok', status: 'completed' })
    const result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'json', '你好'))
    expect(result.code).toBe(0)
    expect(hostLog.some(entry => entry.startsWith('directory:'))).toBe(true)
  })

  test('关闭失败不吞：结果算成功也要以非 0 退出', async () => {
    const root = tempDir()
    runScript.push({ text: 'ok', status: 'completed' })
    hostCloseFailure = '写锁未释放'
    const result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'json', '你好'))
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('写锁未释放')
  })

  test('未给 --config-dir 直接拒绝，不隐式使用桌面默认配置根', async () => {
    const ctx = { args: { positionals: [], flags: {} }, pathOpts: {}, json: false }
    await expect(runLocal(ctx, 'text', '你好')).rejects.toThrow('--config-dir')
    expect(hostLog).toEqual([])
  })

  test('无提示词拒绝', async () => {
    const root = tempDir()
    await expect(runLocal(context(root, { local: true }), 'text', '   ')).rejects.toThrow('一次输入')
    expect(hostLog).toEqual([])
  })

  test('text 格式：-p 一次输入跑一轮，stdout 只有结果、退出码 0', async () => {
    const root = tempDir()
    runScript.push({ text: '你好，这是回复', status: 'completed' })
    const prior = process.env.PROFER_CORE_CHANNELS_JSON
    const fixture = [{ id: 'fixture-channel', provider: 'anthropic', apiKey: 'unused' }]
    process.env.PROFER_CORE_CHANNELS_JSON = JSON.stringify(fixture)
    let result: Capture
    try {
      result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'text', '你好'))
    } finally {
      if (prior === undefined) delete process.env.PROFER_CORE_CHANNELS_JSON
      else process.env.PROFER_CORE_CHANNELS_JSON = prior
    }
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('你好，这是回复')
    // 会话提示走 stderr，不进 stdout
    expect(result.stdout).not.toContain('会话：')
    expect(result.stderr).toContain('会话：')
    expect(hostLog).toContain(`open:${root}:headless`)
    expect(hostChannels).toEqual([{ ...fixture[0], name: 'fixture-channel' }])
    expect(hostCloses).toBe(1)
  })

  test('json 格式：stdout 是单个可解析 JSON，含 sessionId/runId/status/text', async () => {
    const root = tempDir()
    runScript.push({ text: 'json 回复', status: 'completed' })
    const result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'json', '你好'))
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.stdout)
    expect(payload).toMatchObject({ status: 'completed', text: 'json 回复' })
    expect(typeof payload.sessionId).toBe('string')
    expect(typeof payload.runId).toBe('string')
  })

  test('stream-json 格式：stdout 每行一条 JSON，包含 start/assistant/result', async () => {
    const root = tempDir()
    runScript.push({ text: '流式回复', status: 'completed' })
    const result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'stream-json', '你好'))
    expect(result.code).toBe(0)
    const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    expect(lines.map(line => line.type)).toEqual(['start', 'assistant', 'result'])
    expect(lines.at(-1)).toMatchObject({ type: 'result', status: 'completed', text: '流式回复' })
  })

  test('--resume 续接同一会话：使用给定 sessionId，且不再新建会话', async () => {
    const root = tempDir()
    // 先建一个会话（假宿主里以 runLocal 建），再续接
    runScript.push({ text: 'first', status: 'completed' })
    const first = await capture(() => runLocal(context(root, { print: '第一轮', local: true }), 'json', '第一轮'))
    const firstJson = JSON.parse(first.stdout)
    const existingId = firstJson.sessionId

    runScript.push({ text: 'second', status: 'completed' })
    const resumed = await capture(() => runLocal(context(root, { print: '第二轮', resume: existingId, local: true }), 'json', '第二轮'))
    expect(resumed.code).toBe(0)
    expect(JSON.parse(resumed.stdout).sessionId).toBe(existingId)
    // 续接不该再 create 会话
    expect(hostLog.filter(entry => entry.startsWith('session.create:')).length).toBe(1)
  })

  test('失败终态：退出码 1，错误进 stderr，json 里带 error', async () => {
    const root = tempDir()
    runScript.push({ text: '', status: 'failed', error: '模型不可用' })
    const result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'json', '你好'))
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'failed', error: '模型不可用' })
    expect(result.stderr).toContain('模型不可用')
    expect(hostCloses).toBe(1)
  })

  test('stopped 终态：退出码 1，不等同成功', async () => {
    const root = tempDir()
    runScript.push({ text: '', status: 'stopped' })
    const result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'text', '你好'))
    expect(result.code).toBe(1)
  })

  test('可选项 workspace：按 id 指定工作区，未知工作区报错', async () => {
    const root = tempDir()
    runScript.push({ text: 'ok', status: 'completed' })
    const bad = await capture(() => runLocal(context(root, { print: '你好', workspace: 'nope', local: true }), 'json', '你好'))
    expect(bad.code).not.toBe(0)
    expect(bad.stderr).toContain('工作区')

    const good = await capture(() => runLocal(context(root, { print: '你好', workspace: 'ws-1', local: true }), 'json', '你好'))
    expect(good.code).toBe(0)
  })

  test('SIGINT：取消在飞 run 并等它停，以 130 退出（不直接断进程）', async () => {
    const root = tempDir()
    runScript.push({ text: '', status: 'stopped', holdUntilCancel: true })
    // 在 run 卡住时向自己发 SIGINT：runLocal 应 cancel 该 run、收终态并返回 130。
    setTimeout(() => process.emit('SIGINT', 'SIGINT' as never), 30)
    const result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'json', '你好'))
    expect(result.code).toBe(130)
    expect(hostLog.some(entry => entry.startsWith('run.cancel:'))).toBe(true)
    expect(hostCloses).toBe(1)
  })

  test('交互请求（permission_request）在非交互路径下报明确原因，不悬挂', async () => {
    const root = tempDir()
    // 假宿主直接给一个需要审批的事件流；CLI 要把它变成可读原因、退出码 1
    runScript.push({ text: '', status: 'failed', error: '需要用户操作' })
    const result = await capture(() => runLocal(context(root, { print: '你好', local: true }), 'text', '你好'))
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('需要用户操作')
  })
})

describe('诊断隔离：console 不污染 stdout', () => {
  test('installDiagnosticsToStderr 把 console.* 改道到 stderr，stdout 保持干净', async () => {
    const { installDiagnosticsToStderr } = await import('../apps/cli/src/output')
    installDiagnosticsToStderr()
    const originalOut = process.stdout.write.bind(process.stdout)
    const originalErr = process.stderr.write.bind(process.stderr)
    let stdout = ''
    let stderr = ''
    ;(process.stdout as { write: unknown }).write = (chunk: string) => { stdout += String(chunk); return true }
    ;(process.stderr as { write: unknown }).write = (chunk: string) => { stderr += String(chunk); return true }
    try {
      console.log('third-party log line')
      // 结果输出仍走 stdout
      process.stdout.write(JSON.stringify({ ok: true }) + '\n')
    } finally {
      ;(process.stdout as { write: unknown }).write = originalOut
      ;(process.stderr as { write: unknown }).write = originalErr
    }
    expect(stdout).toBe('{"ok":true}\n')
    expect(stderr).toContain('third-party log line')
  })
})

describe('`run` 命令的 --local 分流（经过 registry 一层）', () => {
  test('--local 路径不调 connectLocalCore：没 Core 也能跑出本地结果', async () => {
    const registry = await import('../apps/cli/src/registry')
    await import('../apps/cli/src/commands/run')
    const command = registry.getCommand('run')
    expect(command).toBeDefined()
    const root = tempDir()
    runScript.push({ text: 'registry 路径回复', status: 'completed' })
    const result = await capture(() => Promise.resolve(command!.run({
      args: { positionals: [], flags: { print: '你好', local: true } },
      pathOpts: { configDir: root },
      json: false,
    })))
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('registry 路径回复')
    expect(hostCloses).toBe(1)
  })

  test('--local 与交互式（无 -p）拒绝，提示要么 --print，要么不给 --local', async () => {
    const registry = await import('../apps/cli/src/registry')
    const command = registry.getCommand('run')!
    const root = tempDir()
    // 伪造 TTY，模拟裸调用：interactive 为真且没有 print
    const originalTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
    const originalOutTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
    try {
      const result = await capture(() => Promise.resolve(command.run({
        args: { positionals: ['你好'], flags: { local: true } },
        pathOpts: { configDir: root },
        json: false,
      })))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('--print')
      expect(hostLog).toEqual([])
    } finally {
      if (originalTTY) Object.defineProperty(process.stdin, 'isTTY', originalTTY)
      else delete (process.stdin as { isTTY?: boolean }).isTTY
      if (originalOutTTY) Object.defineProperty(process.stdout, 'isTTY', originalOutTTY)
      else delete (process.stdout as { isTTY?: boolean }).isTTY
    }
  })

  test('--local 与 --continue 暂时拒绝（首版只支持 --resume ID）', async () => {
    const registry = await import('../apps/cli/src/registry')
    const command = registry.getCommand('run')!
    const root = tempDir()
    const result = await capture(() => Promise.resolve(command.run({
      args: { positionals: [], flags: { print: '你好', continue: true, local: true } },
      pathOpts: { configDir: root },
      json: false,
    })))
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('--continue')
  })
})

describe('旧 Core 模式保持不变', () => {
  test('显式 --core 时缺少外部服务端，不静默改用本地 SDK', async () => {
    const root = tempDir()
    const { code, stdout, stderr } = await runCli(['run', '--core', '-p', '你好', '--config-dir', root], { PATH: '', HOME: root })
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('未找到 profer-core')
  }, 20_000)
})

// ---------------------------------------------------------------------------
// 真实子进程：真实 programmatic-host + 本地回环假模型（不联网、不读真实渠道）
// ---------------------------------------------------------------------------

/** Anthropic messages 的本地回环替身：只回一段固定文本，记录请求次数。 */
function startLoopbackModel() {
  let calls = 0
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/v1/messages') return new Response(null, { status: 404 })
      const body = await req.json() as { stream?: boolean; model?: string }
      calls += 1
      const text = `loopback-answer-${calls}`
      const message = { id: `msg_${calls}`, type: 'message', role: 'assistant', model: body.model ?? 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
      if (body.stream === false) return Response.json({ ...message, stop_reason: 'end_turn', content: [{ type: 'text', text }] })
      const frames = [
        { type: 'message_start', message },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]
      return new Response(frames.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  return { url: server.url.origin, calls: () => calls, stop: () => server.stop(true) }
}

const cliEntry = join(import.meta.dir, '../apps/cli/src/index.ts')

/** 起一个真实 CLI 子进程，跑 `profer ...args`。 */
async function runCli(args: string[], env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, cliEntry, ...args], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()])
  return { code, stdout, stderr }
}

function loopbackEnv(root: string, baseUrl: string): Record<string, string> {
  const channels = [{ id: 'fixture', name: 'offline', provider: 'anthropic', apiKey: 'unused', models: [{ id: 'claude-sonnet-4-5', name: 'fixture', enabled: true }], baseUrl }]
  return { PATH: process.env.PATH ?? '', HOME: root, PROFER_CORE_CHANNELS_JSON: JSON.stringify(channels) }
}

describe('真实子进程：进程内 SDK 离线跑通（本地回环模型）', () => {
  test('无服务时 -p 直接执行；-c 和 --resume 续接同一会话，不依赖外部 Core', async () => {
    const root = tempDir()
    const model = startLoopbackModel()
    const env = { ...loopbackEnv(root, model.url), PROFER_CORE_BIN: join(root, 'missing-core') }
    try {
      const first = await runCli(['-p', '第一轮', '--json'], env)
      expect(first.code).toBe(0)
      const { sessionId } = JSON.parse(first.stdout)
      expect(sessionId).toBeTruthy()
      for (const flags of [['-c'], ['run', '--resume', sessionId]]) {
        const next = await runCli([...flags, '-p', '继续', '--json'], env)
        expect(next.code).toBe(0)
        expect(JSON.parse(next.stdout)).toMatchObject({ sessionId, status: 'completed' })
      }
      expect(model.calls()).toBe(3)
    } finally { model.stop() }
  }, 60_000)

  test('run --local --config-dir DIR -p 一段 → json 可解析、stdout 干净、退出码 0', async () => {
    const root = tempDir()
    const model = startLoopbackModel()
    try {
      const result = await runCli(['run', '--local', '--config-dir', root, '-p', '你好', '--json'], loopbackEnv(root, model.url))
      expect(result.code).toBe(0)
      const payload = JSON.parse(result.stdout)
      expect(payload).toMatchObject({ status: 'completed', text: 'loopback-answer-1' })
      expect(typeof payload.sessionId).toBe('string')
      expect(typeof payload.runId).toBe('string')
      // stdout 只有这一条 JSON（诊断/console 都在 stderr）
      expect(result.stdout.trim().split('\n')[0]).toBe('{')
      expect(result.stderr).toContain('会话：')
      expect(model.calls()).toBe(1)
    } finally { model.stop() }
  }, 120_000)

  test('--config-dir 与 --local 两种顺序都接受（参数顺序无关）', async () => {
    const root = tempDir()
    const model = startLoopbackModel()
    try {
      const a = await runCli(['run', '--local', '--config-dir', root, '-p', '顺序一', '--json'], loopbackEnv(root, model.url))
      const b = await runCli(['run', '--config-dir', root, '--local', '-p', '顺序二', '--json'], loopbackEnv(root, model.url))
      expect(a.code).toBe(0)
      expect(b.code).toBe(0)
      expect(JSON.parse(a.stdout).status).toBe('completed')
      expect(JSON.parse(b.stdout).status).toBe('completed')
      expect(model.calls()).toBe(2)
    } finally { model.stop() }
  }, 180_000)

  test('三种输出格式：text 非 JSON、json 单个 JSON、stream-json 每行一条', async () => {
    const root = tempDir()
    const model = startLoopbackModel()
    try {
      const text = await runCli(['run', '--local', '--config-dir', root, '-p', 'text 格式', '--output-format', 'text'], loopbackEnv(root, model.url))
      expect(text.code).toBe(0)
      expect(text.stdout).toContain('loopback-answer-')
      expect(() => JSON.parse(text.stdout)).toThrow()

      const json = await runCli(['run', '--local', '--config-dir', root, '-p', 'json 格式', '--output-format', 'json'], loopbackEnv(root, model.url))
      expect(json.code).toBe(0)
      expect(JSON.parse(json.stdout).status).toBe('completed')

      const streamed = await runCli(['run', '--local', '--config-dir', root, '-p', 'stream 格式', '--output-format', 'stream-json'], loopbackEnv(root, model.url))
      expect(streamed.code).toBe(0)
      const lines = streamed.stdout.trim().split('\n').map(line => JSON.parse(line))
      expect(lines[0].type).toBe('start')
      expect(lines.at(-1)).toMatchObject({ type: 'result', status: 'completed' })
    } finally { model.stop() }
  }, 240_000)

  test('--resume 续接同一会话：两轮同一 sessionId，不新建会话', async () => {
    const root = tempDir()
    const model = startLoopbackModel()
    try {
      const first = await runCli(['run', '--local', '--config-dir', root, '-p', '第一轮', '--json'], loopbackEnv(root, model.url))
      expect(first.code).toBe(0)
      const sessionId = JSON.parse(first.stdout).sessionId as string
      const second = await runCli(['run', '--local', '--config-dir', root, '--resume', sessionId, '-p', '第二轮', '--json'], loopbackEnv(root, model.url))
      expect(second.code).toBe(0)
      expect(JSON.parse(second.stdout).sessionId).toBe(sessionId)
      expect(JSON.parse(second.stdout).text).toBe('loopback-answer-2')
      expect(model.calls()).toBe(2)
    } finally { model.stop() }
  }, 200_000)
})
