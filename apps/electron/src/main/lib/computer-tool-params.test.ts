import { describe, expect, test } from 'bun:test'
import { normalizeComputerInput } from './computer-tool-params'

describe('computer 工具参数规范化', () => {
  test('窗口与观察参数从 camelCase 映射到上游 snake_case', () => {
    expect(normalizeComputerInput('ComputerObserve', {
      pid: 1,
      windowId: 2,
      maxElements: 60,
      maxDepth: 8,
      includeScreenshot: false,
      query: '保存',
    })).toEqual({
      pid: 1,
      window_id: 2,
      max_elements: 60,
      max_depth: 8,
      include_screenshot: false,
      query: '保存',
    })
  })

  test('ComputerAct 的 delayMs 映射，observe 布尔转上游对象', () => {
    expect(normalizeComputerInput('ComputerAct', { pid: 1, windowId: 2, delayMs: 50, observe: true }))
      .toEqual({ pid: 1, window_id: 2, delay_ms: 50, observe: {} })
    expect(normalizeComputerInput('ComputerAct', { observe: false })).toEqual({})
  })

  test('steps 内部字段保持上游原生形状，不被改写', () => {
    const steps = [{ click: { role: 'button', name: '保存' }, wait_for: { text: '已保存' } }]
    expect(normalizeComputerInput('ComputerAct', { steps })).toEqual({ steps })
  })

  test('undefined 不写入上游参数，避免覆盖默认值', () => {
    expect(normalizeComputerInput('ComputerObserve', { pid: 1, windowId: undefined })).toEqual({ pid: 1 })
  })
})
