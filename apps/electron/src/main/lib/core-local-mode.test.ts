import { expect, test } from 'bun:test'
import { isIndependentLocalCore, isLocalCoreEnabled } from './core-local-mode'

test('桌面直跑：任何历史环境开关都不再启用本机 Core 或独立本机接入', () => {
  const previous = process.env.PROFER_LOCAL_CORE_MODE
  try {
    for (const value of [undefined, 'legacy', 'independent', 'unknown']) {
      if (value === undefined) delete process.env.PROFER_LOCAL_CORE_MODE
      else process.env.PROFER_LOCAL_CORE_MODE = value
      expect(isLocalCoreEnabled()).toBe(false)
      expect(isIndependentLocalCore()).toBe(false)
    }
  } finally {
    if (previous === undefined) delete process.env.PROFER_LOCAL_CORE_MODE
    else process.env.PROFER_LOCAL_CORE_MODE = previous
  }
})
