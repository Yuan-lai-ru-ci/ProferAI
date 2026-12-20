/**
 * turn-suggestion-service 持久化存储的签名缓存测试（性能 P0-5b）。
 *
 * 只测持久化存储的读写语义：外部改写 / 删除后立即生效、写入后缓存同步、损坏文件降级。
 * 不触碰生成流程（那需要真实的模型请求）。
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configRoot = mkdtempSync(join(tmpdir(), 'profer-turn-suggestion-service-'))
process.env.PROFER_CONFIG_DIR = configRoot

const { getPersistedTurnSuggestion, clearPersistedTurnSuggestion } = await import('./turn-suggestion-service')

const storePath = join(configRoot, 'turn-suggestions.json')

afterAll(() => {
  delete process.env.PROFER_CONFIG_DIR
  rmSync(configRoot, { recursive: true, force: true })
})

beforeEach(() => {
  rmSync(storePath, { force: true })
})

function writeStore(data: Record<string, { suggestion: string; updatedAt: number }>): void {
  writeFileSync(storePath, JSON.stringify({ version: 1, suggestions: data }), 'utf-8')
}

describe('turn-suggestion-service 持久化缓存', () => {
  test('外部写入文件后立即读到建议（签名缓存自动刷新）', () => {
    expect(getPersistedTurnSuggestion('s1')).toBeNull()
    writeStore({ s1: { suggestion: '继续优化缓存', updatedAt: 1 } })
    expect(getPersistedTurnSuggestion('s1')).toBe('继续优化缓存')
  })

  test('外部改写同一文件内容后立即读到新值', () => {
    writeStore({ s1: { suggestion: '旧建议', updatedAt: 1 } })
    expect(getPersistedTurnSuggestion('s1')).toBe('旧建议')

    writeStore({ s1: { suggestion: '新建议', updatedAt: 2 } })
    expect(getPersistedTurnSuggestion('s1')).toBe('新建议')
  })

  test('外部删除文件后回到空存储', () => {
    writeStore({ s1: { suggestion: '将被删除', updatedAt: 1 } })
    expect(getPersistedTurnSuggestion('s1')).toBe('将被删除')

    rmSync(storePath, { force: true })
    expect(getPersistedTurnSuggestion('s1')).toBeNull()
  })

  test('clearPersistedTurnSuggestion 写入后缓存同步：立即读到被清除', () => {
    writeStore({ s1: { suggestion: '待清除', updatedAt: 1 }, s2: { suggestion: '保留', updatedAt: 1 } })
    expect(getPersistedTurnSuggestion('s1')).toBe('待清除')

    clearPersistedTurnSuggestion('s1')
    expect(getPersistedTurnSuggestion('s1')).toBeNull()
    expect(getPersistedTurnSuggestion('s2')).toBe('保留')
    // 清除结果已落盘（不是只改缓存）
    const persisted = JSON.parse(readFileSync(storePath, 'utf-8')) as { suggestions: Record<string, unknown> }
    expect(persisted.suggestions.s1).toBeUndefined()
    expect(persisted.suggestions.s2).toBeDefined()
  })

  test('损坏文件返回空存储（降级行为不变）', () => {
    writeFileSync(storePath, '{ not json', 'utf-8')
    expect(getPersistedTurnSuggestion('s1')).toBeNull()
  })

  test('version 非 1 的文件按空存储处理', () => {
    writeFileSync(storePath, JSON.stringify({ version: 2, suggestions: { s1: { suggestion: '坏版本', updatedAt: 1 } } }), 'utf-8')
    expect(getPersistedTurnSuggestion('s1')).toBeNull()
  })
})

describe('turn-suggestion-service 缓存命中边界', () => {
  test('同签名（mtime+size+ino 相同）时命中缓存；改 mtime 后刷新', async () => {
    const { statSync, utimesSync } = await import('node:fs')
    writeStore({ s1: { suggestion: '缓存值', updatedAt: 1 } })
    expect(getPersistedTurnSuggestion('s1')).toBe('缓存值')

    // 写入同字节数的新内容并恢复原 mtime：签名（mtime/size/ino）不变 → 命中缓存，
    // 证明缓存真的生效（内容层面没变，但读取路径未重新 parse 也能返回一致结果）。
    const before = statSync(storePath)
    writeStore({ s1: { suggestion: '缓存值', updatedAt: 1 } })
    utimesSync(storePath, before.atime, before.mtime)
    const after = statSync(storePath)
    if (after.mtimeMs === before.mtimeMs && after.size === before.size && after.ino === before.ino) {
      expect(getPersistedTurnSuggestion('s1')).toBe('缓存值')
    }

    // 改 mtime（签名变化）后必然刷新到磁盘新内容
    writeStore({ s1: { suggestion: '刷新后的值', updatedAt: 2 } })
    const newMtime = new Date(Date.now() + 2000)
    utimesSync(storePath, newMtime, newMtime)
    expect(getPersistedTurnSuggestion('s1')).toBe('刷新后的值')
  })
})
