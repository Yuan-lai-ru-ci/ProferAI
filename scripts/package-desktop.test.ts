import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHash } from 'node:crypto'
const { options, checkAssets, checkTime, verifyMac } = require('./package-desktop.cjs')

test('必须给出独立绝对路径和 SSH 主机，不能传入 SSH 选项', () => {
  const parse = (host: string, output: string) => options(['--host', host, '--output', output])
  expect(parse('wsl-local', '/tmp/batch').host).toBe('wsl-local')
  expect(parse('wsl-local', '/tmp/batch').startupBudgetMs).toBeUndefined()
  expect(options(['--host', 'wsl-local', '--output', '/tmp/batch', '--startup-budget-ms', '6000']).startupBudgetMs).toBe(6000)
  expect(() => options(['--host', 'wsl-local', '--output', '/tmp/batch', '--startup-budget-ms', '0'])).toThrow()
  expect(() => parse('wsl-local', 'batch')).toThrow()
  expect(() => parse('-V', '/tmp/batch')).toThrow()
})

test('商业版 ZIP 不带 -mac，拒绝错版、多余文件和空 blockmap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-assets-'))
  try {
    const check = (edition = 'commercial') => checkAssets(dir, 'mac', edition, '1.2.3')
    for (const ext of ['zip', 'zip.blockmap', 'dmg', 'dmg.blockmap']) {
      writeFileSync(join(dir, `Profer-Commercial-1.2.3-arm64.${ext}`), 'data')
    }
    writeFileSync(join(dir, 'latest-mac.yml'), 'metadata')
    check()
    expect(() => check('oss')).toThrow()
    writeFileSync(join(dir, 'extra'), 'extra')
    expect(() => check()).toThrow()
    rmSync(join(dir, 'extra'))
    writeFileSync(join(dir, 'Profer-Commercial-1.2.3-arm64.zip.blockmap'), '')
    expect(() => check()).toThrow()
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('Mac 两项独立核对文件名、大小和 SHA-512，不借用顶层字段', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-feed-'))
  try {
    const names = ['Profer-1.2.3-arm64-mac.zip', 'Profer-1.2.3-arm64.dmg']
    const entries = names.map(name => {
      writeFileSync(join(dir, name), name)
      const hash = createHash('sha512').update(name).digest('base64')
      return `  - url: ${name}\n    sha512: ${hash}\n    size: ${name.length}\n`
    })
    const check = (body: string) => {
      writeFileSync(join(dir, 'latest-mac.yml'), `version: 1.2.3\nfiles:\n${body}path: ${names[0]}\nsha512: ignored\n`)
      return verifyMac(dir, names, '1.2.3')
    }
    const body = entries.join('')
    await check(body)
    await expect(check(body + body)).rejects.toThrow()
    for (const name of names) {
      await expect(check(body.replace(name, name.replace('Profer-', 'Profer-Commercial-')))).rejects.toThrow(/url/)
      writeFileSync(join(dir, name), 'x')
      await expect(check(body)).rejects.toThrow(/size/)
      writeFileSync(join(dir, name), 'x'.repeat(name.length))
      await expect(check(body)).rejects.toThrow(/SHA-512/)
      writeFileSync(join(dir, name), name)
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('1200 秒含边界，不按整数秒截断', () => {
  checkTime(1200)
  expect(() => checkTime(1200.001)).toThrow()
})
