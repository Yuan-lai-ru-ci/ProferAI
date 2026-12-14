/**
 * TabContent — 标签内容渲染器
 *
 * 根据标签类型渲染参数化的 ChatView 或 AgentView。
 * 直接传递 sessionId/conversationId prop，无需桥接全局 atoms。
 */

import * as React from 'react'
import { useAtom, useAtomValue } from 'jotai'
import { tabsAtom } from '@/atoms/tab-atoms'
import { markdownTocOpenAtom } from '@/atoms/markdown-toc'
import { ChatView } from '@/components/chat'
import { AgentView } from '@/components/agent'
const MarkdownRichEditor = React.lazy(() => import('@/components/diff/MarkdownRichEditor').then(module => ({ default: module.MarkdownRichEditor })))
import { MarkdownToc, MarkdownTocExpandButton } from '@/components/diff/MarkdownToc'
import { TabErrorBoundary } from './TabErrorBoundary'

/**
 * 非默认 Tab 类型按需加载。
 *
 * 对话 / Agent 是首屏，保持静态（实测：把 ChatView 也拆出去，因为 AgentView 和
 * app-shell 都引用了 chat 的内部模块，入口体积零收益，故不做）；文件预览、浏览器、
 * 白板、插件页只在用户真的切到对应 Tab 时才需要，静态 import 会把它们（含
 * DiffTabContent / OfficePreview）钉进入口 chunk。
 */
const PreviewTabContent = React.lazy(() =>
  import('@/components/diff/PreviewTabContent').then((module) => ({ default: module.PreviewTabContent })),
)
const BrowserTabContent = React.lazy(() =>
  import('@/components/browser/BrowserTabContent').then((module) => ({ default: module.BrowserTabContent })),
)
const SideChatView = React.lazy(() =>
  import('@/components/chat/SideChatView').then((module) => ({ default: module.SideChatView })),
)
const TerminalTabContent = React.lazy(() =>
  import('@/components/terminal/TerminalTabContent').then((module) => ({ default: module.TerminalTabContent })),
)
const ScratchPadView = React.lazy(() =>
  import('@/components/scratch-pad/ScratchPadView').then((module) => ({ default: module.ScratchPadView })),
)
const PluginViewport = React.lazy(() =>
  import('./PluginViewport').then((module) => ({ default: module.PluginViewport })),
)

/** 懒加载 Tab 的占位：无文字，避免切换时出现“加载中”闪烁。 */
const LAZY_TAB_FALLBACK = <div className="h-full w-full" />

const TAB_VIEW_INSTANCE = { kind: 'tab' as const }

export interface TabContentProps {
  tabId: string
  surface?: 'main' | 'right'
}

/**
 * 标签内容渲染器。
 *
 * 性能约束：分屏缝拖拽时 MainArea 每帧重渲染（栏宽是它的状态），
 * 这里用 memo 挡住——props 只有 tabId / surface 两个原始值，栏宽变化不会传导到两栏内容。
 */
function TabContentView({ tabId, surface = 'main' }: TabContentProps): React.ReactElement {
  const tabs = useAtomValue(tabsAtom)
  const tab = tabs.find((t) => t.id === tabId)

  // [FLASH-DEBUG] 监控 tab 查找失败（说明 tabId 指向了不存在的标签）
  React.useEffect(() => {
    if (!tab) {
      console.warn(`[FLASH-DEBUG] TabContent: tab not found for tabId="${tabId}"`, { tabIds: tabs.map(t => t.id) })
    }
  }, [tab, tabId, tabs])

  if (!tab) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
        标签页不存在
      </div>
    )
  }

  if (tab.type === 'scratch') {
    return (
      <TabErrorBoundary key={tab.id} sessionId={tab.id}>
        <React.Suspense fallback={LAZY_TAB_FALLBACK}>
          <ScratchPadView />
        </React.Suspense>
      </TabErrorBoundary>
    )
  }

  if (tab.type === 'tutorial') {
    return <MarkdownDocTab load={loadTutorialContent} errorText="教程加载失败" docClassName="tutorial-doc" />
  }

  if (tab.type === 'frp-guide') {
    return <MarkdownDocTab load={loadFrpGuideContent} errorText="教程加载失败" />
  }

  // 展示归属先于类型判断：Chat / Agent 分支此前排在这行之前，右栏（surface='right'）
  // 一旦拿到会话 Tab 就会再挂一份 ChatView，与主区叠加出两套 composer 和两套顶栏动作。
  // 会话视图只归它被声明的那个 surface。
  if ((tab.workSurface ?? 'main') !== surface) return LAZY_TAB_FALLBACK

  if (tab.type === 'side-chat') {
    if (!tab.conversationId || surface !== 'right') return LAZY_TAB_FALLBACK
    return (
      <TabErrorBoundary key={tab.id} sessionId={tab.conversationId}>
        <React.Suspense fallback={LAZY_TAB_FALLBACK}>
          <SideChatView conversationId={tab.conversationId} />
        </React.Suspense>
      </TabErrorBoundary>
    )
  }

  if (tab.type === 'chat') {
    return (
      <TabErrorBoundary key={tab.sessionId} sessionId={tab.sessionId}>
        <ChatView conversationId={tab.sessionId} />
      </TabErrorBoundary>
    )
  }

  if (tab.type === 'preview') {
    return (
      <TabErrorBoundary key={tab.id} sessionId={tab.sessionId}>
        <div className="flex h-full min-h-0 flex-col">
          <div className="min-h-0 flex-1">
            <React.Suspense fallback={LAZY_TAB_FALLBACK}>
              <PreviewTabContent tabId={tab.id} sessionId={tab.sessionId} filePath={tab.filePath ?? ''} surface={surface} />
            </React.Suspense>
          </div>
        </div>
      </TabErrorBoundary>
    )
  }

  if (tab.type === 'browser') {
    return (
      <TabErrorBoundary key={tab.id} sessionId={tab.sessionId}>
        <div className="flex h-full min-h-0 flex-col">
          <div className="min-h-0 flex-1">
            <React.Suspense fallback={LAZY_TAB_FALLBACK}>
              <BrowserTabContent surface={surface} tabId={tab.id} sessionId={tab.sessionId} browserTabId={tab.browserTabId ?? ''} />
            </React.Suspense>
          </div>
        </div>
      </TabErrorBoundary>
    )
  }

  if (tab.type === 'terminal') {
    return (
      <TabErrorBoundary key={tab.id} sessionId={tab.sessionId}>
        <div className="flex h-full min-h-0 flex-col">
          <div className="min-h-0 flex-1">
            <React.Suspense fallback={LAZY_TAB_FALLBACK}>
              <TerminalTabContent terminalId={tab.terminalId ?? ''} sessionId={tab.sessionId} />
            </React.Suspense>
          </div>
        </div>
      </TabErrorBoundary>
    )
  }

  if (tab.type === 'plugin' && tab.pluginId && tab.pluginPageId) {
    return (
      <React.Suspense fallback={LAZY_TAB_FALLBACK}>
        <PluginViewport pluginId={tab.pluginId} pageId={tab.pluginPageId} instance={tab.pluginScope === 'session' ? { kind: 'tab', sessionId: tab.sessionId } : TAB_VIEW_INSTANCE} visible />
      </React.Suspense>
    )
  }

  return (
    <TabErrorBoundary key={tab.sessionId} sessionId={tab.sessionId}>
      <AgentView sessionId={tab.sessionId} />
    </TabErrorBoundary>
  )
}

const loadTutorialContent = (): Promise<string | null> => window.electronAPI.getTutorialContent()
const loadFrpGuideContent = (): Promise<string | null> => window.electronAPI.getFrpGuideContent()

/** 单例 markdown 文档 Tab（教程 / 自建 FRP 教程）共用的只读渲染器。 */
function MarkdownDocTab({ load, errorText, docClassName }: { load: () => Promise<string | null>; errorText: string; docClassName?: string }): React.ReactElement {
  const [content, setContent] = React.useState('')
  const [loadState, setLoadState] = React.useState<'loading' | 'ready' | 'error'>('loading')
  const [tocOpen, setTocOpen] = useAtom(markdownTocOpenAtom)
  const scrollRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    load()
      .then((result) => {
        if (result === null) {
          setLoadState('error')
          return
        }
        setContent(result)
        setLoadState('ready')
      })
      .catch((error) => {
        console.error(error)
        setLoadState('error')
      })
  }, [load])

  if (loadState === 'loading') {
    return <div className="flex h-full items-center justify-center text-xs text-muted-foreground">加载中...</div>
  }

  if (loadState === 'error') {
    return <div className="flex h-full items-center justify-center text-xs text-muted-foreground">{errorText}</div>
  }

  return (
    <div className="relative flex h-full min-h-0 overflow-hidden">
      <MarkdownToc containerRef={scrollRef as React.RefObject<HTMLElement>} contentKey={content.slice(0, 100)} enabled={tocOpen} onOpenChange={setTocOpen} />
      {!tocOpen && <MarkdownTocExpandButton onOpen={() => setTocOpen(true)} />}
      <div ref={scrollRef} className={docClassName ? 'flex-1 min-w-0 overflow-y-auto px-8 py-12' : 'flex-1 min-w-0 overflow-y-auto p-8'}>
        <div className={docClassName}>
          <React.Suspense fallback={LAZY_TAB_FALLBACK}>
          <MarkdownRichEditor
            value={content}
            editing={false}
            onChange={() => {}}
            onSave={() => {}}
            onCancel={() => {}}
          />
          </React.Suspense>
        </div>
      </div>
    </div>
  )
}

export const TabContent = React.memo(TabContentView)
