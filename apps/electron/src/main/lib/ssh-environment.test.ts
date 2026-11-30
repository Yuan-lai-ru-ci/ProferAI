/**
 * SSH 环境传输测试：注入假 ssh 执行器/转发器，覆盖部署、复用、启动、转发失败与平台拒绝。
 */
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultSshArtifacts, openSshEnvironment, type SshEnvironmentDeps, type SshForwardProcess,
} from './ssh-environment'

interface ForwardRecord { host: string; localPort: number; remotePort: number; killed: NodeJS.Signals | undefined }

function fixture(options: {
  probe?: string
  owner?: Record<string, unknown> | null
  ownerAlive?: boolean
  markerPresent?: boolean
  prestartOwner?: boolean
  forwardFails?: boolean
  uploadFails?: boolean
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
  // 目录部署是一个整体：上传前 marker 必须是 missing，上传成功后才 present。
  let uploaded = options.markerPresent !== false
  const owner = options.owner === undefined
    ? { version: 1, port: 7788, token: 'owner-token', coreId: 'ssh-core-1', pid: 4321 }
    : options.owner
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
      if (command.includes('nohup ./profer-core')) { started = true; return { stdout: '12345\n', stderr: '', code: 0 } }
      // 独立 Core 只把端点（version/pid/port/coreId/token）写进隐藏文件 .core-owner.json；
      // core-connection.json 是 TLS 连接状态，不含 token，读它永远无法复用正在运行的 Core。
      if (command.includes('.core-owner.json')) {
        if (!owner || (!started && !options.prestartOwner)) return { stdout: '', stderr: '', code: 1 }
        return { stdout: JSON.stringify(owner), stderr: '', code: 0 }
      }
      if (command.includes('kill -0')) {
        // 「进程已死」场景在重启后应变为存活：轮询只接受 ownerAlive 的描述符。
        const alive = options.ownerAlive === false ? started : (options.ownerAlive ?? true)
        return { stdout: alive ? 'alive' : 'dead', stderr: '', code: 0 }
      }
      if (command.includes('test -f')) return { stdout: uploaded ? 'present' : 'missing', stderr: '', code: 0 }
      return { stdout: '', stderr: '', code: 0 }
    },
    spawnForward: (host, localPort, remotePort): SshForwardProcess => {
      const record: ForwardRecord = { host, localPort, remotePort, killed: undefined }
      forwards.push(record)
      return { kill: signal => { record.killed = signal ?? 'SIGTERM' }, onExit: () => {} }
    },
    reserveLocalPort: async () => 41_000,
    waitLocalPort: async () => { if (options.forwardFails) throw new Error('connect ECONNREFUSED') },
    sleep: async () => {},
    now: () => Date.now(),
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
    expect(f.forwards).toEqual([{ host: 'build-box', localPort: 41_000, remotePort: 7788, killed: undefined }])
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
    expect(f.runs).toHaveLength(1)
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