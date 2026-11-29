import { describe, expect, test } from 'bun:test'
import { captureDiagnostics } from './rewind-runtime'

const ROOT = 'workspace-1'

describe('captureDiagnostics', () => {
  test('文件级超限可逐条标记，不让整轮变 partial', () => {
    const result = captureDiagnostics([
      { rootId: ROOT, partial: true, skipped: [{ path: `${ROOT}/big.bin`, reason: 'file-too-large' }, { path: `${ROOT}/link`, reason: 'symlink' }] },
    ])
    expect(result.capturePartial).toBe(false)
    expect(result.fileSkips).toEqual([
      { path: `${ROOT}/big.bin`, reason: 'file-too-large' },
      { path: `${ROOT}/link`, reason: 'symlink' },
    ])
    expect(result.skippedFiles).toBe(2)
    expect(result.skippedReasons).toEqual({ 'file-too-large': 1, symlink: 1 })
  })

  test('目录不可读无法枚举缺失路径，必须整轮 partial', () => {
    const result = captureDiagnostics([
      { rootId: ROOT, partial: true, skipped: [{ path: `${ROOT}/private`, reason: 'unreadable: EACCES' }] },
    ])
    expect(result.capturePartial).toBe(true)
    // 定位不到具体文件，不进逐条标记。
    expect(result.fileSkips).toEqual([])
  })

  test('超过总量上限被截断时整轮 partial', () => {
    const result = captureDiagnostics([{ rootId: ROOT, partial: true, skipped: [] }])
    expect(result.capturePartial).toBe(true)
  })

  test('多根合并：文件级跳过只影响各自根，未解释的 partial 仍升级为整轮', () => {
    const result = captureDiagnostics([
      { rootId: 'a', partial: true, skipped: [{ path: 'a/big.bin', reason: 'file-too-large' }] },
      { rootId: 'b', partial: true, skipped: [{ path: 'b/sub', reason: 'unreadable: EPERM' }] },
    ])
    expect(result.capturePartial).toBe(true)
    expect(result.fileSkips.map(item => item.path)).toEqual(['a/big.bin'])
    expect(result.skippedFiles).toBe(2)
  })

  test('没有跳过项时给出零值，便于调用方按需省略字段', () => {
    expect(captureDiagnostics([{ rootId: ROOT, partial: false }])).toEqual({
      capturePartial: false,
      fileSkips: [],
      skippedFiles: 0,
      skippedReasons: {},
    })
  })

  test('空输入不抛错', () => {
    expect(captureDiagnostics([])).toEqual({ capturePartial: false, fileSkips: [], skippedFiles: 0, skippedReasons: {} })
  })
})
