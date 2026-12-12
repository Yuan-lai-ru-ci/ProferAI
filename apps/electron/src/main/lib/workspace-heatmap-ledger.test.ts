import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readHeatmapLedger, rebuildHeatmapLedger, seedHeatmapLedger, recordHeatmapBatch } from './workspace-heatmap-ledger'

const roots: string[] = []
function createRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'profer-heatmap-ledger-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('热力图写入时增量汇总', () => {
  test('旧缓存可立即播种为账本，并在之后接受增量更新', () => {
    const root = createRoot()
    const baseline = [{ date: '2026-12-10', tokens: 120 }]
    expect(seedHeatmapLedger(root, 'workspace-a', baseline)).toBe(true)
    expect(readHeatmapLedger(root, 'workspace-a')).toEqual(baseline)
    expect(seedHeatmapLedger(root, 'workspace-a', [])).toBe(false)
    recordHeatmapBatch(root, 'workspace-a', 'batch-1', [
      { type: 'result', _createdAt: new Date(2026, 11, 11, 12).getTime(), usage: { output_tokens: 30 } },
    ])
    expect(readHeatmapLedger(root, 'workspace-a')?.map(entry => entry.tokens)).toEqual([120, 30])
  })

  test('仅累计 result 的输入、缓存读写和输出 Token', () => {
    const root = createRoot()
    const timestamp = new Date(2026, 11, 11, 12).getTime()
    rebuildHeatmapLedger(root, 'workspace-a', [], () => '')
    recordHeatmapBatch(root, 'workspace-a', 'batch-1', [
      { type: 'assistant', _createdAt: timestamp, usage: { input_tokens: 900 } },
      { type: 'result', _createdAt: timestamp, usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 40 } },
    ])
    expect(readHeatmapLedger(root, 'workspace-a')).toEqual([
      { date: `${new Date(timestamp).getFullYear()}-${String(new Date(timestamp).getMonth() + 1).padStart(2, '0')}-${String(new Date(timestamp).getDate()).padStart(2, '0')}`, tokens: 100 },
    ])
  })

  test('同一持久化批次重放不重复计数', () => {
    const root = createRoot()
    const timestamp = new Date(2026, 11, 11, 12).getTime()
    rebuildHeatmapLedger(root, 'workspace-a', [], () => '')
    const messages = [{ type: 'result', _createdAt: timestamp, usage: { input_tokens: 10, output_tokens: 5 } }]
    recordHeatmapBatch(root, 'workspace-a', 'batch-1', messages)
    recordHeatmapBatch(root, 'workspace-a', 'batch-1', messages)
    expect(readHeatmapLedger(root, 'workspace-a')?.[0]?.tokens).toBe(15)
  })

  test('跨日期批次分别归入消息本地日期', () => {
    const root = createRoot()
    const first = new Date(2026, 11, 10, 23).getTime()
    const second = new Date(2026, 11, 11, 1).getTime()
    rebuildHeatmapLedger(root, 'workspace-a', [], () => '')
    recordHeatmapBatch(root, 'workspace-a', 'batch-1', [
      { type: 'result', _createdAt: first, usage: { input_tokens: 3 } },
      { type: 'result', _createdAt: second, usage: { output_tokens: 7 } },
    ])
    expect(readHeatmapLedger(root, 'workspace-a')?.map(entry => entry.tokens)).toEqual([3, 7])
  })
})
