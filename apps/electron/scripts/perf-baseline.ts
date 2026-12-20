#!/usr/bin/env bun
/**
 * 性能基线（P0-1）：用隔离实例重复启动打包产物，采集可比较的冷启动与常驻指标。
 *
 * 为什么需要：「占用和流畅程度堪比系统原生」不能靠感觉验收。这里把三个可重复的数字固定下来：
 *   1. 冷启动各阶段耗时（主进程探针 at 时间戳：main-loaded → window-created → desktop-runtime-ready）
 *   2. 进程树 RSS / CPU（ps -axo pid,ppid,rss,pcpu，按父进程链聚合主进程与子进程）
 *   3. 状态文件（agent-sessions.json / agent-sessions-pi-state.json / agent-runs.json）大小变化
 *
 * 做法与 startup-smoke 一致：临时隔离目录 + `--user-data-dir` + PROFER_CONFIG_DIR，
 * 绝不触碰真实 ~/.profer；探针由 PROFER_STARTUP_PROBE_FILE 启用；主进程指标由
 * PROFER_PERF=1 + PROFER_PERF_FILE 落盘（src/main/lib/perf-metrics.ts）。
 *
 * 用法（仓库根目录）：
 *   bun apps/electron/scripts/perf-baseline.ts --help
 *   bun apps/electron/scripts/perf-baseline.ts --app out/mac-arm64/Profer.app --samples 5 --out perf.json
 *   bun apps/electron/scripts/perf-baseline.ts --timeout 60000 --interval-ms 500
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const DEFAULT_TIMEOUT_MS = 45_000
const DEFAULT_SAMPLES = 5
const DEFAULT_INTERVAL_MS = 1_000
const POLL_INTERVAL_MS = 100

const STATE_FILES = ['agent-sessions.json', 'agent-sessions-pi-state.json', 'agent-runs.json'] as const

export interface BaselineCliOptions {
  appPath?: string
  timeoutMs: number
  samples: number
  intervalMs: number
  outPath: string
  outputDir: string
  keepProfile: boolean
  /** 传给产物的额外参数（--app-args，如开发版 electron 需要传入的 "."）。 */
  appArgs: string[]
  /** 额外环境变量（--env KEY=VALUE，重复可多组）。 */
  env: Record<string, string>
  /** 子进程工作目录（--cwd；开发版 electron 需指向 apps/electron）。 */
  cwd?: string
}

export interface PerfStageRecord {
  stage: string
  at: string
  timestampMs: number | null
  detail: Record<string, unknown>
}

export interface PerfStageTimings {
  /** 各阶段相对 main-loaded 的毫秒偏移（探针未出现的为 null）。 */
  offsets: Record<string, number | null>
  /** 相邻阶段差值（ms）。 */
  deltas: Record<string, number | null>
  /** 从进程 spawn 到各阶段的墙钟耗时（ms），精度受轮询间隔限制。 */
  wallClockMs: Record<string, number | null>
  order: string[]
}

export interface ProcessSample {
  at: string
  elapsedMs: number
  /** 进程树内各进程之和：RSS KB、CPU %。 */
  rssKb: number
  cpuPercent: number
  processCount: number
  /** 是否落入常驻（desktop-runtime-ready 之后）采样。 */
  resident: boolean
}

export interface StateFileSample {
  name: string
  exists: boolean
  bytes: number
}

export interface StateFileReport {
  name: string
  exists: boolean
  initialBytes: number
  finalBytes: number
  deltaBytes: number
  maxBytes: number
  /** 观测到的写入次数（出现过的不同字节值次数，含回到已见大小）。 */
  changes: number
}

export interface SampleRunResult {
  index: number
  ok: boolean
  reason: string
  pid?: number
  startedAt: string
  durationMs: number
  stages: PerfStageTimings
  stageRecords: PerfStageRecord[]
  /** 主进程 perf 指标文件（PROFER_PERF_FILE）解析结果，缺失时为 null。 */
  mainPerf: unknown
  samples: ProcessSample[]
  stateFiles: StateFileReport[]
  exitCode: number | null
  timedOut: boolean
  stderrTail: string
  profileRoot?: string
}

export interface BaselineReport {
  generatedAt: string
  platform: NodeJS.Platform
  artifactLabel: string
  binary: string
  config: { timeoutMs: number; samples: number; intervalMs: number }
  runs: SampleRunResult[]
  summary: {
    okRuns: number
    failedRuns: number
    medianTotalMs: number | null
    medianStageDeltasMs: Record<string, number | null>
    medianResidentRssKb: number | null
    medianResidentCpuPercent: number | null
    maxResidentRssKb: number | null
    notes: string[]
  }
  notes: string[]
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

/** 解析要启动的产物；逻辑与 startup-smoke 保持一致（显式 --app 优先）。 */
export function resolvePerfArtifact(input: {
  platform: NodeJS.Platform
  outputDir: string
  appPath?: string
}): { binary: string; label: string } {
  const explicit = input.appPath ? resolve(input.appPath) : undefined
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`--app 指向的产物不存在: ${explicit}`)
    if (statSync(explicit).isDirectory()) {
      const contents = join(explicit, 'Contents', 'MacOS')
      if (!existsSync(contents)) throw new Error(`--app 目录不是 macOS .app bundle（缺少 Contents/MacOS）: ${explicit}`)
      const binary = readdirSync(contents)
        .map(name => join(contents, name))
        .find(path => !statSync(path).isDirectory())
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

/** 解析探针文件（多行 JSON，坏行忽略），保留 at 时间戳与 detail 供阶段耗时计算。 */
export function parseProbeRecords(content: string): PerfStageRecord[] {
  const records: PerfStageRecord[] = []
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const record = JSON.parse(trimmed) as Record<string, unknown>
      const stage = typeof record.stage === 'string' ? record.stage : undefined
      if (!stage) continue
      const at = typeof record.at === 'string' ? record.at : ''
      const parsed = at ? Date.parse(at) : Number.NaN
      const detail: Record<string, unknown> = { ...record }
      delete detail.at
      delete detail.stage
      records.push({ stage, at, timestampMs: Number.isFinite(parsed) ? parsed : null, detail })
    } catch {
      continue
    }
  }
  return records
}

/**
 * 计算阶段耗时：offsets 以 main-loaded 为 0 基准；deltas 是相邻阶段差；
 * wallClockMs 是相对 spawn 时刻的墙钟值（探针文件轮询会带来最多一个轮询周期的误差）。
 */
export function computeStageTimings(records: readonly PerfStageRecord[], spawnMs?: number): PerfStageTimings {
  const order: string[] = []
  const byStage = new Map<string, number>()
  for (const record of records) {
    if (record.timestampMs === null) continue
    if (!order.includes(record.stage)) order.push(record.stage)
    // 首次出现的时间为准（重复写入的阶段不覆盖）。
    if (!byStage.has(record.stage)) byStage.set(record.stage, record.timestampMs)
  }
  const base = byStage.get('main-loaded') ?? byStage.get(order[0] ?? '')
  const offsets: Record<string, number | null> = {}
  const deltas: Record<string, number | null> = {}
  const wallClockMs: Record<string, number | null> = {}
  let previous: number | undefined
  for (const stage of order) {
    const ts = byStage.get(stage)!
    offsets[stage] = base === undefined ? null : ts - base
    deltas[stage] = previous === undefined ? null : ts - previous
    wallClockMs[stage] = spawnMs === undefined ? null : ts - spawnMs
    previous = ts
  }
  return { offsets, deltas, wallClockMs, order }
}

/**
 * 解析 `ps -axo pid,ppid,rss,pcpu` 输出。
 * macOS 的 `-o pid=` 支持空头写法，但为兼容 Linux 这里也接受带表头行（首列非数字时跳过）。
 */
export function parsePsSnapshot(output: string): Array<{ pid: number; ppid: number; rssKb: number; cpuPercent: number }> {
  const rows: Array<{ pid: number; ppid: number; rssKb: number; cpuPercent: number }> = []
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const fields = trimmed.split(/\s+/)
    if (fields.length < 4) continue
    const pid = Number(fields[0])
    const ppid = Number(fields[1])
    const rssKb = Number(fields[2])
    const cpuPercent = Number(fields[3])
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue
    if (!Number.isFinite(rssKb) || !Number.isFinite(cpuPercent)) continue
    rows.push({ pid, ppid, rssKb, cpuPercent })
  }
  return rows
}

/** 从全部进程里聚出以 rootPid 为根的进程树（含 root 自身）。 */
export function collectProcessTree(
  rows: ReadonlyArray<{ pid: number; ppid: number; rssKb: number; cpuPercent: number }>,
  rootPid: number,
): { rssKb: number; cpuPercent: number; processCount: number } {
  const wanted = new Set<number>([rootPid])
  let grew = true
  while (grew) {
    grew = false
    for (const row of rows) {
      if (wanted.has(row.pid)) continue
      if (wanted.has(row.ppid)) {
        wanted.add(row.pid)
        grew = true
      }
    }
  }
  let rssKb = 0
  let cpuPercent = 0
  let processCount = 0
  for (const row of rows) {
    if (!wanted.has(row.pid)) continue
    rssKb += row.rssKb
    cpuPercent += row.cpuPercent
    processCount += 1
  }
  return { rssKb, cpuPercent, processCount }
}

function readStateFiles(configDir: string): StateFileSample[] {
  return STATE_FILES.map(name => {
    try {
      const stat = statSync(join(configDir, name))
      return { name, exists: stat.isFile(), bytes: stat.isFile() ? stat.size : 0 }
    } catch {
      return { name, exists: false, bytes: 0 }
    }
  })
}

function summarizeStateFiles(initial: StateFileSample[], writes: StateFileSample[][]): StateFileReport[] {
  return STATE_FILES.map((name, index) => {
    const first = initial[index] ?? { name, exists: false, bytes: 0 }
    const timeline = writes.map(sample => sample[index]?.bytes ?? 0)
    const finalBytes = timeline.at(-1) ?? first.bytes
    return {
      name,
      exists: first.exists || timeline.some(bytes => bytes > 0),
      initialBytes: first.bytes,
      finalBytes,
      deltaBytes: finalBytes - first.bytes,
      maxBytes: Math.max(first.bytes, ...timeline),
      changes: timeline.filter(bytes => bytes !== first.bytes).length,
    }
  })
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? Math.round((sorted[middle - 1]! + sorted[middle]!) / 2) : sorted[middle]!
}

function readPsTable(): Array<{ pid: number; ppid: number; rssKb: number; cpuPercent: number }> {
  if (process.platform === 'win32') return []
  try {
    // 同步执行 ps：采样点很稀（默认 1s 一次），同步调用能保证与时间戳一致。
    const output = spawnSync('ps', ['-axo', 'pid,ppid,rss,pcpu'], { encoding: 'utf8', timeout: 5_000 })
    if (output.error || typeof output.stdout !== 'string') return []
    return parsePsSnapshot(output.stdout)
  } catch {
    return []
  }
}

function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      /* 已经退出 */
    }
  }
}

async function waitForExit(child: ReturnType<typeof spawn>, timeoutMs = 5_000): Promise<void> {
  if (child.exitCode !== null) return
  await new Promise<void>((resolvePromise) => {
    const timer = setTimeout(() => {
      if (child.pid) killTree(child.pid)
      resolvePromise()
    }, timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolvePromise()
    })
  })
}

function tail(text: string, lines = 20): string {
  const all = text.split('\n').filter(line => line.length > 0)
  return all.slice(-lines).join('\n')
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

async function runSample(options: {
  binary: string
  artifactLabel: string
  index: number
  timeoutMs: number
  intervalMs: number
  keepProfile: boolean
  appArgs: readonly string[]
  env: Record<string, string>
  cwd?: string
}): Promise<SampleRunResult> {
  const profileRoot = mkdtempSync(join(tmpdir(), 'profer-perf-baseline-'))
  const probeFile = join(profileRoot, 'startup-probe.json')
  const perfFile = join(profileRoot, 'main-perf.json')
  const userDataDir = join(profileRoot, 'user-data')
  const configDir = join(profileRoot, 'config')

  const startedAtIso = new Date().toISOString()
  const spawnMs = Date.now()
  const child = spawn(options.binary, [`--user-data-dir=${userDataDir}`, ...options.appArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(options.cwd ? { cwd: options.cwd } : {}),
    detached: process.platform !== 'win32',
    env: {
      ...process.env,
      ...options.env,
      PROFER_STARTUP_PROBE_FILE: probeFile,
      PROFER_CONFIG_DIR: configDir,
      PROFER_PERF: '1',
      PROFER_PERF_FILE: perfFile,
    },
  })

  let stderr = ''
  child.stderr?.on('data', chunk => { stderr += String(chunk) })
  let exitCode: number | null = null
  child.once('exit', (code) => { exitCode = code })
  const pid = child.pid

  const records = (): PerfStageRecord[] => {
    if (!existsSync(probeFile)) return []
    try {
      return parseProbeRecords(readFileSync(probeFile, 'utf8'))
    } catch {
      return []
    }
  }

  const samples: ProcessSample[] = []
  let stateWrites: StateFileSample[][] = []
  const initialState = readStateFiles(configDir)
  let resident = false
  let timedOut = false
  let lastSampleAt = 0
  let reason = ''

  const sampleOnce = (): void => {
    const now = Date.now()
    if (pid && now - lastSampleAt >= options.intervalMs) {
      lastSampleAt = now
      const tree = collectProcessTree(readPsTable(), pid)
      samples.push({
        at: new Date(now).toISOString(),
        elapsedMs: now - spawnMs,
        rssKb: tree.rssKb,
        cpuPercent: Math.round(tree.cpuPercent * 10) / 10,
        processCount: tree.processCount,
        resident,
      })
      stateWrites.push(readStateFiles(configDir))
    }
  }

  // 阶段等待：探针站到 desktop-runtime-ready / bootstrap-failed 或进程退出即停。
  while (Date.now() - spawnMs < options.timeoutMs) {
    const current = records()
    const stages = current.map(record => record.stage)
    sampleOnce()
    if (stages.includes('desktop-runtime-ready')) {
      // 再常驻采样若干次（上限由 timeout 与 interval 决定），采集稳定期占用。
      resident = true
      const residentBudget = Math.min(options.timeoutMs - (Date.now() - spawnMs), options.intervalMs * 3)
      const residentUntil = Date.now() + Math.max(0, residentBudget)
      while (Date.now() < residentUntil) {
        await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, residentUntil - Date.now())))
        sampleOnce()
      }
      reason = 'desktop-runtime-ready'
      break
    }
    if (stages.includes('bootstrap-failed')) {
      reason = 'bootstrap-failed'
      break
    }
    if (exitCode !== null) {
      reason = `进程提前退出（exit ${exitCode}）`
      break
    }
    await sleep(POLL_INTERVAL_MS)
  }

  const finalRecords = records()
  if (!reason) {
    timedOut = true
    reason = timedOut ? '超时前未到达 desktop-runtime-ready' : '未知'
  }

  if (pid) {
    killTree(pid)
    await waitForExit(child)
  }

  if (samples.length === 0) sampleOnce()
  const finalState = readStateFiles(configDir)

  let mainPerf: unknown = null
  try {
    if (existsSync(perfFile)) mainPerf = JSON.parse(readFileSync(perfFile, 'utf8'))
  } catch {
    mainPerf = null
  }

  const ok = reason === 'desktop-runtime-ready'

  const result: SampleRunResult = {
    index: options.index,
    ok,
    reason,
    pid,
    startedAt: startedAtIso,
    durationMs: Date.now() - spawnMs,
    stages: computeStageTimings(finalRecords, spawnMs),
    stageRecords: finalRecords,
    mainPerf,
    samples,
    stateFiles: summarizeStateFiles(initialState, stateWrites),
    exitCode,
    timedOut,
    stderrTail: tail(stderr),
  }

  if (!options.keepProfile) rmSync(profileRoot, { recursive: true, force: true })
  else result.profileRoot = profileRoot

  // 状态文件末态兜底：常驻采样没覆盖时以已记录为准。
  if (stateWrites.length === 0) {
    result.stateFiles = summarizeStateFiles(initialState, [finalState])
  }

  return result
}

const KNOWN_FLAGS = new Set(['--app', '--target', '--timeout', '--samples', '--interval-ms', '--out', '--keep-profile', '--app-args', '--env', '--cwd', '--help', '-h'])

/** 未知参数直接报错（中文提示 + 非零退出），避免拼错参数静默跑成默认值。 */
function assertKnownFlags(args: readonly string[]): void {
  for (const arg of args) {
    if (arg.startsWith('-')) {
      const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
      if (!KNOWN_FLAGS.has(flag)) throw new Error(`未知参数: ${flag}（用 --help 查看可用参数）`)
    }
  }
}

export function parseCliArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): BaselineCliOptions {
  assertKnownFlags(args)
  const valueOf = (flag: string): string | undefined => {
    const equals = args.find(arg => arg.startsWith(`${flag}=`))
    if (equals) return equals.slice(flag.length + 1)
    const index = args.indexOf(flag)
    if (index === -1) return undefined
    const next = args[index + 1]
    if (next === undefined || next.startsWith('--')) throw new Error(`${flag} 缺少取值`)
    return next
  }

  const rawTimeout = valueOf('--timeout')
  const timeoutMs = rawTimeout === undefined ? DEFAULT_TIMEOUT_MS : Number(rawTimeout)
  if (!Number.isFinite(timeoutMs) || timeoutMs < 5_000) {
    throw new Error(`--timeout 必须是 >= 5000 的毫秒数，实际为 ${rawTimeout}`)
  }

  const rawSamples = valueOf('--samples')
  const samples = rawSamples === undefined ? DEFAULT_SAMPLES : Number(rawSamples)
  if (!Number.isInteger(samples) || samples < 1 || samples > 50) {
    throw new Error(`--samples 必须是 1..50 的整数，实际为 ${rawSamples}`)
  }

  const rawInterval = valueOf('--interval-ms')
  const intervalMs = rawInterval === undefined ? DEFAULT_INTERVAL_MS : Number(rawInterval)
  if (!Number.isFinite(intervalMs) || intervalMs < 100) {
    throw new Error(`--interval-ms 必须是 >= 100 的毫秒数，实际为 ${rawInterval}`)
  }

  const target = valueOf('--target') ?? 'oss'
  if (target !== 'oss' && target !== 'commercial') throw new Error(`--target 只能是 oss 或 commercial，实际为 ${target}`)

  const outPath = resolve(valueOf('--out') ?? join(tmpdir(), `profer-perf-baseline-${Date.now()}.json`))

  const extraEnv: Record<string, string> = {}
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    const eq = arg.startsWith('--env=')
    if (!eq && arg !== '--env') continue
    const kv = eq ? arg.slice('--env='.length) : args[i + 1]
    if (!kv || (!eq && kv.startsWith('--'))) throw new Error('--env 缺少 KEY=VALUE')
    const sep = kv.indexOf('=')
    if (sep <= 0) throw new Error(`--env 必须是 KEY=VALUE，实际为 ${kv}`)
    extraEnv[kv.slice(0, sep)] = kv.slice(sep + 1)
    if (!eq) i += 1
  }

  // --app-args 后面的续接值（可重复 --app-args，值不要求以 -- 开头时仍按位置吞一个）。
  const appArgs: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg.startsWith('--app-args=')) {
      appArgs.push(arg.slice('--app-args='.length))
    } else if (arg === '--app-args') {
      const next = args[i + 1]
      if (next === undefined) throw new Error('--app-args 缺少取值')
      appArgs.push(next)
      i += 1
    }
  }

  const rawCwd = valueOf('--cwd')
  const cwd = rawCwd === undefined ? undefined : resolve(rawCwd)
  if (cwd && !existsSync(cwd)) throw new Error(`--cwd 指向的目录不存在: ${cwd}`)

  return {
    appPath: valueOf('--app'),
    cwd,
    timeoutMs,
    samples,
    intervalMs,
    outPath,
    outputDir: resolve(
      import.meta.dir,
      '..',
      env.PROFER_ELECTRON_OUTPUT_DIR ?? (target === 'commercial' ? 'out-commercial' : 'out'),
    ),
    keepProfile: args.includes('--keep-profile'),
    appArgs,
    env: extraEnv,
  }
}

export function buildSummary(runs: readonly SampleRunResult[]): BaselineReport['summary'] {
  const okRuns = runs.filter(run => run.ok)
  // 固定顺序输出，便于跨版本/跨机器直接比较（与探针实际到达顺序无关）。
  const stageKeys = ['main-loaded', 'window-created', 'desktop-runtime-ready'] as const
  const medianStageDeltasMs: Record<string, number | null> = {}
  for (const stage of stageKeys) {
    medianStageDeltasMs[stage] = median(
      okRuns.map(run => run.stages.deltas[stage]).filter((value): value is number => typeof value === 'number'),
    )
  }
  // 冷启动总耗时以「最晚到达的阶段」相对 main-loaded 的偏移为准（阶段顺序可能因平台/版本不同）。
  const totalMs = okRuns
    .map(run => {
      const offsets = Object.values(run.stages.offsets).filter((value): value is number => typeof value === 'number')
      return offsets.length ? Math.max(...offsets) : null
    })
    .filter((value): value is number => typeof value === 'number')
  const residentSamples = okRuns.flatMap(run => run.samples.filter(sample => sample.resident))
  return {
    okRuns: okRuns.length,
    failedRuns: runs.length - okRuns.length,
    medianTotalMs: median(totalMs),
    medianStageDeltasMs,
    medianResidentRssKb: median(residentSamples.map(sample => sample.rssKb)),
    medianResidentCpuPercent: median(residentSamples.map(sample => sample.cpuPercent)),
    maxResidentRssKb: residentSamples.length ? Math.max(...residentSamples.map(sample => sample.rssKb)) : null,
    notes: [],
  }
}

const HELP = `性能基线（P0-1）：隔离实例重复启动打包产物，采集冷启动阶段耗时 / 进程树 RSS·CPU / 状态文件大小变化。

用法：
  bun apps/electron/scripts/perf-baseline.ts [选项]

选项：
  --app <路径>          要启动的产物（.app bundle 或可执行文件）。省略时按平台在输出目录查找
  --target <oss|commercial>  未指定 --app 时使用的发行版输出目录，默认 oss
  --timeout <ms>        单次启动等待 desktop-runtime-ready 的超时，默认 ${DEFAULT_TIMEOUT_MS}，必须 >= 5000
  --samples <n>         重复启动次数，默认 ${DEFAULT_SAMPLES}，范围 1..50
  --interval-ms <ms>    进程/状态文件采样间隔，默认 ${DEFAULT_INTERVAL_MS}，必须 >= 100
  --out <json 路径>      报告输出路径，默认写入系统临时目录
  --app-args <值>       传给产物的额外参数（可重复；如开发版 electron 需传 "."）
  --env <KEY=VALUE>     额外环境变量（可重复）
  --cwd <目录>          子进程工作目录（开发版 electron 需指向 apps/electron）
  --keep-profile        保留每次运行的隔离目录（排查用）
  --help, -h            显示本帮助

说明：
  - 每次运行使用临时隔离目录（--user-data-dir + PROFER_CONFIG_DIR），不会触碰 ~/.profer。
  - 子进程探测使用 ps -axo pid,ppid,rss,pcpu（macOS/Linux）；win32 跳过进程采样并在报告中注明。
  - 主进程指标由 PROFER_PERF=1 + PROFER_PERF_FILE 落盘，报告中为 runs[i].mainPerf。
  - 结果可重复比较：相同机器、相同产物、相同 --samples 下的中位数对比。
`

function printHelp(): void {
  console.log(HELP)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp()
    return
  }

  const options = parseCliArgs(argv)
  const artifact = resolvePerfArtifact({
    platform: process.platform,
    outputDir: options.outputDir,
    appPath: options.appPath,
  })

  const notes: string[] = []
  if (process.platform === 'win32') notes.push('win32 平台：进程树 RSS/CPU 采样已跳过（ps 不可用）。')

  console.log(`[性能基线] 产物: ${artifact.label}`)
  console.log(`[性能基线] 采样 ${options.samples} 次，间隔 ${options.intervalMs}ms，超时 ${options.timeoutMs}ms`)

  const runs: SampleRunResult[] = []
  for (let i = 0; i < options.samples; i += 1) {
    console.log(`[性能基线] 第 ${i + 1}/${options.samples} 次...`)
    const run = await runSample({
      binary: artifact.binary,
      artifactLabel: artifact.label,
      index: i,
      timeoutMs: options.timeoutMs,
      intervalMs: options.intervalMs,
      keepProfile: options.keepProfile,
      appArgs: options.appArgs,
      env: options.env,
      ...(options.cwd ? { cwd: options.cwd } : {}),
    })
    runs.push(run)
    const status = run.ok ? 'OK' : `失败（${run.reason}）`
    console.log(`[性能基线] 第 ${i + 1} 次 ${status}，耗时 ${run.durationMs}ms`)
  }

  const report: BaselineReport = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    artifactLabel: artifact.label,
    binary: artifact.binary,
    config: { timeoutMs: options.timeoutMs, samples: options.samples, intervalMs: options.intervalMs },
    runs,
    summary: buildSummary(runs),
    notes,
  }
  report.summary.notes = [...notes]

  mkdirSync(dirname(options.outPath), { recursive: true })
  writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(`[性能基线] 报告已写入: ${options.outPath}`)
  console.log(
    `[性能基线] 成功 ${report.summary.okRuns}/${runs.length}，` +
      `冷启动中位数 ${report.summary.medianTotalMs ?? 'n/a'}ms，` +
      `常驻 RSS 中位数 ${report.summary.medianResidentRssKb ?? 'n/a'}KB`,
  )

  if (report.summary.okRuns === 0) process.exit(1)
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[性能基线] 执行失败: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
