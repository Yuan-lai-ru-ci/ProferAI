import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreProfileAccess, validateProfileAccessPassword } from './profile-access'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'profer-profile-access-'))
}

test('档案访问密码：scrypt 落盘、正确/错误校验、清除后失效', () => {
  const dir = tempDir()
  try {
    const access = createCoreProfileAccess(dir)
    expect(access.state()).toEqual({ configured: false })
    expect(access.verify('whatever')).toBe(false)

    const state = access.setPassword('fixture-password-1')
    expect(state.configured).toBe(true)
    expect(access.configured()).toBe(true)
    expect(access.verify('fixture-password-1')).toBe(true)
    expect(access.verify('fixture-password-2')).toBe(false)

    const file = join(dir, 'profile-access.json')
    const stored = readFileSync(file, 'utf8')
    expect(stored).not.toContain('fixture-password-1')
    expect(JSON.parse(stored)).toMatchObject({ version: 1 })
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)

    access.setPassword('fixture-password-3')
    expect(access.verify('fixture-password-1')).toBe(false)
    expect(access.verify('fixture-password-3')).toBe(true)

    access.setPassword(null)
    expect(access.state()).toEqual({ configured: false })
    expect(access.verify('fixture-password-3')).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('档案访问密码：长度与字符校验', () => {
  for (const invalid of ['', '12345', 'x'.repeat(201), `abc\0def`]) {
    expect(() => validateProfileAccessPassword(invalid)).toThrow('6-200')
  }
  expect(validateProfileAccessPassword('123456')).toBe('123456')
  expect(validateProfileAccessPassword('密码密码密码')).toBe('密码密码密码')
})

test('档案访问密码：跨平台 Unicode 组合形式按 NFC 归一后仍可验证', () => {
  const dir = tempDir()
  try {
    const access = createCoreProfileAccess(dir)
    // "é" 的 NFD（e + 组合音标）与 NFC（单码点）视觉相同；Windows/Linux/macOS 输入法
    // 可能给出不同形式，必须都能校验通过。
    access.setPassword('café-password'.normalize('NFD'))
    expect(access.verify('café-password'.normalize('NFC'))).toBe(true)
    expect(access.verify('cafe-password')).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('档案访问密码：文件损坏按未配置处理并拒绝验证，owner 可重设覆盖', () => {
  const dir = tempDir()
  try {
    const access = createCoreProfileAccess(dir)
    access.setPassword('fixture-password-1')
    writeFileSync(join(dir, 'profile-access.json'), '{broken json')
    expect(access.state()).toEqual({ configured: false })
    expect(access.verify('fixture-password-1')).toBe(false)
    expect(access.setPassword('fixture-password-2')).toMatchObject({ configured: true })
    expect(access.verify('fixture-password-2')).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})