import { describe, expect, test } from 'bun:test'
import { emitCenterTabGroupPauseNotice, type ViteNoticeLogger } from './vite-paused-features'

function createLogger(): ViteNoticeLogger & { calls: Array<{ level: string; message: string }> } {
  const calls: Array<{ level: string; message: string }> = []
  return {
    calls,
    warn: (message) => calls.push({ level: 'warn', message }),
    info: (message) => calls.push({ level: 'info', message }),
  }
}

describe('renderer 临时停用功能提示', () => {
  test('开发启动输出一次信息提示', () => {
    const logger = createLogger()
    emitCenterTabGroupPauseNotice('serve', logger)
    expect(logger.calls).toHaveLength(1)
    expect(logger.calls[0]?.level).toBe('info')
    expect(logger.calls[0]?.message).toContain('中栏标签向下拖拽创建中栏左右分栏已临时停用')
    expect(logger.calls[0]?.message).toContain('TabBar.tsx')
  })

  test('renderer 构建输出一次醒目警告', () => {
    const logger = createLogger()
    emitCenterTabGroupPauseNotice('build', logger)
    expect(logger.calls).toHaveLength(1)
    expect(logger.calls[0]?.level).toBe('warn')
    expect(logger.calls[0]?.message).toContain('中栏标签向下拖拽创建中栏左右分栏已临时停用')
  })
})
