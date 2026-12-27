import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { cliChannelDir, cliChannelDirFor, resolveConfigDir, standaloneConfigDir } from './paths'

const originalProferDev = process.env.PROFER_DEV
const originalPromaDev = process.env.PROMA_DEV
const originalConfigDir = process.env.PROFER_CONFIG_DIR

afterEach(() => {
  if (originalProferDev === undefined) delete process.env.PROFER_DEV
  else process.env.PROFER_DEV = originalProferDev
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  if (originalConfigDir === undefined) delete process.env.PROFER_CONFIG_DIR
  else process.env.PROFER_CONFIG_DIR = originalConfigDir
})

describe('resolveConfigDir', () => {
  test('defaults to the Profer production directory', () => {
    delete process.env.PROFER_DEV
    delete process.env.PROMA_DEV
    delete process.env.PROFER_CONFIG_DIR
    expect(resolveConfigDir()).toBe(join(homedir(), '.profer'))
  })

  test('uses the Profer development directory for --dev and either development environment variable', () => {
    delete process.env.PROFER_CONFIG_DIR
    expect(resolveConfigDir({ dev: true })).toBe(join(homedir(), '.profer-dev'))
    process.env.PROFER_DEV = '1'
    expect(resolveConfigDir()).toBe(join(homedir(), '.profer-dev'))
    delete process.env.PROFER_DEV
    process.env.PROMA_DEV = '1'
    expect(resolveConfigDir()).toBe(join(homedir(), '.profer-dev'))
  })

  test('gives an explicit config directory precedence', () => {
    process.env.PROFER_DEV = '1'
    expect(resolveConfigDir({ configDir: 'D:/custom-profer' })).toBe('D:/custom-profer')
  })

  test('honors PROFER_CONFIG_DIR like the Electron main process does', () => {
    delete process.env.PROFER_DEV
    process.env.PROFER_CONFIG_DIR = '/tmp/profer-isolated'
    expect(resolveConfigDir()).toBe(resolve('/tmp/profer-isolated'))
    // 显式 --config-dir 仍然优先于环境变量
    expect(resolveConfigDir({ configDir: '/tmp/explicit' })).toBe('/tmp/explicit')
  })
})

describe('cliChannelDir：渠道与偏好位置共用一套判定', () => {
  // 用临时 home 夹具，绝不读写真实 ~/.profer / ~/.profer-tui。
  // resolveConfigDir 里的 homedir() 不可注入，所以裸根分支直接给 cliChannelDirFor 传根。
  const cleared = () => { delete process.env.PROFER_DEV; delete process.env.PROMA_DEV; delete process.env.PROFER_CONFIG_DIR }
  function fixture() {
    const home = mkdtempSync(join(tmpdir(), 'profer-cli-path-'))
    return { home, desktop: join(home, '.profer'), legacy: join(home, '.profer-tui'),
      dispose() { rmSync(home, { recursive: true, force: true }) } }
  }

  test('显式根（--config-dir）完全隔离：只认该根，不借用旧独立目录', () => {
    cleared()
    const f = fixture()
    try {
      const isolated = join(f.home, 'isolated')
      expect(cliChannelDir({ configDir: isolated }, f.home)).toBe(isolated)
      expect(cliChannelDirFor(isolated, { configDir: isolated }, f.home)).toBe(isolated)
    } finally { f.dispose() }
  })

  test('PROFER_CONFIG_DIR 与 --dev 也算显式根，不串到 ~/.profer-tui', () => {
    cleared()
    const f = fixture()
    try {
      process.env.PROFER_CONFIG_DIR = join(f.home, 'env-isolated')
      expect(cliChannelDir({}, f.home)).toBe(resolve(process.env.PROFER_CONFIG_DIR))
      delete process.env.PROFER_CONFIG_DIR
      // resolveConfigDir 的 dev 根走真实 homedir()；只要它不是显式根判定为 dev 根即可
      expect(standaloneConfigDir({ dev: true })).toBe(join(homedir(), '.profer-dev'))
      expect(cliChannelDir({ dev: true }, f.home)).toBe(join(homedir(), '.profer-dev'))
      expect(cliChannelDirFor(f.desktop, { dev: true }, f.home)).toBe(f.desktop)
    } finally { f.dispose() }
  })

  test('裸 CLI：桌面根已有 channels.enc.json 时渠道仍在桌面根', () => {
    cleared()
    const f = fixture()
    try {
      mkdirSync(f.desktop, { recursive: true })
      writeFileSync(join(f.desktop, 'channels.enc.json'), '{}')
      expect(cliChannelDirFor(f.desktop, {}, f.home)).toBe(f.desktop)
    } finally { f.dispose() }
  })

  test('裸 CLI：桌面根没有渠道文件时统一落到 ~/.profer-tui（即使旧目录已有渠道）', () => {
    cleared()
    const f = fixture()
    try {
      mkdirSync(f.legacy, { recursive: true })
      writeFileSync(join(f.legacy, 'channels.enc.json'), '{}')
      expect(cliChannelDirFor(f.desktop, {}, f.home)).toBe(f.legacy)
      rmSync(f.legacy, { recursive: true, force: true })
      // 两边都没有也落到 ~/.profer-tui，不隐式写桌面目录
      expect(cliChannelDirFor(f.desktop, {}, f.home)).toBe(f.legacy)
    } finally { f.dispose() }
  })
})
