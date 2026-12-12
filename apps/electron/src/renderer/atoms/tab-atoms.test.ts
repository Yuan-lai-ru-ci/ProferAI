import { expect, test } from 'bun:test'
import { createStore } from 'jotai'
import { closeArchivedSessionTabs, closeTab, closeTabKeepingMode, closeTabs, tabMinimapCacheAtom, tabMinimapItemsAtomFamily, createPluginTabId, dedupeSessionViewPanes, deleteTabMinimapCacheEntry, detachTab, ensureScratchPadTab, getPersistableTabState, isMovableSessionTab, openPluginTab, openTab, reconcileAgentTabTitles, selectSameModeCloseFallback, tabContextSessionId, TAB_MINIMAP_CACHE_LIMIT, writeTabMinimapCache, FRP_GUIDE_TAB_ID, FRP_GUIDE_TAB_TITLE, TUTORIAL_TAB_ID, SCRATCH_PAD_ID, type TabItem, type TabMinimapItem } from './tab-atoms'

const tab = (id: string): TabItem => ({ id, type: 'agent', sessionId: id, title: id })

test('草稿是全局固定入口：缺了就补回首位，已有则保持现有顺序', () => {
  const injected = ensureScratchPadTab([tab('a'), tab('b')])
  expect(injected.map((item) => item.id)).toEqual([SCRATCH_PAD_ID, 'a', 'b'])
  expect(injected[0]?.type).toBe('scratch')

  // 草稿是固定入口：即使用户把它拖到后面，也回到首位。
  const moved = [tab('a'), { id: SCRATCH_PAD_ID, type: 'scratch' as const, sessionId: SCRATCH_PAD_ID, title: 'Scratch Pad' }]
  expect(ensureScratchPadTab(moved).map((item) => item.id)).toEqual([SCRATCH_PAD_ID, 'a'])

  // 重复注入不产生第二份草稿
  const once = ensureScratchPadTab([])
  expect(ensureScratchPadTab(once)).toHaveLength(1)
})

test('教程与自建 FRP 教程各自单例：互不覆盖、重复打开只聚焦、不参与持久化', () => {
  const tutorial = openTab([], { type: 'tutorial', sessionId: TUTORIAL_TAB_ID, title: 'Profer 使用教程' })
  expect(tutorial.activeTabId).toBe(TUTORIAL_TAB_ID)
  const guide = openTab(tutorial.tabs, { type: 'frp-guide', sessionId: FRP_GUIDE_TAB_ID, title: FRP_GUIDE_TAB_TITLE })
  expect(guide.activeTabId).toBe(FRP_GUIDE_TAB_ID)
  expect(guide.tabs.map((item) => item.type)).toEqual(['tutorial', 'frp-guide'])
  expect(guide.tabs.find((item) => item.type === 'frp-guide')?.title).toBe(FRP_GUIDE_TAB_TITLE)
  const again = openTab(guide.tabs, { type: 'frp-guide', sessionId: FRP_GUIDE_TAB_ID, title: FRP_GUIDE_TAB_TITLE })
  expect(again.tabs).toHaveLength(2)
  expect(again.activeTabId).toBe(FRP_GUIDE_TAB_ID)
  expect(getPersistableTabState(again.tabs, again.activeTabId)).toEqual({ tabs: [], activeTabId: null })
})

test('关闭当前普通标签时回退到最近访问标签而非右侧标签', () => {
  const result = closeTab([{ id: '__scratch-pad__', type: 'scratch', sessionId: '__scratch-pad__', title: 'Scratch Pad' }, tab('a'), tab('b'), tab('c')], 'c', 'c', ['c', 'b', 'a'])
  expect(result.activeTabId).toBe('b')
  expect(result.mru).toEqual(['b', 'a'])
})

test('关闭非当前标签不改变活动标签', () => {
  const result = closeTab([{ id: '__scratch-pad__', type: 'scratch', sessionId: '__scratch-pad__', title: 'Scratch Pad' }, tab('a'), tab('b')], 'a', 'b', ['a', 'b'])
  expect(result.activeTabId).toBe('a')
  expect(result.mru).toEqual(['a'])
})

test('打开插件页时生成稳定 Tab，且插件 Tab 不写入会话持久化', () => {
  const result = openPluginTab([], { pluginId: 'com.example.demo', pageId: 'dashboard', title: 'Demo' })
  expect(result.activeTabId).toBe(createPluginTabId('com.example.demo', 'dashboard'))
  expect(result.tabs.map((item) => item.type)).toEqual(['scratch', 'plugin'])
  expect(getPersistableTabState(result.tabs, result.activeTabId)).toEqual({ tabs: [], activeTabId: null })
})

test('重复打开同一个插件页只聚焦已有 Tab', () => {
  const first = openPluginTab([], { pluginId: 'com.example.demo', pageId: 'dashboard', title: 'Demo' })
  const second = openPluginTab(first.tabs, { pluginId: 'com.example.demo', pageId: 'dashboard', title: 'Demo' })
  expect(second.tabs).toHaveLength(2)
  expect(second.activeTabId).toBe(first.activeTabId)
})

test('会话插件页绑定宿主会话并插入工作 Tab 簇', () => {
  const owner = tab('session-a')
  const result = openPluginTab([owner], { pluginId: 'com.example.demo', pageId: 'dashboard', title: 'Demo', sessionId: 'session-a', scope: 'session' })
  const plugin = result.tabs.find((item) => item.type === 'plugin')
  expect(plugin).toMatchObject({ sessionId: 'session-a', pluginScope: 'session' })
  expect(result.tabs.map((item) => item.id)).toEqual(['__scratch-pad__', 'session-a', plugin!.id])
})

test('关闭会话时连带移除绑定的插件 Tab', () => {
  const owner = tab('session-a')
  const opened = openPluginTab([owner], { pluginId: 'com.example.demo', pageId: 'dashboard', title: 'Demo', sessionId: 'session-a', scope: 'session' })
  const result = closeTab(opened.tabs, opened.activeTabId, 'session-a', ['session-a'])
  expect(result.tabs.some((item) => item.type === 'plugin' && item.sessionId === 'session-a')).toBe(false)
})


test('同一会话可同时打开多个文件预览 Tab，重复打开同一文件只聚焦', () => {
  const agent = tab('s1')
  let state = openTab([agent], { type: 'preview', sessionId: 's1', title: '预览：a.ts', filePath: '/w/a.ts' })
  state = openTab(state.tabs, { type: 'preview', sessionId: 's1', title: '预览：b.ts', filePath: '/w/b.ts' })
  const previewTabs = state.tabs.filter((t) => t.type === 'preview')
  expect(previewTabs).toHaveLength(2)
  // 新预览 Tab 插在 owner 会话 Tab 之后
  expect(state.tabs[1]?.id).toBe('s1')
  // 重复打开同一文件：数量不变，聚焦既有 Tab
  const again = openTab(state.tabs, { type: 'preview', sessionId: 's1', title: '预览：a.ts', filePath: '/w/a.ts' })
  expect(again.tabs.filter((t) => t.type === 'preview')).toHaveLength(2)
  expect(again.activeTabId).toBe(state.tabs.find((t) => t.filePath === '/w/a.ts')!.id)
})

test('浏览器 Tab 每会话单例，重复打开只聚焦', () => {
  const agent = tab('s1')
  const first = openTab([agent], { type: 'browser', sessionId: 's1', title: '浏览器' })
  const second = openTab(first.tabs, { type: 'browser', sessionId: 's1', title: '浏览器' })
  expect(second.tabs.filter((t) => t.type === 'browser')).toHaveLength(1)
  expect(second.activeTabId).toBe(first.activeTabId)
})

test('关闭会话 Tab 时连带关闭其全部工作 Tab（预览×N + 浏览器）', () => {
  const agent = tab('s1')
  let state = openTab([agent], { type: 'preview', sessionId: 's1', title: '预览：a.ts', filePath: '/w/a.ts' })
  state = openTab(state.tabs, { type: 'preview', sessionId: 's1', title: '预览：b.ts', filePath: '/w/b.ts' })
  state = openTab(state.tabs, { type: 'browser', sessionId: 's1', title: '浏览器' })
  // 其它会话的工作 Tab 不受影响
  state = openTab(state.tabs, { type: 'agent', sessionId: 's2', title: 's2' })
  state = openTab(state.tabs, { type: 'preview', sessionId: 's2', title: '预览：c.ts', filePath: '/w/c.ts' })
  const result = closeTab(state.tabs, 's1', 's1', ['s2', 's1'])
  expect(result.tabs.some((t) => t.sessionId === 's1')).toBe(false)
  expect(result.tabs.some((t) => t.sessionId === 's2' && t.type === 'preview')).toBe(true)
})

test('工作 Tab 不参与持久化，激活工作 Tab 时持久化回退到 owner 会话', () => {
  const agent = tab('s1')
  const state = openTab([agent], { type: 'preview', sessionId: 's1', title: '预览：a.ts', filePath: '/w/a.ts' })
  const persisted = getPersistableTabState(state.tabs, state.activeTabId)
  expect(persisted.tabs.map((t) => t.id)).toEqual(['s1'])
  expect(persisted.activeTabId).toBe('s1')
})

test('打开会话不再丢弃其工作 Tab', () => {
  const agent = tab('s1')
  let state = openTab([agent], { type: 'preview', sessionId: 's1', title: '预览：a.ts', filePath: '/w/a.ts' })
  state = openTab(state.tabs, { type: 'agent', sessionId: 's1', title: 's1' })
  expect(state.activeTabId).toBe('s1')
  expect(state.tabs.some((t) => t.type === 'preview' && t.sessionId === 's1')).toBe(true)
})

// ===== 子会话 Tab（parentSessionId 血缘）=====

test('打开子会话 Tab 携带 parentSessionId，且参与持久化', () => {
  const parent = tab('parent-1')
  const state = openTab([parent], { type: 'agent', sessionId: 'child-1', title: '子会话', parentSessionId: 'parent-1' })
  expect(state.tabs.find((t) => t.id === 'child-1')?.parentSessionId).toBe('parent-1')
  const persisted = getPersistableTabState(state.tabs, state.activeTabId)
  expect(persisted.tabs.map((t) => t.id)).toContain('child-1')
  expect(persisted.tabs.find((t) => t.id === 'child-1')?.parentSessionId).toBe('parent-1')
})

test('已存在的 Tab 补上血缘时不丢原数据', () => {
  const existing = tab('child-1')
  const state = openTab([tab('parent-1'), existing], { type: 'agent', sessionId: 'child-1', title: '子会话', parentSessionId: 'parent-1' })
  expect(state.tabs.find((t) => t.id === 'child-1')).toEqual({ ...existing, parentSessionId: 'parent-1' })
})

test('tabContextSessionId 沿血缘走到根会话', () => {
  const tabs: TabItem[] = [
    tab('root'),
    { ...tab('mid'), parentSessionId: 'root' },
    { ...tab('leaf'), parentSessionId: 'mid' },
  ]
  expect(tabContextSessionId(tabs, tabs[2]!)).toBe('root')
  expect(tabContextSessionId(tabs, tabs[1]!)).toBe('root')
  expect(tabContextSessionId(tabs, tabs[0]!)).toBe('root')
})

test('tabContextSessionId 在父 Tab 缺失或血缘成环时回退自身', () => {
  const orphan: TabItem = { ...tab('orphan'), parentSessionId: 'missing' }
  expect(tabContextSessionId([orphan], orphan)).toBe('orphan')
  const a: TabItem = { ...tab('a'), parentSessionId: 'b' }
  const b: TabItem = { ...tab('b'), parentSessionId: 'a' }
  expect(tabContextSessionId([a, b], a)).toBe('b')
  expect(tabContextSessionId([a, b], b)).toBe('a')
})

test('关闭回退：同类会话还在时优先 MRU 回退到同类，不跨模式', () => {
  const scratch: TabItem = { id: '__scratch-pad__', type: 'scratch', sessionId: '__scratch-pad__', title: 'Scratch' }
  const agentA = tab('agent-a')
  const chatC: TabItem = { ...tab('chat-c'), type: 'chat' }
  const remaining = [scratch, agentA, chatC]
  // 关闭 agent-b，引擎结果落到 chat-c，但还有 agent-a → 回退到 agent-a
  const closing = tab('agent-b')
  expect(selectSameModeCloseFallback(remaining, closing, true, ['chat-c', 'agent-a'], 'chat-c')).toBe('agent-a')
})

test('关闭回退：关闭最后一个 agent 时回 Scratch Pad，不跳 chat', () => {
  const scratch: TabItem = { id: '__scratch-pad__', type: 'scratch', sessionId: '__scratch-pad__', title: 'Scratch' }
  const chatC: TabItem = { ...tab('chat-c'), type: 'chat' }
  const remaining = [scratch, chatC]
  const closing = tab('agent-a')
  expect(selectSameModeCloseFallback(remaining, closing, true, ['chat-c', 'agent-a'], 'chat-c')).toBe('__scratch-pad__')
})

test('关闭回退：关闭最后一个 chat 时回 Scratch Pad，不跳 agent', () => {
  const scratch: TabItem = { id: '__scratch-pad__', type: 'scratch', sessionId: '__scratch-pad__', title: 'Scratch' }
  const agentA = tab('agent-a')
  const remaining = [scratch, agentA]
  const closing: TabItem = { ...tab('chat-c'), type: 'chat' }
  expect(selectSameModeCloseFallback(remaining, closing, true, ['agent-a', 'chat-c'], 'agent-a')).toBe('__scratch-pad__')
})

test('关闭回退：引擎结果已是同类/关闭工作 Tab/非激活关闭时不覆盖', () => {
  const scratch: TabItem = { id: '__scratch-pad__', type: 'scratch', sessionId: '__scratch-pad__', title: 'Scratch' }
  const agentA = tab('agent-a')
  const agentB = tab('agent-b')
  const remaining = [scratch, agentA, agentB]
  // 引擎已选同类 agent-b
  expect(selectSameModeCloseFallback(remaining, tab('agent-x'), true, ['agent-b'], 'agent-b')).toBeNull()
  // 关闭工作 Tab（preview）
  const preview: TabItem = { ...tab('p1'), type: 'preview' }
  expect(selectSameModeCloseFallback(remaining, preview, true, ['agent-b'], 'agent-b')).toBeNull()
  // 非激活关闭（active 没变）
  expect(selectSameModeCloseFallback(remaining, tab('agent-x'), false, ['chat-c'], 'chat-c')).toBeNull()
})

// ===== 归档关闭（侧边栏归档按钮 / 批量归档子会话）=====

const chat = (id: string): TabItem => ({ ...tab(id), type: 'chat' })

/** 典型现场：草稿在首、chat 对话在中间、agent 会话在最后 */
const archiveFixture = (): TabItem[] => [
  { id: SCRATCH_PAD_ID, type: 'scratch', sessionId: SCRATCH_PAD_ID, title: 'Scratch Pad' },
  chat('chat-1'),
  tab('agent-1'),
  tab('agent-2'),
]

test('归档当前 Agent 会话：回退到同类 Agent 会话，不跳 chat/草稿', () => {
  const tabs = archiveFixture()
  const result = closeArchivedSessionTabs(tabs, 'agent-1', ['chat-1', 'agent-2', 'agent-1'], ['agent-1'])
  expect(result.tabs.map((item) => item.id)).toEqual([SCRATCH_PAD_ID, 'chat-1', 'agent-2'])
  // 关键：不回退到草稿（模式会变成 scratch）也不落到 chat-1
  expect(result.activeTabId).toBe('agent-2')
  expect(result.tabs.find((item) => item.id === result.activeTabId)?.type).toBe('agent')
})

test('归档最后一个 Agent 会话：保持空态（activeTabId 为 null），模式不被拽去 chat/scratch', () => {
  const tabs = [
    { id: SCRATCH_PAD_ID, type: 'scratch' as const, sessionId: SCRATCH_PAD_ID, title: 'Scratch Pad' },
    chat('chat-1'),
    tab('agent-1'),
  ]
  const result = closeArchivedSessionTabs(tabs, 'agent-1', ['agent-1', 'chat-1'], ['agent-1'])
  expect(result.tabs.map((item) => item.id)).toEqual([SCRATCH_PAD_ID, 'chat-1'])
  expect(result.activeTabId).toBeNull()
})

test('归档当前 Chat 对话：对称保持模式，关掉最后一个对话也回到空态而不是 Agent', () => {
  const tabs = [
    { id: SCRATCH_PAD_ID, type: 'scratch' as const, sessionId: SCRATCH_PAD_ID, title: 'Scratch Pad' },
    tab('agent-1'),
    chat('chat-1'),
  ]
  const single = closeArchivedSessionTabs(tabs, 'chat-1', ['chat-1', 'agent-1'], ['chat-1'])
  expect(single.activeTabId).toBeNull()

  const withSibling = [...tabs, chat('chat-2')]
  const kept = closeArchivedSessionTabs(withSibling, 'chat-1', ['chat-2', 'chat-1'], ['chat-1'])
  expect(kept.activeTabId).toBe('chat-2')
})

test('会话迁移关 Tab：旁边有 Chat 时保持 Agent 空态，不跳进 Chat', () => {
  // MRU 首位是刚关掉的会话，下一个是 Chat：普通 closeTab 会落到 chat-1，
  // 用户看到界面整体变成 Chat，以为迁移把会话变回了对话。
  const tabs = [
    { id: SCRATCH_PAD_ID, type: 'scratch' as const, sessionId: SCRATCH_PAD_ID, title: 'Scratch Pad' },
    chat('chat-1'),
    tab('agent-1'),
  ]
  const result = closeTabKeepingMode(tabs, 'agent-1', 'agent-1', ['agent-1', 'chat-1'])
  expect(result.tabs.map((item) => item.id)).toEqual([SCRATCH_PAD_ID, 'chat-1'])
  expect(result.activeTabId).toBeNull()
  expect(result.mru).toEqual(['chat-1'])
})

test('会话迁移关 Tab：还有其它 Agent 会话时落到同类会话', () => {
  const tabs = [
    { id: SCRATCH_PAD_ID, type: 'scratch' as const, sessionId: SCRATCH_PAD_ID, title: 'Scratch Pad' },
    chat('chat-1'),
    tab('agent-1'),
    tab('agent-2'),
  ]
  const result = closeTabKeepingMode(tabs, 'agent-1', 'agent-1', ['chat-1', 'agent-2', 'agent-1'])
  expect(result.activeTabId).toBe('agent-2')
  expect(result.tabs.find((item) => item.id === result.activeTabId)?.type).toBe('agent')
})

test('会话迁移关 Chat Tab：对称保持 Chat，不跳 Agent', () => {
  const tabs = [
    { id: SCRATCH_PAD_ID, type: 'scratch' as const, sessionId: SCRATCH_PAD_ID, title: 'Scratch Pad' },
    tab('agent-1'),
    chat('chat-1'),
  ]
  const result = closeTabKeepingMode(tabs, 'chat-1', 'chat-1', ['chat-1', 'agent-1'])
  expect(result.activeTabId).toBeNull()
})

test('会话迁移关非当前 Tab：活动标签不变', () => {
  const tabs = [tab('agent-1'), tab('agent-2')]
  const result = closeTabKeepingMode(tabs, 'agent-2', 'agent-1', ['agent-2', 'agent-1'])
  expect(result.activeTabId).toBe('agent-2')
  expect(result.tabs.map((item) => item.id)).toEqual(['agent-2'])
})

test('归档连带关闭该会话的工作 Tab（预览/终端）并从 MRU 移除', () => {
  const withPreview = openTab(archiveFixture(), { type: 'preview', sessionId: 'agent-1', title: '预览：a.ts', filePath: '/w/a.ts' })
  const tabs = withPreview.tabs
  const result = closeArchivedSessionTabs(tabs, 'agent-1', ['agent-1', 'agent-2'], ['agent-1'])
  expect(result.tabs.some((item) => item.sessionId === 'agent-1')).toBe(false)
  expect(result.mru).not.toContain('agent-1')
  expect(result.activeTabId).toBe('agent-2')
  expect(result.closedTabs.map((item) => item.id)).toContain('agent-1')
})

test('归档非当前会话：活动标签不变', () => {
  const tabs = archiveFixture()
  const result = closeArchivedSessionTabs(tabs, 'agent-2', ['agent-1'], ['agent-1'])
  expect(result.activeTabId).toBe('agent-2')
  expect(result.tabs.some((item) => item.id === 'agent-1')).toBe(false)
})

test('批量归档父子会话：一次提交，落到仍然存在的同类会话', () => {
  const tabs = [...archiveFixture(), { ...tab('child-1'), parentSessionId: 'agent-1' }]
  const result = closeArchivedSessionTabs(tabs, 'child-1', ['child-1', 'agent-1', 'agent-2'], ['agent-1', 'child-1'])
  expect(result.tabs.some((item) => item.id === 'agent-1' || item.id === 'child-1')).toBe(false)
  expect(result.activeTabId).toBe('agent-2')
})

test('归档不存在的会话：原样返回，不误伤活动标签', () => {
  const tabs = archiveFixture()
  const result = closeArchivedSessionTabs(tabs, 'agent-1', ['agent-1'], ['ghost'])
  expect(result.tabs).toBe(tabs)
  expect(result.activeTabId).toBe('agent-1')
})

// ===== 批量关闭（侧边栏「当前会话」右键菜单的关闭其他 / 关闭所有）=====

const SCRATCH: TabItem = { id: '__scratch-pad__', type: 'scratch', sessionId: '__scratch-pad__', title: 'Scratch Pad' }

test('批量关闭全部入口：一次提交，活动入口回退 Scratch Pad，会话的工作 Tab 连带移除', () => {
  const opened = openTab([tab('a')], { type: 'preview', sessionId: 'a', title: '预览：a.ts', filePath: '/w/a.ts' })
  const tabs = [...opened.tabs, tab('b')]
  const result = closeTabs(tabs, 'a', ['a', 'b'], ['b', 'a'])
  expect(result.tabs.map((item) => item.id)).toEqual(['__scratch-pad__'])
  expect(result.activeTabId).toBe('__scratch-pad__')
  expect(result.closedTabs.map((item) => item.id)).toEqual(['a', 'b'])
  expect(result.mru).toEqual([])
})

test('批量关闭其他入口：只关掉传入入口，当前入口及其工作 Tab 保留且活动不变', () => {
  const opened = openTab([tab('a')], { type: 'preview', sessionId: 'a', title: '预览：a.ts', filePath: '/w/a.ts' })
  const previewId = opened.tabs.find((item) => item.type === 'preview')!.id
  const tabs = [...opened.tabs, tab('b')]
  const result = closeTabs(tabs, 'a', ['b'], ['a', 'b'])
  expect(result.tabs.map((item) => item.id)).toEqual(['__scratch-pad__', 'a', previewId])
  expect(result.activeTabId).toBe('a')
  expect(result.closedTabs.map((item) => item.id)).toEqual(['b'])
})

test('批量关闭跳过已被连带关闭的入口，不重复计入 closedTabs', () => {
  const opened = openTab([tab('a')], { type: 'preview', sessionId: 'a', title: '预览：a.ts', filePath: '/w/a.ts' })
  const previewId = opened.tabs.find((item) => item.type === 'preview')!.id
  const result = closeTabs(opened.tabs, 'a', ['a', previewId], ['a'])
  expect(result.closedTabs.map((item) => item.id)).toEqual(['a'])
  expect(result.tabs.map((item) => item.id)).toEqual(['__scratch-pad__'])
})

test('Scratch Pad 不参与批量关闭，也不产生任何变更', () => {
  const tabs = [SCRATCH, tab('a')]
  const result = closeTabs(tabs, 'a', ['__scratch-pad__'], ['a'])
  expect(result.closedTabs).toEqual([])
  expect(result.tabs).toBe(tabs)
  expect(result.activeTabId).toBe('a')
})

// ===== 多窗口：把会话 Tab 拆到独立窗口 =====

test('detachTab 只移除会话 Tab，保留同会话的预览工作 Tab', () => {
  const opened = openTab([tab('a')], { type: 'preview', sessionId: 'a', title: '预览：a.ts', filePath: '/w/a.ts' })
  const previewId = opened.tabs.find((item) => item.type === 'preview')!.id
  const result = detachTab(opened.tabs, 'a', 'a', ['a'])
  expect(result.tabs.map((item) => item.id)).toEqual(['__scratch-pad__', previewId])
  expect(result.activeTabId).toBe(previewId)
  expect(result.mru).toEqual([])
})

test('detachTab 移除非活动 Tab 不改变当前激活项', () => {
  const result = detachTab([SCRATCH, tab('a'), tab('b')], 'a', 'b', ['a', 'b'])
  expect(result.tabs.map((item) => item.id)).toEqual(['__scratch-pad__', 'a'])
  expect(result.activeTabId).toBe('a')
})

test('detachTab 对不可迁移的 Tab 原样返回', () => {
  const tabs = [SCRATCH, { ...tab('a'), type: 'preview' as const }]
  const result = detachTab(tabs, 'a', 'a', ['a'])
  expect(result.tabs).toBe(tabs)
  expect(result.activeTabId).toBe('a')
})

test('isMovableSessionTab 只允许 chat / agent', () => {
  expect(isMovableSessionTab(tab('a'))).toBe(true)
  expect(isMovableSessionTab({ ...tab('a'), type: 'chat' })).toBe(true)
  expect(isMovableSessionTab({ ...tab('a'), type: 'preview' })).toBe(false)
  expect(isMovableSessionTab({ ...tab('a'), type: 'browser' })).toBe(false)
  expect(isMovableSessionTab(SCRATCH)).toBe(false)
  expect(isMovableSessionTab(null)).toBe(false)
})

test('reconcileAgentTabTitles：用会话 meta 覆盖 agent Tab 的旧快照标题', () => {
  const tabs = [SCRATCH, tab('s1')]
  const result = reconcileAgentTabTitles(tabs, [{ id: 's1', title: '会话标题' }])
  expect(result.find((item) => item.sessionId === 's1')?.title).toBe('会话标题')
  expect(result.find((item) => item.id === '__scratch-pad__')?.title).toBe('Scratch Pad')
})

test('reconcileAgentTabTitles：会话不在当前列表时保留原标题', () => {
  const tabs = [tab('archived-only')]
  const result = reconcileAgentTabTitles(tabs, [{ id: 'other', title: '别的会话' }])
  expect(result).toBe(tabs)
  expect(result[0]?.title).toBe('archived-only')
})

test('reconcileAgentTabTitles：无差异时返回同一引用，避免多余重渲染', () => {
  const tabs = [tab('s1')]
  const result = reconcileAgentTabTitles(tabs, [{ id: 's1', title: 's1' }])
  expect(result).toBe(tabs)
})

test('reconcileAgentTabTitles：不覆盖会话工作 Tab（预览 / 浏览器 / 会话插件页）', () => {
  const preview = { ...tab('s1'), id: '__preview__:s1:/w/a.ts', type: 'preview' as const, title: 'a.ts' }
  const result = reconcileAgentTabTitles([preview], [{ id: 's1', title: '会话标题' }])
  expect(result[0]?.title).toBe('a.ts')
})

test('迷你地图缓存有上限：超限淘汰最旧，重复写入视为最近使用', () => {
  const items = (n: number): TabMinimapItem[] => [{ id: `m${n}`, role: 'user', preview: `p${n}` }]
  let cache = new Map<string, TabMinimapItem[]>()
  for (let i = 0; i < TAB_MINIMAP_CACHE_LIMIT; i += 1) {
    cache = writeTabMinimapCache(cache, `s${i}`, items(i))
  }
  expect(cache.size).toBe(TAB_MINIMAP_CACHE_LIMIT)

  // 重写最旧的 s0 → 它变成最近使用，写入第 49 条时被淘汰的是 s1
  cache = writeTabMinimapCache(cache, 's0', items(100))
  cache = writeTabMinimapCache(cache, 'new', items(999))
  expect(cache.size).toBe(TAB_MINIMAP_CACHE_LIMIT)
  expect(cache.has('s0')).toBe(true)
  expect(cache.has('s1')).toBe(false)
  expect(cache.has('new')).toBe(true)
})

test('迷你地图缓存：同一份数组不产生新 Map，关闭 Tab 只释放对应条目', () => {
  const items: TabMinimapItem[] = [{ id: 'a', role: 'user', preview: 'x' }]
  const cache = writeTabMinimapCache(new Map<string, TabMinimapItem[]>(), 's1', items)
  expect(writeTabMinimapCache(cache, 's1', items)).toBe(cache)
  expect(deleteTabMinimapCacheEntry(cache, 'missing')).toBe(cache)

  const cleared = deleteTabMinimapCacheEntry(cache, 's1')
  expect(cleared.has('s1')).toBe(false)
  // 原 Map 不被就地修改，避免读到半清理状态
  expect(cache.has('s1')).toBe(true)
})

test('迷你地图按 Tab 切片：别的会话写入不改变本 Tab 的引用', () => {
  const store = createStore()
  const a: TabMinimapItem[] = [{ id: 'a', role: 'user', preview: 'x' }]
  const b: TabMinimapItem[] = [{ id: 'b', role: 'assistant', preview: 'y' }]

  store.set(tabMinimapCacheAtom, (prev) => writeTabMinimapCache(prev, 'A', a))
  const before = store.get(tabMinimapItemsAtomFamily('A'))
  expect(before).toBe(a)

  // 另一个会话写入新缓存：A 的切片必须是同一引用，否则顶栏整排都会跟着重渲染
  store.set(tabMinimapCacheAtom, (prev) => writeTabMinimapCache(prev, 'B', b))
  expect(store.get(tabMinimapItemsAtomFamily('A'))).toBe(before)

  // 未缓存过的 Tab 共用同一份空数组，避免每次派生都产出新引用
  expect(store.get(tabMinimapItemsAtomFamily('missing-1')))
    .toBe(store.get(tabMinimapItemsAtomFamily('missing-2')))
})

test('终端工作页：按 terminalId 唯一登记、不参与持久化、可随会话一起关闭', () => {
  const first = openTab([tab('s1')], { type: 'terminal', sessionId: 's1', terminalId: 't1', title: '终端', workSurface: 'right' })
  expect(first.activeTabId).toBe('__terminal__:s1:t1')
  const terminalTab = first.tabs.find((item) => item.type === 'terminal')
  expect(terminalTab?.terminalId).toBe('t1')
  expect(terminalTab?.workSurface).toBe('right')

  // 同一个 terminalId 重复打开只聚焦既有 Tab；不同 terminalId 则新开。
  const again = openTab(first.tabs, { type: 'terminal', sessionId: 's1', terminalId: 't1', title: '终端', workSurface: 'right' })
  expect(again.tabs.filter((item) => item.type === 'terminal')).toHaveLength(1)
  const second = openTab(again.tabs, { type: 'terminal', sessionId: 's1', terminalId: 't2', title: '终端 2', workSurface: 'right' })
  expect(second.tabs.filter((item) => item.type === 'terminal')).toHaveLength(2)

  // 运行期资源：即使它是当前激活项，也不能写进持久化状态。
  expect(getPersistableTabState(second.tabs, second.activeTabId)).toEqual({
    tabs: [expect.objectContaining({ id: 's1' })],
    activeTabId: 's1',
  })

  // 关闭会话 Tab 连带拆除终端；关闭单个终端只移除它自己。
  const closedTerminal = closeTab(second.tabs, second.activeTabId, '__terminal__:s1:t2')
  expect(closedTerminal.tabs.some((item) => item.id === '__terminal__:s1:t2')).toBe(false)
  expect(closedTerminal.tabs.some((item) => item.id === '__terminal__:s1:t1')).toBe(true)
  const closedSession = closeTab(second.tabs, second.activeTabId, 's1')
  expect(closedSession.tabs.some((item) => item.type === 'terminal')).toBe(false)
})

test('dedupeSessionViewPanes：同一会话只能占一个渲染位，后面的 pane 让位', () => {
  const tabs: TabItem[] = [
    { id: 'c1', type: 'chat', sessionId: 'conv-1', title: '对话' },
    { id: 'dup', type: 'chat', sessionId: 'conv-1', title: '对话副本' },
    { id: 'a2', type: 'agent', sessionId: 'sess-2', title: 'Agent' },
  ]

  // 迁移/切工作区后的异常状态：左右两栏都挑到了同一会话的 chat 标签。
  const duplicated = dedupeSessionViewPanes(['c1', 'dup'], tabs)
  expect(duplicated.paneTabIds).toEqual(['c1', null])
  expect(duplicated.deduped).toEqual(['dup'])

  // 不同会话正常并排，顺序不变。
  const normal = dedupeSessionViewPanes(['c1', 'a2'], tabs)
  expect(normal.paneTabIds).toEqual(['c1', 'a2'])
  expect(normal.deduped).toEqual([])

  // 空栏与找不到的 Tab 原样返回，不占会话名额。
  const holes = dedupeSessionViewPanes([null, 'ghost', 'c1'], tabs)
  expect(holes.paneTabIds).toEqual([null, 'ghost', 'c1'])
  expect(holes.deduped).toEqual([])
})

test('dedupeSessionViewPanes：同会话的预览/浏览器/终端不算重复渲染位', () => {
  const tabs: TabItem[] = [
    { id: 'c1', type: 'chat', sessionId: 'conv-1', title: '对话' },
    { id: '__preview__:conv-1:f.md', type: 'preview', sessionId: 'conv-1', title: 'f.md', filePath: 'f.md' },
    { id: '__browser__:conv-1:t1', type: 'browser', sessionId: 'conv-1', title: '网页', browserTabId: 't1' },
  ]

  const result = dedupeSessionViewPanes([tabs[0]!.id, tabs[1]!.id, tabs[2]!.id], tabs)
  expect(result.paneTabIds).toEqual([tabs[0]!.id, tabs[1]!.id, tabs[2]!.id])
  expect(result.deduped).toEqual([])
})
