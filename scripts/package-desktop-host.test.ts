import { expect, test } from 'bun:test'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { parseEditions, parseStartupBudget, pipeline, assets } = require('./package-desktop-host.cjs')

test('仅 Windows 接受显式启动预算；默认由验收器决定且不改变版别参数', () => {
  const args = (extra: string[]) => ['--editions', 'oss,commercial', ...extra]
  expect(parseStartupBudget(args([]), true)).toBeUndefined()
  const custom = args(['--startup-budget-ms', '6000'])
  expect(parseStartupBudget(custom, true)).toBe(6000)
  expect(parseEditions(custom)).toEqual(['oss', 'commercial'])
  expect(() => parseStartupBudget(args(['--startup-budget-ms', '6000']), false)).toThrow('启动预算')
  for (const value of ['0', '-1', '1.5', 'abc', '9000000']) {
    expect(() => parseStartupBudget(args(['--startup-budget-ms', value]), true)).toThrow('启动预算')
  }
})

test('目标严格限定为两个独立版别', () => {
  expect(parseEditions([])).toEqual(['oss', 'commercial'])
  expect(parseEditions(['--editions', 'commercial'])).toEqual(['commercial'])
  for (const name of ['oss,oss', '../oss', 'oss,', '']) expect(() => parseEditions(['--editions', name])).toThrow()
})

test('首版安装后即可编译；另一版安装失败也保留首版结果', async () => {
  const events: string[] = []
  let release!: () => void
  const started = new Promise<void>(resolve => { release = resolve })
  await expect(pipeline(['oss', 'commercial'], true, {
    extract: () => {},
    install: async (name: string) => {
      if (name === 'commercial') { await started; throw new Error('install failed') }
    },
    compile: (name: string) => { events.push(name); release() },
    pack: (name: string) => events.push(`ok:${name}`),
  })).rejects.toThrow('install failed')
  expect(events).toEqual(['oss', 'ok:oss'])
})

test('只有 Mac 制盘互斥，Windows 两版允许同时组装', async () => {
  for (const win of [false, true]) {
    let active = 0, max = 0
    await pipeline(['oss', 'commercial'], win, {
      extract: () => {}, install: () => {}, compile: () => {},
      pack: async () => {
        max = Math.max(max, ++active)
        await new Promise(resolve => setImmediate(resolve))
        active--
      },
    })
    expect(max).toBe(win ? 2 : 1)
  }
})

test('只收集安装资产，拒绝缺失或空的配套文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-assets-'))
  try {
    const mac = ['app.dmg', 'app.dmg.blockmap', 'app.zip', 'app.zip.blockmap', 'latest-mac.yml']
    const win = ['app.exe', 'app.exe.blockmap', 'latest.yml', 'packaged-pi-probe.out.log']
    for (const name of [...mac, ...win, 'debug.log']) writeFileSync(join(dir, name), 'fixture')
    expect(assets(dir, false)).toEqual(mac)
    expect(assets(dir, true)).toEqual(win)
    rmSync(join(dir, mac[3]!))
    writeFileSync(join(dir, win[3]!), '')
    expect(() => assets(dir, false)).toThrow('app.zip.blockmap')
    expect(() => assets(dir, true)).toThrow('packaged-pi-probe.out.log')
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('Windows 打包可以并发，但启动验收互斥且不因首版失败阻断另一版', async () => {
  const events: string[] = []
  await expect(pipeline(['oss', 'commercial'], true, {
    extract: () => {}, install: () => {}, compile: () => {},
    pack: (edition: string, startup: (action: () => Promise<void>) => Promise<void>) => startup(async () => {
      events.push(`start:${edition}`)
      await new Promise<void>(resolve => setImmediate(resolve))
      events.push(`end:${edition}`)
      if (edition === 'oss') throw new Error('预算超限')
    }),
  })).rejects.toThrow('预算超限')
  expect(events).toEqual(['start:oss', 'end:oss', 'start:commercial', 'end:commercial'])
})

test('共享 Renderer 按归档、版别和完整文件内容隔离', () => {
  const { rendererDigest, validateRenderer } = require('./package-desktop-host.cjs')
  const root = mkdtempSync(join(tmpdir(), 'renderer-digest-'))
  try {
    writeFileSync(join(root, 'index.html'), 'abc')
    const ticket = { edition: 'oss', source: 'batch1', sha256: rendererDigest(root) }
    const check = (edition = 'oss', source = 'batch1') => validateRenderer(ticket, edition, source, root)
    check()
    expect(() => check('commercial')).toThrow('不匹配')
    expect(() => check('oss', 'batch2')).toThrow('不匹配')
    writeFileSync(join(root, 'index.html'), 'xyz')
    expect(() => check()).toThrow('不匹配')
    writeFileSync(join(root, 'binary.node'), 'native')
    expect(() => rendererDigest(root)).toThrow('非静态')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Windows 步骤从实际入口读取，原生编译提前且不遗漏任何校验，复杂命令回退', () => {
  const { nativeSteps } = require('./package-desktop-host.cjs')
  const scripts = require('../apps/electron/package.json').scripts
  for (const commercial of [true, false]) {
    const script = scripts[commercial ? 'build:commercial' : 'build:github']
    const renderer = commercial ? 'build:renderer:commercial' : 'build:renderer'
    const names: string[] = nativeSteps(script, renderer)
    expect(names.slice(-2)).toEqual([renderer, `verify:renderer-edition:${commercial ? 'commercial' : 'oss'}`])
    expect(names.map(name => `bun run ${name}`).sort()).toEqual(script.split(' && ').sort())
    expect(nativeSteps(`${script} || exit 1`, renderer)).toBeNull()
    expect(nativeSteps(script, 'build:renderer:unknown')).toBeNull()
  }
})

test('Mac 启用独立卷名时允许两个版别同时组装', async () => {
  const events: string[] = []
  await pipeline([{ isolatedDmg: true }, { isolatedDmg: true }], false, {
    extract: () => {}, install: () => {}, compile: () => {},
    pack: async () => {
      events.push('start')
      await new Promise<void>(resolve => setImmediate(resolve))
      events.push('done')
    },
  })
  expect(events).toEqual(['start', 'start', 'done', 'done'])
})

test('首测阶段按真实探针留存，不把进程退出与清理计入启动', () => {
  const { captureStartup } = require('./package-desktop-host.cjs')
  const sample: Record<string, number> = { 'verify:startup': 12793 }
  captureStartup(sample, '[启动拆分] spawn → 入口 3000ms，入口 → main-loaded 2315ms')
  captureStartup(sample, '[启动冒烟] 关键耗时: main-loaded → desktop-runtime-ready 2735ms，spawn → desktop-runtime-ready 8050ms')
  expect(sample).toEqual({
    'verify:startup': 12793, 'startup:spawnToEntry': 3000, 'startup:entryToMain': 2315,
    'startup:mainToReady': 2735, 'startup:spawnToReady': 8050,
  })
})


test('只回收本批版别及临时文件，保留结果、日志和未计划目录', async () => {
  const { cleanStaging } = require('./package-desktop-host.cjs')
  const root = mkdtempSync(join(tmpdir(), 'host-staging-'))
  try {
    const keep = ['result', 'commercial', 'tmp-commercial', 'renderer-commercial', 'other']
    const remove = ['oss', 'tmp-oss', 'renderer-oss']
    for (const name of [...keep, ...remove]) {
      mkdirSync(join(root, name))
      writeFileSync(join(root, name, 'data'), 'keep')
    }
    writeFileSync(join(root, 'source.tar'), 'archive')
    writeFileSync(join(root, 'oss-verify-startup.log'), '5001ms')
    await expect(cleanStaging(root, ['oss', '../other'], true)).rejects.toThrow('清理目标')
    expect(existsSync(join(root, 'oss'))).toBe(true)
    mkdirSync(join(root, 'result/.oss.partial'))
    await cleanStaging(root, ['oss'], true)
    expect(existsSync(join(root, 'result/.oss.partial'))).toBe(false)
    for (const name of [...remove, 'source.tar']) expect(existsSync(join(root, name))).toBe(false)
    for (const name of keep) expect(existsSync(join(root, name, 'data'))).toBe(true)
    expect(existsSync(join(root, 'oss-verify-startup.log'))).toBe(true)
  } finally { rmSync(root, { recursive: true }) }
})


test('同卷移动合格资产，暂存回收后保留原始文件，不做第二份拷贝', async () => {
  const { collectAssets, cleanStaging } = require('./package-desktop-host.cjs')
  const root = mkdtempSync(join(tmpdir(), 'collect-assets-'))
  const log = openSync(join(root, 'collect.log'), 'w')
  try {
    const out = join(root, 'oss/out'), result = join(root, 'result')
    mkdirSync(out, { recursive: true })
    mkdirSync(result)
    for (const file of ['app.exe', 'app.exe.blockmap', 'latest.yml', 'packaged-pi-probe.out.log']) {
      writeFileSync(join(out, file), 'data')
    }
    const inode = statSync(join(out, 'app.exe')).ino
    collectAssets(out, result, 'oss', true, log)
    expect(existsSync(join(out, 'app.exe'))).toBe(false)
    await cleanStaging(root, ['oss'], true)
    expect(statSync(join(result, 'oss/app.exe')).ino).toBe(inode)
    expect(assets(join(result, 'oss'), true)).toHaveLength(4)
  } finally { closeSync(log); rmSync(root, { recursive: true }) }
})
