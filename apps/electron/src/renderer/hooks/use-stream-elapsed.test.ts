import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as React from 'react'
import { useStreamElapsed } from './use-stream-elapsed'

/**
 * 用最小 dispatcher 直接调用 hook，验证「持续 X 秒」的起点来源。
 * 不执行 effect/定时器，只校验返回值随绝对 startedAt 计算，而不是随挂载清零。
 */
const internals = (React as unknown as {
  __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: {
    ReactCurrentDispatcher: { current: unknown }
  }
}).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED

function makeDispatcher(slots: unknown[], counter: { value: number }) {
  return {
    useRef<T>(initial: T): { current: T } {
      const index = counter.value++
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index] as { current: T }
    },
    useState<T>(initial: T): [T, (action: T | ((previous: T) => T)) => void] {
      const index = counter.value++
      if (!(index in slots)) slots[index] = initial
      return [slots[index] as T, () => {}]
    },
    useEffect(): void {},
  }
}

// 每次调用都重置 slots，模拟「卸载后重新挂载」——本地 ref 丢失，只能靠 startedAt 续算。
function callHook(running: boolean, startedAt?: number): number {
  const slots: unknown[] = []
  const counter = { value: 0 }
  const previous = internals.ReactCurrentDispatcher.current
  internals.ReactCurrentDispatcher.current = makeDispatcher(slots, counter)
  try {
    return useStreamElapsed(running, running, startedAt)
  } finally {
    internals.ReactCurrentDispatcher.current = previous
  }
}

describe('useStreamElapsed 计时起点', () => {
  const realNow = Date.now
  afterEach(() => { Date.now = realNow })
  beforeEach(() => { Date.now = () => 1_000_000 })

  test('传入 startedAt 时，重挂载后仍从本轮真实起点续算，不会清零重来', () => {
    Date.now = () => 1_000_000 + 90_000
    // 两次调用各自 fresh slots（模拟切走再切回导致的重挂载），读数都应是从起点算起的 90 秒。
    expect(callHook(true, 1_000_000)).toBe(90)
    expect(callHook(true, 1_000_000)).toBe(90)
  })

  test('未传 startedAt 时退化为本地计时（首次挂载从 0 开始）', () => {
    Date.now = () => 1_000_000
    expect(callHook(true)).toBe(0)
  })

  test('非流式（running=false）恒为 0，即使带 startedAt', () => {
    Date.now = () => 1_000_000 + 5_000
    expect(callHook(false, 1_000_000)).toBe(0)
  })
})
