import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoreHostContentStore, type CoreHostContent } from './core-host-content'

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

function content(name: string, text: string): CoreHostContent {
  const bytes = Buffer.from(text)
  return { name, base64: bytes.toString('base64'), sha256: sha256(bytes), byteLength: bytes.byteLength }
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'core-host-content-'))
  return { root, store: new CoreHostContentStore(root) }
}

describe('CoreHostContentStore', () => {
  test('stage 校验内容身份，拒绝篡改的 sha256 / byteLength / 文件名', async () => {
    const { root, store } = fixture()
    try {
      const good = content('notes.md', '# hi')
      await expect(store.stage('core-a', 's1', { ...good, sha256: 'f'.repeat(64) })).rejects.toThrow('校验失败')
      await expect(store.stage('core-a', 's1', { ...good, byteLength: good.byteLength + 1 })).rejects.toThrow('校验失败')
      await expect(store.stage('core-a', 's1', { ...good, name: '../escape.md' })).rejects.toThrow('无效')
      await expect(store.stage('', 's1', good)).rejects.toThrow('无效')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('同内容重复 stage 复用同一路径，不重复落盘', async () => {
    const { root, store } = fixture()
    try {
      const first = await store.stage('core-a', 's1', content('notes.md', '# hi'))
      const second = await store.stage('core-a', 's1', content('notes.md', '# hi'))
      expect(second.filePath).toBe(first.filePath)
      expect(statSync(first.filePath).isFile()).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('clearSession 只清该会话的目录', async () => {
    const { root, store } = fixture()
    try {
      const a = await store.stage('core-a', 's1', content('a.md', 'a'))
      const b = await store.stage('core-a', 's2', content('b.md', 'b'))
      await store.clearSession('core-a', 's1')
      expect(() => statSync(a.filePath)).toThrow()
      expect(statSync(b.filePath).isFile()).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('sweepStale 回收超时目录、保留新目录（避免删掉用户正在看的预览）', async () => {
    const { root, store } = fixture()
    try {
      const fresh = await store.stage('core-a', 's1', content('fresh.md', 'fresh'))
      const stale = join(root, 'deadbeefscope', 'deadbeefdigest')
      mkdirSync(stale, { recursive: true })
      const staleFile = join(stale, 'old.md')
      writeFileSync(staleFile, 'old')
      const old = Date.now() - 48 * 60 * 60 * 1000
      utimesSync(stale, new Date(old), new Date(old))

      // 构造一个未扫过的实例，确保节流不会挡住本次扫描。
      const sweeper = new CoreHostContentStore(root)
      await sweeper.sweepStale(Date.now())

      expect(statSync(fresh.filePath).isFile()).toBe(true)
      expect(() => statSync(staleFile)).toThrow()
      expect(readdirSync(root)).not.toContain('deadbeefscope')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
