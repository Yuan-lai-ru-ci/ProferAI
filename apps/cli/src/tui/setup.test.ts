import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { CoreClient } from '@profer/core-client'
import { acquireCoreExecutionLock, readLocalCoreOwner } from '@profer/session-store/execution-lock'
import { readCoreChannelStore } from '../../../core/src/channel-store'

const cli = join(import.meta.dir, '..', 'index.ts')
const standalone = join(import.meta.dir, 'standalone.ts')
const model = 'deepseek-flash'
const key = 'fixture-local-only'
const testPosix = test.skipIf(process.platform === 'win32')
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'profer-tui-pty-'))
  const dir = join(home, '.profer')
  const env = { HOME: home, PATH: process.env.PATH, TERM: 'xterm-256color', LANG: 'en_US.UTF-8' }
  const inputs: string[] = []
  const histories: string[] = []
  const gate = Promise.withResolvers<void>()
  const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.headers.get('authorization') !== `Bearer ${key}`) return new Response(null, { status: 401 })
    const path = new URL(req.url).pathname
    if (path === '/models') return Response.json({ data: [{ id: 'other-model' }, { id: model }] })
    if (!path.endsWith('/chat/completions')) return new Response(null, { status: 404 })
    const body = await req.json() as { model: string; stream?: boolean; messages: unknown[] }
    if (body.model !== model) return new Response(null, { status: 422 })
    if (!body.stream) return Response.json({ choices: [{ message: { content: '回环验收' } }] })
    inputs.push(JSON.stringify(body.messages.at(-1)))
    histories.push(JSON.stringify(body.messages))
    const stream = [{ role: 'assistant', content: '回环已完成' }, {}].map((delta, index) => 'data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', model, created: 1, choices: [{ index: 0, delta, finish_reason: index ? 'stop' : null }],
    }) + '\n\n').join('')
    if (inputs.at(-1)?.includes('hold-turn')) {
      return new Response(new ReadableStream({ async start(controller) {
        const data = new TextEncoder()
        const first = stream.split('\n\n')[0]!.replace('回环已完成', '实时片段')
        controller.enqueue(data.encode(first + '\n\n'))
        await gate.promise
        if (controller.desiredSize !== null) {
          controller.enqueue(data.encode(stream + 'data: [DONE]\n\n'))
          controller.close()
        }
      } }), { headers: { 'content-type': 'text/event-stream' } })
    }
    return new Response(stream + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  } })
  function open(...args: string[]) { return openAt(home, [process.execPath, '--no-env-file', standalone, 'tui'], ...args) }
  function openAt(cwd: string, entry: string[], ...args: string[]) {
    let output = ''
    const decoder = new TextDecoder()
    const child = Bun.spawn([...entry, ...args], {
      cwd, env, terminal: { cols: 110, rows: 32, data(_, chunk) { output += decoder.decode(chunk, { stream: true }) } },
    })
    const screen = () => stripVTControlCharacters(output)
    return {
      child, screen, raw: () => output,
      send(text: string) { child.terminal!.write(text) },
      async until(text: string, count = 1) {
        const deadline = Date.now() + 10000
        while (screen().split(text).length <= count && Date.now() < deadline && child.exitCode === null) await Bun.sleep(20)
        if (screen().split(text).length <= count) throw new Error(`未出现 ${text}：${screen().slice(-600)}`)
      },
      async close() {
        if (child.exitCode === null) child.kill('SIGTERM')
        await child.exited
        child.terminal?.close()
      },
    }
  }
  async function command(args: string[], stdin = '') {
    const proc = Bun.spawn([process.execPath, '--no-env-file', cli, ...args, '--config-dir', dir, '--json'], {
      env, cwd: home, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    })
    // Linux 上短输入也要等管道写完再发 EOF，避免子进程读到空行。
    if (stdin) {
      proc.stdin.write(stdin)
      await proc.stdin.flush()
    }
    proc.stdin.end()
    const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
    expect(stdout + stderr).not.toContain(key)
    return { code, stdout, stderr }
  }
  return { home, dir, env, inputs, histories, open, openAt, command, gate, url: provider.url.origin,
    dispose() { gate.resolve(); provider.stop(true); rmSync(home, { recursive: true, force: true }) } }
}

testPosix('裸 tui：错误 Key 不落盘，重试后选择目录内 Flash，实际发送并重启', async () => {
  const f = fixture()
  const credentialDir = join(f.home, '.profer-tui')
  const tty = f.open()
  try {
    await tty.until('供应商 [DeepSeek]')
    tty.send('\r')
    await tty.until('服务地址')
    tty.send(f.url + '\r')
    await tty.until('API Key（输入隐藏）')
    tty.send('fixture-bad-key\r')
    await tty.until('回车重新输入')
    expect(tty.screen()).toContain('401')
    expect(tty.screen()).not.toContain('fixture-bad-key')
    expect(existsSync(join(credentialDir, 'channels.enc.json'))).toBe(false)
    tty.send('\r')
    await tty.until('API Key（输入隐藏）：', 2)
    tty.send(key + '\r')
    await tty.until('模型编号或 ID')
    tty.send('deepseek-chat\r')
    await tty.until('没有这一项')
    expect(existsSync(join(credentialDir, 'channels.enc.json'))).toBe(false)
    tty.send('\r')
    await tty.until('就绪')
    expect(tty.screen()).not.toContain(key)
    expect(readCoreChannelStore(credentialDir)[0]?.models?.[0]?.id).toBe(model)
    expect(readFileSync(join(credentialDir, 'channels.enc.json'), 'utf8')).not.toContain(key)
    expect(existsSync(join(f.dir, 'channels.enc.json'))).toBe(false)
    expect(existsSync(join(credentialDir, 'tui-prefs.json'))).toBe(true)
    tty.send('你好\r')
    await tty.until('回环已完成')
    await tty.until('● 已完成')
    expect(f.inputs).toHaveLength(1)
    tty.send('\x03')
    expect(await tty.child.exited).toBe(0)
    expect(existsSync(join(f.dir, '.core-execution-lock'))).toBe(false)
    const again = f.open('-c')
    try {
      await again.until('就绪')
      expect(again.screen()).toContain('本地 SDK')
      again.send('接着上一轮\r')
      await again.until('● 已完成')
      expect(f.histories).toHaveLength(2)
      expect(f.histories[1]).toContain('你好')
      expect(f.histories[1]).toContain('回环已完成')
      expect(again.screen()).toContain(model)
      expect(again.screen()).not.toContain('首次配置')
    } finally { await again.close() }
    expect(existsSync(join(f.dir, '.core-execution-lock'))).toBe(false)
  } finally { await tty.close(); f.dispose() }
}, 30000)

testPosix('配置命令冷启动无需守护进程；错误模型拒绝写入，首次打开/初始化失败均不残留锁', async () => {
  const f = fixture()
  const add = ['channel', 'add', '--provider', 'deepseek', '--name', 'fixture', '--base-url', f.url, '--model']
  try {
    const list = await f.command(['channel', 'list'])
    expect(list.stdout.trim()).toBe('[]')
    const invalid = await f.command([...add, 'deepseek-chat'], key)
    expect(invalid.code).not.toBe(0)
    expect(invalid.stderr).toContain(model)
    expect(existsSync(join(f.dir, 'channels.enc.json'))).toBe(false)
    expect(existsSync(join(f.dir, '.core-execution-lock'))).toBe(false)
    const added = await f.command([...add, model], key)
    expect(added.code).toBe(0)
    const id = JSON.parse(added.stdout).id
    expect((await f.command(['channel', 'rotate-key', id], 'wrong')).code).not.toBe(0)
    expect(readCoreChannelStore(f.dir)[0]?.apiKey === key).toBe(true)
    expect(existsSync(join(f.dir, '.core-execution-lock'))).toBe(false)
    const bad = f.open('--workspace', 'absent')
    try { expect(await bad.child.exited).not.toBe(0) } finally { await bad.close() }
    expect(existsSync(join(f.dir, '.core-execution-lock'))).toBe(false)
    const tty = f.open()
    try { await tty.until('就绪') } finally { await tty.close() }
  } finally { f.dispose() }
}, 30000)

testPosix('run 带首条输入进入交互终端，首条只发一次并可在原会话追问', async () => {
  const f = fixture()
  const entry = process.env.PROFER_CLI_TEST_BINARY ? [process.env.PROFER_CLI_TEST_BINARY] : [process.execPath, '--no-env-file', cli]
  try {
    expect((await f.command(['channel', 'add', '--provider', 'deepseek', '--name', 'fixture', '--base-url', f.url, '--model', model], key)).code).toBe(0)
    const tty = f.openAt(f.home, entry, 'run', '首条输入')
    try {
      await tty.until('● 已完成')
      expect(f.inputs).toHaveLength(1)
      expect(f.inputs[0]).toContain('首条输入')
      tty.send('继续追问\r')
      await tty.until('回环已完成', 2)
      expect(f.histories).toHaveLength(2)
      expect(f.histories[1]).toContain('首条输入')
      expect(f.inputs[1]).toContain('继续追问')
      expect(existsSync(join(f.dir, '.core-owner.json'))).toBe(false)
    } finally { await tty.close() }
  } finally { f.dispose() }
}, 30_000)

testPosix('已有独立 Core：配置、终端运行、退出均复用同一 owner', async () => {
  const f = fixture()
  const owner = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../../../core/src/index.ts'), '--desktop-independent', '--config-dir', f.dir],
    { env: f.env, cwd: f.home, stdout: 'ignore', stderr: 'pipe' })
  try {
    for (let n = 0; n < 300 && !existsSync(join(f.dir, '.core-owner.json')); n++) await Bun.sleep(20)
    expect(readLocalCoreOwner(f.dir).pid).toBe(owner.pid)
    const added = await f.command(['channel', 'add', '--provider', 'deepseek', '--name', 'fixture', '--base-url', f.url, '--model', model], key)
    expect(added.code).toBe(0)
    const tty = f.open()
    try {
      await tty.until('就绪')
      tty.send('你好\r')
      await tty.until('回环已完成')
      await tty.until('● 已完成')
      tty.send('\x03')
      expect(await tty.child.exited).toBe(0)
    } finally { await tty.close() }
    expect(readLocalCoreOwner(f.dir).pid).toBe(owner.pid)
    expect(f.inputs).toHaveLength(1)
  } finally {
    if (owner.exitCode === null) owner.kill('SIGTERM')
    await owner.exited
    f.dispose()
  }
}, 30000)


testPosix('真终端：/he Tab、@src/ Tab、中文多行和粘贴，只有最终 Enter 发请求', async () => {
  const f = fixture()
  try {
    mkdirSync(join(f.home, 'src'))
    writeFileSync(join(f.home, 'src/main.ts'), 'fixture')
    const added = await f.command(['channel', 'add', '--provider', 'deepseek', '--name', 'fixture', '--base-url', f.url, '--model', model], key)
    expect(added.code).toBe(0)
    const tty = f.open()
    try {
      await tty.until('就绪')
      tty.send('/he\t')
      await tty.until('› /help')
      tty.send('\r')
      await tty.until('续接此会话')
      tty.send('阅读 @src/\t')
      await tty.until('› 阅读 @src/main.ts')
      tty.send('\n')
      tty.send('\x1b[200~第二行\r\n第三行\x1b[201~')
      await tty.until('第三行')
      expect(f.inputs).toHaveLength(0)
      tty.send('\r')
      await tty.until('● 已完成')
      expect(f.inputs).toHaveLength(1)
      expect(f.inputs[0]).toContain('阅读 @src/main.ts\\n第二行\\n第三行')
    } finally { await tty.close() }
  } finally { f.dispose() }
}, 25000)

testPosix('向导隐藏输入时 Ctrl+C 取消，不保存且释放配置锁', async () => {
  const f = fixture()
  const tty = f.open()
  try {
    await tty.until('供应商 [DeepSeek]')
    tty.send('\r')
    await tty.until('服务地址')
    tty.send('\r')
    await tty.until('API Key（输入隐藏）')
    tty.send('\x03')
    expect(await tty.child.exited).not.toBe(0)
    expect(existsSync(join(f.dir, 'channels.enc.json'))).toBe(false)
    expect(existsSync(join(f.dir, '.core-execution-lock'))).toBe(false)
  } finally { await tty.close(); f.dispose() }
}, 12000)


testPosix('同一 Core：桌面创建、TUI 续接、桌面回发；重启前后重复提交不再调用 Pi', async () => {
  const f = fixture()
  const launch = () => Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../../../core/src/index.ts'), '--desktop-independent', '--config-dir', f.dir],
    { env: f.env, cwd: f.home, stdout: 'ignore', stderr: 'pipe' })
  let owner = launch()
  let desktop: CoreClient | undefined
  try {
    for (let n = 0; n < 300 && !existsSync(join(f.dir, '.core-owner.json')); n++) await Bun.sleep(20)
    const { port, token } = readLocalCoreOwner(f.dir)
    desktop = new CoreClient({ baseUrl: `http://127.0.0.1:${port}`, token, recoverEvents: true })
    await desktop.connect()
    const channel = await desktop.createChannel({ provider: 'deepseek', name: 'fixture', baseUrl: f.url, apiKey: key,
      models: [{ id: model, name: model, enabled: true }], enabled: true })
    const workspaceId = (await desktop.listWorkspaces())[0]!.id
    const session = await desktop.createSession({ useCoreDefaults: true, workspaceId, channelId: channel.id, modelId: model })
    const terminalIds: string[] = []
    const uuid = crypto.randomUUID()
    desktop.addEventListener(frame => {
      const { event } = frame.payload as { event?: { type: string; runId: string } }
      if (frame.sessionId === session.id && event?.type === 'run_completed') terminalIds.push(event.runId)
    })
    const tty = f.open('--resume', session.id)
    try {
      await tty.until('就绪')
      tty.send('终端第一轮标记\r')
      await tty.until('● 已完成')
      expect(terminalIds).toHaveLength(1)
      expect(JSON.stringify(await desktop.getMessages(session.id))).toContain('终端第一轮标记')
      const submit = () => desktop!.sendMessage(session.id, '桌面第二轮标记', { uuid })
      const [first, repeated] = await Promise.all([submit(), submit()])
      expect(first.accepted).toBe(true)
      expect(typeof first.runId).toBe('string')
      expect(repeated.runId).toBe(first.runId)
      await tty.until('桌面第二轮标记')
      await tty.until('2 轮  ·  ')
      // 收到用户消息即显示新轮次，不再把轮次增加误当成运行完成。
      await tty.until('其他客户端已完成')
      expect((await submit()).runId).toBe(first.runId)
      expect(f.histories[1]).toContain('终端第一轮标记')
      expect(terminalIds).toHaveLength(2)
      expect(terminalIds[1]).toBe(first.runId)
      expect(terminalIds[0]).not.toBe(first.runId)
      tty.send('终端第三轮标记\r')
      await tty.until('3 轮  ·  ')
      await tty.until('● 已完成', 2)
      expect(f.histories[2]).toContain('桌面第二轮标记')
      expect(f.inputs).toHaveLength(3)
      const deadline = Date.now() + 5000
      while (terminalIds.length < 3 && Date.now() < deadline) await Bun.sleep(20)
      expect(new Set(terminalIds).size).toBe(3)
      expect((await desktop.readRecoverySnapshot()).runs?.filter(run => run.sessionRef === session.id && run.status === 'completed')).toHaveLength(3)
      tty.send('/new\r')
      await tty.until('0 轮  ·  ', 2)
      expect((await desktop.listSessions()).some(s => s.id !== session.id && s.workspaceId === workspaceId)).toBe(true)
    } finally { await tty.close() }
    // 新进程、新端口与新事件 epoch，不能依赖上一进程中的去重表。
    const priorCursor = (await desktop.readRecoverySnapshot()).cursor
    desktop.close()
    owner.kill('SIGTERM')
    await owner.exited
    owner = launch()
    for (let n = 0; n < 300 && !existsSync(join(f.dir, '.core-owner.json')); n++) await Bun.sleep(20)
    const restarted = readLocalCoreOwner(f.dir)
    desktop = new CoreClient({ baseUrl: `http://127.0.0.1:${restarted.port}`, token: restarted.token, recoverEvents: true })
    await desktop.connect()
    expect((await desktop.readRecoverySnapshot()).cursor.split(':')[0]).not.toBe(priorCursor.split(':')[0])
    const replay = await desktop.sendMessage(session.id, '桌面第二轮标记', { uuid })
    expect(replay.runId).toBe(terminalIds[1])
    expect(replay.deduplicated).toBeTrue()
    await expect(desktop.sendMessage(session.id, '换了正文', { uuid })).rejects.toThrow('不同的输入')
    expect(f.histories).toHaveLength(3)
  } finally {
    desktop?.close()
    if (owner.exitCode === null) owner.kill('SIGTERM')
    await owner.exited
    f.dispose()
  }
}, 40000)


testPosix('共享配置多开：裸命令按目录进入，-c 不串历史，工作区、会话、账本均保留', async () => {
  const f = fixture()
  const entry = process.env.PROFER_CLI_TEST_BINARY ? [process.env.PROFER_CLI_TEST_BINARY] : [process.execPath, '--no-env-file', cli]
  const folders = [f.home, join(f.home, 'profer'), join(f.home, 'other')]
  const windows: ReturnType<typeof f.open>[] = []
  try {
    for (const cwd of folders.slice(1)) mkdirSync(cwd)
    expect((await f.command(['channel', 'add', '--provider', 'deepseek', '--name', 'fixture', '--base-url', f.url, '--model', model], key)).code).toBe(0)
    for (const cwd of folders) windows.push(f.openAt(cwd, entry))
    await Promise.all(windows.map(w => w.until('就绪')))
    for (const [i, name] of ['默认工作区', 'profer', 'other'].entries()) {
      expect(windows[i]!.screen()).toContain(name)
      windows[i]!.send(`unique-window-${i}\r`)
    }
    await Promise.all(windows.map(w => w.until('● 已完成')))
    const root = f.openAt('/', entry, 'tui')
    windows.push(root)
    await root.until('就绪')
    expect(root.screen()).toContain('默认工作区')
    root.send('\x01')
    await root.until('全部会话 · 全部工作区')
    root.send('\x01')
    await root.until('会话历史 · 默认工作区')
    const systemDir = f.openAt('/usr/bin', entry, '-r')
    windows.push(systemDir)
    await systemDir.until('会话历史 · 默认工作区')
    expect(systemDir.screen()).not.toContain('unique-window-1')
    const again = f.openAt(folders[1]!, entry, '-c')
    windows.push(again)
    await again.until('就绪')
    again.send('resume-profer\r')
    await again.until('● 已完成')
    const history = f.histories.find(x => x.includes('resume-profer'))!
    expect(history).toContain('unique-window-1')
    expect(history).not.toContain('unique-window-0')
    expect(history).not.toContain('unique-window-2')
    const read = (name: string) => JSON.parse(readFileSync(join(f.dir, name), 'utf8'))
    expect(read('agent-workspaces.json').workspaces).toHaveLength(3)
    expect(read('agent-sessions.json').sessions).toHaveLength(4)
    expect(read('core-agent-runs.json').runs.filter((r: { status: string }) => r.status === 'completed')).toHaveLength(4)
    expect(existsSync(join(folders[1]!, '.profer'))).toBe(false)
    expect(existsSync(join(f.dir, '.core-execution-lock'))).toBe(false)
  } finally { await Promise.all(windows.map(w => w.close())); f.dispose() }
}, 30000)

testPosix('默认终端续接桌面根内原会话，旧桌面持锁时只读', async () => {
  const f = fixture()
  const legacy = join(f.home, '.profer-tui')
  const entry = process.env.PROFER_CLI_TEST_BINARY ? [process.env.PROFER_CLI_TEST_BINARY] : [process.execPath, '--no-env-file', cli]
  try {
    const first = f.openAt(f.home, entry, '--config-dir', f.dir)
    try {
      await first.until('供应商 [DeepSeek]'); first.send('\r')
      await first.until('服务地址'); first.send(f.url + '\r')
      await first.until('API Key（输入隐藏）'); first.send(key + '\r')
      await first.until('模型编号或 ID'); first.send('\r')
      await first.until('就绪'); first.send('desktop-handoff-123\r'); await first.until('● 已完成')
    } finally { await first.close() }
    const index = () => JSON.parse(readFileSync(join(f.dir, 'agent-sessions.json'), 'utf8')).sessions
    const { id } = index()[0]
    const release = acquireCoreExecutionLock(f.dir)
    try {
      const before = index()
      const menu = f.openAt(f.home, entry)
      try {
        await menu.until('只读'); await menu.until('Ctrl+A')
        expect(menu.screen()).toContain('会话历史 · 默认工作区')
        expect(menu.screen()).toContain('Ctrl+A')
        expect(menu.screen()).not.toContain('全部会话 ·')
        expect(menu.raw()).toContain('\x1b[5 q')
        menu.send('\x01'); await menu.until('全部会话 · 全部工作区')
      } finally { await menu.close() }
      expect(menu.raw()).toContain('\x1b[0 q')
      const locked = f.openAt(f.home, entry, '-r', id)
      try {
        await locked.until('只读'); await locked.until('desktop-handoff-123')
        locked.send('must-not-send\r'); await locked.until('未发送')
        expect(f.inputs).toHaveLength(1)
      } finally { await locked.close() }
      expect(index()).toEqual(before)
    } finally { release() }
    const tty = f.openAt(f.home, entry, '-r', id)
    try {
      await tty.until('desktop-handoff-123'); tty.send('continue-456\r'); await tty.until('● 已完成')
      expect(f.histories[1]).toContain('desktop-handoff-123')
      expect(index().map((row: {id: string}) => row.id)).toEqual([id])
    } finally { await tty.close() }
    expect(existsSync(join(legacy, 'agent-sessions.json'))).toBe(false)
  } finally { f.dispose() }
}, 30000)

testPosix('默认发现桌面：拒绝不改用本地；允许后在相同会话续聊；终端空闲允许桌面接手', async () => {
  const f = fixture()
  const entry = process.env.PROFER_CLI_TEST_BINARY ? [process.env.PROFER_CLI_TEST_BINARY] : [process.execPath, '--no-env-file', cli]
  const { serveTerminal } = await import('@profer/agent-host/terminal-bridge')
  const { openTerminal } = await import('@profer/sdk/embedded')
  try {
    expect((await f.command(['channel', 'add', '--provider', 'deepseek', '--name', 'fixture', '--base-url', f.url, '--model', model], key)).code).toBe(0)
    const offline = f.openAt(f.home, entry)
    try {
      await offline.until('就绪'); offline.send('local-first\r'); await offline.until('● 已完成')
      const release = acquireCoreExecutionLock(f.dir)
      try {
        offline.send('no-second-writer\r'); await offline.until('已接管')
        expect(f.inputs).toHaveLength(1)
      } finally { release() }
    } finally { await offline.close() }
    const desktop = await openTerminal({ configDir: f.dir })
    const [session] = await desktop.sessions.list()
    const rootDir = join(f.dir, 'sdk-config', 'sessions', 'pi')
    expect(session!.piSessionFile).toContain(rootDir)
    const header = JSON.parse(readFileSync(session!.piSessionFile!, 'utf8').split('\n', 1)[0]!)
    expect(header).toMatchObject({ type: 'session', id: session!.sdkSessionId })
    let allow = false, paired = '', opened = 0
    const stop = await serveTerminal({ configDir: f.dir,
      async approve(code) { paired = code; return allow },
      open() { opened++; return { ...desktop, async close() {} } },
    })
    try {
      const reject = f.openAt(f.home, entry, '-r')
      try {
        expect(await reject.child.exited).not.toBe(0)
        expect(reject.screen()).toContain(paired)
        expect(reject.screen()).toContain('未批准')
        expect(opened).toBe(0)
      } finally { await reject.close() }
      allow = true
      const online = f.openAt(f.home, entry, '--resume')
      try {
        await online.until('会话历史 · 默认工作区'); expect(online.screen()).toContain(paired)
        online.send('\r'); await online.until('桌面共享'); await online.until('就绪')
        online.send('shared-second\r'); await online.until('● 已完成')
        expect(f.histories[1]).toContain('local-first')
        expect(JSON.stringify(await desktop.sessions.messages(session!.id))).toContain('shared-second')
        expect((await desktop.sessions.list()).map(s => s.id)).toEqual([session!.id])
        expect(opened).toBe(1)
      } finally { await online.close() }
    } finally { await stop(); await desktop.close() }
  } finally { f.dispose() }
}, 30000)

testPosix('旧 TUI 渠道原位复用，--isolated 能查看原历史，新会话不串库', async () => {
  const f = fixture()
  const legacy = join(f.home, '.profer-tui')
  const entry = [process.execPath, '--no-env-file', cli]
  try {
    const { openTerminal } = await import('@profer/sdk/embedded')
    const old = await openTerminal({ configDir: legacy })
    try {
      await old.channels.add({ name: 'legacy', provider: 'deepseek', baseUrl: f.url, apiKey: key, enabled: true, models: [{ id: model, name: model, enabled: true }] })
      const w = await old.workspaces.resolveDirectory()
      await old.sessions.create({ workspaceId: w.id, title: 'legacy-only' })
    } finally { await old.close() }
    const oldIndex = readFileSync(join(legacy, 'agent-sessions.json'), 'utf8')
    const local = f.openAt(f.home, entry)
    try {
      await local.until('就绪'); local.send('new-local\r'); await local.until('● 已完成')
      expect(local.screen()).not.toContain('首次配置')
      expect(readFileSync(join(f.dir, 'agent-sessions.json'), 'utf8')).not.toContain('legacy-only')
      expect(existsSync(join(f.dir, 'channels.enc.json'))).toBe(false)
    } finally { await local.close() }
    expect(readFileSync(join(legacy, 'agent-sessions.json'), 'utf8')).toBe(oldIndex)
    const isolated = f.openAt(f.home, entry, '--isolated', '-r')
    try { await isolated.until('legacy-only'); expect(isolated.screen()).not.toContain('new-local') } finally { await isolated.close() }
  } finally { f.dispose() }
}, 20000)

testPosix('已处理审批随过程折叠，未处理时完整可见，Ctrl+O 可回看', async () => {
  const f = fixture()
  const entry = process.env.PROFER_CLI_TEST_BINARY ? [process.env.PROFER_CLI_TEST_BINARY] : [process.execPath, '--no-env-file', cli]
  const tty = f.openAt(f.home, entry, 'tui', '--demo')
  try {
    await tty.until('就绪')
    tty.send('1\r')
    await tty.until('y 仅允许一次')
    expect(tty.screen()).toContain('允许本次')
    tty.send('y\r')
    await tty.until('● 已完成')
    expect(tty.screen()).toContain('1 次工具调用')
    expect(tty.screen()).toContain('本次验收编号')
    expect(tty.screen()).not.toContain('回答  ›  y')
    tty.send('\x0f')
    await tty.until('Ctrl+O 收起')
    await tty.until('回答  ›  y')
    await tty.until('允许本次', 2)
  } finally { await tty.close(); f.dispose() }
}, 25000)

const program = process.env.PROFER_CLI_TEST_BINARY ? [process.env.PROFER_CLI_TEST_BINARY] : [process.execPath, '--no-env-file', cli]
async function sharedFixture() {
  const f = fixture()
  const { openTerminal } = await import('@profer/sdk/embedded')
  const app = await openTerminal({ configDir: f.dir })
  try {
    await app.channels.add({ name: '本机', provider: 'deepseek', apiKey: key, baseUrl: f.url, enabled: true, models: [{ id: model, name: model, enabled: true }] })
    const ws = await app.workspaces.resolveDirectory()
    const session = await app.sessions.create({ workspaceId: ws.id, storageLayout: 'managed' })
    return { ...f, session, openWindow: () => f.openAt(f.home, program, '-r', session.id) }
  } finally { await app.close() }
}

for (const [label, stop] of [['Ctrl+C', '\x03'], ['Esc', '\x1b']] as const) {
  testPosix(`${label} 停止后取回全部排队消息和半行草稿，不自动发送`, async () => {
    const f = await sharedFixture()
    const tty = f.openWindow()
    try {
      await tty.until('就绪')
      tty.send('hold-turn\r'); await tty.until('实时片段')
      tty.send('queued-first\rqueued-second\rhalf-draft'); await tty.until('› half-draft')
      tty.send(stop); await tty.until('● 已停止'); await tty.until('half-draft', 2)
      f.gate.resolve()
      const restored = tty.screen().split('› half-draft').at(-1)!
      expect(restored).toContain('› queued-first')
      expect(restored).toContain('queued-second')
      expect(restored).toContain('half-draft')
      tty.send('\x1b'); await tty.until('输入任务，/', 2)
      tty.send('manual-only\r'); await tty.until('● 已完成')
      expect(f.inputs).toHaveLength(2)
      expect(f.inputs[1]).toContain('manual-only')
      expect(f.inputs[1]).not.toContain('queued-')
    } finally { f.gate.resolve(); await tty.close(); f.dispose() }
  }, 25000)
}

testPosix('双窗口独立 SDK：流式跟随与迟加入，冲突保留草稿，完成后反向续接同一 ID', async () => {
  const f = await sharedFixture()
  const a = f.openWindow(), b = f.openWindow()
  try {
    await Promise.all([a.until('就绪'), b.until('就绪')])
    a.send('hold-turn\r'); await a.until('实时片段')
    await b.until('hold-turn'); await b.until('实时片段')
    expect(b.screen()).toContain('其他客户端执行中')
    const late = f.openWindow()
    try { await late.until('实时片段'); expect(late.screen()).toContain('hold-turn') } finally { await late.close() }
    b.send('draft-from-b\r'); await b.until('草稿已保留'); await b.until('› draft-from-b')
    expect(b.screen()).toContain('› draft-from-b')
    expect(f.inputs).toHaveLength(1)
    f.gate.resolve(); await a.until('● 已完成'); await b.until('回环已完成')
    b.send('\r'); await b.until('● 已完成'); await a.until('draft-from-b')
    expect(f.inputs).toHaveLength(2)
    expect(f.histories[1]).toContain('hold-turn')
    expect(JSON.parse(readFileSync(join(f.dir, 'agent-sessions.json'), 'utf8')).sessions.map((s: { id: string }) => s.id)).toEqual([f.session.id])
  } finally { f.gate.resolve(); await Promise.all([a.close(), b.close()]); f.dispose() }
}, 35000)

testPosix('Pi 原生队列：Enter 调整当轮，Alt+Enter 跟进；同一 Run 内按优先级交付且只落盘一次', async () => {
  const f = await sharedFixture()
  const tty = f.openWindow()
  try {
    await tty.until('就绪'); tty.send('hold-turn\r'); await tty.until('实时片段')
    tty.send('follow-after\x1b\r'); await tty.until('跟进 1')
    tty.send('steer-first\r'); await tty.until('调整 1')
    f.gate.resolve(); await tty.until('● 已完成')
    expect(f.inputs).toHaveLength(3)
    expect(f.inputs[1]).toContain('steer-first')
    expect(f.inputs[2]).toContain('follow-after')
    const messages = readFileSync(join(f.dir, 'agent-sessions', f.session.id + '.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const user = messages.filter(m => m.type === 'user')
    expect(user).toHaveLength(3)
    expect(new Set(user.map(m => m._provenance.runId)).size).toBe(1)
    expect(JSON.parse(readFileSync(join(f.dir, 'core-agent-runs.json'), 'utf8')).runs).toHaveLength(1)
  } finally { f.gate.resolve(); await tty.close(); f.dispose() }
}, 20000)

testPosix('Alt+↑ 一次取回 Pi 两级队列，已取回的输入不落盘、不随完成发送', async () => {
  const f = await sharedFixture()
  const tty = f.openWindow()
  try {
    await tty.until('就绪'); tty.send('hold-turn\r'); await tty.until('实时片段')
    tty.send('late-draft\x1b\r'); await tty.until('跟进 1')
    tty.send('early-draft\r'); await tty.until('调整 1')
    tty.send('\x1b[1;3A'); await tty.until('› early-draft'); await tty.until('late-draft')
    f.gate.resolve(); await tty.until('● 已完成')
    expect(f.inputs).toHaveLength(1)
    expect(readFileSync(join(f.dir, 'agent-sessions', f.session.id + '.jsonl'), 'utf8')).not.toContain('-draft')
  } finally { f.gate.resolve(); await tty.close(); f.dispose() }
}, 20000)
