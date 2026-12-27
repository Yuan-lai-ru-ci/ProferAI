import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

function createClassList(initial: string[] = []) {
  const set = new Set(initial)
  return {
    add: (...names: string[]) => names.forEach((n) => set.add(n)),
    remove: (...names: string[]) => names.forEach((n) => set.delete(n)),
    contains: (name: string) => set.has(name),
    toggle: (name: string, force?: boolean) => {
      const next = force ?? !set.has(name)
      if (next) set.add(name)
      else set.delete(name)
      return next
    },
    [Symbol.iterator]: () => set.values(),
  }
}

interface FakeStyleEl {
  id: string
  dataset: Record<string, string>
  textContent: string
  remove: () => void
}

describe('主题/皮肤原子切换防闪烁', () => {
  const savedKeys = ['document', 'window', 'localStorage'] as const
  const saved = new Map<string, PropertyDescriptor | undefined>()
  let classes: ReturnType<typeof createClassList>
  let styleEl: FakeStyleEl | null
  let rafQueue: FrameRequestCallback[]
  let skinCssRequests: Map<string, Deferred<string | null>>
  let cssCallCount: number

  beforeEach(() => {
    for (const key of savedKeys) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    }
    classes = createClassList(['dark', 'skin-terminal-dark'])
    styleEl = {
      id: 'skin-css',
      dataset: { skinId: 'terminal-dark' },
      textContent: ':root { --background: 100 6% 5%; }',
      remove: () => { styleEl = null },
    }
    rafQueue = []
    skinCssRequests = new Map()
    cssCallCount = 0

    const html = {
      classList: classes,
      offsetHeight: 720,
    }
    const fakeDocument = {
      documentElement: html,
      head: {
        appendChild: (node: FakeStyleEl) => { styleEl = node },
      },
      getElementById: (id: string) => (id === 'skin-css' ? styleEl : null),
      createElement: () => {
        const el: FakeStyleEl = {
          id: '',
          dataset: {},
          textContent: '',
          remove: () => { if (styleEl === el) styleEl = null },
        }
        return el
      },
    }
    const fakeWindow = {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb)
        return rafQueue.length
      },
      electronAPI: {
        getSkins: async () => [
          { id: 'terminal-dark', name: '旧屏微光', tone: 'dark', builtin: true, contractVersion: 2 },
          { id: 'slate-light', name: '云朵舞者', tone: 'light', builtin: true, contractVersion: 2 },
          { id: 'construct-light', name: '红黑报刊', tone: 'light', builtin: true, contractVersion: 2 },
        ],
        refreshSkins: async () => [
          { id: 'terminal-dark', name: '旧屏微光', tone: 'dark', builtin: true, contractVersion: 2 },
          { id: 'slate-light', name: '云朵舞者', tone: 'light', builtin: true, contractVersion: 2 },
          { id: 'construct-light', name: '红黑报刊', tone: 'light', builtin: true, contractVersion: 2 },
        ],
        getSkinCss: (id: string) => {
          cssCallCount += 1
          let d = skinCssRequests.get(id)
          if (!d) {
            d = deferred<string | null>()
            skinCssRequests.set(id, d)
          }
          return d.promise
        },
      },
    }
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
    }

    Object.assign(globalThis, {
      document: fakeDocument,
      window: fakeWindow,
      localStorage: fakeStorage,
    })
  })

  afterEach(() => {
    for (const key of savedKeys) {
      const desc = saved.get(key)
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const flushRaf = () => {
    const first = rafQueue.splice(0)
    first.forEach((cb) => cb(16))
    const second = rafQueue.splice(0)
    second.forEach((cb) => cb(32))
  }

  test('从深色皮肤切到浅色皮肤时，CSS 到位前不提前移除 dark 或旧 skin class', async () => {
    const theme = await import('./theme')
    await theme.loadSkins(true)

    theme.applyThemeToDOM('special', 'slate-light', false)
    // 重复调用同目标皮肤（模拟 AppearanceSettings + main effect 双触发）应复用在途 IPC
    theme.applyThemeToDOM('special', 'slate-light', false)
    expect(cssCallCount).toBe(1)

    // CSS 未返回前，DOM 必须完整保持在旧皮肤状态，杜绝半黑半白撕裂帧
    expect(classes.contains('dark')).toBe(true)
    expect(classes.contains('skin-terminal-dark')).toBe(true)
    expect(classes.contains('skin-slate-light')).toBe(false)
    expect(styleEl?.dataset.skinId).toBe('terminal-dark')

    // CSS 返回后，style 与 classList 在同一同步阶段完成切换，并挂上 theme-switching
    skinCssRequests.get('slate-light')!.resolve(':root { --background: 40 6% 88%; }')
    await Promise.resolve()
    await Promise.resolve()

    expect(styleEl?.dataset.skinId).toBe('slate-light')
    expect(styleEl?.textContent).toContain('40 6% 88%')
    expect(classes.contains('skin-slate-light')).toBe(true)
    expect(classes.contains('skin-terminal-dark')).toBe(false)
    expect(classes.contains('dark')).toBe(false)
    expect(classes.contains('profer-switching-theme')).toBe(true)

    flushRaf()
    expect(classes.contains('profer-switching-theme')).toBe(false)
  })

  test('快速连续切换皮肤时丢弃过期 CSS，切回默认主题时原子卸载 skin-css', async () => {
    const theme = await import('./theme')
    await theme.loadSkins(true)

    theme.applyThemeToDOM('special', 'slate-light', false)
    theme.applyThemeToDOM('special', 'construct-light', false)

    // 先返回的过期 slate-light 不得覆盖 construct-light
    skinCssRequests.get('slate-light')!.resolve(':root { --stale: 1; }')
    await Promise.resolve()
    await Promise.resolve()
    expect(styleEl?.dataset.skinId).toBe('terminal-dark')
    expect(classes.contains('dark')).toBe(true)

    // 最终目标 construct-light 返回后原子切换
    skinCssRequests.get('construct-light')!.resolve(':root { --background: 40 31% 84%; }')
    await Promise.resolve()
    await Promise.resolve()
    expect(styleEl?.dataset.skinId).toBe('construct-light')
    expect(classes.contains('skin-construct-light')).toBe(true)
    expect(classes.contains('dark')).toBe(false)

    // 切回默认深色时原子移除 skin-css 与 skin-* class
    theme.applyThemeToDOM('dark', 'default', true)
    expect(styleEl).toBeNull()
    expect(classes.contains('skin-construct-light')).toBe(false)
    expect(classes.contains('dark')).toBe(true)
    expect(classes.contains('profer-switching-theme')).toBe(true)
    flushRaf()
    expect(classes.contains('profer-switching-theme')).toBe(false)
  })
})
