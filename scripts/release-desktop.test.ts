import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
const { fetchReleases } = require('./build-releases-json.cjs')
const { githubNames, assertGitHub, serverConfig, switchScript } = require('./release-desktop-channels.cjs')
const { parse, release } = require('./release-desktop.cjs')
const { collectAssets } = require('./package-desktop-host.cjs')
const { verifyTarget } = require('./package-desktop.cjs')
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const sha = (v: string) => createHash('sha512').update(v).digest('base64')
const source = { version: '1.2.3', commit: 'revision' }
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), 'release-flow-')); roots.push(dir); return dir }

test('历史一次请求取完整正文，按游标分页，过滤草稿、保留预发布和 ID', () => {
  const calls: number[] = []
  const result = fetchReleases(101, (cursor: string | undefined, size: number) => {
    calls.push(size)
    const nodes = Array.from({ length: size }, (_, i) => ({ id: cursor ? 'new' : `old${i}`, draft: !cursor && i === 0,
      body: '正文', prerelease: !!cursor, tag_name: 'v1.2.3', published_at: cursor ? '2026-02-01' : '2026-01-01' }))
    return { nodes, pageInfo: { hasNextPage: !cursor, endCursor: 'page-2' } }
  })
  expect(calls).toEqual([100, 1])
  expect(result).toHaveLength(100)
  expect(result[0]).toMatchObject({ id: 'new', body: '正文', prerelease: true, draft: false })
})

test('默认不发布，不接受未签名发布标记、错版或不安全的发布目标', () => {
  const args = ['1.2.3', '--host', 'test', '--output', join(tmp(), 'out')]
  expect(parse(args).publish).toBe(false)
  expect(parse([...args, '--started-at', '2025-01-01T00:00:00Z']).startedAt).toBe(Date.UTC(2025, 0, 1))
  expect(() => parse([...args, '--started-at', 'bad'])).toThrow()
  expect(() => parse([...args, '--started-at', '2999-01-01T00:00:00Z'])).toThrow()
  expect(parse([...args, '--publish']).publish).toBe(true)
  expect(() => parse([...args, '--unsigned'])).toThrow()
  const env = { PROFER_UPDATE_SSH_USER: 'test', PROFER_UPDATE_SSH_HOST: 'example.org', PROFER_UPDATE_ROOT: '/srv/feed', PROFER_UPDATE_SKIP_LEGACY: '1' }
  expect(serverConfig(env).dir).toBe('/srv/feed')
  for (const dir of ['/srv/../tmp', '/', '/srv/feed/oss', '/srv/feed;pwd']) expect(() => serverConfig({ ...env, PROFER_UPDATE_ROOT: dir })).toThrow()
})

test('GitHub 只含开源双端和真实签名，缺摘要、草稿未转正、混入商业版均失败', () => {
  const expected = githubNames('1.2.3').map((name: string) => ({ name, size: 10, sha256: 'value' }))
  expect(expected).toHaveLength(8)
  const assets = expected.map((a: { name: string }) => ({ ...a, digest: 'sha256:value', state: 'uploaded' }))
  const detail = { tagName: 'v1.2.3', isDraft: false, isPrerelease: false, assets }
  assertGitHub(detail, expected, false, 'v1.2.3')
  expect(() => assertGitHub(detail, expected, true, 'v1.2.3')).toThrow()
  assets[0].digest = 'wrong'
  expect(() => assertGitHub(detail, expected, false, 'v1.2.3')).toThrow()
  assets[0].name = 'Profer-Commercial-Setup-1.2.3.exe'
  expect(() => assertGitHub(detail, expected, false, 'v1.2.3')).toThrow()
})

test('服务器先验证全部摘要和旧版，再移动版本文件，最后才切换指针', () => {
  const old = { 'latest.yml': 'abc', 'latest-mac.yml': 'abc' }
  const files = ['commercial', 'oss'].flatMap(edition => ['latest.yml', 'latest-mac.yml', 'app.exe', 'app.zip'].map(name => ({ name, edition, sha512: sha(name) })))
  const { checks, activation: script } = switchScript('/srv/feed', '/srv/stage', files, { commercial: old, oss: old })
  expect(checks).not.toContain('mv -T')
  expect(checks).toContain('  oss/app.zip')
  expect(script.lastIndexOf('sha512sum -c')).toBeLessThan(script.indexOf('mv -T'))
  expect(script.indexOf('mv -T oss/app.zip')).toBeLessThan(script.indexOf('mv -T commercial/latest.yml'))
  expect(script).toContain('mv -T oss/alias /srv/feed/oss/Profer-latest.exe')
  expect(script).toContain('mv -T commercial/alias /srv/feed/Profer-latest.exe')
})

interface Entry { identity: typeof source & { platform: string; edition: string; signing: string }; batch: string; files: Record<string, unknown> }
async function fixture({ duration = 5000, testsFail = false, signed = true, onlineFail = false, packMs = 500_000, total = 850_000, publish = true } = {}) {
  const output = join(tmp(), 'out')
  const events: string[] = []
  let clock = 0
  const timings: Record<string, Record<string, Record<string, number>>> = {}
  const targets: Record<string, { status: string; receipt: Entry }> = {}
  const api = {
    preflight: async () => source,
    typecheck: async () => { events.push('typecheck') },
    tests: async () => { events.push('tests'); if (testsFail) throw new Error('tests failed') },
    pack: async (_: unknown, ready: (entry: Entry, dir: string) => void) => {
      events.push('pack')
      for (const platform of ['mac', 'windows']) {
        timings[platform] = {}
        for (const edition of ['oss', 'commercial']) {
          const product = edition === 'oss' ? 'Profer' : 'Profer-Commercial'
          const win = platform === 'windows'
          const stem = `${product}-1.2.3-arm64`
          const binary = win ? [`${product}-Setup-1.2.3.exe`] : [`${stem}${edition === 'oss' ? '-mac' : ''}.zip`, `${stem}.dmg`]
          const out = join(output, `${platform}-${edition}`), result = join(output, platform)
          mkdirSync(out); mkdirSync(result, { recursive: true })
          let feed = 'version: 1.2.3\nfiles:\n'
          for (const name of binary) {
            writeFileSync(join(out, name), name); writeFileSync(join(out, name + '.blockmap'), 'map')
            feed += `  - url: ${name}\n    sha512: ${sha(name)}\n    size: ${name.length}\n`
          }
          writeFileSync(join(out, win ? 'latest.yml' : 'latest-mac.yml'), feed + `path: ${binary[0]}\nsha512: ${sha(binary[0]!)}\n`)
          if (win) {
            writeFileSync(join(out, 'packaged-pi-probe.out.log'), '{"ok":true}')
            if (signed) writeFileSync(join(out, 'latest.yml.sig'), 'fixture-only')
          }
          const { openSync, closeSync } = require('node:fs')
          const fd = openSync(join(output, 'collect.log'), 'a')
          try { collectAssets(out, result, edition, win, fd, signed) } finally { closeSync(fd) }
          const dir = join(result, edition)
          const identity = { ...source, platform, edition, signing: win ? signed ? 'authenticode' : 'unsigned' : 'ad-hoc' }
          const receipt = { batch: 'test', identity, files: await verifyTarget(dir, identity) }
          targets[`${platform}/${edition}`] = { status: 'built', receipt }
          timings[platform]![edition] = { 'startup:spawnToReady': duration, 'startup:mainToReady': 100,
            'sign:update-metadata': 1, 'verify:release-assets': 1, 'verify:startup': 1, 'verify:packaged-core': 1, 'verify:packaged-pi-runtime': 1 }
          ready(receipt, dir)
        }
      }
      clock = packMs
      return { success: true, targets, timings, batch: 'test' }
    },
    prepare: async () => { events.push('prepare') }, upload: async () => { events.push('upload') },
    recheck: async () => { events.push('recheck') }, publish: async () => { events.push('publish') },
    verify: async () => { events.push('verify'); clock = total; if (onlineFail) throw new Error('online failed') },
    cleanup: async () => { events.push('cleanup') },
  }
  const result = await release({ output, publish, version: source.version }, api, () => clock).catch((error: Error) => error)
  expect(existsSync(join(output, 'release-report.json'))).toBe(true)
  const report = JSON.parse(readFileSync(join(output, 'release-report.json'), 'utf8'))
  return { events, report, result }
}

test('一次全仓门禁、四包分版暂存、一次发布，900 秒含边界，演练不计成绩', async () => {
  const ok = await fixture({ total: 900_000 })
  expect(ok.events).toEqual(['typecheck', 'tests', 'pack', 'prepare', 'upload', 'upload', 'upload', 'upload', 'recheck', 'publish', 'verify', 'cleanup'])
  expect(ok.report.metBudget).toBe(true)
  const dry = await fixture({ publish: false })
  expect(dry.events).toEqual(['typecheck', 'tests', 'pack'])
  expect(dry.report.metBudget).toBe(false)
})

test('回归失败、未签名、任一冷启超标、公开切换前已超时均不允许上线', async () => {
  for (const input of [{ testsFail: true }, { signed: false }, { duration: 5001 }, { packMs: 900_000 }]) {
    const out = await fixture(input)
    expect(out.result).toBeInstanceOf(Error)
    expect(out.events).not.toContain('publish')
    expect(out.report.metBudget).toBe(false)
    if (input.testsFail) expect(out.events).not.toContain('prepare')
  }
})

test('已上线但超时与公网核验失败区分，均不能宣称达标', async () => {
  const late = await fixture({ total: 900_001 })
  expect(late.result.message).toContain('不要重复发布')
  expect(late.report.online).toBe(true)
  expect(late.report.metBudget).toBe(false)
  const failed = await fixture({ onlineFail: true })
  expect(failed.report.online).toBe(false)
  expect(failed.report.success).toBe(false)
  expect(failed.events.at(-1)).toBe('cleanup')
})
