import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPiRewindTracker, loadPiRewindTracker, persistPiRewindTracker } from './native-rewind-pi'

describe('Pi tracker 持久化卫生', () => {
  test('加载时清理超过保留期的 temp 残留，保留最新的与主文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'profer-pi-tracker-'))
    try {
      const sessionId = 'session-1'
      const path = join(dir, 'pi-tracker.json')
      await persistPiRewindTracker(path, createPiRewindTracker(sessionId))
      const stale = `${path}.stale.tmp`
      const fresh = `${path}.fresh.tmp`
      writeFileSync(stale, '{}')
      writeFileSync(fresh, '{}')
      // 2 小时前：超过 1 小时保留期
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
      utimesSync(stale, old, old)

      const tracker = await loadPiRewindTracker(path, sessionId)
      expect(tracker.listTurns()).toEqual([])
      expect(existsSync(stale)).toBe(false)
      expect(existsSync(fresh)).toBe(true)
      expect(existsSync(path)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('不匹配本文件前缀的 .tmp 不会被误删', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'profer-pi-tracker-'))
    try {
      const sessionId = 'session-2'
      const path = join(dir, 'pi-tracker.json')
      await persistPiRewindTracker(path, createPiRewindTracker(sessionId))
      const other = join(dir, 'other-file.tmp')
      writeFileSync(other, '{}')
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
      utimesSync(other, old, old)

      await loadPiRewindTracker(path, sessionId)
      expect(existsSync(other)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('主文件缺失时仍能创建新 tracker（清理不改变 ENOENT 语义）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'profer-pi-tracker-'))
    try {
      const tracker = await loadPiRewindTracker(join(dir, 'missing.json'), 'session-3')
      expect(tracker.listTurns()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
