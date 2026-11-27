import { describe, expect, test } from 'bun:test'
import type { CoreMessagePage } from '@profer/shared'
import { clipAgentHistoryAfterRewind, normalizeAgentHistoryRefresh, normalizeAgentHistoryResult, refreshAgentCoreHistoryWindow, prependAgentCoreHistoryWindow, trimAgentCoreHistoryWindow } from './agent-history-pagination'

const message = (id: string) => ({ type: 'user', uuid: id } as never)
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => message(`m${from + i}`))
const uuids = (messages: readonly unknown[]) => messages.map((item) => (item as { uuid: string }).uuid)

test('修改重发先移除旧轮，保留锚点和前面的无 UUID 记录，再插入同正文的新消息', () => {
  const boundary = message('previous-answer')
  const withoutUuid = { type: 'system', subtype: 'status' } as const
  const old = { ...message('old-user') as object, text: 'same text', uuid: 'old-user' }
  const sent = { ...old, uuid: 'new-user' }
  const page = [withoutUuid, boundary, old, message('old-assistant')] as unknown as Parameters<typeof clipAgentHistoryAfterRewind>[0]
  const kept = clipAgentHistoryAfterRewind(page, { kind: 'message', messageUuid: 'previous-answer' })
  expect([...kept, sent]).toEqual([withoutUuid, boundary, sent])
  expect(clipAgentHistoryAfterRewind(page, { kind: 'session-start' })).toEqual([])
  expect(clipAgentHistoryAfterRewind(page, { kind: 'message', messageUuid: 'outside-loaded-page' })).toEqual([])
})

describe('Agent history pagination compatibility', () => {
  test('legacy arrays preserve cursor and use the legacy hasMore signal', () => {
    const result = normalizeAgentHistoryResult(
      [message('older')],
      { startIndex: 60, hasMore: true },
      true,
    )
    expect(result.messages.map((item) => (item as { uuid: string }).uuid)).toEqual(['older'])
    expect(result.cursor).toEqual({ startIndex: 59, hasMore: true })
    expect(result.isPage).toBe(false)
  })

  test('legacy empty arrays stop when the compatibility signal says no more', () => {
    const result = normalizeAgentHistoryResult([], { startIndex: 0, hasMore: true }, false)
    expect(result.cursor).toEqual({ startIndex: 0, hasMore: false })
  })

  test('page cursor advances backwards and missing cursor falls back by page length', () => {
    expect(normalizeAgentHistoryResult(
      { messages: [message('a')], startIndex: 20, hasMore: true },
      { startIndex: 60, hasMore: true },
    ).cursor).toEqual({ startIndex: 20, hasMore: true })
    expect(normalizeAgentHistoryResult(
      { messages: [message('a'), message('b')], hasMore: true },
      { startIndex: 20, hasMore: true },
    ).cursor).toEqual({ startIndex: 18, hasMore: true })
  })

  test('cursor at zero stops even if page omits hasMore', () => {
    expect(normalizeAgentHistoryResult(
      { messages: [message('a')], startIndex: 0 },
      { startIndex: 20, hasMore: true },
    ).cursor.hasMore).toBe(false)
  })
})

describe('Agent history refresh normalization', () => {
  test('refresh 裁掉超出原起点的前缀：窗口起点不动，只追加尾部新消息', () => {
    // 场景：已加载 100 条（起点 900），refresh 以 tail = 100 + 100 重新拉回 200 条（起点 800）。
    const page = normalizeAgentHistoryResult(
      { messages: range(800, 200), startIndex: 800, hasMore: true },
      { startIndex: 900, hasMore: true },
    )
    const refreshed = normalizeAgentHistoryRefresh(page, 900)
    expect(refreshed.clippedCount).toBe(100)
    expect(refreshed.cursor).toEqual({ startIndex: 900, hasMore: true })
    expect(refreshed.messages).toHaveLength(100)
    expect(uuids(refreshed.messages)[0]).toBe('m900')
  })

  test('连续多次 refresh 不再累积膨胀', () => {
    let startIndex = 900
    let hasMore = true
    for (let round = 0; round < 3; round += 1) {
      // 每一轮都按「当前已加载条数 + 余量」取页，模拟 AgentView 的 tail 计算。
      const loaded = startIndex >= 0 ? 1000 - startIndex : 0
      const pageStart = Math.max(0, 1000 - (loaded + 100))
      const page = normalizeAgentHistoryResult(
        { messages: range(pageStart, 1000 - pageStart), startIndex: pageStart, hasMore: pageStart > 0 },
        { startIndex, hasMore },
      )
      const refreshed = normalizeAgentHistoryRefresh(page, startIndex)
      startIndex = refreshed.cursor.startIndex
      hasMore = refreshed.cursor.hasMore
      expect(refreshed.messages).toHaveLength(100)
    }
    expect(startIndex).toBe(900)
    expect(hasMore).toBe(true)
  })

  test('窗口未前移时不裁剪', () => {
    const page = normalizeAgentHistoryResult(
      { messages: range(900, 100), startIndex: 900, hasMore: true },
      { startIndex: 900, hasMore: true },
    )
    const refreshed = normalizeAgentHistoryRefresh(page, 900)
    expect(refreshed.clippedCount).toBe(0)
    expect(refreshed.messages).toHaveLength(100)
  })

  test('rewind 截断文件后窗口重置：整页保留，不裁空', () => {
    // 回退把文件截到 300 行，返回页整页都早于原起点 700。
    const page = normalizeAgentHistoryResult(
      { messages: range(0, 300), startIndex: 0, hasMore: false },
      { startIndex: 700, hasMore: true },
    )
    const refreshed = normalizeAgentHistoryRefresh(page, 700)
    expect(refreshed.clippedCount).toBe(0)
    expect(refreshed.messages).toHaveLength(300)
    expect(refreshed.cursor).toEqual({ startIndex: 0, hasMore: false })
  })

  test('会话切换（previousStartIndex 为 null）不裁剪', () => {
    const page = normalizeAgentHistoryResult(
      { messages: range(740, 260), startIndex: 740, hasMore: true },
      { startIndex: 0, hasMore: true },
    )
    const refreshed = normalizeAgentHistoryRefresh(page, null)
    expect(refreshed.clippedCount).toBe(0)
    expect(refreshed.messages).toHaveLength(260)
  })

  test('旧版纯数组返回不裁剪', () => {
    const page = normalizeAgentHistoryResult([message('legacy')], { startIndex: 60, hasMore: true }, true)
    const refreshed = normalizeAgentHistoryRefresh(page, 60)
    expect(page.isPage).toBe(false)
    expect(refreshed.clippedCount).toBe(0)
    expect(refreshed.messages).toHaveLength(1)
  })

  test('裁剪后起点等于原起点；即使页面声称到头也不能误报 hasMore=false', () => {
    // 页面已拉到文件开头（startIndex 0、hasMore false），但原窗口起点是 40，
    // 说明 0..39 确实还有历史，裁剪后必须保持 hasMore = true。
    const page = normalizeAgentHistoryResult(
      { messages: range(0, 100), startIndex: 0, hasMore: false },
      { startIndex: 40, hasMore: true },
    )
    const refreshed = normalizeAgentHistoryRefresh(page, 40)
    expect(refreshed.cursor).toEqual({ startIndex: 40, hasMore: true })
    expect(refreshed.clippedCount).toBe(40)
    expect(refreshed.messages).toHaveLength(60)
    expect(uuids(refreshed.messages)[0]).toBe('m40')
  })
})

const corePage = (patch: Partial<CoreMessagePage> = {}): CoreMessagePage => ({
  messages: [message('duplicate'), message('duplicate'), message('last')],
  messageIndexes: [101, 102, 104], total: 105, startIndex: 100, endIndex: 105, hasMore: true,
  revision: 'a'.repeat(64), issues: [
    { index: 100, path: '', code: 'INVALID_JSON' },
    { index: 102, path: 'content', code: 'INVALID_REF' },
    { index: 102, path: 'content', code: 'INVALID_TARGET' },
    { index: 103, path: '', code: 'INVALID_UTF8' },
  ], ...patch,
})
const normalizeCore = (page: unknown) => normalizeAgentHistoryResult(page, { startIndex: 0, hasMore: false })

describe('Core raw-window admission', () => {
  test('versioned page preserves raw metadata and accepted duplicate UUID positions without mutating input', () => {
    const input = corePage(), before = structuredClone(input)
    const result = normalizeCore(input)
    expect(result).toMatchObject({ kind: 'core', mapping: 'explicit', window: input })
    expect(result.messages).toEqual(input.messages)
    expect(result.cursor).toEqual({ startIndex: 100, hasMore: true })
    expect(input).toEqual(before)
  })

  for (const indexes of [null, 'bad', [], [101], [101, 101, 104], [102, 101, 104], [99, 102, 104], [101, 102, 105], [101, 102.5, 104], [101, 102, Number.MAX_SAFE_INTEGER + 1]]) {
    test(`advertised invalid mapping ${JSON.stringify(indexes)} fails closed, not legacy`, () => {
      expect(() => normalizeCore({ ...corePage(), messageIndexes: indexes })).toThrow('INVALID_AGENT_CORE_WINDOW')
    })
  }
  for (const patch of [
    { revision: '' }, { revision: undefined }, { total: -1 }, { total: 104 }, { startIndex: 106 }, { startIndex: 100.5 },
    { endIndex: 106 }, { hasMore: false }, { messages: null }, { issues: null },
    { issues: [{ index: 99, path: '', code: 'bad' }] }, { issues: [{ index: 105, path: '', code: 'bad' }] },
    { issues: [{ index: 102, path: 3, code: 'bad' }] }, { issues: [{ index: 102, path: '', code: null }] },
  ]) {
    test(`malformed versioned metadata ${JSON.stringify(patch)} cannot downgrade to legacy`, () => {
      expect(() => normalizeCore({ ...corePage(), ...patch })).toThrow('INVALID_AGENT_CORE_WINDOW')
    })
  }
  test('old Core missing mapping remains explicitly degraded with revision/issues; empty advertised [] remains explicit', () => {
    const input = corePage(); delete input.messageIndexes
    expect(normalizeCore(input)).toMatchObject({ kind: 'core', mapping: 'missing', window: input })
    const empty = corePage({ messages: [], messageIndexes: [], startIndex: 0, endIndex: 0, total: 0, hasMore: false, issues: [] })
    expect(normalizeCore(empty)).toMatchObject({ kind: 'core', mapping: 'explicit', window: empty })
  })
  test('existing refresh caller with no previous revision adopts whole Core window, never guesses from old start', () => {
    const result = normalizeAgentHistoryRefresh(normalizeCore(corePage()), 102)
    expect(result.messages).toHaveLength(3)
    expect(result.cursor.startIndex).toBe(100)
    expect(result).toMatchObject({ kind: 'core', mapping: 'explicit', clippedCount: 0, window: corePage() })
  })
})

/** 冻结输入可直接检测纯操作是否原地改写，SDKMessage本身不加位置字段。 */
function frozenPage(patch: Partial<CoreMessagePage> = {}): CoreMessagePage {
  const page = corePage(patch)
  for (const message of page.messages) Object.freeze(message)
  page.issues.forEach(Object.freeze)
  Object.freeze(page.messages); Object.freeze(page.issues)
  if (page.messageIndexes) Object.freeze(page.messageIndexes)
  return Object.freeze(page)
}
const earlierPage = () => frozenPage({ startIndex: 95, endIndex: 100, messages: [message('duplicate')], messageIndexes: [97],
  issues: [{ index: 96, path: '', code: 'INVALID_UTF8' }] })

describe('Core raw-window refresh/compose/cache operations', () => {
  test('same revision clips raw100..105 at102; preserves both issues on accepted102 and issue-only103', () => {
    const page = frozenPage(), before = structuredClone(page)
    const result = refreshAgentCoreHistoryWindow(page, { revision: page.revision, startIndex: 102 })
    expect(result.window).toEqual({ ...page, startIndex: 102, messages: page.messages.slice(1), messageIndexes: [102, 104], issues: page.issues.slice(1) })
    expect(result.cursor).toEqual({ startIndex: 102, hasMore: true })
    expect(result.clippedCount).toBe(2)
    expect(page).toEqual(before)
  })
  test('origin in issue-only slot103 remains cursor103 even when first accepted is104', () => {
    const page = frozenPage()
    const result = refreshAgentCoreHistoryWindow(page, { revision: page.revision, startIndex: 103 })
    expect(result.window).toMatchObject({ startIndex: 103, messageIndexes: [104], messages: [message('last')], issues: [page.issues[3]] })
    expect(result.cursor.startIndex).toBe(103)
    expect(result.clippedCount).toBe(3)
  })
  test('raw origin still clips when no accepted messages remain; never uses parsed length as guard', () => {
    const page = frozenPage({ messages: [message('early')], messageIndexes: [101] })
    const result = refreshAgentCoreHistoryWindow(page, { revision: page.revision, startIndex: 103 })
    expect(result.window).toMatchObject({ startIndex: 103, endIndex: 105, messages: [], messageIndexes: [], issues: [page.issues[3]] })
    expect(result.clippedCount).toBe(3)
    expect(result.cursor).toEqual({ startIndex: 103, hasMore: true })
  })
  test('entire issue-only raw window clips with zero parsed rows', () => {
    const page = frozenPage({ messages: [], messageIndexes: [] })
    const result = refreshAgentCoreHistoryWindow(page, { revision: page.revision, startIndex: 102 })
    expect(result.window).toEqual({ ...page, startIndex: 102, issues: page.issues.slice(1) })
    expect(result.clippedCount).toBe(2)
  })
  for (const previous of [null, { revision: 'b'.repeat(64), startIndex: 102 },
    ...[0, 99, 100, 105, 106, -1, 102.5, Number.NaN].map(startIndex => ({ revision: 'a'.repeat(64), startIndex }))]) {
    test(`unproven/new revision or outside origin ${JSON.stringify(previous)} adopts whole fresh window`, () => {
      const page = frozenPage()
      expect(refreshAgentCoreHistoryWindow(page, previous)).toMatchObject({ window: page, clippedCount: 0 })
    })
  }
  test('missing map keeps whole replacement/trim window, continuous join allowed but no partial mapping leaks', () => {
    const { messageIndexes: _indexes, ...oldCore } = frozenPage()
    expect(refreshAgentCoreHistoryWindow(oldCore, { revision: oldCore.revision, startIndex: 102 })).toMatchObject({ mapping: 'missing', window: oldCore, clippedCount: 0 })
    expect(trimAgentCoreHistoryWindow(oldCore, 1)).toMatchObject({ mapping: 'missing', window: oldCore })
    for (const missingSide of ['earlier', 'current', 'both']) {
      const left = earlierPage(), right = frozenPage()
      const { messageIndexes: _left, ...oldLeft } = left
      const { messageIndexes: _right, ...oldRight } = right
      const joined = prependAgentCoreHistoryWindow(missingSide === 'current' ? left : oldLeft, missingSide === 'earlier' ? right : oldRight)
      expect(joined.mapping).toBe('missing')
      expect(Object.hasOwn(joined.window, 'messageIndexes')).toBe(false)
      expect(joined.messages).toEqual([...left.messages, ...right.messages])
      expect(joined.window.startIndex).toBe(95)
    }
  })
  test('contiguous equal revision/total composition retains raw gaps, issues and duplicate UUIDs without mutation', () => {
    const left = earlierPage(), right = frozenPage(), before = structuredClone([left, right])
    const joined = prependAgentCoreHistoryWindow(left, right)
    expect(joined.window).toEqual({ ...right, startIndex: 95, messages: [...left.messages, ...right.messages], messageIndexes: [97, 101, 102, 104], issues: [...left.issues, ...right.issues] })
    expect(uuids(joined.messages)).toEqual(['duplicate', 'duplicate', 'duplicate', 'last'])
    expect([left, right]).toEqual(before)
  })
  test('nonzero earlier raw span progresses with zero parsed messages; empty current tail remains composable', () => {
    const left = frozenPage({ startIndex: 95, endIndex: 100, messages: [], messageIndexes: [], issues: [{ index: 96, path: '', code: 'INVALID_JSON' }] })
    const result = prependAgentCoreHistoryWindow(left, frozenPage())
    expect(result.cursor.startIndex).toBe(95)
    expect(result.window.messageIndexes).toEqual([101, 102, 104])
    expect(result.window.issues[0]?.index).toBe(96)
    const emptyTail = frozenPage({ startIndex: 105, endIndex: 105, messages: [], messageIndexes: [], issues: [] })
    expect(prependAgentCoreHistoryWindow(frozenPage(), emptyTail).window).toEqual(frozenPage())
  })
  for (const patch of [
    { revision: 'b'.repeat(64) }, { total: 106 },
    { endIndex: 99 }, { endIndex: 101 },
    { startIndex: 100, endIndex: 100, messages: [], messageIndexes: [], issues: [] },
  ]) {
    test(`incompatible earlier ${JSON.stringify(patch)} refuses entire join`, () => {
      const left = { ...earlierPage(), ...patch }
      expect(() => prependAgentCoreHistoryWindow(left, frozenPage())).toThrow('INCOMPATIBLE_AGENT_CORE_WINDOWS')
    })
  }
  test('last N raw slots trims indexes and issues, keeps duplicate UUIDs and snapshot input', () => {
    const page = frozenPage(), before = structuredClone(page)
    const result = trimAgentCoreHistoryWindow(page, 3)
    expect(result.window).toEqual({ ...page, startIndex: 102, messages: page.messages.slice(1), messageIndexes: [102, 104], issues: page.issues.slice(1) })
    expect(result.cursor.startIndex).toBe(102)
    const duplicates = frozenPage({ messages: [message('duplicate'), message('duplicate')], messageIndexes: [102, 104] })
    expect(uuids(trimAgentCoreHistoryWindow(duplicates, 3).messages)).toEqual(['duplicate', 'duplicate'])
    expect(page).toEqual(before)
    expect(trimAgentCoreHistoryWindow(page, 5).window).toEqual(page)
    expect(trimAgentCoreHistoryWindow(page, 500).window).toEqual(page)
    expect(trimAgentCoreHistoryWindow(frozenPage({ messages: [], messageIndexes: [] }), 1).window).toMatchObject({ startIndex: 104, messages: [], messageIndexes: [], issues: [] })
  })
  for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    test(`invalid raw cache limit ${limit} refuses`, () => {
      expect(() => trimAgentCoreHistoryWindow(corePage(), limit)).toThrow('INVALID_AGENT_RAW_WINDOW_LIMIT')
    })
  }
  for (const patch of [
    { messageIndexes: null }, { messageIndexes: [101] }, { messageIndexes: [104, 102, 101] },
    { messageIndexes: [101, 102, 105] }, { messageIndexes: [101, 102, 102] },
    { messageIndexes: [101, 102, 104.5] }, { messageIndexes: [101, 102, Number.MAX_SAFE_INTEGER + 1] },
    { total: -1 }, { endIndex: 99 }, { revision: 'bad' }, { issues: [{ index: 105, path: '', code: 'BAD' }] },
  ]) {
    test(`all three operations validate advertised malformed window ${JSON.stringify(patch)}`, () => {
      const invalid = { ...corePage(), ...patch } as CoreMessagePage
      expect(() => refreshAgentCoreHistoryWindow(invalid, null)).toThrow('INVALID_AGENT_CORE_WINDOW')
      expect(() => trimAgentCoreHistoryWindow(invalid, 3)).toThrow('INVALID_AGENT_CORE_WINDOW')
      expect(() => prependAgentCoreHistoryWindow(invalid, corePage())).toThrow('INVALID_AGENT_CORE_WINDOW')
      expect(() => prependAgentCoreHistoryWindow(earlierPage(), invalid)).toThrow('INVALID_AGENT_CORE_WINDOW')
    })
  }
})

describe('Core raw-window terminal boundaries', () => {
  test('empty file/before0-style window stays empty through refresh and trim', () => {
    const empty = frozenPage({ total: 0, startIndex: 0, endIndex: 0, hasMore: false, messages: [], messageIndexes: [], issues: [] })
    expect(refreshAgentCoreHistoryWindow(empty, { revision: empty.revision, startIndex: 0 })).toMatchObject({ window: empty, clippedCount: 0 })
    expect(trimAgentCoreHistoryWindow(empty, 1).window).toEqual(empty)
    expect(() => prependAgentCoreHistoryWindow(empty, empty)).toThrow('INCOMPATIBLE_AGENT_CORE_WINDOWS')
  })
  test('invalid/unknown bodies and sparse advertised mapping are rejected by all exported operations', () => {
    const sparse = [101, 102, 104]; delete sparse[1]
    for (const patch of [{ messageIndexes: sparse }, { messages: [null, message('duplicate'), message('last')] }, { issues: [{ index: 102.5, path: '', code: 'bad' }] }, { hasMore: 1 }]) {
      const invalid = { ...corePage(), ...patch } as CoreMessagePage
      expect(() => refreshAgentCoreHistoryWindow(invalid, null)).toThrow('INVALID_AGENT_CORE_WINDOW')
      expect(() => prependAgentCoreHistoryWindow(earlierPage(), invalid)).toThrow('INVALID_AGENT_CORE_WINDOW')
      expect(() => trimAgentCoreHistoryWindow(invalid, 3)).toThrow('INVALID_AGENT_CORE_WINDOW')
    }
  })
  test('new revision resets a previously clipped window instead of borrowing its numerical origin', () => {
    const prior = refreshAgentCoreHistoryWindow(frozenPage(), { revision: 'a'.repeat(64), startIndex: 102 })
    const next = frozenPage({ revision: 'b'.repeat(64) })
    expect(refreshAgentCoreHistoryWindow(next, prior.window)).toMatchObject({ window: next, clippedCount: 0 })
    expect(() => prependAgentCoreHistoryWindow(earlierPage(), next)).toThrow('INCOMPATIBLE_AGENT_CORE_WINDOWS')
  })
})
