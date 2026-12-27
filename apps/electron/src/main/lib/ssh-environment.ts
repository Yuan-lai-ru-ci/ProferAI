/**
 * SSH 执行环境传输（P5）。
 *
 * 桌面出站 SSH：探测远端 → 复用远端已运行的 owner（`.core-owner.json`）→ 否则
 * 优先用远端已安装的 `profer serve` 拉起常驻服务（跨平台/架构，不依赖随包产物）→
 * 只有没有可用 CLI 时才按内容哈希部署随包独立 Core 产物（同平台/同架构）→
 * 读 owner 描述符 → 建立本地端口转发。
 * 所有命令通过注入的 run 执行（默认系统 OpenSSH，BatchMode 禁止密码交互），
 * 便于单元测试与后续 Windows/WSL 适配。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, connect } from 'node:net'
import { join } from 'node:path'
import { isCoreVersionCompatible } from '@profer/shared'

const HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/

/**
 * SSH 连接失败分类：A/C 据此展示原因与下一步；retryable 只表示重试可能恢复，
 * 是否允许用户重试仍由界面决定（身份/配置类错误需要先改配置或安装 CLI）。
 */
export type SshEnvironmentErrorCode =
  | 'invalid-host'
  | 'ssh-probe'
  | 'unsupported-platform'
  | 'identity'
  | 'runtime-unavailable'
  | 'cli-start'
  | 'owner-timeout'
  | 'deploy'
  | 'forward'

const RETRYABLE: Record<SshEnvironmentErrorCode, boolean> = {
  'invalid-host': false,
  'ssh-probe': true,
  'unsupported-platform': false,
  identity: false,
  'runtime-unavailable': false,
  'cli-start': true,
  'owner-timeout': true,
  deploy: true,
  forward: true,
}

export class SshEnvironmentError extends Error {
  readonly code: SshEnvironmentErrorCode
  readonly retryable: boolean
  constructor(code: SshEnvironmentErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options)
    this.name = 'SshEnvironmentError'
    this.code = code
    this.retryable = RETRYABLE[code]
  }
}

export function isSshEnvironmentError(value: unknown): value is SshEnvironmentError {
  return value instanceof SshEnvironmentError
}

export interface SshCommandResult { stdout: string; stderr: string; code: number }
export interface SshRunOptions { input?: Buffer; timeoutMs?: number }

/** 远端 Core 的 `/identity` 结果（只保留核验需要的字段）。 */
export interface SshRemoteIdentity {
  protocolVersion: number
  coreId: string
  version: string
}

export interface SshForwardProcess {
  kill(signal?: NodeJS.Signals): void
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void
}

export interface SshArtifacts {
  binaryPath: string
  scriptPath: string
  platform: NodeJS.Platform
  arch: string
  /**
   * 完整运行目录（apps/core/dist 或打包 resources/bin）。
   *
   * core.js 的 external 依赖（zod / Claude SDK / Pi 包）、`core-runtime.json` 与
   * `default-skills/` 都在同目录：只传两个文件的结果是新机器上 `Cannot find package 'zod'`
   * 或退化成联网自动安装未锁定版本。存在该字段时按整目录流式部署。
   */
  directory?: string
}

export interface SshEnvironmentDeps {
  run(host: string, command: string, options?: SshRunOptions): Promise<SshCommandResult>
  /** 把本地运行目录（tar 流）上传到远端目录；未提供时回退到旧的双文件上传。 */
  uploadDirectory?(host: string, remoteDir: string, directory: string, timeoutMs?: number): Promise<void>
  spawnForward(host: string, localPort: number, remotePort: number): SshForwardProcess
  reserveLocalPort(): Promise<number>
  waitLocalPort(port: number, timeoutMs: number): Promise<void>
  /** 通过本地转发读取远端 Core 身份；缺省用 HTTP GET /identity。 */
  verifyIdentity?(baseUrl: string, token: string): Promise<SshRemoteIdentity>
  artifacts?: SshArtifacts
  sleep(ms: number): Promise<void>
  now(): number
}

export interface SshEnvironmentEndpoint {
  /** 本地转发地址；CoreClient 直接使用。 */
  baseUrl: string
  token: string
  coreId: string
  remotePort: number
  pid: number
}

export interface OpenedSshEnvironment {
  host: string
  endpoint: SshEnvironmentEndpoint
  /** 只关闭本地转发；远端服务保持 detached，不被停止。 */
  stop(): void
  /** 本地转发非预期退出（断线等）时通知一次；主动 stop 不触发。返回取消订阅函数。 */
  onExit(listener: () => void): () => void
}

export interface OpenSshEnvironmentInput {
  host: string
  deps?: Partial<SshEnvironmentDeps>
}

interface CoreOwnerDescriptor { port: number; token: string; coreId: string; pid: number }

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function validateHost(host: string): string {
  const trimmed = host.trim()
  if (!trimmed || trimmed.length > 200 || !HOST_PATTERN.test(trimmed)) throw new SshEnvironmentError('invalid-host', 'SSH 主机名无效')
  return trimmed
}

async function fetchRemoteIdentity(baseUrl: string, token: string): Promise<SshRemoteIdentity> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5_000)
  ;(timer as { unref?: () => void }).unref?.()
  try {
    const response = await fetch(`${baseUrl}/identity`, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal })
    if (!response.ok) throw new Error(`/identity 返回 ${response.status}`)
    const body = await response.json() as Partial<SshRemoteIdentity>
    return {
      protocolVersion: typeof body.protocolVersion === 'number' ? body.protocolVersion : Number.NaN,
      coreId: typeof body.coreId === 'string' ? body.coreId : '',
      version: typeof body.version === 'string' ? body.version : '',
    }
  } finally { clearTimeout(timer) }
}

/** 身份、协议或版本不符必须明确失败；不得再拉第二份服务或回退旧部署。 */
function assertRemoteIdentity(identity: SshRemoteIdentity, owner: CoreOwnerDescriptor): void {
  if (identity.protocolVersion !== 1) throw new SshEnvironmentError('identity', `远端 Core 协议版本不兼容: ${String(identity.protocolVersion)}`)
  if (!identity.coreId || identity.coreId !== owner.coreId) throw new SshEnvironmentError('identity', '远端 Core 身份与连接描述符不一致，已拒绝连接')
  if (!isCoreVersionCompatible(identity.version)) throw new SshEnvironmentError('identity', `远端 Core 版本 ${identity.version || '(未知)'} 低于最低兼容版本，请先升级远端 Profer`)
}

function mapRemotePlatform(uname: string): NodeJS.Platform | undefined {
  if (uname === 'Darwin') return 'darwin'
  if (uname === 'Linux') return 'linux'
  return undefined
}

function mapRemoteArch(unameArch: string): string | undefined {
  if (unameArch === 'x86_64' || unameArch === 'amd64') return 'x64'
  if (unameArch === 'arm64' || unameArch === 'aarch64') return 'arm64'
  return undefined
}

function parseOwner(body: string): CoreOwnerDescriptor | undefined {
  if (!body.trim()) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return undefined }
  if (!parsed || typeof parsed !== 'object') return undefined
  const owner = parsed as Partial<CoreOwnerDescriptor> & { version?: unknown }
  // 与 Core `LocalCoreOwnerEndpoint` 同形：version=1，pid 正整数，port 1-65535，token 非空。
  if (owner.version !== 1 || !Number.isSafeInteger(owner.pid) || owner.pid! < 1
    || !Number.isInteger(owner.port) || !(owner.port! > 0) || owner.port! > 65_535
    || typeof owner.token !== 'string' || !owner.token
    || typeof owner.coreId !== 'string' || !owner.coreId) return undefined
  return { port: owner.port!, token: owner.token, coreId: owner.coreId, pid: owner.pid! }
}

/** 默认产物：打包用 resources/bin，开发用 apps/core/dist（须由 build 生成）。 */
export function defaultSshArtifacts(options: { resourcesPath?: string; packaged?: boolean } = {}): SshArtifacts {
  const candidates: string[] = []
  // 打包后 `process.resourcesPath` 指向 app 的 Resources 目录（bin 由 electron-builder 放入）；
  // 显式传入的 resourcesPath 优先。未打包的 Electron 里该目录不含 profer-core，会自然落到开发路径。
  const resourcesPath = options.resourcesPath ?? (process as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) candidates.push(join(resourcesPath, 'bin'))
  candidates.push(join(process.cwd(), 'apps/core/dist'), join(process.cwd(), '../core/dist'))
  const directory = candidates.find(candidate => existsSync(join(candidate, 'profer-core')) && existsSync(join(candidate, 'core.js')))
  if (!directory) throw new Error('未找到可部署的 Core 产物（需要 apps/core/dist 或打包 resources/bin）')
  return {
    binaryPath: join(directory, 'profer-core'),
    scriptPath: join(directory, 'core.js'),
    directory,
    platform: process.platform,
    arch: process.arch,
  }
}

export function createDefaultSshDeps(artifacts?: SshArtifacts): SshEnvironmentDeps {
  return {
    run(host, command, options = {}) {
      return new Promise<SshCommandResult>((resolve, reject) => {
        const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host, command], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        const timeout = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* 已退出 */ } reject(new Error(`SSH 命令超时：${host}`)) }, options.timeoutMs ?? 30_000)
        ;(timeout as { unref?: () => void }).unref?.()
        child.stdout.on('data', chunk => { stdout += String(chunk) })
        child.stderr.on('data', chunk => { stderr += String(chunk) })
        // ssh 可能在 stdin 仍写入大 Buffer（Core 产物上传）时提前退出（认证失败/known_hosts/
        // 超时 SIGKILL），此时 stdin 会发出 EPIPE；没有监听就是未捕获异常，会打崩主进程。
        child.stdin.on('error', () => { /* 以 close 的退出码收敛错误 */ })
        child.on('error', error => { clearTimeout(timeout); reject(error) })
        child.on('close', code => { clearTimeout(timeout); resolve({ stdout, stderr, code: code ?? 1 }) })
        if (options.input) child.stdin.end(options.input)
        else child.stdin.end()
      })
    },
    uploadDirectory(host, remoteDir, directory, timeoutMs = 600_000) {
      // 本地 tar 流 → ssh 远端解包：整目录（core.js + node_modules + default-skills +
      // core-runtime.json）必须一起部署，external 依赖不会随 core.js 打包。
      return new Promise<void>((resolveDone, reject) => {
        const remote = `mkdir -p ${shellQuote(remoteDir)} && tar -xf - -C ${shellQuote(remoteDir)}`
        const tar = spawn('tar', ['-C', directory, '-cf', '-', '.'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        const ssh = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host, remote], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
        let stderr = ''
        let settled = false
        const finish = (error?: Error): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          try { tar.kill('SIGKILL') } catch { /* 已退出 */ }
          try { ssh.kill('SIGKILL') } catch { /* 已退出 */ }
          if (error) reject(error); else resolveDone()
        }
        const timer = setTimeout(() => finish(new Error(`SSH 运行目录上传超时：${host}`)), timeoutMs)
        ;(timer as { unref?: () => void }).unref?.()
        tar.on('error', error => finish(error))
        ssh.on('error', error => finish(error))
        tar.stdout.on('error', error => finish(error))
        ssh.stdin?.on('error', () => { /* 以 ssh 退出码收敛 */ })
        ssh.stderr?.on('data', chunk => { stderr += String(chunk) })
        tar.stdout.pipe(ssh.stdin!)
        tar.on('close', code => { if (code !== 0) finish(new Error(`本地打包失败（退出码 ${code}）`)) })
        ssh.on('close', code => code === 0 ? finish() : finish(new Error(stderr.trim() || `远端解包失败（退出码 ${code}）`)))
      })
    },
    spawnForward(host, localPort, remotePort) {
      const child = spawn('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`, host], {
        windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'],
      })
      // spawn 失败（系统没有 ssh、EACCES）是异步 error；没有监听就是未捕获异常。
      const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
      let exited = false
      const reportExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (exited) return
        exited = true
        for (const listener of exitListeners) listener(code, signal)
      }
      child.on('error', () => reportExit(null, null))
      child.on('exit', (code, signal) => reportExit(code, signal))
      return {
        kill: signal => { try { child.kill(signal ?? 'SIGTERM') } catch { /* 已退出 */ } },
        onExit: listener => { exitListeners.push(listener) },
      }
    },
    async reserveLocalPort() {
      const server = createServer()
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve())
      })
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      await new Promise<void>(resolve => server.close(() => resolve()))
      if (!port) throw new Error('无法分配本地转发端口')
      return port
    },
    async waitLocalPort(port, timeoutMs) {
      const deadline = Date.now() + timeoutMs
      let lastError: unknown
      while (Date.now() < deadline) {
        try {
          await new Promise<void>((resolve, reject) => {
            const socket = connect({ host: '127.0.0.1', port })
            socket.once('connect', () => { socket.destroy(); resolve() })
            socket.once('error', error => { socket.destroy(); reject(error) })
          })
          return
        } catch (error) { lastError = error; await new Promise(resolve => setTimeout(resolve, 100)) }
      }
      throw new Error(`等待 SSH 端口转发超时: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
    },
    verifyIdentity: fetchRemoteIdentity,
    artifacts,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    now: () => Date.now(),
  }
}

async function readOwner(deps: SshEnvironmentDeps, host: string, configDir: string): Promise<CoreOwnerDescriptor | undefined> {
  // 独立 Core 的 owner 描述符是隐藏文件 `.core-owner.json`（session-store 的
  // publishLocalCoreOwner 写出：version/pid/port/coreId/token）。
  // `core-connection.json` 是 TLS 连接状态（证书/共享开关/绑定），不含 token/pid，不能拿来当端点。
  const result = await deps.run(host, `cat ${shellQuote(`${configDir}/.core-owner.json`)} 2>/dev/null`)
  if (result.code !== 0) return undefined
  return parseOwner(result.stdout)
}

async function ownerAlive(deps: SshEnvironmentDeps, host: string, pid: number): Promise<boolean> {
  const result = await deps.run(host, `kill -0 ${pid} 2>/dev/null && echo alive || echo dead`)
  return result.code === 0 && result.stdout.includes('alive')
}

/** 非交互 SSH 往往不加载 shell 配置；也检查 install.sh 的标准安装位置。 */
async function findRemoteCli(deps: SshEnvironmentDeps, host: string): Promise<string | undefined> {
  const located = await deps.run(host, 'command -v profer 2>/dev/null || { test -x "$HOME/.local/bin/profer" && printf %s "$HOME/.local/bin/profer"; }')
  const path = located.stdout.trim()
  if (located.code !== 0 || !path.startsWith('/') || /[\r\n]/.test(path)) return undefined
  const help = await deps.run(host, `${shellQuote(path)} serve --help 2>/dev/null`)
  return help.code === 0 && /(?:^|\s)profer serve(?:\s|$)/.test(help.stdout) ? path : undefined
}

/** 只接受已发布、进程存活的端点；陈旧描述符不代表本次启动成功。 */
async function waitForOwner(deps: SshEnvironmentDeps, host: string, configDir: string): Promise<CoreOwnerDescriptor | undefined> {
  const deadline = deps.now() + 20_000
  while (deps.now() < deadline) {
    await deps.sleep(250)
    const candidate = await readOwner(deps, host, configDir)
    if (candidate && await ownerAlive(deps, host, candidate.pid)) return candidate
  }
  return undefined
}

/**
 * 原随包产物部署路径（仅无可用 CLI 时）：按内容哈希建远端目录，整目录上传，
 * 再以 `--desktop-independent` 启动同平台/同架构的 Core 并等 owner 描述符。
 */
async function deployAndStartCore(
  deps: SshEnvironmentDeps, host: string, home: string, artifacts: SshArtifacts, configDir: string,
): Promise<CoreOwnerDescriptor> {
  const script = readFileSync(artifacts.scriptPath)
  const binary = readFileSync(artifacts.binaryPath)
  const manifestPath = artifacts.directory ? join(artifacts.directory, 'core-runtime.json') : undefined
  // 目录部署的键必须覆盖运行清单：launcher/node_modules 变化时 core.js 可能不变。
  const hash = createHash('sha256').update(script)
    .update(manifestPath && existsSync(manifestPath) ? readFileSync(manifestPath) : Buffer.alloc(0))
    .digest('hex').slice(0, 16)
  const remoteDir = `${home}/.profer/remote/${hash}`

  // 整目录部署必须同时看到运行清单与 node_modules：core.js 的 external 依赖（zod /
  // Claude SDK / Pi 包）与 default-skills 不在 core.js 里，只传两个文件会起不来。
  const directoryDeploy = Boolean(artifacts.directory)
  const markerCommand = directoryDeploy
    ? `test -f ${shellQuote(`${remoteDir}/core.js`)} && test -x ${shellQuote(`${remoteDir}/profer-core`)} && test -f ${shellQuote(`${remoteDir}/core-runtime.json`)} && test -d ${shellQuote(`${remoteDir}/node_modules`)} && echo present || echo missing`
    : `test -f ${shellQuote(`${remoteDir}/core.js`)} && test -x ${shellQuote(`${remoteDir}/profer-core`)} && echo present || echo missing`

  const mkdir = await deps.run(host, `mkdir -p ${shellQuote(remoteDir)}`)
  if (mkdir.code !== 0) throw new SshEnvironmentError('deploy', `远端目录创建失败：${mkdir.stderr.trim()}`)
  const marker = await deps.run(host, markerCommand)
  if (!marker.stdout.includes('present')) {
    if (artifacts.directory && deps.uploadDirectory) {
      try { await deps.uploadDirectory(host, remoteDir, artifacts.directory) }
      catch (error) { throw new SshEnvironmentError('deploy', `Core 运行目录上传失败：${error instanceof Error ? error.message : String(error)}`, { cause: error }) }
    } else {
      const uploadScript = await deps.run(host, `cat > ${shellQuote(`${remoteDir}/core.js`)}`, { input: script, timeoutMs: 120_000 })
      if (uploadScript.code !== 0) throw new SshEnvironmentError('deploy', `Core 脚本上传失败：${uploadScript.stderr.trim()}`)
      const uploadBinary = await deps.run(host, `cat > ${shellQuote(`${remoteDir}/profer-core`)}`, { input: binary, timeoutMs: 300_000 })
      if (uploadBinary.code !== 0) throw new SshEnvironmentError('deploy', `Core 二进制上传失败：${uploadBinary.stderr.trim()}`)
      // cat > 不校验字节数：网络中断/配额不足可能留下截断文件，而 marker 只看存在+可执行。
      // 用可移植的 wc -c（macOS/Linux 都有）核对大小，避免损坏产物被后续打开反复复用。
      for (const [name, expected] of [['core.js', script.byteLength], ['profer-core', binary.byteLength]] as const) {
        const check = await deps.run(host, `wc -c < ${shellQuote(`${remoteDir}/${name}`)}`)
        if (check.code !== 0 || Number(check.stdout.trim()) !== expected) {
          await deps.run(host, `rm -f ${shellQuote(`${remoteDir}/${name}`)}`).catch(() => undefined)
          throw new SshEnvironmentError('deploy', `Core 产物上传不完整（${name}），请重试`)
        }
      }
    }
    const chmod = await deps.run(host, `chmod 755 ${shellQuote(`${remoteDir}/profer-core`)}`)
    if (chmod.code !== 0) throw new SshEnvironmentError('deploy', `Core 权限设置失败：${chmod.stderr.trim()}`)
    const deployed = await deps.run(host, markerCommand)
    if (!deployed.stdout.includes('present')) throw new SshEnvironmentError('deploy', 'Core 运行目录部署后仍缺少必需文件（core.js / profer-core / core-runtime.json / node_modules）')
  }

  // 必须带 `--desktop-independent`：Core 的独立常驻判定（owner 执行锁、随机 apiKey、
  // 127.0.0.1:0 临时端口、发布 .core-owner.json）只看 argv，PROFER_CORE_PROFILE 只影响
  // profile 字段。缺这个参数时远端会以无鉴权的 owner 模式监听固定端口且永不发布描述符。
  const start = await deps.run(host,
    `cd ${shellQuote(remoteDir)} && PROFER_CORE_PROFILE=independent PROFER_CONFIG_DIR=${shellQuote(configDir)} PROFER_CORE_RUNTIME_DIR=${shellQuote(remoteDir)} ` +
    `nohup ./profer-core core.js --desktop-independent >> ${shellQuote(`${remoteDir}/core.log`)} 2>&1 < /dev/null & echo $!`)
  if (start.code !== 0) throw new SshEnvironmentError('deploy', `远端 Core 启动失败：${start.stderr.trim() || `退出码 ${start.code}`}`)
  const owner = await waitForOwner(deps, host, configDir)
  if (!owner) throw new SshEnvironmentError('owner-timeout', '远端 Core 未在超时内发布连接描述符（检查 core.log）')
  return owner
}

export async function openSshEnvironment(input: OpenSshEnvironmentInput): Promise<OpenedSshEnvironment> {
  const host = validateHost(input.host)
  const deps: SshEnvironmentDeps = { ...createDefaultSshDeps(), ...input.deps }

  const probe = await deps.run(host, 'uname -s; uname -m; printf %s "$HOME"')
  if (probe.code !== 0) throw new SshEnvironmentError('ssh-probe', `SSH 连接失败：${probe.stderr.trim() || `退出码 ${probe.code}`}`)
  const [remoteOs, remoteArchRaw, home] = probe.stdout.split(/\r?\n/)
  if (!remoteOs || !remoteArchRaw || !home) throw new SshEnvironmentError('ssh-probe', 'SSH 探测输出不完整（uname/$HOME）')
  const remotePlatform = mapRemotePlatform(remoteOs.trim())
  const remoteArch = mapRemoteArch(remoteArchRaw.trim())
  if (!remotePlatform || !remoteArch) throw new SshEnvironmentError('unsupported-platform', `不支持的远端平台: ${remoteOs.trim()}/${remoteArchRaw.trim()}`)
  const configDir = `${home.trim()}/.profer`

  let owner = await readOwner(deps, host, configDir)
  if (owner && !await ownerAlive(deps, host, owner.pid)) owner = undefined

  // 没有可用 owner 时，先看远端有没有已安装的 CLI：`profer serve` 跨平台跨架构，
  // 不依赖随包 Core 产物（不再需要同平台同架构、也不需要上传任何文件）。
  if (!owner) {
    const cliPath = await findRemoteCli(deps, host)
    if (cliPath) {
      // 带引号的 --config-dir：远端家目录可能含空格。nohup + 重定向与旧 Core 启动保持一致。
      const logPath = `${configDir}/serve.log`
      const start = await deps.run(host,
        `umask 077; mkdir -p ${shellQuote(configDir)} && cd ${shellQuote(home.trim())} || exit 1; ` +
        `nohup ${shellQuote(cliPath)} serve --config-dir ${shellQuote(configDir)} >> ${shellQuote(logPath)} 2>&1 < /dev/null & echo $!`)
      // CLI 启动失败不静默降级到随包产物部署：否则会把同一台机器的数据根再启一份。
      if (start.code !== 0) throw new SshEnvironmentError('cli-start', `远端 profer serve 启动失败：${start.stderr.trim() || `退出码 ${start.code}`}`)
      owner = await waitForOwner(deps, host, configDir)
      if (!owner) throw new SshEnvironmentError('owner-timeout', '远端 profer serve 未在超时内发布连接描述符（检查 ~/.profer/serve.log）')
    }
  }

  // 无可用 CLI 才走原同平台/同架构的随包产物部署路径。
  if (!owner) {
    const artifacts = deps.artifacts ?? defaultSshArtifacts()
    if (remotePlatform !== artifacts.platform || remoteArch !== artifacts.arch) {
      throw new SshEnvironmentError('runtime-unavailable',
        `远端未安装支持 serve 的 Profer CLI，且远端平台 ${remotePlatform}-${remoteArch} 与随包 Core 产物 ${artifacts.platform}-${artifacts.arch} 不一致；请在远端安装 Profer CLI 后重试`)
    }
    owner = await deployAndStartCore(deps, host, home.trim(), artifacts, configDir)
  }

  const localPort = await deps.reserveLocalPort()
  const forward = deps.spawnForward(host, localPort, owner.port)
  let forwardExited = false
  let stopped = false
  let notified = false
  const exitListeners = new Set<() => void>()
  const notifyExit = (): void => {
    if (notified || stopped) return
    notified = true
    for (const listener of [...exitListeners]) {
      try { listener() } catch { /* 单个监听器失败不影响其余通知 */ }
    }
    exitListeners.clear()
  }
  const stop = (): void => { if (stopped) return; stopped = true; forward.kill('SIGTERM') }
  forward.onExit(() => { forwardExited = true; notifyExit() })
  try {
    await deps.waitLocalPort(localPort, 8_000)
  } catch (error) {
    stop()
    throw new SshEnvironmentError('forward', 'SSH 端口转发未建立（检查密钥/known_hosts/网络）', { cause: error })
  }
  if (forwardExited) {
    stop()
    throw new SshEnvironmentError('forward', 'SSH 端口转发提前退出')
  }

  const baseUrl = `http://127.0.0.1:${localPort}`
  // 转发建立后先核验身份：远端被换掉/协议或版本不兼容时必须明确失败，不做任何回退。
  let identity: SshRemoteIdentity
  try {
    identity = await (deps.verifyIdentity ?? fetchRemoteIdentity)(baseUrl, owner.token)
    assertRemoteIdentity(identity, owner)
  } catch (error) {
    stop()
    if (error instanceof SshEnvironmentError) throw error
    throw new SshEnvironmentError('identity', `远端 Core 身份核验失败：${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  const onExit = (listener: () => void): (() => void) => {
    if (notified) { listener(); return () => undefined }
    exitListeners.add(listener)
    return () => { exitListeners.delete(listener) }
  }
  return { host, endpoint: { baseUrl, token: owner.token, coreId: identity.coreId, remotePort: owner.port, pid: owner.pid }, stop, onExit }
}
