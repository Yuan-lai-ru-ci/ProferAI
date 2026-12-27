import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'

const { options, packageDesktop, dispatch, verifyTarget } = require('./package-desktop.cjs')
const { openCache, keyOf } = require('./desktop-artifact-cache.cjs')

type Edition = 'oss' | 'commercial'
type Ready = (edition: Edition) => void
function produce(dir: string, edition: Edition, mac: boolean) {
  mkdirSync(dir, { recursive: true })
  const product = edition === 'oss' ? 'Profer' : 'Profer-Commercial'
  const stem = `${product}-1.2.3-arm64`
  const files = mac ? [`${stem}${edition === 'oss' ? '-mac' : ''}.zip`, `${stem}.dmg`] : [`${product}-Setup-1.2.3.exe`]
  let feed = 'version: 1.2.3\nfiles:\n'
  for (const name of files) {
    writeFileSync(join(dir, name), name)
    writeFileSync(join(dir, `${name}.blockmap`), 'test')
    const hash = createHash('sha512').update(name).digest('base64')
    feed += `  - url: ${name}\n    sha512: ${hash}\n    size: ${name.length}\n`
  }
  writeFileSync(join(dir, mac ? 'latest-mac.yml' : 'latest.yml'), feed)
  if (!mac) writeFileSync(join(dir, 'packaged-pi-probe.out.log'), '{"ok":true}')
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'desktop-targets-'))
  const calls: string[] = []
  const identity = { commit: 'before', version: '1.2.3', scripts: ['host'], tools: { mac: ['darwin'], windows: ['win32'] }, cacheDir: join(root, 'cache') }
  let output: string, count = 0
  const services = {
    inputs: () => identity,
    archive: (file: string) => writeFileSync(file, 'archive'),
    macBuild: async (list: Edition[], ready: Ready) => {
      const dir = join(output, 'mac/host/result')
      for (const edition of list) {
        calls.push(`mac/${edition}`)
        produce(join(dir, edition), edition, true)
        ready(edition)
      }
      writeFileSync(join(dir, 'timings.json'), '{}')
    },
    transport: {
      upload: async () => { calls.push('upload') },
      build: async (list: Edition[], ready: Ready) => list.forEach(ready),
      receive: async (name: Edition | 'timings.json') => {
        const file = join(output, 'windows/result', name)
        if (name === 'timings.json') return writeFileSync(file, '{}')
        calls.push(`windows/${name}`)
        produce(file, name, false)
      },
      cleanup: async () => { calls.push('clean') },
    },
  }
  async function run(fresh = false) {
    calls.length = 0
    output = join(root, `batch${++count}`)
    return packageDesktop({ host: 'test', output, fresh }, services)
  }
  return { root, run, identity, services, calls, close: () => rmSync(root, { recursive: true, force: true }) }
}

test('四套真实校验流程：命中不调 host；版本不变时脚本、源码、平台工具变化分别失效', async () => {
  const f = fixture()
  try {
    const first = await f.run()
    expect(first.success).toBe(true)
    const hit = await f.run()
    expect(f.calls).toEqual([])
    expect(hit.targets['mac/oss'].status).toBe('reused')
    expect(hit.targets['mac/oss'].receipt.batch).toBe(first.batch)
    f.identity.tools.windows = ['win2']
    await f.run()
    expect(f.calls).toEqual(['upload', 'windows/oss', 'windows/commercial', 'clean'])
    f.identity.tools.mac = ['mac2']
    await f.run()
    expect(f.calls).toHaveLength(6)
    f.identity.commit = 'after'
    await f.run()
    expect(f.calls).toHaveLength(6)
    f.identity.scripts = ['new host']
    await f.run()
    expect(f.calls).toHaveLength(6)
    await f.run(true)
    expect(f.calls).toHaveLength(6)
    expect(options(['--host','wsl-local','--output','/tmp/out','--fresh']).fresh).toBe(true)
  } finally { f.close() }
})

test('副本与缓存隔离，同大小损坏和符号链接均只重建受影响版别', async () => {
  const f = fixture()
  try {
    const receipt = (await f.run()).targets['windows/oss'].receipt
    const name = 'Profer-Setup-1.2.3.exe.blockmap'
    const own = join(f.root, 'batch1/windows/result/oss', name)
    const entry = join(f.identity.cacheDir, keyOf(receipt.identity), 'assets', name)
    writeFileSync(own, 'xxxx')
    await f.run()
    expect(f.calls).toEqual([])
    writeFileSync(entry, 'xxxx')
    const result = await f.run()
    expect(f.calls).toEqual(['upload', 'windows/oss', 'clean'])
    expect(result.targets['windows/oss'].rejected).toContain('清单')
    rmSync(entry)
    symlinkSync(own, entry)
    await f.run()
    expect(f.calls).toEqual(['upload', 'windows/oss', 'clean'])
    expect(readFileSync(own, 'utf8')).toBe('xxxx')
  } finally { f.close() }
})

test('远端中断保留已通过版别，不清理远端；恢复只补缺失产物，清理失败单列', async () => {
  const f = fixture()
  try {
    const original = f.services.transport.build
    f.services.transport.build = async (_list, ready) => { ready('oss'); throw new Error('SSH 中断') }
    await expect(f.run()).rejects.toThrow('SSH 中断')
    expect(f.calls).not.toContain('clean')
    const failed = JSON.parse(readFileSync(join(f.root, 'batch1/report.json'), 'utf8'))
    expect(failed.success).toBe(false)
    expect(failed.targets['windows/oss'].status).toBe('built')
    f.services.transport.build = original
    f.services.transport.cleanup = async () => { throw new Error('busy') }
    const report = await f.run()
    expect(f.calls).toEqual(['upload', 'windows/commercial'])
    expect(report.windowsCleanup).toBe('busy')
    expect(report.success).toBe(true)
  } finally { f.close() }
})

test('进程退出码零但漏发、重复、非计划就绪事件时不能成功', async () => {
  for (const events of [[], ['oss', 'oss'], ['commercial', 'oss']]) {
    await expect(dispatch({ missing: ['oss'], build: async (_: string[], ready: (name: string) => void) => events.forEach(ready), accept: async () => {} })).rejects.toThrow('就绪事件')
  }
})

test('Windows 探针失败、元数据跨版、额外文件均拒绝', async () => {
  const f = fixture()
  try {
    const target = { platform: 'windows', edition: 'oss', version: '1.2.3' }
    produce(f.root, 'oss', false)
    writeFileSync(join(f.root, 'packaged-pi-probe.out.log'), '{"ok":false}')
    await expect(verifyTarget(f.root, target)).rejects.toThrow('探针')
    produce(f.root, 'oss', false)
    const feed = join(f.root, 'latest.yml')
    writeFileSync(feed, readFileSync(feed, 'utf8').replace('Profer-', 'Profer-Commercial-'))
    await expect(verifyTarget(f.root, target)).rejects.toThrow('发行版')
    writeFileSync(join(f.root, 'extra'), 'data')
    await expect(verifyTarget(f.root, target)).rejects.toThrow('多余资产')
  } finally { f.close() }
})

test('缓存互斥；容量淘汰不动交付目录', async () => {
  const f = fixture()
  try {
    await f.run()
    const dir = f.identity.cacheDir
    const cache = openCache(dir, 1)
    expect(() => openCache(dir)).toThrow('占用')
    cache.close()
    expect(readdirSync(dir)).toEqual([])
    expect(readdirSync(join(f.root, 'batch1/mac/result/oss'))).toHaveLength(5)
  } finally { f.close() }
})


test('Mac 失败回收临时源码、解包与依赖，保留日志；Windows 已验收仍清理远端', async () => {
  const f = fixture()
  const mac = join(f.root, 'batch1/mac')
  try {
    f.services.macBuild = async () => {
      mkdirSync(join(mac, 'host/oss/node_modules'), { recursive: true })
      mkdirSync(join(mac, 'host/commercial/out'), { recursive: true })
      writeFileSync(join(mac, 'host/dispatch.log'), 'failed')
      throw new Error('mac failed')
    }
    await expect(f.run()).rejects.toThrow('mac failed')
    for (const file of ['source.tar', 'host/source.tar', 'host/oss', 'host/commercial']) {
      expect(existsSync(join(mac, file))).toBe(false)
    }
    expect(readFileSync(join(mac, 'host/dispatch.log'), 'utf8')).toBe('failed')
    expect(f.calls).toContain('clean')
    expect(readdirSync(join(f.root, 'batch1/windows/result/oss'))).toHaveLength(4)
    expect(JSON.parse(readFileSync(join(f.root, 'batch1/report.json'), 'utf8')).macCleanup).toBe('ok')
  } finally { f.close() }
})

test('Windows 验收失败只在原生任务已经收尾后拉回日志，不删除远端可恢复结果', async () => {
  const f = fixture()
  try {
    Object.assign(f.services.transport, { diagnostics: async () => { f.calls.push('logs') } })
    f.services.transport.build = async () => { throw new Error('startup failed') }
    f.services.transport.receive = async () => {
      writeFileSync(join(f.root, 'batch1/windows/result/timings.json'), '{"oss":{},"commercial":{}}')
    }
    await expect(f.run()).rejects.toThrow('startup failed')
    expect(f.calls).toContain('logs')
    expect(f.calls).not.toContain('clean')
    expect(existsSync(join(f.root, 'batch1/mac/host/source.tar'))).toBe(false)
  } finally { f.close() }
})
