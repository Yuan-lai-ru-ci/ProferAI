import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readGlobalExecutionPreferences as read, writeGlobalExecutionPreferences as write } from './execution-preferences'

const roots: string[] = []
function root() {
  const path = mkdtempSync(join(tmpdir(), 'profer-exec-prefs-'))
  roots.push(path)
  return path
}
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }) })

test('不同 Core 互不影响；保存与重置后旧版本不得覆盖', () => {
  const a = root(), b = root()
  const empty = { preferences: {}, updatedAt: 0 }
  expect(read(a)).toEqual(empty)
  const saved = write(a, { childModel: { channelId: ' c ', modelId: 'm', extra: true } }, 0)
  expect(saved.preferences).toEqual({ childModel: { channelId: 'c', modelId: 'm' } })
  expect(read(a)).toEqual(saved)
  expect(read(b)).toEqual(empty)
  expect(() => write(a, {}, 0)).toThrow('已更新')
  const reset = write(a, {}, saved.updatedAt)
  expect(reset.updatedAt).toBeGreaterThan(saved.updatedAt)
  expect(read(a).preferences).toEqual({})
  expect(() => write(a, saved.preferences, saved.updatedAt)).toThrow('已更新')
})

test('全局层拒绝工作区专用 null 和非法值，不覆盖原数据', () => {
  const a = root()
  const saved = write(a, { todoSession: 'fresh' }, 0)
  for (const invalid of [{ childModel: null }, { todoSession: null }, { todoModel: {} }, [], null]) {
    expect(() => write(a, invalid, saved.updatedAt)).toThrow()
  }
  expect(read(a)).toEqual(saved)
})

test('文件损坏不静默回退或重写', () => {
  const a = root()
  const path = join(a, 'execution-preferences.json')
  writeFileSync(path, '{}')
  expect(() => read(a)).toThrow()
  expect(() => write(a, {}, 0)).toThrow()
  expect(readFileSync(path, 'utf8')).toBe('{}')
})
