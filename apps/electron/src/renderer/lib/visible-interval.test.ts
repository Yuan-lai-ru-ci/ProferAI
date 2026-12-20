import { describe, expect, test } from 'bun:test'
import { isDocumentVisible, startVisibleInterval } from './visible-interval'

/** 受控的假 document：记录 visibilitychange 监听，可切换 hidden 并触发事件。 */
function createFakeDocument(hidden = false) {
  const listeners = new Set<() => void>()
  const doc = {
    hidden,
    addEventListener(_type: string, callback: () => void): void { listeners.add(callback) },
    removeEventListener(_type: string, callback: () => void): void { listeners.delete(callback) },
  }
  return {
    doc,
    setHidden(next: boolean): void { doc.hidden = next; for (const listener of [...listeners]) listener() },
    listenerCount: () => listeners.size,
  }
}

/** 受控的假定时器：记录每次 schedule/clear，用于断言隐藏时不调度、恢复后重排。 */
function createFakeTimer() {
  let nextId = 1
  const scheduled: Array<{ id: number; handler: () => void; ms: number; cleared: boolean }> = []
  return {
    scheduled,
    setInterval(handler: () => void, ms: number): ReturnType<typeof setInterval> {
      const id = nextId++
      scheduled.push({ id, handler, ms, cleared: false })
      return id as unknown as ReturnType<typeof setInterval>
    },
    clearInterval(id: ReturnType<typeof setInterval>): void {
      const entry = scheduled.find((item) => item.id === (id as unknown as number))
      if (entry) entry.cleared = true
    },
    active: (): Array<{ id: number; handler: () => void; ms: number; cleared: boolean }> => scheduled.filter((item) => !item.cleared),
    /** 当前未清理的唯一调度（测试里每个用例最多一个）。 */
    only: () => {
      const items = scheduled.filter((item) => !item.cleared)
      if (items.length !== 1) throw new Error(`期望恰一个活跃定时器，实际 ${items.length}`)
      return items[0]!
    },
    fireAll(): void { for (const entry of scheduled.filter((item) => !item.cleared)) entry.handler() },
  }
}

describe('isDocumentVisible', () => {
  test('document 不可用时默认可见', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
    try {
      Reflect.deleteProperty(globalThis, 'document')
      expect(isDocumentVisible()).toBe(true)
    } finally {
      if (original) Object.defineProperty(globalThis, 'document', original)
    }
  })
})

describe('startVisibleInterval', () => {
  test('可见时按原周期调度，回调可重复触发', () => {
    const fake = createFakeDocument(false)
    const timer = createFakeTimer()
    let calls = 0
    const stop = startVisibleInterval(() => { calls += 1 }, 250, {
      document: fake.doc,
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
      isVisible: () => !fake.doc.hidden,
    })

    expect(timer.active()).toHaveLength(1)
    expect(timer.only().ms).toBe(250)
    timer.fireAll()
    timer.fireAll()
    expect(calls).toBe(2)

    stop()
  })

  test('隐藏时暂停 tick，visibilitychange 恢复后重新按原周期计时（不补跑）', () => {
    const fake = createFakeDocument(false)
    const timer = createFakeTimer()
    let calls = 0
    const stop = startVisibleInterval(() => { calls += 1 }, 1000, {
      document: fake.doc,
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
      isVisible: () => !fake.doc.hidden,
    })
    expect(timer.active()).toHaveLength(1)

    fake.setHidden(true)
    expect(timer.active()).toHaveLength(0)
    timer.fireAll()
    expect(calls).toBe(0)

    fake.setHidden(false)
    expect(timer.active()).toHaveLength(1)
    expect(timer.scheduled).toHaveLength(2)
    expect(timer.scheduled[0]?.cleared).toBe(true)
    timer.fireAll()
    expect(calls).toBe(1)

    stop()
  })

  test('清理后移除监听且不再调度', () => {
    const fake = createFakeDocument(false)
    const timer = createFakeTimer()
    let calls = 0
    const stop = startVisibleInterval(() => { calls += 1 }, 1000, {
      document: fake.doc,
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
      isVisible: () => !fake.doc.hidden,
    })

    stop()
    expect(fake.listenerCount()).toBe(0)
    expect(timer.active()).toHaveLength(0)

    // 清理后即使页面重新可见也不再调度
    fake.setHidden(true)
    fake.setHidden(false)
    expect(timer.active()).toHaveLength(0)
    expect(calls).toBe(0)
  })

  test('初始隐藏时不启动，恢复可见后才调度', () => {
    const fake = createFakeDocument(true)
    const timer = createFakeTimer()
    const stop = startVisibleInterval(() => {}, 500, {
      document: fake.doc,
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
      isVisible: () => !fake.doc.hidden,
    })
    expect(timer.active()).toHaveLength(0)

    fake.setHidden(false)
    expect(timer.active()).toHaveLength(1)
    expect(timer.only().ms).toBe(500)
    stop()
  })

  test('document 不可用时默认可见，行为等同原生 setInterval', async () => {
    // 不传 document 覆盖，使用真实全局环境判断：Bun 测试环境没有 document。
    expect(typeof document).toBe('undefined')
    let calls = 0
    const stop = startVisibleInterval(() => { calls += 1 }, 5)
    await new Promise((resolve) => setTimeout(resolve, 40))
    stop()
    expect(calls).toBeGreaterThan(0)
  })
})
