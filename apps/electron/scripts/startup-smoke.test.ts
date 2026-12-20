/**
 * 启动冒烟脚本的纯函数契约。
 *
 * 这条门禁的价值全在「判定不能假阳性、也不能假阴性」：
 * 0.16.27 的四套包构建/签名/元数据全绿但起不来，只有真启动产物才能拦住；
 * 而误报会让正常的发版被无故阻塞。所以把三个判定点（产物定位、探针解析、结论）
 * 都拆成纯函数单独测，真正的进程启动只在 verify:startup 里做。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { evaluateStartup, evaluateStartupBudget, formatTimings, parseArgs, parseProbeRecords, parseProbeStages, resolveStartupArtifact } from './startup-smoke'
import type { ProbeRecord } from './startup-smoke'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'profer-startup-smoke-test-'))
  roots.push(root)
  return root
}

describe('启动冒烟：产物定位', () => {
  test('macOS 在 out/<arch>/Profer.app 与 out/Profer.app 两种布局下都能找到可执行文件', () => {
    const root = tempRoot()
    const nested = join(root, 'mac-arm64', 'Profer.app', 'Contents', 'MacOS')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'Profer'), '#!/bin/sh\n')
    expect(resolveStartupArtifact({ platform: 'darwin', outputDir: root })).toEqual({
      binary: join(nested, 'Profer'),
      label: join(root, 'mac-arm64', 'Profer.app'),
    })

    const flat = tempRoot()
    const flatMacOs = join(flat, 'Profer.app', 'Contents', 'MacOS')
    mkdirSync(flatMacOs, { recursive: true })
    writeFileSync(join(flatMacOs, 'Profer'), '#!/bin/sh\n')
    expect(resolveStartupArtifact({ platform: 'darwin', outputDir: flat }).binary).toBe(join(flatMacOs, 'Profer'))
  })

  test('Windows 取 win-unpacked/Profer.exe；缺失时报错而不是静默通过', () => {
    const root = tempRoot()
    const unpacked = join(root, 'win-unpacked')
    mkdirSync(unpacked, { recursive: true })
    writeFileSync(join(unpacked, 'Profer.exe'), '')
    expect(resolveStartupArtifact({ platform: 'win32', outputDir: root }).binary).toBe(join(unpacked, 'Profer.exe'))
    expect(() => resolveStartupArtifact({ platform: 'win32', outputDir: join(root, 'missing') })).toThrow(/未找到 Windows 解包产物/)
  })

  test('--app 显式指向可执行文件时原样使用；目录必须是 .app bundle', () => {
    const root = tempRoot()
    const binary = join(root, 'Custom.exe')
    writeFileSync(binary, '')
    expect(resolveStartupArtifact({ platform: 'win32', outputDir: root, appPath: binary })).toEqual({ binary, label: binary })
    expect(() => resolveStartupArtifact({ platform: 'darwin', outputDir: root, appPath: root })).toThrow(/不是 macOS \.app bundle/)
  })
})

describe('启动冒烟：探针解析与结论', () => {
  test('探针按行解析 stage，坏行（进程被砍时的半行）忽略', () => {
    const content = [
      '{"stage":"main-loaded"}',
      '',
      '{"stage":"window-created"}',
      '{"stage":"trunc',
    ].join('\n')
    expect(parseProbeStages(content)).toEqual(['main-loaded', 'window-created'])
    expect(parseProbeStages('')).toEqual([])
  })

  test('窗口创建且桌面运行时就绪才通过', () => {
    expect(evaluateStartup({ stages: ['main-loaded', 'window-created', 'desktop-runtime-ready'], stderr: '', exitCode: null, timedOut: false }).ok).toBe(true)
    expect(evaluateStartup({ stages: ['main-loaded', 'window-created'], stderr: '', exitCode: null, timedOut: true }).ok).toBe(false)
    expect(evaluateStartup({ stages: ['main-loaded', 'window-created', 'bootstrap-failed'], stderr: '', exitCode: null, timedOut: false }).ok).toBe(false)
  })

  test('加载阶段崩溃（纯 ESM 包被顶层 require）单独报出，与“没有探针”区分开', () => {
    const result = evaluateStartup({
      stages: [],
      stderr: 'Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: No "exports" main defined in .../pi-coding-agent/package.json',
      exitCode: null,
      timedOut: true,
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('ERR_PACKAGE_PATH_NOT_EXPORTED')
  })

  test('只有 main-loaded 时按“没建出窗口”报告，而不是“没加载”', () => {
    const timedOut = evaluateStartup({ stages: ['main-loaded'], stderr: '', exitCode: null, timedOut: true })
    expect(timedOut.ok).toBe(false)
    expect(timedOut.reason).toContain('没有创建主窗口')

    const exited = evaluateStartup({ stages: ['main-loaded'], stderr: '', exitCode: 1, timedOut: false })
    expect(exited.reason).toContain('exit 1')
  })

  test('完全没有探针记录说明 bundle 没求值到主入口', () => {
    const result = evaluateStartup({ stages: [], stderr: '', exitCode: 1, timedOut: false })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('加载阶段')
  })

  test('bootstrap 抛错但降级窗口仍在，不算启动成功（需要人看）', () => {
    const result = evaluateStartup({ stages: ['main-loaded', 'bootstrap-failed'], stderr: '', exitCode: null, timedOut: true })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('bootstrap')
  })
})

describe('启动冒烟：耗时计算与预算', () => {
  const base = Date.parse('2026-12-20T00:00:00.000Z')
  const at = (offsetMs: number): string => new Date(base + offsetMs).toISOString()

  /** 与启动探针一致的三阶段序列；elapsedMs 可选，不传则只靠 at 时间戳。 */
  function readyRecords(options: { mainLoadedAt: number; windowAt: number; readyAt: number; withElapsed: boolean }): ProbeRecord[] {
    const elapsed = (previous: number | null, current: number): number | null =>
      options.withElapsed && previous !== null ? current - previous : null
    return [
      { stage: 'main-loaded', at: at(options.mainLoadedAt), timestampMs: base + options.mainLoadedAt, elapsedMs: null },
      { stage: 'window-created', at: at(options.windowAt), timestampMs: base + options.windowAt, elapsedMs: elapsed(options.mainLoadedAt, options.windowAt) },
      { stage: 'desktop-runtime-ready', at: at(options.readyAt), timestampMs: base + options.readyAt, elapsedMs: elapsed(options.windowAt, options.readyAt) },
    ]
  }

  test('parseProbeRecords 保留 at 与 elapsedMs；坏行与缺失字段不报错', () => {
    const content = [
      JSON.stringify({ at: at(0), stage: 'main-loaded', pid: 1, elapsedMs: null }),
      JSON.stringify({ at: at(400), stage: 'window-created', elapsedMs: 400 }),
      JSON.stringify({ at: at(1100), stage: 'desktop-runtime-ready', elapsedMs: 'bad' }),
      JSON.stringify({ at: 'not-a-date', stage: 'no-timestamp' }),
      '{"stage":"trunc',
    ].join('\n')
    const records = parseProbeRecords(content)
    expect(records.map(record => record.stage)).toEqual(['main-loaded', 'window-created', 'desktop-runtime-ready', 'no-timestamp'])
    expect(records[1]?.elapsedMs).toBe(400)
    // 非法 elapsedMs 当作缺失（读方退回 at 差值）；非法 at 当作无时间戳。
    expect(records[2]?.elapsedMs).toBeNull()
    expect(records[3]?.timestampMs).toBeNull()
  })

  test('预算内通过，并给出 spawn→ready / main-loaded→ready 两个口径的耗时', () => {
    const spawnAt = base - 600
    const result = evaluateStartupBudget({
      records: readyRecords({ mainLoadedAt: 0, windowAt: 400, readyAt: 1100, withElapsed: true }),
      budget: { maxRuntimeReadyMs: 5_000, spawnAtMs: spawnAt },
    })
    expect(result.ok).toBe(true)
    expect(result.timings.mainLoadedToRuntimeReadyMs).toBe(1_100)
    expect(result.timings.spawnToRuntimeReadyMs).toBe(1_700)
    expect(result.timings.stages.map(stage => stage.deltaMs)).toEqual([null, 400, 700])
    expect(result.timings.stages[2]?.sinceSpawnMs).toBe(1_700)
    expect(formatTimings(result.timings)).toContain('desktop-runtime-ready=700ms(spawn+1700ms)')
  })

  test('没有 elapsedMs 的旧探针退回相邻 at 时间戳差，结果一致', () => {
    const result = evaluateStartupBudget({
      records: readyRecords({ mainLoadedAt: 0, windowAt: 400, readyAt: 1100, withElapsed: false }),
      budget: { maxRuntimeReadyMs: 5_000, spawnAtMs: base - 600 },
    })
    expect(result.ok).toBe(true)
    expect(result.timings.mainLoadedToRuntimeReadyMs).toBe(1_100)
    expect(result.timings.spawnToRuntimeReadyMs).toBe(1_700)
  })

  test('阶段耗时只认探针 elapsedMs 而不是被轮询/事件循环拖大的墙钟', () => {
    // spawn → main-loaded 花了 4.7s（Electron 壳层慢），但探针记录之后立刻进入就绪：
    // spawn→ready 超预算，而 main-loaded→ready 在预算内——两个口径分别判定。
    const result = evaluateStartupBudget({
      records: readyRecords({ mainLoadedAt: 4_700, windowAt: 5_000, readyAt: 5_400, withElapsed: true }),
      budget: { maxRuntimeReadyMs: 5_000, spawnAtMs: base },
    })
    expect(result.timings.mainLoadedToRuntimeReadyMs).toBe(700)
    expect(result.timings.spawnToRuntimeReadyMs).toBe(5_400)
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('spawn → desktop-runtime-ready 5400ms')
  })

  test('超预算失败，原因里带上两个耗时与预算值', () => {
    const over = evaluateStartupBudget({
      records: readyRecords({ mainLoadedAt: 0, windowAt: 3_000, readyAt: 7_500, withElapsed: true }),
      budget: { maxRuntimeReadyMs: 5_000, spawnAtMs: base },
    })
    expect(over.ok).toBe(false)
    expect(over.reason).toContain('超预算')
    expect(over.reason).toContain('7500ms')
    expect(over.reason).toContain('5000ms')

    // 恰好等于预算不算超（边界取 > 而不是 >=）。
    const exactly = evaluateStartupBudget({
      records: readyRecords({ mainLoadedAt: 0, windowAt: 1_000, readyAt: 5_000, withElapsed: true }),
      budget: { maxRuntimeReadyMs: 5_000, spawnAtMs: base },
    })
    expect(exactly.ok).toBe(true)
  })

  test('缺 desktop-runtime-ready 时预算判定不通过，但不把“没起来”误报成“启动慢”', () => {
    const records: ProbeRecord[] = [
      { stage: 'main-loaded', at: at(0), timestampMs: base, elapsedMs: null },
      { stage: 'window-created', at: at(300), timestampMs: base + 300, elapsedMs: 300 },
    ]
    const result = evaluateStartupBudget({ records, budget: { maxRuntimeReadyMs: 5_000, spawnAtMs: base } })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('缺少 desktop-runtime-ready')
    expect(result.reason).not.toContain('超预算')
    expect(result.timings.mainLoadedToRuntimeReadyMs).toBeNull()
    expect(result.timings.spawnToRuntimeReadyMs).toBeNull()

    // 空探针同样只是“缺阶段”，不抛异常。
    const empty = evaluateStartupBudget({ records: [], budget: { maxRuntimeReadyMs: 5_000, spawnAtMs: base } })
    expect(empty.ok).toBe(false)
    expect(empty.reason).toContain('缺少 desktop-runtime-ready')
  })

  test('未设置预算（或显式关闭）时保持旧的“阶段到达即通过”判定', () => {
    const records = readyRecords({ mainLoadedAt: 0, windowAt: 3_000, readyAt: 30_000, withElapsed: true })
    expect(evaluateStartupBudget({ records }).ok).toBe(true)
    expect(evaluateStartupBudget({ records, budget: {} }).ok).toBe(true)
    // 即使阶段缺失也不做预算判定。
    expect(evaluateStartupBudget({ records: [], budget: {} }).ok).toBe(true)
  })

  test('没有 spawn 时刻时只用 main-loaded→ready 口径判定', () => {
    const records = readyRecords({ mainLoadedAt: 0, windowAt: 1_000, readyAt: 6_000, withElapsed: true })
    const result = evaluateStartupBudget({ records, budget: { maxRuntimeReadyMs: 5_000 } })
    expect(result.timings.spawnToRuntimeReadyMs).toBeNull()
    expect(result.timings.mainLoadedToRuntimeReadyMs).toBe(6_000)
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('main-loaded → desktop-runtime-ready 6000ms')
  })
})

describe('启动冒烟：参数解析', () => {
  test('默认走 out/，超时可覆盖；非法超时直接报错', () => {
    const options = parseArgs([], {})
    expect(options.timeoutMs).toBe(45_000)
    expect(options.maxRuntimeReadyMs).toBe(5_000)
    expect(basename(options.outputDir)).toBe('out')
    expect(options.keepProfile).toBe(false)

    const commercial = parseArgs(['--target', 'commercial', '--timeout', '90000', '--keep-profile'], {})
    expect(commercial.timeoutMs).toBe(90_000)
    expect(basename(commercial.outputDir)).toBe('out-commercial')
    expect(commercial.keepProfile).toBe(true)

    expect(() => parseArgs(['--timeout', '10'], {})).toThrow(/--timeout/)
    expect(() => parseArgs(['--target', 'other'], {})).toThrow(/--target/)
  })

  test('--max-runtime-ready-ms 可覆盖预算，0 表示关闭；非法值报错', () => {
    expect(parseArgs(['--max-runtime-ready-ms', '2500'], {}).maxRuntimeReadyMs).toBe(2_500)
    expect(parseArgs(['--max-runtime-ready-ms', '0'], {}).maxRuntimeReadyMs).toBe(0)
    expect(() => parseArgs(['--max-runtime-ready-ms', 'abc'], {})).toThrow(/--max-runtime-ready-ms/)
    expect(() => parseArgs(['--max-runtime-ready-ms', '-1'], {})).toThrow(/--max-runtime-ready-ms/)
  })
})
