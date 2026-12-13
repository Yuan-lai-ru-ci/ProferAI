import * as React from 'react'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createLoadedHost } from '../../../../scripts/settings-loaded-visual-host'
import { QuoteSourceMarkers } from './QuoteSourceMarkers'
import { getQuoteSourceSignature } from '@/lib/quoted-selection'
import { useQuoteSourceHighlight } from '@/hooks/useQuoteSourceHighlight'
import type { QuotedSelection } from '@/atoms/preview-atoms'

/** 隔离标记 effect 的 DOM 边界，直接断言输入重渲染不测量、不创建层。 */
function markerFixture(highlight = false) {
  let highlights = 0
  let clearedHighlights = 0
  let quotes: QuotedSelection[] = []
  let queries = 0
  let measurements = 0
  let layers = 0
  let removals = 0
  let nextTimer = 0
  const timers = new Map<number, () => void>()
  const listeners = new Set<string>()
  const host = {
    style: { position: 'relative' },
    appendChild() { layers += 1 },
    getBoundingClientRect() { measurements += 1; return { left: 0, top: 0 } },
  }
  const scope = { querySelector: () => host }
  const previous = new Map<string, PropertyDescriptor | undefined>()
  const install = (name: string, value: unknown) => {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  }
  install('document', {
    body: host,
    querySelector() { queries += 1; return scope },
    createElement() { return { className: '', setAttribute() {}, remove() { removals += 1 } } },
  })
  install('window', {
    Highlight: class { add() {} },
    setTimeout(callback: () => void) { timers.set(++nextTimer, callback); return nextTimer },
    clearTimeout(id: number) { timers.delete(id) },
    addEventListener(name: string) { listeners.add(name) },
    removeEventListener(name: string) { listeners.delete(name) },
  })
  install('CSS', {
    escape: (value: string) => value,
    highlights: { set() { highlights += 1 }, delete() { clearedHighlights += 1 } },
  })
  install('getComputedStyle', () => { measurements += 1; return { position: 'relative' } })
  const loaded = createLoadedHost(() => {
    const version = getQuoteSourceSignature(quotes)
    const getQuotes = () => quotes
    if (highlight) useQuoteSourceHighlight('s1', version, getQuotes)
    return React.createElement(QuoteSourceMarkers, { sessionId: 's1', version, getQuotes })
  }, new Set(['QuoteSourceMarkers']))
  return {
    setQuotes(value: QuotedSelection[]) { quotes = value },
    settle: loaded.settle,
    highlights: () => ({ highlights, clearedHighlights }),
    stats: () => ({ queries, measurements, layers, removals, timers: timers.size, listeners: listeners.size }),
    dispose() {
      loaded.dispose()
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

describe('长会话输入热路径', () => {
  test('没有引用时反复输入不访问历史 DOM、不读取布局、不安装定时器', async () => {
    const fixture = markerFixture()
    try {
      for (let i = 0; i < 20; i += 1) await fixture.settle()
      expect(fixture.stats()).toEqual({ queries: 0, measurements: 0, layers: 0, removals: 0, timers: 0, listeners: 0 })
    } finally { fixture.dispose() }
  })

  test('引用不变时普通重渲染不重建；删除最后一个引用时清理且不再测量', async () => {
    const fixture = markerFixture()
    try {
      // 空文本不解析 Range，只验证 effect 的层、布局与清理生命周期。
      const quote: QuotedSelection = { text: '', filePath: 'history', sourceType: 'agent-history', messageId: 'm1', ref: 1, capturedAt: 1 }
      fixture.setQuotes([quote])
      await fixture.settle()
      const initial = fixture.stats()
      expect(initial.layers).toBe(1)
      expect(initial.measurements).toBe(1)
      expect(initial.timers).toBe(2)
      for (let i = 0; i < 20; i += 1) {
        fixture.setQuotes([{ ...quote, capturedAt: i }])
        await fixture.settle()
      }
      expect(fixture.stats()).toEqual(initial)
      fixture.setQuotes([{ ...quote, ref: 2 }])
      await fixture.settle()
      expect(fixture.stats().layers).toBe(2)
      const beforeDelete = fixture.stats()
      fixture.setQuotes([])
      await fixture.settle()
      expect(fixture.stats().measurements).toBe(beforeDelete.measurements)
      expect(fixture.stats().removals).toBe(2)
      expect(fixture.stats().timers).toBe(0)
      expect(fixture.stats().listeners).toBe(0)
    } finally { fixture.dispose() }
  })

  test('高亮同样跳过空引用；引用稳定不重复注册，清空后移除高亮和重试定时器', async () => {
    const fixture = markerFixture(true)
    try {
      await fixture.settle()
      expect(fixture.highlights()).toEqual({ highlights: 0, clearedHighlights: 0 })
      expect(fixture.stats().timers).toBe(0)
      const quote: QuotedSelection = { text: '', filePath: 'history', sourceType: 'agent-history', ref: 1, capturedAt: 1 }
      fixture.setQuotes([quote])
      await fixture.settle()
      expect(fixture.highlights().highlights).toBe(1)
      expect(fixture.stats().timers).toBe(4)
      for (let i = 0; i < 20; i += 1) await fixture.settle()
      expect(fixture.highlights().highlights).toBe(1)
      fixture.setQuotes([])
      await fixture.settle()
      expect(fixture.highlights().clearedHighlights).toBe(1)
      expect(fixture.stats().timers).toBe(0)
    } finally { fixture.dispose() }
  })

  test('AgentView 不再用草稿长度触发标记，并复用四处空路径依赖', () => {
    const source = readFileSync(new URL('./AgentView.tsx', import.meta.url), 'utf8')
    expect(source).toContain('getQuoteSourceSignature(getVisibleQuoteSelections())')
    expect(source).not.toContain('${inputHtmlContent.length}')
    for (const name of ['attachedDirs', 'attachedFiles', 'wsAttachedDirs', 'wsAttachedFiles']) {
      const declaration = source.split('\n').find((line) => line.includes(`const ${name} =`)) ?? ''
      expect(declaration).toContain('EMPTY_ATTACHED_PATHS')
      expect(declaration).not.toContain('[]')
    }
  })
})
