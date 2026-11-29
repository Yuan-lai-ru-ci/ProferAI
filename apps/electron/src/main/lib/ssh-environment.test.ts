/**
 * SSH 环境传输测试：注入假 ssh 执行器/转发器，覆盖部署、复用、启动、转发失败与平台拒绝。
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openSshEnvironment, type SshEnvironmentDeps, type SshForwardProcess,
} from './ssh-environment'

interface ForwardRecord { host: string; localPort: number; remotePort: number; killed: NodeJS.Signals | undefined }

function fixture(options: {
  probe?: string
  owner?: Record<string, unknown> | null
  ownerAlive?: boolean
  markerPresent?: boolean
  prestartOwner?: boolean
  forwardFails?: boolean
}) {
  const dir = mkdtempSync(join(tmpdir(), 'profer-ssh-env-'))
  const scriptPath = join(dir, 'core.js')
  const binaryPath = join(dir, 'profer-core')
  writeFileSync(scriptPath, 'script-bytes')
  writeFileSync(binaryPath, 'binary')
  const runs: Array<{ command: string; input?: Buffer }> = []
  const forwards: ForwardRecord[] = []
  let started = false
  const owner = options.owner === undefined
    ? { port: 7788, token: 'owner-token', coreId: 'ssh-core-1', pid: 4321 }
    : options.owner
  const deps: Partial<SshEnvironmentDeps> = {
    artifacts: { binaryPath, scriptPath, platform: 'linux', arch: 'x64' },
    run: async (host, command, runOptions) => {
      runs.push({ command, ...(runOptions?.input ? { input: runOptions.input } : {}) })
      if (command.includes('uname -s')) return { stdout: options.probe ?? 'Linux\nx86_64\n/home/dev', stderr: '', code: 0 }
      if (command.includes('nohup ./profer-core')) { started = true; return { stdout: '12345\n', stderr: '', code: 0 } }
      if (command.includes('core-connection.json')) {
        if (!owner || (!started && !options.prestartOwner)) return { stdout: '', stderr: '', code: 1 }
        return { stdout: JSON.stringify(owner), stderr: '', code: 0 }
      }
      if (command.includes('kill -0')) return { stdout: (options.ownerAlive ?? true) ? 'alive' : 'dead', stderr: '', code: 0 }
      if (command.includes('test -f')) return { stdout: options.markerPresent === false ? 'missing' : 'present', stderr: '', code: 0 }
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
  return { dir, deps, runs, forwards }
}

test('部署缺失产物、启动 detached Core、建立端口转发并返回端点', async () => {
  const f = fixture({ markerPresent: false })
  try {
    const opened = await openSshEnvironment({ host: 'build-box', deps: f.deps })
    const commands = f.runs.map(run => run.command)
    expect(commands.some(command => command.startsWith('mkdir -p '))).toBe(true)
    expect(f.runs.find(run => run.command.includes('core.js') && run.command.startsWith('cat >'))?.input?.toString()).toBe('script-bytes')
    expect(f.runs.find(run => run.command.includes('profer-core') && run.command.startsWith('cat >'))?.input?.toString()).toBe('binary')
    expect(commands.some(command => command.includes('chmod 755'))).toBe(true)
    expect(commands.some(command => command.includes('nohup ./profer-core core.js'))).toBe(true)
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