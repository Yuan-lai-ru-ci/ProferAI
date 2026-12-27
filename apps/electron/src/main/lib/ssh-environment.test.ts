/**
 * SSH 环境传输测试：注入假 ssh 执行器/转发器，覆盖部署、复用、启动、转发失败与平台拒绝。
 */
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultSshArtifacts, isSshEnvironmentError, openSshEnvironment, SshEnvironmentError,
  type SshEnvironmentDeps, type SshForwardProcess,
} from './ssh-environment'

interface ForwardRecord {
  host: string
  localPort: number
  remotePort: number
  killed: NodeJS.Signals | undefined
  listeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void>
}

function fixture(options: {
  probe?: string
  owner?: Record<string, unknown> | null
  ownerAlive?: boolean
  markerPresent?: boolean
  prestartOwner?: boolean
  forwardFails?: boolean
  uploadFails?: boolean
  /** 远端已安装的 profer CLI 绝对路径；缺省表示未安装。 */
  cliPath?: string
  /** `profer serve --help` 的 stdout；缺省为真实帮助（含精确 `profer serve`）。 */
  serveHelpStdout?: string
  /** `profer serve --help` 的退出码；非 0 表示该 CLI 不支持 serve。 */
  serveHelpCode?: number
  /** `profer serve` 启动命令的退出码；非 0 表示启动失败。 */
  serveStartFails?: boolean
  /** 远端 owner 是否只可能在 serve 启动之后才出现。 */
  servePublishesOwner?: boolean
  /** 虚拟时钟：每次 sleep 把 now 推进此值（毫秒）；缺省按 sleep 的时长推进。 */
  clockStep?: number
  /** `/identity` 返回：缺省与 owner 一致且版本兼容。 */
  identity?: { protocolVersion?: number; coreId?: string; version?: string }
  /** 转发进程是否在等待本地端口时提前退出。 */
  forwardExitsEarly?: boolean
  /** 本地转发端口；缺省 41_000。 */
  localPort?: number
}) {
  const dir = mkdtempSync(join(tmpdir(), 'profer-ssh-env-'))
  const scriptPath = join(dir, 'core.js')
  const binaryPath = join(dir, 'profer-core')
  writeFileSync(scriptPath, 'script-bytes')
  writeFileSync(binaryPath, 'binary')
  writeFileSync(join(dir, 'core-runtime.json'), JSON.stringify({ format: 1 }))
  mkdirSync(join(dir, 'node_modules'))
  const runs: Array<{ command: string; input?: Buffer }> = []
  const forwards: ForwardRecord[] = []
  const uploads: Array<{ host: string; remoteDir: string; directory: string }> = []
  let started = false
  let serveStarted = false
  // 目录部署是一个整体：上传前 marker 必须是 missing，上传成功后才 present。
  let uploaded = options.markerPresent !== false
  const owner = options.owner === undefined
    ? { version: 1, port: 7788, token: 'owner-token', coreId: 'ssh-core-1', pid: 4321 }
    : options.owner
  const cliPath = options.cliPath
  let clock = 0
  const deps: Partial<SshEnvironmentDeps> = {
    artifacts: { binaryPath, scriptPath, directory: dir, platform: 'linux', arch: 'x64' },
    uploadDirectory: async (host, remoteDir, directory) => {
      uploads.push({ host, remoteDir, directory })
      if (options.uploadFails) throw new Error('fixture upload failure')
      uploaded = true
    },
    run: async (host, command, runOptions) => {
      runs.push({ command, ...(runOptions?.input ? { input: runOptions.input } : {}) })
      if (command.includes('uname -s')) return { stdout: options.probe ?? 'Linux\nx86_64\n/home/dev', stderr: '', code: 0 }
      if (command.includes('command -v profer')) return cliPath
        ? { stdout: `${cliPath}\n`, stderr: '', code: 0 }
        : { stdout: '', stderr: '', code: 1 }
      if (command.includes('serve --help')) return {
        stdout: options.serveHelpStdout ?? '用法: profer serve [--config-dir DIR]\n',
        stderr: '', code: options.serveHelpCode ?? 0,
      }
      if (command.includes(' serve --config-dir ')) {
        serveStarted = true
        if (options.serveStartFails) return { stdout: '', stderr: 'nohup: failed', code: 1 }
        return { stdout: '23456\n', stderr: '', code: 0 }
      }
      if (command.includes('nohup ./profer-core')) { started = true; return { stdout: '12345\n', stderr: '', code: 0 } }
      // 独立 Core 只把端点（version/pid/port/coreId/token）写进隐藏文件 .core-owner.json；
      // core-connection.json 是 TLS 连接状态，不含 token，读它永远无法复用正在运行的 Core。
      if (command.includes('.core-owner.json')) {
        const published = options.servePublishesOwner ? serveStarted : (started || serveStarted)
        if (!owner || (!published && !options.prestartOwner)) return { stdout: '', stderr: '', code: 1 }
        return { stdout: JSON.stringify(owner), stderr: '', code: 0 }
      }
      if (command.includes('kill -0')) {
        // 「进程已死」场景在重启后应变为存活：轮询只接受 ownerAlive 的描述符。
        const alive = options.ownerAlive === false ? (started || serveStarted) : (options.ownerAlive ?? true)
        return { stdout: alive ? 'alive' : 'dead', stderr: '', code: 0 }
      }
      if (command.includes('test -f')) return { stdout: uploaded ? 'present' : 'missing', stderr: '', code: 0 }
      return { stdout: '', stderr: '', code: 0 }
    },
    spawnForward: (host, localPort, remotePort): SshForwardProcess => {
      const record: ForwardRecord = { host, localPort, remotePort, killed: undefined, listeners: [] }
      forwards.push(record)
      return {
        kill: signal => {
          record.killed = signal ?? 'SIGTERM'
          // 真实 ssh 被 SIGTERM 后也会发 exit；由 openSshEnvironment 区分主动 stop。
          for (const listener of [...record.listeners]) listener(null, record.killed)
        },
        onExit: listener => { record.listeners.push(listener) },
      }
    },
    reserveLocalPort: async () => options.localPort ?? 41_000,
    waitLocalPort: async () => {
      if (options.forwardFails) throw new Error('connect ECONNREFUSED')
      if (options.forwardExitsEarly) forwards[0]?.listeners.forEach(listener => listener(255, null))
    },
    verifyIdentity: async () => ({
      protocolVersion: typeof options.identity?.protocolVersion === 'number' ? options.identity.protocolVersion : 1,
      coreId: options.identity?.coreId ?? (typeof owner?.coreId === 'string' ? owner.coreId : 'ssh-core-1'),
      version: options.identity?.version ?? '0.2.0',
    }),
    sleep: async ms => { clock += options.clockStep ?? ms },
    now: () => clock,
  }
  return { dir, deps, runs, forwards, uploads }
}

test('部署缺失产物、启动 detached Core、建立端口转发并返回端点', async () => {
  const f = fixture({ markerPresent: false })
  try {
    const opened = await openSshEnvironment({ host: 'build-box', deps: f.deps })
    const commands = f.runs.map(run => run.command)
    expect(commands.some(command => command.startsWith('mkdir -p '))).toBe(true)
    // 整目录部署：core.js 的 external 依赖、core-runtime.json 与 default-skills 必须一起上传。
    expect(f.uploads).toEqual([{ host: 'build-box', remoteDir: expect.stringContaining('/.profer/remote/'), directory: f.dir }])
    expect(f.runs.some(run => run.command.startsWith('cat >'))).toBe(false)
    expect(commands.some(command => command.includes('chmod 755'))).toBe(true)
    expect(commands.some(command => command.includes('nohup ./profer-core core.js'))).toBe(true)
    // 独立常驻判定只看 argv：缺 --desktop-independent 时远端 Core 不发布 owner 描述符。
    expect(commands.find(command => command.includes('nohup ./profer-core'))).toContain('--desktop-independent')
    expect(f.forwards).toMatchObject([{ host: 'build-box', localPort: 41_000, remotePort: 7788, killed: undefined }])
    expect(opened.endpoint).toMatchObject({ baseUrl: 'http://127.0.0.1:41000', token: 'owner-token', coreId: 'ssh-core-1', remotePort: 7788, pid: 4321 })
    opened.stop()
    expect(f.forwards[0]?.killed).toBe('SIGTERM')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('产物已存在且远端 Core 存活时直接复用，不重复上传/启动', async () => {
  const f = fixture({ markerPresent: true, prestartOwner: true, ownerAlive: true })
  try {
    const opened = await openSshEnvironment({ host: 'build-box', deps: f.deps })
    expect(f.uploads).toHaveLength(0)
    expect(f.runs.some(run => run.command.startsWith('cat >'))).toBe(false)
    expect(f.runs.some(run => run.command.includes('nohup ./profer-core'))).toBe(false)
    expect(opened.endpoint.coreId).toBe('ssh-core-1')
    opened.stop()
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('远端 Core 进程已死时重新启动', async () => {
  const f = fixture({ markerPresent: true, prestartOwner: true, ownerAlive: false })
  try {
    await openSshEnvironment({ host: 'build-box', deps: f.deps })
    expect(f.runs.some(run => run.command.includes('nohup ./profer-core'))).toBe(true)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('平台/架构不一致明确拒绝，且不执行部署或启动', async () => {
  const f = fixture({ probe: 'Darwin\narm64\n/Users/dev' })
  try {
    await expect(openSshEnvironment({ host: 'mac-build', deps: f.deps })).rejects.toThrow('不一致')
    // 拒绝前只做了 uname 探测与 CLI 探测（无 CLI）；没有 mkdir/上传/nohup。
    expect(f.runs.some(run => run.command.startsWith('mkdir -p '))).toBe(false)
    expect(f.runs.some(run => run.command.includes('nohup'))).toBe(false)
    expect(f.uploads).toHaveLength(0)
    expect(f.forwards).toHaveLength(0)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('端口转发失败时杀掉转发进程并抛错', async () => {
  const f = fixture({ markerPresent: true, forwardFails: true })
  try {
    await expect(openSshEnvironment({ host: 'build-box', deps: f.deps })).rejects.toThrow('端口转发未建立')
    expect(f.forwards[0]?.killed).toBe('SIGTERM')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('非法主机名拒绝，不执行任何命令', async () => {
  const f = fixture({})
  try {
    await expect(openSshEnvironment({ host: 'bad host;rm -rf /', deps: f.deps })).rejects.toThrow('SSH 主机名无效')
    expect(f.runs).toHaveLength(0)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('运行目录上传失败时明确失败，不启动残缺产物', async () => {
  const f = fixture({ markerPresent: false, uploadFails: true })
  try {
    await expect(openSshEnvironment({ host: 'build-box', deps: f.deps })).rejects.toThrow('Core 运行目录上传失败')
    expect(f.runs.some(run => run.command.includes('nohup ./profer-core'))).toBe(false)
    expect(f.forwards).toHaveLength(0)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('打包产物优先从 resources/bin 解析，而不是依赖进程 cwd', () => {
  const dir = mkdtempSync(join(tmpdir(), 'profer-ssh-artifacts-'))
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'core.js'), 'script')
    writeFileSync(join(bin, 'profer-core'), 'binary')
    const artifacts = defaultSshArtifacts({ resourcesPath: dir })
    expect(artifacts.scriptPath).toBe(join(bin, 'core.js'))
    expect(artifacts.binaryPath).toBe(join(bin, 'profer-core'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
// --- 远端 CLI（`profer serve`）优先路径 ---

test('远端有可用 profer CLI 且无 owner 时用绝对路径启动 serve，不部署随包产物', async () => {
  const f = fixture({ cliPath: '/opt/profer/bin/profer', servePublishesOwner: true })
  try {
    const opened = await openSshEnvironment({ host: 'build-box', deps: f.deps })
    const commands = f.runs.map(run => run.command)
    expect(commands.some(command => command.includes('$HOME/.local/bin/profer'))).toBe(true)
    // 探测：command -v + `serve --help`（只有这两步通过才认可用）。
    expect(commands.some(command => command.includes('command -v profer'))).toBe(true)
    const help = commands.find(command => command.includes('serve --help'))
    expect(help).toContain("'/opt/profer/bin/profer'")
    // 启动：绝对路径、带引号的 --config-dir、nohup 正确重定向。
    const start = commands.find(command => command.includes(' serve --config-dir '))
    expect(start).toContain("'/opt/profer/bin/profer'")
    expect(start).toContain("--config-dir '/home/dev/.profer'")
    expect(start).toContain('nohup ')
    expect(start).toContain('>>')
    expect(start).toContain('2>&1')
    expect(start).toContain('< /dev/null')
    // 不部署、不上传、不起随包 Core。
    expect(f.uploads).toHaveLength(0)
    expect(commands.some(command => command.includes('nohup ./profer-core'))).toBe(false)
    expect(commands.some(command => command.includes('chmod 755'))).toBe(false)
    expect(opened.endpoint).toMatchObject({ baseUrl: 'http://127.0.0.1:41000', token: 'owner-token', coreId: 'ssh-core-1', remotePort: 7788 })
    opened.stop()
    expect(f.forwards[0]?.killed).toBe('SIGTERM')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('远端已有 owner 时优先复用，连 CLI 探测都不做', async () => {
  const f = fixture({ cliPath: '/opt/profer/bin/profer', prestartOwner: true, ownerAlive: true })
  try {
    const opened = await openSshEnvironment({ host: 'build-box', deps: f.deps })
    const commands = f.runs.map(run => run.command)
    expect(commands.some(command => command.includes('command -v profer'))).toBe(false)
    expect(commands.some(command => command.includes('serve --help'))).toBe(false)
    expect(commands.some(command => command.includes(' serve --config-dir '))).toBe(false)
    expect(f.uploads).toHaveLength(0)
    expect(opened.endpoint.coreId).toBe('ssh-core-1')
    opened.stop()
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('远端 CLI 没有 serve 子命令时不算可用，回落同平台部署', async () => {
  const f = fixture({ cliPath: '/usr/local/bin/profer', serveHelpCode: 1, serveHelpStdout: '未知命令: serve\n', markerPresent: false })
  try {
    const opened = await openSshEnvironment({ host: 'build-box', deps: f.deps })
    const commands = f.runs.map(run => run.command)
    expect(commands.some(command => command.includes('serve --help'))).toBe(true)
    expect(commands.some(command => command.includes(' serve --config-dir '))).toBe(false)
    // 回落到随包产物部署。
    expect(f.uploads).toHaveLength(1)
    expect(commands.some(command => command.includes('nohup ./profer-core core.js'))).toBe(true)
    opened.stop()
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('serve --help 成功但 stdout 不含精确 profer serve 时不算可用', async () => {
  const f = fixture({ cliPath: '/usr/local/bin/profer', serveHelpStdout: 'usage: profer server [command]\n', markerPresent: false })
  try {
    const opened = await openSshEnvironment({ host: 'build-box', deps: f.deps })
    expect(f.runs.some(run => run.command.includes(' serve --config-dir '))).toBe(false)
    expect(f.uploads).toHaveLength(1)
    opened.stop()
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('CLI 启动失败明确报错，不静默降级到随包部署', async () => {
  const f = fixture({ cliPath: '/opt/profer/bin/profer', serveStartFails: true })
  try {
    await expect(openSshEnvironment({ host: 'build-box', deps: f.deps })).rejects.toThrow('远端 profer serve 启动失败')
    // 不降级：没有部署/上传/随包 Core 启动。
    expect(f.uploads).toHaveLength(0)
    expect(f.runs.some(run => run.command.includes('nohup ./profer-core'))).toBe(false)
    expect(f.forwards).toHaveLength(0)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('CLI 启动后未在超时内发布 owner 时报错，不重复启动', async () => {
  const f = fixture({ cliPath: '/opt/profer/bin/profer', owner: null, clockStep: 5_000 })
  try {
    await expect(openSshEnvironment({ host: 'build-box', deps: f.deps })).rejects.toThrow('未在超时内发布连接描述符')
    // 只启动一次 serve，不重复。
    expect(f.runs.filter(run => run.command.includes(' serve --config-dir '))).toHaveLength(1)
    expect(f.uploads).toHaveLength(0)
    expect(f.forwards).toHaveLength(0)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('CLI 路径支持不同平台/架构：远端 Darwin-arm64 用 serve 时不被产物平台校验拒绝', async () => {
  // 即使本地没有独立服务端产物也应允许远端已安装的 CLI 接管。
  const f = fixture({ probe: 'Darwin\narm64\n/Users/dev', cliPath: '/opt/profer/bin/profer', servePublishesOwner: true })
  try {
    delete f.deps.artifacts
    const opened = await openSshEnvironment({ host: 'mac-build', deps: f.deps })
    const commands = f.runs.map(run => run.command)
    expect(commands.some(command => command.includes(' serve --config-dir '))).toBe(true)
    expect(commands.some(command => command.includes('--config-dir \'/Users/dev/.profer\''))).toBe(true)
    expect(f.uploads).toHaveLength(0)
    expect(opened.endpoint.remotePort).toBe(7788)
    opened.stop()
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('CLI 路径读取到 owner 后仍走原转发与关闭行为', async () => {
  const f = fixture({ cliPath: '/opt/profer/bin/profer', servePublishesOwner: true, forwardFails: true })
  try {
    await expect(openSshEnvironment({ host: 'build-box', deps: f.deps })).rejects.toThrow('端口转发未建立')
    expect(f.forwards[0]?.killed).toBe('SIGTERM')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

// --- B 包新增：退出通知、身份核验与失败分类 ---

test('转发异常退出时 onExit 通知一次；主动 stop 不通知；取消订阅后不再收到', async () => {
  const f = fixture({ markerPresent: true, prestartOwner: true })
  try {
    const opened = await openSshEnvironment({ host: 'build-box', deps: f.deps })
    const events: string[] = []
    const unsubscribe = opened.onExit(() => events.push('exit-1'))
    opened.onExit(() => events.push('exit-2'))
    expect(events).toEqual([])
    // 模拟 ssh -L 被网络/远端断开后自身退出。
    f.forwards[0]?.listeners.forEach(listener => listener(255, null))
    expect(events).toEqual(['exit-1', 'exit-2'])
    // 已退出后再订阅立即收到一次；主动 stop 不重复通知。
    let late = 0
    opened.onExit(() => { late += 1 })
    expect(late).toBe(1)
    unsubscribe()
    opened.stop()
    expect(events).toEqual(['exit-1', 'exit-2'])
    expect(late).toBe(1)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('主动 stop 关闭的转发不触发 onExit', async () => {
  const f = fixture({ markerPresent: true, prestartOwner: true })
  try {
    const opened = await openSshEnvironment({ host: 'build-box', deps: f.deps })
    let exits = 0
    opened.onExit(() => { exits += 1 })
    opened.stop()
    expect(f.forwards[0]?.killed).toBe('SIGTERM')
    expect(exits).toBe(0)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('等待本地端口期间转发已退出：报错为可重试的 forward 类', async () => {
  const f = fixture({ markerPresent: true, prestartOwner: true, forwardExitsEarly: true })
  try {
    const error = await openSshEnvironment({ host: 'build-box', deps: f.deps }).then(() => undefined, e => e)
    expect(error).toBeInstanceOf(SshEnvironmentError)
    expect(isSshEnvironmentError(error)).toBe(true)
    expect((error as SshEnvironmentError).code).toBe('forward')
    expect((error as SshEnvironmentError).retryable).toBe(true)
    expect(f.forwards[0]?.killed).toBe('SIGTERM')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('远端 /identity 的 coreId 与连接描述符不一致：明确失败、不停用户远端服务、不回退旧部署', async () => {
  const f = fixture({ markerPresent: true, prestartOwner: true, identity: { coreId: 'other-core' } })
  try {
    const error = await openSshEnvironment({ host: 'build-box', deps: f.deps }).then(() => undefined, e => e)
    expect(error).toBeInstanceOf(SshEnvironmentError)
    expect((error as SshEnvironmentError).code).toBe('identity')
    expect((error as SshEnvironmentError).retryable).toBe(false)
    expect((error as Error).message).toContain('身份')
    // 只收本地转发，不做任何部署/启动。
    expect(f.forwards[0]?.killed).toBe('SIGTERM')
    expect(f.uploads).toHaveLength(0)
    expect(f.runs.some(run => run.command.includes('nohup'))).toBe(false)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('远端 Core 协议版本或最低兼容版本不符：明确失败，不再拉第二份服务', async () => {
  for (const identity of [{ protocolVersion: 2 }, { version: '0.0.1' }, { version: '' }]) {
    const f = fixture({ markerPresent: true, prestartOwner: true, identity })
    try {
      const error = await openSshEnvironment({ host: 'build-box', deps: f.deps }).then(() => undefined, e => e)
      expect(error).toBeInstanceOf(SshEnvironmentError)
      expect((error as SshEnvironmentError).code).toBe('identity')
      expect(f.forwards[0]?.killed).toBe('SIGTERM')
      expect(f.runs.some(run => run.command.includes('nohup'))).toBe(false)
    } finally { rmSync(f.dir, { recursive: true, force: true }) }
  }
})

test('无 CLI 且平台不兼容：不可重试的 runtime-unavailable，并提示安装远端 CLI', async () => {
  const f = fixture({ probe: 'Darwin\narm64\n/Users/dev' })
  try {
    const error = await openSshEnvironment({ host: 'mac-build', deps: f.deps }).then(() => undefined, e => e)
    expect(error).toBeInstanceOf(SshEnvironmentError)
    expect((error as SshEnvironmentError).code).toBe('runtime-unavailable')
    expect((error as SshEnvironmentError).retryable).toBe(false)
    expect((error as Error).message).toContain('不一致')
    expect((error as Error).message).toContain('Profer CLI')
    expect(f.forwards).toHaveLength(0)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('错误分类：CLI 启动失败与等待 owner 超时均可重试，且不回落旧部署', async () => {
  const f = fixture({ cliPath: '/opt/profer/bin/profer', serveStartFails: true })
  try {
    const error = await openSshEnvironment({ host: 'build-box', deps: f.deps }).then(() => undefined, e => e)
    expect((error as SshEnvironmentError).code).toBe('cli-start')
    expect((error as SshEnvironmentError).retryable).toBe(true)
    expect(f.uploads).toHaveLength(0)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
  const g = fixture({ cliPath: '/opt/profer/bin/profer', owner: null, clockStep: 5_000 })
  try {
    const error = await openSshEnvironment({ host: 'build-box', deps: g.deps }).then(() => undefined, e => e)
    expect((error as SshEnvironmentError).code).toBe('owner-timeout')
    expect((error as SshEnvironmentError).retryable).toBe(true)
    expect(g.runs.filter(run => run.command.includes(' serve --config-dir '))).toHaveLength(1)
  } finally { rmSync(g.dir, { recursive: true, force: true }) }
})

test('重连端口改变：新转发用新端口与新端点，旧 handle 迟到退出只通知旧订阅者', async () => {
  const first = fixture({ markerPresent: true, prestartOwner: true, localPort: 41_000 })
  const second = fixture({ markerPresent: true, prestartOwner: true, localPort: 42_000 })
  try {
    const opened1 = await openSshEnvironment({ host: 'build-box', deps: first.deps })
    let oldExits = 0
    opened1.onExit(() => { oldExits += 1 })
    const opened2 = await openSshEnvironment({ host: 'build-box', deps: second.deps })
    expect(opened1.endpoint.baseUrl).toBe('http://127.0.0.1:41000')
    expect(opened2.endpoint.baseUrl).toBe('http://127.0.0.1:42000')
    expect(opened2.endpoint.coreId).toBe(opened1.endpoint.coreId)
    let newExits = 0
    opened2.onExit(() => { newExits += 1 })
    // 旧转发迟到退出：只有旧 handle 的订阅者收到；新 handle 不受影响。
    first.forwards[0]?.listeners.forEach(listener => listener(255, null))
    expect(oldExits).toBe(1)
    expect(newExits).toBe(0)
    opened2.stop()
    expect(second.forwards[0]?.killed).toBe('SIGTERM')
  } finally {
    rmSync(first.dir, { recursive: true, force: true })
    rmSync(second.dir, { recursive: true, force: true })
  }
})
