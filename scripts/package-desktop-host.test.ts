import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { checks, assets } = require('./package-desktop-host.cjs')

test('Windows 补齐两版 Core 和商业版 Pi、启动冒烟，不重复 OSS 内置检查', () => {
  expect(checks(true, 'oss')).toEqual([
    ['dist:win-github'], ['verify:release-assets', '--edition', 'oss'],
    ['verify:packaged-core', '--target', 'oss'], ['verify:packaged-pi-runtime', '--edition', 'oss'], ['verify:startup'],
  ])
  expect(checks(true, 'commercial')).toEqual([
    ['dist:win-commercial'], ['verify:release-assets', '--edition', 'commercial'],
    ['verify:packaged-core', '--target', 'commercial'], ['verify:packaged-pi-runtime', '--edition', 'commercial'], ['verify:startup'],
  ])
  expect(checks(false, 'oss')).toEqual([['dist:mac']])
  expect(checks(false, 'commercial')).toEqual([['dist:mac-commercial']])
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
