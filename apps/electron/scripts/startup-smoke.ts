#!/usr/bin/env bun
/**
 * 打包产物启动冒烟：真正把刚打好的应用拉起来一次。
 *
 * 背景（0.16.27）：四套包全部「构建成功 + 签名正确 + 更新元数据齐全」，但主进程 CJS bundle
 * 顶层 require 了纯 ESM 包，应用在加载阶段抛 ERR_PACKAGE_PATH_NOT_EXPORTED，窗口根本没创建。
 * typecheck / 单测 / 包结构 / 签名 / 元数据都发现不了——因为它们从不启动产物。
 *
 * 做法：用隔离的 userData 与配置目录启动解包产物，等主进程探针写出 `window-created`
 * 与 `desktop-runtime-ready`；探针由 `PROFER_STARTUP_PROBE_FILE` 启用（src/main/lib/startup-probe.ts）。
 *
 * 用法（apps/electron 目录下）：
 *   bun run verify:startup
 *   bun run verify:startup --app out/mac-arm64/Profer.app
 *   PROFER_ELECTRON_OUTPUT_DIR=out-commercial bun run verify:startup
 *   bun run verify:startup --timeout 60000 --keep-profile   # 失败排查时保留隔离目录
 *   bun run verify:startup --max-runtime-ready-ms 3000      # 收紧启动耗时预算（默认 5000，0 表示关闭）
 */

import { spawn } from 'node:child_process'
import { createServer, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const DEFAULT_TIMEOUT_MS = 45_000

/**
 * 默认启动耗时预算：spawn → desktop-runtime-ready。
 *
 * 参考 perf-baseline 实测的温启动约 0.8–1s，给 5s 留出抖动余量（磁盘冷、首启建索引、
 * 杀毒扫描、CI 机器慢一个量级都不至于误报）。预算不是性能目标，是「启动明显退化 /
 * 主进程死循环」的封顶线；真要卡到接近实测请用 --max-runtime-ready-ms 显式收紧。
 */
const DEFAULT_MAX_RUNTIME_READY_MS = 5_000

/** 探针中构成「启动完成」的阶段。 */
const READY_STAGES = ['window-created', 'desktop-runtime-ready'] as const

/** 主进程加载阶段崩溃时 Electron 打到 stderr 的特征串。 */
export const FATAL_STDERR_PATTERNS: readonly string[] = [
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'App threw an error during load',
  'A JavaScript error occurred in the main process',
]

export interface StartupArtifact {
  /** 实际要 spawn 的可执行文件。 */
  binary: string
  /** 给人看的产物描述（app bundle 或 exe 路径）。 */
  label: string
}

export interface StartupEvaluation {
  ok: boolean
  reason: string
}

export interface ProbeRecord {
  stage: string
  /** 探针写入时的 ISO 时间戳（解析失败时为 null）。 */
  at: string
  timestampMs: number | null
  /** 探针侧记录的「距上一条探针」增量（缺失或非法时为 null）。 */
  elapsedMs: number | null
}

export interface StageTiming {
  stage: string
  /** 相对上一阶段的耗时（ms）。 */
  deltaMs: number | null
  /** 相对 spawn 的墙钟耗时（ms）。 */
  sinceSpawnMs: number | null
}

export interface StartupTimings {
  /** 各阶段耗时（按探测顺序）。 */
  stages: StageTiming[]
  /** main-loaded → desktop-runtime-ready；任一缺失为 null。 */
  mainLoadedToRuntimeReadyMs: number | null
  /** spawn → desktop-runtime-ready；desktop-runtime-ready 缺失为 null。 */
  spawnToRuntimeReadyMs: number | null
}

export interface StartupBudget {
  /** 预算上限（ms）；undefined 表示不做预算判定。 */
  maxRuntimeReadyMs?: number
  /** spawn 时刻（ms 时间戳）；缺失时只能看探针之间的增量。 */
  spawnAtMs?: number
}

export interface BudgetEvaluation {
  ok: boolean
  reason: string
  timings: StartupTimings
}

function findMacAppBundle(outputDir: string): string | null {
  const direct = join(outputDir, 'Profer.app')
  if (existsSync(direct)) return direct
  if (!existsSync(outputDir)) return null
  for (const entry of readdirSync(outputDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const candidate = join(outputDir, entry.name, 'Profer.app')
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 解析要启动的产物。显式 `appPath` 优先（可用于启动任意已打包产物），
 * 否则按平台/发行版在 electron-builder 的输出目录里找。
 */
export function resolveStartupArtifact(input: {
  platform: NodeJS.Platform
  outputDir: string
  appPath?: string
}): StartupArtifact {
  const explicit = input.appPath ? resolve(input.appPath) : undefined
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`--app 指向的产物不存在: ${explicit}`)
    if (statSync(explicit).isDirectory()) {
      // 目录只接受 macOS 的 .app bundle：Contents/MacOS 下固定有可执行文件。
      const contents = join(explicit, 'Contents', 'MacOS')
      if (!existsSync(contents)) throw new Error(`--app 目录不是 macOS .app bundle（缺少 Contents/MacOS）: ${explicit}`)
      const names = readdirSync(contents)
      const binary = names.map(name => join(contents, name)).find(path => !statSync(path).isDirectory())
      if (!binary) throw new Error(`.app bundle 缺少可执行文件: ${contents}`)
      return { binary, label: explicit }
    }
    return { binary: explicit, label: explicit }
  }

  if (input.platform === 'darwin') {
    const bundle = findMacAppBundle(input.outputDir)
    if (!bundle) throw new Error(`未找到 macOS 解包产物（Profer.app）: ${input.outputDir}`)
    const macOsDir = join(bundle, 'Contents', 'MacOS')
    const binary = readdirSync(macOsDir)
      .map(name => join(macOsDir, name))
      .find(path => !statSync(path).isDirectory())
    if (!binary) throw new Error(`Profer.app 缺少可执行文件: ${macOsDir}`)
    return { binary, label: bundle }
  }

  if (input.platform === 'win32') {
    const binary = join(input.outputDir, 'win-unpacked', 'Profer.exe')
    if (!existsSync(binary)) throw new Error(`未找到 Windows 解包产物: ${binary}`)
    return { binary, label: binary }
  }

  const binary = join(input.outputDir, 'linux-unpacked', 'profer')
  if (!existsSync(binary)) throw new Error(`未找到 Linux 解包产物: ${binary}`)
  return { binary, label: binary }
}

/** 探针文件是多行 JSON；只取 stage 序列。坏行忽略（写一半被杀时会留残行）。 */
export function parseProbeStages(content: string): string[] {
  return parseProbeRecords(content).map(record => record.stage)
}

/** 解析探针记录：保留 stage、at 与 elapsedMs，供耗时与预算判定使用。 */
export function parseProbeRecords(content: string): ProbeRecord[] {
  const records: ProbeRecord[] = []
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const record = JSON.parse(trimmed) as { stage?: unknown; at?: unknown; elapsedMs?: unknown }
      if (typeof record.stage !== 'string') continue
      const at = typeof record.at === 'string' ? record.at : ''
      const parsedAt = at ? Date.parse(at) : Number.NaN
      records.push({
        stage: record.stage,
        at,
        timestampMs: Number.isFinite(parsedAt) ? parsedAt : null,
        elapsedMs: typeof record.elapsedMs === 'number' && Number.isFinite(record.elapsedMs) ? record.elapsedMs : null,
      })
    } catch {
      continue
    }
  }
  return records
}

/**
 * 计算各阶段耗时。
 *
 * - deltaMs 优先取探针的 elapsedMs：它剔除了 JS 线程卡顿（setTimeout 延迟）带来的
 *   读数偏大，而阶段耗时预算要看的正是阶段本身花了多久；没写 elapsedMs 的旧探针
 *   退回相邻 at 时间戳差。
 * - main-loaded → desktop-runtime-ready 同样优先累加这段区间的 elapsedMs。
 */
export function computeStartupTimings(records: readonly ProbeRecord[], spawnAtMs?: number): StartupTimings {
  const stages: StageTiming[] = []
  let previousTimestamp: number | null = null
  let deltaSumSinceMainLoaded: number | null = null
  let mainLoadedToRuntimeReadyMs: number | null = null
  let spawnToRuntimeReadyMs: number | null = null

  for (const record of records) {
    const deltaFromTimestamps = previousTimestamp !== null && record.timestampMs !== null
      ? Math.max(0, record.timestampMs - previousTimestamp)
      : null
    const deltaMs = record.elapsedMs ?? deltaFromTimestamps
    stages.push({
      stage: record.stage,
      deltaMs,
      sinceSpawnMs: spawnAtMs !== undefined && record.timestampMs !== null ? Math.max(0, record.timestampMs - spawnAtMs) : null,
    })

    if (record.stage === 'main-loaded') {
      deltaSumSinceMainLoaded = 0
    } else if (deltaSumSinceMainLoaded !== null && deltaMs !== null) {
      deltaSumSinceMainLoaded += deltaMs
    }
    if (record.stage === 'desktop-runtime-ready' && mainLoadedToRuntimeReadyMs === null) {
      mainLoadedToRuntimeReadyMs = deltaSumSinceMainLoaded
      if (record.timestampMs !== null && spawnAtMs !== undefined) {
        spawnToRuntimeReadyMs = Math.max(0, record.timestampMs - spawnAtMs)
      }
    }
    previousTimestamp = record.timestampMs
  }

  return { stages, mainLoadedToRuntimeReadyMs, spawnToRuntimeReadyMs }
}

/**
 * 启动耗时预算判定。
 *
 * - 未给预算时直接通过（保持旧的「阶段到达即通过」判定）；
 * - 阶段缺失时不在这里报错：启动成败由 evaluateStartup 决定，这里只回答「够不够快」；
 * - spawn → ready 与 main-loaded → ready 两个口径都在预算内才算通过；
 *   前者覆盖 Electron 冷启动/壳层加载，后者覆盖我们自己的 bundle 与 bootstrap。
 * - main-loaded → ready 先判：它只累加探针 elapsedMs，不会被轮询间隔/事件循环卡顿
 *   放大；spawn → ready 包含进程创建与启动器开销，作为兜底撞顶。
 */
export function evaluateStartupBudget(input: {
  records: readonly ProbeRecord[]
  budget?: StartupBudget
}): BudgetEvaluation {
  const timings = computeStartupTimings(input.records, input.budget?.spawnAtMs)
  const limit = input.budget?.maxRuntimeReadyMs
  if (limit === undefined) {
    return { ok: true, reason: '未设置启动耗时预算', timings }
  }
  const breakdown = formatTimings(timings)
  if (timings.mainLoadedToRuntimeReadyMs !== null && timings.mainLoadedToRuntimeReadyMs > limit) {
    return {
      ok: false,
      reason: `启动耗时超预算：main-loaded → desktop-runtime-ready ${timings.mainLoadedToRuntimeReadyMs}ms > 预算 ${limit}ms（${breakdown}）`,
      timings,
    }
  }
  if (timings.spawnToRuntimeReadyMs !== null && timings.spawnToRuntimeReadyMs > limit) {
    return {
      ok: false,
      reason: `启动耗时超预算：spawn → desktop-runtime-ready ${timings.spawnToRuntimeReadyMs}ms > 预算 ${limit}ms（${breakdown}）`,
      timings,
    }
  }
  if (timings.mainLoadedToRuntimeReadyMs === null && timings.spawnToRuntimeReadyMs === null) {
    return { ok: false, reason: `缺少 desktop-runtime-ready 探针，无法确认启动耗时是否在预算 ${limit}ms 内`, timings }
  }
  return {
    ok: true,
    reason: `启动耗时在预算内（上限 ${limit}ms）：main-loaded → ready ${timings.mainLoadedToRuntimeReadyMs ?? '?'}ms` +
      `，spawn → ready ${timings.spawnToRuntimeReadyMs ?? '?'}ms（${breakdown}）`,
    timings,
  }
}

/** 一行阶段耗时摘要，写日志用。 */
export function formatTimings(timings: StartupTimings): string {
  if (timings.stages.length === 0) return '无阶段记录'
  return timings.stages
    .map(stage => `${stage.stage}=${stage.deltaMs === null ? '?' : `${stage.deltaMs}ms`}${stage.sinceSpawnMs === null ? '' : `(spawn+${stage.sinceSpawnMs}ms)`}`)
    .join(' → ')
}

/**
 * 判定一次启动是否成功。
 *
 * - 窗口创建与桌面运行时就绪都必须通过；
 * - stderr 特征串优先报出来，方便直接认出 0.16.27 这类加载期崩溃；
 * - 只有 `main-loaded` 说明模块求值过了但没建出窗口，与完全没加载区分开。
 */
export function evaluateStartup(input: {
  stages: readonly string[]
  stderr: string
  exitCode: number | null
  timedOut: boolean
}): StartupEvaluation {
  const fatal = FATAL_STDERR_PATTERNS.find(pattern => input.stderr.includes(pattern))
  if (fatal) return { ok: false, reason: `主进程加载阶段崩溃（stderr 命中 "${fatal}"）` }
  if (input.stages.includes('bootstrap-failed')) return { ok: false, reason: 'bootstrap 抛错（探针记录 bootstrap-failed），应用进入了降级模式' }
  if (input.stages.includes('window-created') && input.stages.includes('desktop-runtime-ready')) return { ok: true, reason: '主窗口已创建且桌面运行时已就绪' }
  if (input.stages.includes('window-created')) return { ok: false, reason: '主窗口已创建，但桌面运行时未就绪' }

  if (input.stages.includes('main-loaded')) {
    return {
      ok: false,
      reason: input.timedOut
        ? 'bundle 已加载，但超时前没有创建主窗口'
        : `bundle 已加载，进程在创建主窗口前退出（exit ${input.exitCode}）`,
    }
  }

  return {
    ok: false,
    reason: input.exitCode !== null && !input.timedOut
      ? `主进程在加载阶段就退出了（exit ${input.exitCode}），探针没有任何记录`
      : '主进程在加载阶段没有任何探针记录（bundle 求值没走到 index.ts 顶部）',
  }
}

interface SmokeOptions {
  appPath?: string
  timeoutMs: number
  /** 启动耗时预算（spawn → desktop-runtime-ready）；0 表示关闭预算判定。 */
  maxRuntimeReadyMs: number
  outputDir: string
  keepProfile: boolean
}

export function parseArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): SmokeOptions {
  const valueOf = (flag: string): string | undefined => {
    const index = args.indexOf(flag)
    return index === -1 ? undefined : args[index + 1]
  }
  const rawTimeout = valueOf('--timeout')
  const timeoutMs = rawTimeout === undefined ? DEFAULT_TIMEOUT_MS : Number(rawTimeout)
  if (!Number.isFinite(timeoutMs) || timeoutMs < 5_000) {
    throw new Error(`--timeout 必须是 >= 5000 的毫秒数，实际为 ${rawTimeout}`)
  }
  const rawBudget = valueOf('--max-runtime-ready-ms')
  const maxRuntimeReadyMs = rawBudget === undefined ? DEFAULT_MAX_RUNTIME_READY_MS : Number(rawBudget)
  if (!Number.isFinite(maxRuntimeReadyMs) || maxRuntimeReadyMs < 0) {
    throw new Error(`--max-runtime-ready-ms 必须是 >= 0 的毫秒数（0 表示不判预算），实际为 ${rawBudget}`)
  }
  const target = valueOf('--target') ?? 'oss'
  if (target !== 'oss' && target !== 'commercial') throw new Error(`--target 只能是 oss 或 commercial，实际为 ${target}`)
  return {
    appPath: valueOf('--app'),
    timeoutMs,
    maxRuntimeReadyMs,
    outputDir: resolve(
      import.meta.dir,
      '..',
      env.PROFER_ELECTRON_OUTPUT_DIR ?? (target === 'commercial' ? 'out-commercial' : 'out'),
    ),
    keepProfile: args.includes('--keep-profile'),
  }
}

function tail(text: string, lines = 40): string {
  const all = text.split('\n').filter(line => line.length > 0)
  return all.slice(-lines).join('\n')
}

async function terminate(child: ReturnType<typeof spawn>): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  const pid = child.pid
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
      killer.once('error', reject)
      killer.once('close', code => code === 0 ? resolve() : reject(new Error(`taskkill 失败: ${code}`)))
    })
  } else {
    // 只关闭本次冒烟创建的独立进程组，不影响正在运行的正式版。
    try { process.kill(-pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
  }
  const force = setTimeout(() => {
    if (process.platform !== 'win32') {
      try { process.kill(-pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }
  }, 5000)
  try { await exited } finally { clearTimeout(force) }
}

export async function listenForProbe(notify: (pid: number) => void) {
  // Unix socket 的路径长度有限，不能拼接任意深的 TMPDIR。
  const id = `pf-start-${randomUUID()}`
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\${id}` : `/tmp/${id}.sock`
  const active = new Set<Socket>()
  const server = createServer(socket => {
    active.add(socket)
    socket.on('close', () => active.delete(socket))
    socket.on('error', () => socket.destroy())
    let frame = ''
    socket.on('data', chunk => {
      frame += String(chunk)
      if (/^\d{1,10}\n$/.test(frame)) notify(Number(frame))
      if (frame.includes('\n') || frame.length > 10) socket.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(address, resolve)
  })
  return { address, close() {
    for (const socket of active) socket.destroy()
    server.close()
  } }
}

/** 探针记录是否已集齐「启动完成」所需的阶段。 */
function hasReadyStages(stages: readonly string[]): boolean {
  return READY_STAGES.every(stage => stages.includes(stage))
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const artifact = resolveStartupArtifact({
    platform: process.platform,
    outputDir: options.outputDir,
    appPath: options.appPath,
  })

  const profileRoot = mkdtempSync(join(tmpdir(), 'profer-startup-smoke-'))
  const probeFile = join(profileRoot, 'startup-probe.json')
  const userDataDir = join(profileRoot, 'user-data')
  const configDir = join(profileRoot, 'config')

  console.log(`[启动冒烟] 产物: ${artifact.label}`)
  console.log(`[启动冒烟] 隔离目录: ${profileRoot}`)
  console.log(`[启动冒烟] 启动耗时预算: ${options.maxRuntimeReadyMs > 0 ? `${options.maxRuntimeReadyMs}ms（spawn → desktop-runtime-ready）` : '已关闭'}`)

  let stdout = ''
  let stderr = ''
  let timedOut = false
  let stages: string[] = []
  let records: ProbeRecord[] = []
  let finish!: () => void
  const completed = new Promise<void>(resolve => { finish = resolve })
  const listener = await listenForProbe(pid => {
    if (pid !== child.pid || !existsSync(probeFile)) return
    records = parseProbeRecords(readFileSync(probeFile, 'utf8'))
    stages = records.map(record => record.stage)
    if (hasReadyStages(stages) || stages.includes('bootstrap-failed')) finish()
  })
  const startedAt = Date.now()
  const child = spawn(artifact.binary, [`--user-data-dir=${userDataDir}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // 独立进程组：应用会派生 GPU / renderer 等子进程，超时后要一起收掉。
    detached: process.platform !== 'win32',
    env: {
      ...process.env,
      // 探针开关：只有这里设置的路径会写入，正常启动不产生文件。
      PROFER_STARTUP_PROBE_FILE: probeFile,
      PROFER_STARTUP_PROBE_SOCKET: listener.address,
      // 隔离配置根，冒烟绝不碰用户真实的 ~/.profer/。
      PROFER_CONFIG_DIR: configDir,
    },
  })

  const deadline = setTimeout(() => { timedOut = true; finish() }, options.timeoutMs)
  child.stdout?.on('data', chunk => { stdout += String(chunk) })
  child.stderr?.on('data', chunk => {
    stderr += String(chunk)
    if (FATAL_STDERR_PATTERNS.some(pattern => stderr.includes(pattern))) finish()
  })
  child.once('exit', () => finish())
  child.once('error', error => { stderr += error.message; finish() })
  await completed
  clearTimeout(deadline)
  listener.close()
  const entry = /\[启动拆分\] bundle-entry (\d+)/.exec(stdout)
  const loaded = records.find(record => record.stage === 'main-loaded')?.timestampMs
  if (entry && loaded) console.log(`[启动拆分] spawn → 入口 ${Number(entry[1]) - startedAt}ms，入口 → main-loaded ${loaded - Number(entry[1])}ms`)
  const exitCode = child.exitCode
  const evaluation = evaluateStartup({ stages, stderr, exitCode, timedOut })
  // 预算只在阶段已到达时判定；阶段没到的失败原因由 evaluateStartup 给出，
  // 不把「超时没起来」误报成「启动慢」。
  const budget = evaluateStartupBudget({
    records,
    budget: evaluation.ok && options.maxRuntimeReadyMs > 0
      ? { maxRuntimeReadyMs: options.maxRuntimeReadyMs, spawnAtMs: startedAt }
      : undefined,
  })
  // 预算只影响「已经起来」的启动：没起来时由 evaluateStartup 决定失败与原因，
  // 不把「缺 desktop-runtime-ready」当成额外的一条失败原因重复输出。
  const budgetFailed = evaluation.ok && !budget.ok
  const ok = evaluation.ok && budget.ok
  const timings = budget.timings
  await terminate(child)

  // 各阶段耗时无条件打印：失败时看得到慢在哪一段，成功时也能积累基线。
  console.log(`[启动冒烟] 阶段耗时: ${formatTimings(timings)}`)
  console.log(`[启动冒烟] 关键耗时: main-loaded → desktop-runtime-ready ${timings.mainLoadedToRuntimeReadyMs ?? '?'}ms，spawn → desktop-runtime-ready ${timings.spawnToRuntimeReadyMs ?? '?'}ms`)

  if (ok) {
    console.log(`[启动冒烟] 通过：${evaluation.reason}；${budget.reason}（墙钟 ${Math.round((Date.now() - startedAt) / 100) / 10}s）`)
  } else {
    console.error(`[启动冒烟] 失败：${evaluation.ok ? budget.reason : evaluation.reason}`)
    if (budgetFailed) {
      console.error('[启动冒烟] 启动能到达就绪，但耗时超过了预算：排查本次改动是否拉长了启动关键路径，')
      console.error('[启动冒烟] 或确认当前机器是否存在冷盘/杀毒扫描等干扰后用 --max-runtime-ready-ms 显式调整预算。')
    }
    console.error(`[启动冒烟] 探针记录: ${stages.length ? stages.join(' → ') : '(无)'}`)
    if (stderr.trim()) console.error(`[启动冒烟] stderr 末尾:\n${tail(stderr)}`)
    if (stdout.trim()) console.error(`[启动冒烟] stdout 末尾:\n${tail(stdout)}`)
    if (!evaluation.ok) console.error('[启动冒烟] 这类失败一定意味着“产物起不来”，不要发版。')
  }

  if (!options.keepProfile) rmSync(profileRoot, { recursive: true, force: true })
  else console.error(`[启动冒烟] 隔离目录已保留: ${profileRoot}`)

  process.exit(ok ? 0 : 1)
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[启动冒烟] 执行失败: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
