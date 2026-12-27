import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireCoreExecutionLock, publishLocalCoreOwner } from '@profer/session-store/execution-lock'
import { assertRunMode, selectRunHost } from './run-core'

const entry = join(import.meta.dir, '../index.ts')

/** 真实子进程跑 CLI（隔离 HOME / 配置根，不读真实配置，不联网）。异步：同进程还跑着 loopback 夹具服务器。 */
async function cli(root: string, args: string[], env: Record<string, string> = {}, withConfigDir = true) {
  const child = Bun.spawn({
    cmd: [process.execPath, '--no-env-file', entry, ...args, ...(withConfigDir ? ['--config-dir', root] : [])],
    env: { PATH: process.env.PATH ?? '', HOME: root, ...env },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()])
  return { code, stdout, stderr, exitCode: code }
}

function readdirSafe(path: string): string[] {
  try { return readdirSync(path) } catch { return [] }
}

test('Given --local 与 --core Then 互斥报错，各自单用都不报错', () => {
  expect(() => assertRunMode({ local: true, core: true })).toThrow('--local 与 --core 不能同时使用')
  expect(assertRunMode({ local: true })).toEqual({ explicitCore: false, local: true })
  expect(assertRunMode({ core: true })).toEqual({ explicitCore: true, local: false })
  expect(assertRunMode({})).toEqual({ explicitCore: false, local: false })
})

test('--core / --local 只接受布尔形式（带值报用法错误）', () => {
  expect(() => assertRunMode({ core: 'yes' })).toThrow('--core 不接受参数')
  expect(() => assertRunMode({ local: '1' })).toThrow('--local 不接受参数')
})

test('默认会话根与 TUI / 桌面 / 既有 run 用的是同一个 resolveConfigDir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-cli-run-core-'))
  try {
    const host = await selectRunHost({ args: { flags: {}, positionals: [] }, pathOpts: { configDir: root }, json: false })
    expect(host).toEqual({ kind: 'sdk', configDir: root, channelDir: root })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('无 owner 时默认 run 不冷启 Core：自动退到进程内 SDK（无需 --local）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-cli-run-core-'))
  try {
    // 未配置渠道的 SDK 宿主会明确拒绝；旧行为则会先去 spawn/连接 profer-core（报“未找到 profer-core”）。
    const result = await cli(root, ['run', '-p', '你好', '--json'])
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).not.toContain('未找到 profer-core')
    // 默认路径已经落到 SDK 宿主：它按既有根登记工作区目录，不建新根。
    expect(readdirSafe(root)).toContain('agent-workspaces.json')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test.skipIf(!['darwin', 'linux'].includes(process.platform))('已有同根 owner 时默认 run 继续走旧 Core（不换道）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-cli-run-core-'))
  const release = acquireCoreExecutionLock(root)
  const session = { id: 'session-1', workspaceId: 'project', updatedAt: 1, agentRuntime: 'pi' as const }
  const seen: string[] = []
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  const write = (value: unknown) => stream?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`))
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: async req => {
      if (req.headers.get('authorization') !== 'Bearer fixture-owner') return new Response(null, { status: 401 })
      const path = new URL(req.url).pathname
      seen.push(`${req.method} ${path}`)
      switch (path) {
        case '/identity': return Response.json({ coreId: 'fixture', protocolVersion: 1 })
        case '/workspaces': return Response.json({ workspaces: [{ id: 'project', slug: 'project', rootPath: realpathSync(root) }] })
        case '/channels': return Response.json({ channels: [{ id: 'chosen', provider: 'deepseek', models: [{ id: 'flash', enabled: true }] }] })
        case `/sessions/${session.id}/detail`: return Response.json({ session, active: false })
        case `/sessions/${session.id}/events`:
          return new Response(new ReadableStream<Uint8Array>({ start(controller) {
            stream = controller
            write({ type: 'ready', sessionId: session.id })
          } }), { headers: { 'content-type': 'text/event-stream' } })
        case `/sessions/${session.id}/messages`: {
          if (req.method === 'GET') return Response.json({ messages: [] })
          const body = await req.json() as { context: { trigger: { id: string } } }
          write({ type: 'runtime', sessionId: session.id, payload: { type: 'runtime_started', triggerId: body.context.trigger.id, runId: 'run-1' } })
          write({ type: 'runtime', sessionId: session.id, payload: { type: 'message', runId: 'run-1', message: { type: 'assistant', uuid: 'm1', message: { content: [{ type: 'text', text: 'core reply' }] } } } })
          write({ type: 'runtime', sessionId: session.id, payload: { type: 'runtime_finished', runId: 'run-1', outcome: { status: 'completed' } } })
          return Response.json({ accepted: true }, { status: 202 })
        }
        default: return new Response(null, { status: 404 })
      }
    },
  })
  const remove = publishLocalCoreOwner(root, { version: 1, port: server.port!, pid: process.pid, coreId: 'fixture', token: 'fixture-owner' })
  try {
    const result = await cli(root, ['run', '--resume', session.id, '-p', '你好', '--json'])
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'completed', text: 'core reply' })
    expect(seen).toContain('GET /identity')
  } finally { server.stop(true); remove(); release(); rmSync(root, { recursive: true, force: true }) }
}, 30_000)

test('已有 owner 但身份/权限不符：错误必须抛出，不能被静默当成“无 owner”而改走 SDK', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-cli-run-core-'))
  const release = acquireCoreExecutionLock(root)
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 401 }) })
  const remove = publishLocalCoreOwner(root, { version: 1, port: server.port!, pid: process.pid, coreId: 'fixture', token: 'fixture-owner' })
  try {
    const ctx = { args: { positionals: [], flags: { print: '你好' } }, pathOpts: { configDir: root }, json: false }
    await expect(selectRunHost(ctx)).rejects.toThrow()
    const result = await cli(root, ['run', '-p', '你好', '--json'])
    expect(result.exitCode).not.toBe(0)
    // 没有退到 SDK（SDK 会要求渠道）；错误来自本机 Core 鉴权。
    expect(result.stderr).not.toContain('找不到已启用的渠道')
  } finally { server.stop(true); remove(); release(); rmSync(root, { recursive: true, force: true }) }
}, 30_000)

test('显式 --core 仍保留 autoStart：指定的程序不存在时报告原路径', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-cli-run-core-'))
  try {
    const result = await cli(root, ['run', '--core', '-p', '你好', '--json'], { PROFER_CORE_BIN: join(root, 'missing-core') })
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('missing-core')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('--local 仍要求显式 --config-dir（不隐式用默认根），且不接受 --continue', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-cli-run-core-'))
  try {
    const conflict = await cli(root, ['run', '--local', '--continue', '-p', 'hi'])
    expect(conflict.exitCode).toBe(2)
    expect(conflict.stderr).toContain('--continue')
    const noRoot = await cli(root, ['run', '--local', '-p', 'hi'], {}, false)
    expect(noRoot.exitCode).toBe(2)
    expect(noRoot.stderr).toContain('--config-dir')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('帮助里 run 的 usage 含 --core 与 --local', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-cli-run-core-'))
  try {
    const help = await cli(root, ['--help'], {}, false)
    expect(help.stderr).toContain('--core')
    expect(help.stderr).toContain('--local')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
