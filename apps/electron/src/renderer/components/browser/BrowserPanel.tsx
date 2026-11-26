import * as React from 'react'
import { useAtomValue, useStore } from 'jotai'
import { agentSessionStreamingStateAtomFamily } from '@/atoms/agent-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import type { BrowserStartPageState, BrowserViewState } from '@profer/shared'
import { ArrowLeft, ArrowRight, Check, Copy, ExternalLink, Globe2, Languages, LoaderCircle, Plus, RefreshCw, Search, ShieldAlert, Square, Star, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@profer/ui/primitives/button'
import { Input } from '@profer/ui/primitives/input'
import { cn } from '@/lib/utils'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@profer/ui/primitives/alert-dialog'
import { Tooltip, TooltipContent, TooltipTrigger } from '@profer/ui/primitives/tooltip'
import { detectIsWindows } from '@profer/ui'
import { BROWSER_RISK_DISCLAIMER_VERSION } from '@/types/settings'
import { BrowserViewport } from './BrowserViewport'
import { BrowserStartPage } from './BrowserStartPage'
import { BrowserFindBar } from './BrowserFindBar'
import { BrowserScriptDialogCard } from './BrowserScriptDialogCard'
import { useShortcut } from '@/hooks/useShortcut'
import { BrowserPageMenu } from './BrowserPageMenu'
import { shouldNavigateDefaultHome } from './browser-start-page-navigation'
import { captureBrowserOpenIntent, openBrowserTabManually } from '@/lib/browser-tab'

interface BrowserPanelProps {
  sessionId: string
  state: BrowserViewState | null
  /** 本浏览器是否处于可见的渲染面板（Tab 化后：Tab 内容挂载即可见）。 */
  visible: boolean
  /** 是否拥有当前键盘交互作用域；分屏另一侧和全局浮层不注册浏览器快捷键。 */
  active?: boolean
  /** 浏览器内容实际位于窗口右缘时，为悬浮 WindowControls 保留空间。 */
  avoidWindowControls?: boolean
  /** 外层布局发生结构性变化时重建定位锚点，但不销毁网页标签。 */
  layoutKey?: string
  onClose: () => void
}

export function BrowserPanel({ sessionId, state, visible, active = false, avoidWindowControls = false, layoutKey = '', onClose }: BrowserPanelProps): React.ReactElement {
  const isWindows = React.useMemo(() => detectIsWindows(), [])
  // 只有 Windows 自定义窗口按钮实际存在时，才需要给它们预留右侧空间。
  const shouldAvoidWindowControls = avoidWindowControls && isWindows
  const [url, setUrl] = React.useState(state?.url ?? '')
  const isFilePreviewMode = !!state?.localFile
  const [riskAcknowledged, setRiskAcknowledged] = React.useState<boolean | null>(null)
  // 本地文件预览不需要先确认受管浏览器风险告知；至少允许切换/关闭标签，避免用户被困在文件面。
  const tabInteractionBlocked = riskAcknowledged !== true && !isFilePreviewMode
  // 用户正在地址栏输入/聚焦时，禁止用主进程回推的 state.url 覆盖，避免被 Agent 导航顶掉输入。
  const urlDirtyRef = React.useRef(false)
  const urlInputRef = React.useRef<HTMLInputElement>(null)
  const findInputRef = React.useRef<HTMLInputElement>(null)
  const [findOpen, setFindOpen] = React.useState(false)
  const panelRef = React.useRef<HTMLDivElement>(null)
  const [translating, setTranslating] = React.useState(false)
  const [translated, setTranslated] = React.useState(state?.translated ?? false)
  const [startPage, setStartPage] = React.useState<BrowserStartPageState | null>(null)
  const [bookmarking, setBookmarking] = React.useState(false)
  // 复制 URL 成功反馈
  const [copiedUrl, setCopiedUrl] = React.useState(false)
  // hover 展开覆盖：null=正常工具栏；'url'=地址栏向两端展开占满覆盖其他按钮；'zoom'=缩放展开占满
  const [expanded, setExpanded] = React.useState<'url' | 'zoom' | null>(null)
  // 阻止默认首页重复跳转：同一空标签只自动导航一次。
  const autoNavigatedTabRef = React.useRef<string | null>(null)

  React.useEffect(() => setTranslated(state?.translated ?? false), [state?.translated])

  const refreshStartPage = React.useCallback(async () => {
    try {
      const api = (window.electronAPI as Partial<typeof window.electronAPI>)
      if (typeof api.getBrowserStartPage !== 'function') return
      setStartPage(await api.getBrowserStartPage())
    } catch (error) {
      console.error('[受管浏览器] 读取起始页失败:', error)
    }
  }, [])

  // 首次加载起始页数据；activeTabId 变化时刷新（书签/历史更新后回显）。
  React.useEffect(() => { void refreshStartPage() }, [refreshStartPage])

  // 仅在用户未在编辑地址栏时同步主进程回推的 URL。
  React.useEffect(() => {
    if (urlDirtyRef.current) return
    setUrl(state?.url ?? '')
  }, [state?.url])

  // 切换 Agent 会话时，地址栏输入属于旧会话，不能把未提交内容带到新会话。
  React.useEffect(() => {
    urlDirtyRef.current = false
    autoNavigatedTabRef.current = null
    setUrl(state?.url ?? '')
    setFindOpen(false)
  }, [sessionId, state?.activeTabId])

  // 订阅“下载被拦截”事件：受管浏览器不放行下载，但给用户可见反馈。
  React.useEffect(() => {
    const unsubscribe = (window.electronAPI as Partial<typeof window.electronAPI>).onAgentBrowserDownloadBlocked
      ?.((payload) => {
        if (payload.sessionId !== sessionId) return
        toast.warning('已拦截下载，受管浏览器不向本地保存文件', {
          description: payload.fileName,
          action: payload.url ? {
            label: '在系统浏览器打开',
            onClick: () => void window.electronAPI.openExternal(payload.url),
          } : undefined,
        })
      })
    return unsubscribe
  }, [sessionId, state?.activeTabId])

  const toggleTranslate = React.useCallback(async () => {
    const doTranslate = (window.electronAPI as Partial<typeof window.electronAPI>).translateAgentBrowser
    if (typeof doTranslate !== 'function') return
    setTranslating(true)
    try {
      const result = await doTranslate({ sessionId, tabId: state?.activeTabId })
      setTranslated(result.translated)
      if (result.error) toast.error('翻译失败', { description: result.error })
    } catch (error) {
      console.error('[受管浏览器] 翻译失败:', error)
      toast.error('翻译失败', { description: error instanceof Error ? error.message : '无法翻译当前页面' })
    } finally {
      setTranslating(false)
    }
  }, [sessionId, state?.activeTabId])
  const [savingRiskAcknowledgement, setSavingRiskAcknowledgement] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    void window.electronAPI.getSettings()
      .then((settings) => {
        if (!cancelled) setRiskAcknowledged((settings.browserRiskDisclaimerVersion ?? 0) >= BROWSER_RISK_DISCLAIMER_VERSION)
      })
      .catch((error) => {
        console.error('[受管浏览器] 读取风险告知状态失败:', error)
        if (!cancelled) setRiskAcknowledged(false)
      })
    return () => { cancelled = true }
  }, [])

  // 用户主动操作浏览器（切标签 / 新建标签 / 导航 / 前进后退刷新）。
  // 列内文件预览已退役（文件统一走预览 Tab），这里不再需要退出浮层。

  const navigate = React.useCallback(async () => {
    const value = url.trim()
    const navigateBrowser = (window.electronAPI as Partial<typeof window.electronAPI>).navigateAgentBrowser
    if (!value || typeof navigateBrowser !== 'function') return
    try {
      const nextState = await navigateBrowser({ sessionId, url: value, tabId: state?.activeTabId })
      // 以主进程规范化后的地址为准（例如补全 HTTPS），避免地址栏显示值与实际页面分叉。
      urlDirtyRef.current = false
      setUrl(nextState.url || value)
    } catch (error) {
      console.error('[受管浏览器] 导航失败:', error)
      toast.error('导航失败', { description: error instanceof Error ? error.message : '无法打开该地址' })
    }
  }, [sessionId, url, state?.activeTabId])

  const copyUrl = React.useCallback(async () => {
    // 复制地址栏输入框当前显示的内容（用户填写的未提交内容也复制），无输入时回退当前页 URL
    const target = url.trim() || (state?.url ?? '')
    if (!target) return
    try {
      await navigator.clipboard.writeText(target)
      setCopiedUrl(true)
      window.setTimeout(() => setCopiedUrl(false), 1500)
    } catch (error) {
      console.error('[受管浏览器] 复制网址失败:', error)
    }
  }, [url, state?.url])

  // 当前页能否交给系统默认浏览器：空标签、about:blank 与本地文件预览都没有可外开的地址。
  const canOpenInSystemBrowser = /^https?:\/\//i.test(state?.url ?? '')
  const [openingInSystemBrowser, setOpeningInSystemBrowser] = React.useState(false)
  const openInSystemBrowser = React.useCallback(async () => {
    const openExternally = (window.electronAPI as Partial<typeof window.electronAPI>).openBrowserInSystemBrowser
    if (typeof openExternally !== 'function' || !state?.activeTabId) return
    setOpeningInSystemBrowser(true)
    try {
      // 地址由主进程按标签读取，渲染层不传 URL，避免外开地址与真实页面分叉。
      await openExternally({ sessionId, tabId: state.activeTabId })
    } catch (error) {
      console.error('[受管浏览器] 在系统浏览器打开失败:', error)
      toast.error('在系统浏览器打开失败', { description: error instanceof Error ? error.message : '无法把当前页面交给系统浏览器' })
    } finally {
      setOpeningInSystemBrowser(false)
    }
  }, [sessionId, state?.activeTabId])

  /** 收起浏览器面板（不销毁主进程浏览器会话），与标签页的关闭按钮语义区分，避免误触销毁整个浏览器。 */
  const closeBrowserPanel = React.useCallback(() => {
    // 仅收起面板：浏览器会话仍由主进程管理，会话删除/窗口关闭时才真正销毁。
    onClose()
  }, [onClose])

  const acceptRiskDisclaimer = React.useCallback(async () => {
    setSavingRiskAcknowledgement(true)
    try {
      await window.electronAPI.updateSettings({ browserRiskDisclaimerVersion: BROWSER_RISK_DISCLAIMER_VERSION })
      setRiskAcknowledged(true)
    } catch (error) {
      console.error('[受管浏览器] 保存风险告知确认失败:', error)
    } finally {
      setSavingRiskAcknowledgement(false)
    }
  }, [])

  const runId = useAtomValue(agentSessionStreamingStateAtomFamily(sessionId))?.runId
  const core = useAtomValue(coreTargetsAtom)
  const store = useStore()
  const stopBackgroundRun = React.useCallback(async () => {
    if (state?.executionSource === 'user') return
    try {
      const selected = store.get(coreTargetsAtom)
      if (selected.currentId !== core.currentId || selected.generation !== core.generation) throw new Error('Core已切换')
      await window.electronAPI.stopAgent(sessionId, runId, { targetId: core.currentId, generation: core.generation })
    } catch (error) {
      console.error('[受管浏览器] 停止后台 Agent 失败:', error)
      toast.error('停止结果未确认', { description: String(error) })
    }
  }, [sessionId, state?.executionSource, runId, core, store])

  const activeTabId = state?.activeTabId ?? ''
  const agentTabId = state?.agentTabId ?? ''
  const riskBlocked = riskAcknowledged !== true
  // 后退/前进/刷新是用户主动发起的导航，必须有可见的进行中与失败反馈；
  // 之前这三个按钮只发 IPC、不等待结果，失败时界面无任何提示。
  const [pendingNavAction, setPendingNavAction] = React.useState<null | 'back' | 'forward' | 'reload'>(null)
  const runNavigationAction = React.useCallback(async (action: 'back' | 'forward' | 'reload'): Promise<boolean> => {
    const api = (window.electronAPI as Partial<typeof window.electronAPI>)
    const run = action === 'back' ? api.goBackAgentBrowser : action === 'forward' ? api.goForwardAgentBrowser : api.reloadAgentBrowser
    if (typeof run !== 'function') return false
    setPendingNavAction(action)
    try {
      await run(sessionId, state?.activeTabId)
      // 这是明确的导航意图；解除脏标记，让随后回推的真实页面地址接管地址栏。
      urlDirtyRef.current = false
      return true
    } catch (error) {
      const label = action === 'back' ? '后退' : action === 'forward' ? '前进' : '刷新'
      console.error(`[受管浏览器] ${label}失败:`, error)
      toast.error(`${label}失败`, { description: error instanceof Error ? error.message : '无法完成该操作' })
      return false
    } finally {
      setPendingNavAction(null)
    }
  }, [sessionId, state?.activeTabId])

  const stopPage = React.useCallback(async () => {
    if (!activeTabId) return
    try { await window.electronAPI.stopBrowserPage({ sessionId, tabId: activeTabId }) }
    catch (error) { toast.error('停止加载失败', { description: error instanceof Error ? error.message : '页面已关闭' }) }
  }, [sessionId, activeTabId])
  const findPage = React.useCallback((query: string, next = false, forward = true, matchCase = false) => {
    if (!activeTabId) return
    void window.electronAPI.findBrowserPage({ sessionId, tabId: activeTabId, query, next, forward, matchCase })
      .catch(error => toast.error('网页查找失败', { description: error instanceof Error ? error.message : '页面未就绪' }))
  }, [sessionId, activeTabId])
  const closeFind = React.useCallback(() => {
    setFindOpen(false)
    if (activeTabId) void window.electronAPI.clearBrowserFind({ sessionId, tabId: activeTabId }).catch(() => undefined)
  }, [sessionId, activeTabId])
  const openFind = React.useCallback(() => {
    setFindOpen(true)
    requestAnimationFrame(() => { findInputRef.current?.focus(); findInputRef.current?.select() })
  }, [])
  const focusAddress = React.useCallback(() => {
    if (isFilePreviewMode) return
    setExpanded('url')
    requestAnimationFrame(() => { urlInputRef.current?.focus(); urlInputRef.current?.select() })
  }, [isFilePreviewMode])
  const shortcutOptions = React.useMemo(() => ({ exclusive: true }), [])
  useShortcut('focus-input', focusAddress, active && visible && !riskBlocked && !isFilePreviewMode, shortcutOptions)
  useShortcut('file-find', openFind, active && visible && !tabInteractionBlocked && !state?.dialog, shortcutOptions)
  const respondDialog = React.useCallback(async (response: import('@profer/shared').BrowserDialogResponse): Promise<void> => {
    if (!activeTabId) return
    try { await window.electronAPI.respondBrowserDialog({ sessionId, tabId: activeTabId, ...response }) }
    catch (error) { toast.error('网页响应失败', { description: error instanceof Error ? error.message : '对话框已结束' }) }
  }, [sessionId, activeTabId])

  // 主框架加载失败：展示面板内可重试的错误态。
  const loadError = state?.loadError ?? null
  const [retryingLoad, setRetryingLoad] = React.useState(false)
  const showLoadError = !!loadError && !retryingLoad && !riskBlocked
  React.useEffect(() => { if (!loadError) setRetryingLoad(false) }, [loadError])
  const retryLoad = React.useCallback(async () => {
    setRetryingLoad(true)
    // 重试失败时恢复错误面板，避免遮罩消失后只剩空白页面。
    if (!await runNavigationAction('reload')) setRetryingLoad(false)
  }, [runNavigationAction])
  const isBackgroundRun = state?.executionSource === 'automation' || state?.executionSource === 'delegation'
  const activity = state?.activity ?? null
  const activityStatus = activity?.status === 'unknown' ? '结果未知' : activity?.status === 'failed' ? '失败' : activity?.status === 'dispatched' ? '已派发' : '已完成'
  const activityDomain = activity?.domain ? ` · ${activity.domain}` : ''
  const showActivity = activity?.status === 'dispatched' || activity?.status === 'failed' || activity?.status === 'unknown'
  const zoomPercent = Math.round((state?.zoomFactor ?? 1) * 100)
  const changeZoom = (delta: number) => {
    const setZoom = (window.electronAPI as Partial<typeof window.electronAPI>).setAgentBrowserZoom
    if (!setZoom || !state?.activeTabId) return
    void setZoom({ sessionId, tabId: state.activeTabId, zoomFactor: (state.zoomFactor ?? 1) + delta })
  }
  const resetZoom = React.useCallback(() => {
    const setZoom = (window.electronAPI as Partial<typeof window.electronAPI>).setAgentBrowserZoom
    if (!setZoom || !state?.activeTabId) return
    void setZoom({ sessionId, tabId: state.activeTabId, zoomFactor: 1 })
  }, [sessionId, state?.activeTabId])

  // 关闭展开（鼠标移开）后，若焦点停留在展开区（地址输入框/缩放控制），主动失焦，
  // 避免关闭动画后焦点悬空在已隐藏元素上（表现为“焦点锁到菜单按钮/输入框失焦”）
  const handleExpandLeave = React.useCallback((type: 'url' | 'zoom') => {
    const element = document.activeElement
    // 键盘聚焦的地址/缩放输入不随鼠标离开收起，失焦时再关闭。
    if (element instanceof HTMLElement && element.closest('[data-browser-expand]')) return
    setExpanded((p) => (p === type ? null : p))
  }, [])

  /** 用户显式选择后台页，主进程展示目标与顶栏同步，但不改 Agent 默认操作页。 */
  const selectPage = React.useCallback(async (tabId: string) => {
    const select = (window.electronAPI as Partial<typeof window.electronAPI>).selectAgentBrowserTab
    if (typeof select !== 'function') return
    const intent = captureBrowserOpenIntent(sessionId, state?.activeTabId)
    try {
      const next = await select({ sessionId, tabId })
      openBrowserTabManually(sessionId, next, tabId, intent)
    } catch (error) {
      toast.error('打开页面失败', { description: error instanceof Error ? error.message : '页面可能已关闭' })
    }
  }, [sessionId, state?.activeTabId])

  /** 推送登记新页签；只有用户显式新建才在此主动展示。 */
  const createPage = React.useCallback(async () => {
    const create = (window.electronAPI as Partial<typeof window.electronAPI>).createAgentBrowserTab
    if (typeof create !== 'function') return
    const intent = captureBrowserOpenIntent(sessionId, state?.activeTabId)
    try {
      const next = await create({ sessionId })
      openBrowserTabManually(sessionId, next, next.activeTabId, intent)
    } catch (error) { console.error('[受管浏览器] 新建标签失败:', error) }
  }, [sessionId, state?.activeTabId])

  // OFV 本地预览会复用受管浏览器标签，但不应把用户困在文件页面里。
  // 有历史记录先后退，保留 Agent 工作标签；没有历史时才关闭预览标签。
  const closeLocalFilePreview = React.useCallback(async () => {
    if (!state?.localFile || !state.activeTabId) return
    const goBack = (window.electronAPI as Partial<typeof window.electronAPI>).goBackAgentBrowser
    if (state.canGoBack && typeof goBack === 'function') {
      try {
        await goBack(sessionId, state.activeTabId)
        return
      } catch (error) {
        console.error('[受管浏览器] 返回预览前页面失败:', error)
      }
    }
    onClose()
  }, [onClose, sessionId, state?.activeTabId, state?.canGoBack, state?.localFile])

  useShortcut('browser-reload', React.useCallback(() => { void runNavigationAction('reload') }, [runNavigationAction]), active && visible && !riskBlocked && !state?.dialog, shortcutOptions)
  useShortcut('browser-new-page', React.useCallback(() => { void createPage() }, [createPage]), active && visible && !riskBlocked, shortcutOptions)
  useShortcut('browser-zoom-in', React.useCallback(() => changeZoom(0.1), [sessionId, state?.activeTabId, state?.zoomFactor]), active && visible && !riskBlocked, shortcutOptions)
  useShortcut('browser-zoom-out', React.useCallback(() => changeZoom(-0.1), [sessionId, state?.activeTabId, state?.zoomFactor]), active && visible && !riskBlocked, shortcutOptions)
  useShortcut('browser-zoom-reset', resetZoom, active && visible && !riskBlocked, shortcutOptions)
  useShortcut('browser-stop', React.useCallback(() => { if (findOpen) closeFind(); else void stopPage() }, [findOpen, closeFind, stopPage]), active && visible && !state?.dialog && (findOpen || state?.loading === true), shortcutOptions)

  const toggleBookmark = React.useCallback(async () => {
    if (!startPage || !state?.url) return
    const api = (window.electronAPI as Partial<typeof window.electronAPI>)
    const isBookmarked = startPage.bookmarks.some((b) => b.url === state.url)
    setBookmarking(true)
    try {
      if (isBookmarked) {
        const target = startPage.bookmarks.find((b) => b.url === state.url)
        if (target && typeof api.removeBrowserBookmark === 'function') {
          setStartPage(await api.removeBrowserBookmark(target.id))
        }
        return
      }
      if (typeof api.addBrowserBookmark !== 'function') return
      setStartPage(await api.addBrowserBookmark({ title: state.title || state.url, url: state.url }))
    } catch (error) {
      console.error('[受管浏览器] 收藏操作失败:', error)
      toast.error(isBookmarked ? '取消收藏失败' : '收藏失败', { description: error instanceof Error ? error.message : '未知错误' })
    } finally {
      setBookmarking(false)
    }
  }, [startPage, state?.url, state?.title])
  const removeBookmark = React.useCallback(async (id: string) => {
    const api = (window.electronAPI as Partial<typeof window.electronAPI>)
    if (typeof api.removeBrowserBookmark !== 'function') return
    try {
      setStartPage(await api.removeBrowserBookmark(id))
    } catch (error) { console.error('[受管浏览器] 删除书签失败:', error) }
  }, [])

  const clearHistory = React.useCallback(async () => {
    const api = (window.electronAPI as Partial<typeof window.electronAPI>)
    if (typeof api.clearBrowserHistory !== 'function') return
    try {
      setStartPage(await api.clearBrowserHistory())
    } catch (error) { console.error('[受管浏览器] 清空历史失败:', error) }
  }, [])

  const navigateStartPage = React.useCallback(async (targetUrl: string) => {
    const navigateBrowser = (window.electronAPI as Partial<typeof window.electronAPI>).navigateAgentBrowser
    if (!targetUrl || typeof navigateBrowser !== 'function') return
    try {
      const nextState = await navigateBrowser({ sessionId, url: targetUrl, tabId: state?.activeTabId })
      urlDirtyRef.current = false
      setUrl(nextState.url || targetUrl)
    } catch (error) {
      console.error('[受管浏览器] 导航失败:', error)
      toast.error('导航失败', { description: error instanceof Error ? error.message : '无法打开该地址' })
    }
  }, [sessionId, state?.activeTabId])

  // 默认首页：仅为主进程已创建的真实空标签自动导航（同一标签只触发一次）。
  // BrowserPanel 收起时仍预挂载，state=null 代表浏览器会话尚不存在，不能据此反向创建会话。
  const isEmptyTab = !!state && !state.url
  const defaultHomeUrl = startPage?.defaultHomeUrl ?? null
  React.useEffect(() => {
    if (!state || !defaultHomeUrl || !shouldNavigateDefaultHome(state, defaultHomeUrl, autoNavigatedTabRef.current)) return
    autoNavigatedTabRef.current = state.activeTabId
    void navigateStartPage(defaultHomeUrl)
  }, [state, defaultHomeUrl, navigateStartPage])

  const isBookmarked = !!state?.url && (startPage?.bookmarks.some((b) => b.url === state.url) ?? false)

  // 会话来源标识：区分用户手动、自动任务、委派子会话，让用户一眼看出是谁在驱动这个浏览器。
  const sourceLabel = state?.executionSource === 'automation' ? '自动任务' : state?.executionSource === 'delegation' ? '委派' : null
  return (
    <div ref={panelRef} data-browser-native-host className="@container relative flex flex-1 flex-col h-full w-full min-w-0 overflow-hidden titlebar-no-drag" onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.key !== 'Escape') return
      if (findOpen) { event.preventDefault(); closeFind() }
      else if (state?.loading) { event.preventDefault(); void stopPage() }
    }}>
      {state?.localFile ? (
        <div className={cn('flex items-center h-[40px] gap-1 px-2 border-b border-surface-border/40 bg-surface-raised/20', shouldAvoidWindowControls && 'pr-[126px]')}>
          <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className="size-6" onClick={() => void closeLocalFilePreview()} aria-label="返回浏览器"><ArrowLeft className="size-3.5" /></Button></TooltipTrigger><TooltipContent>返回浏览器</TooltipContent></Tooltip>
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
            <span className="shrink-0 text-muted-foreground">本地文件 · 只读</span>
            <span className="truncate text-foreground/80" title={state.localFile.name}>
              {state.localFile.name}
            </span>
          </div>
          <Button type="button" variant="ghost" size="icon" className="size-7" aria-label="在网页中查找" onClick={openFind}><Search className="size-3.5" /></Button>
          <BrowserPageMenu pages={state.tabs} activeTabId={activeTabId} agentTabId={state.agentTabId} disabled={tabInteractionBlocked} onSelect={(tabId) => void selectPage(tabId)} />
        </div>
      ) : (
        <div data-browser-toolbar className={cn('relative flex items-center h-[40px] gap-1 px-2 border-b border-surface-border/40 bg-surface-raised/20', shouldAvoidWindowControls && 'pr-[126px]')}>
        {sourceLabel && (
          <span className="shrink-0 rounded bg-primary/10 px-1 py-px text-[9px] font-medium text-primary">{sourceLabel}</span>
        )}
        <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className="size-6" disabled={riskBlocked || pendingNavAction !== null || !state?.canGoBack} onClick={() => void runNavigationAction('back')}>{pendingNavAction === 'back' ? <LoaderCircle className="size-3.5 animate-spin" /> : <ArrowLeft className="size-3.5" />}</Button></TooltipTrigger><TooltipContent>后退</TooltipContent></Tooltip>
        <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className="size-6" disabled={riskBlocked || pendingNavAction !== null || !state?.canGoForward} onClick={() => void runNavigationAction('forward')}>{pendingNavAction === 'forward' ? <LoaderCircle className="size-3.5 animate-spin" /> : <ArrowRight className="size-3.5" />}</Button></TooltipTrigger><TooltipContent>前进</TooltipContent></Tooltip>
        <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className="size-6" aria-label={state?.loading ? '停止网页加载' : '刷新网页'} disabled={riskBlocked} onClick={() => { if (state?.loading) void stopPage(); else void runNavigationAction('reload') }}>{state?.loading ? <X className="size-3.5" /> : pendingNavAction === 'reload' ? <LoaderCircle className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}</Button></TooltipTrigger><TooltipContent>{state?.loading ? '停止网页加载' : '刷新'}</TooltipContent></Tooltip>
        <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className={`size-6 ${translated ? 'text-primary' : ''}`} disabled={riskBlocked || translating} onClick={() => void toggleTranslate()}>{translating ? <LoaderCircle className="size-3.5 animate-spin" /> : <Languages className="size-3.5" />}</Button></TooltipTrigger><TooltipContent>{translated ? '恢复原文' : '整页翻译'}</TooltipContent></Tooltip>
        <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className={`size-6 ${isBookmarked ? 'text-amber-500' : ''}`} disabled={riskBlocked || !state?.url || bookmarking} onClick={() => void toggleBookmark()} aria-label="收藏当前页">{bookmarking ? <LoaderCircle className="size-3.5 animate-spin" /> : <Star className={`size-3.5 ${isBookmarked ? 'fill-current' : ''}`} />}</Button></TooltipTrigger><TooltipContent>{isBookmarked ? '取消收藏' : '收藏当前页'}</TooltipContent></Tooltip>
        <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className="size-6" disabled={!canOpenInSystemBrowser || openingInSystemBrowser} onClick={() => void openInSystemBrowser()} aria-label="在系统浏览器打开当前页">{openingInSystemBrowser ? <LoaderCircle className="size-3.5 animate-spin" /> : <ExternalLink className="size-3.5" />}</Button></TooltipTrigger><TooltipContent>在系统浏览器打开</TooltipContent></Tooltip>
        {/* 地址栏：平时显示 URL 胶囊；hover 时胶囊淡出、输入框淡入原位替换（文字位置/字号一致），末尾复制；动画对齐 ContextMenu（fade + zoom 的轻量版） */}
        <div
          className={cn('flex-1 min-w-0', expanded === 'url' ? 'static' : 'relative')}
          onMouseEnter={() => setExpanded('url')}
          onMouseLeave={() => handleExpandLeave('url')}
        >
          {/* 输入框层（展开态，absolute 覆盖胶囊层，交叉淡入淡出） */}
          <div className={cn('absolute flex items-center transition-opacity duration-150', expanded === 'url' ? cn('inset-x-2 inset-y-1 z-40 rounded-md bg-surface-raised opacity-100', shouldAvoidWindowControls && 'right-[126px]') : 'inset-0 pointer-events-none opacity-0')}>
            <form className="flex h-8 w-full min-w-0 items-center gap-1" data-browser-expand onSubmit={(event) => { event.preventDefault(); void navigate() }}
              onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(null) }}>
              <Input
                ref={urlInputRef}
                disabled={riskBlocked}
                value={url}
                onFocus={() => { urlDirtyRef.current = true; setExpanded('url') }}
                onChange={(event) => { const v = event.target.value; setUrl(v); urlDirtyRef.current = true }}
                placeholder="输入域名或 URL（本地地址默认 HTTP，公网地址默认 HTTPS）"
                className="h-8 min-w-0 flex-1 px-2 py-0 text-xs md:text-xs"
                aria-label="浏览器地址"
              />
              <button
                type="button"
                onClick={() => void copyUrl()}
                disabled={riskBlocked || !url}
                className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-primary hover:bg-accent disabled:opacity-50"
                aria-label="复制网址"
              >
                {copiedUrl ? <Check className="size-3" /> : <Copy className="size-3" />}
                {copiedUrl ? '已复制' : '复制'}
              </button>
            </form>
          </div>
          {/* 胶囊层（常态） */}
          <div
            className={cn('flex h-6 w-full min-w-0 cursor-text items-center rounded-md bg-background/70 px-2 text-xs text-muted-foreground transition-opacity duration-150', expanded === 'url' && 'pointer-events-none opacity-0')}
            onClick={focusAddress}
            aria-label="地址栏"
          >
            <span className="truncate text-left">{url || '输入网址'}</span>
          </div>
        </div>

        {/* 缩放：平时显示百分比；hover 时以按钮为锚悬浮展开控制条（− + 百分比），fade + zoom 动画对齐 ContextMenu */}
        <div
          className="relative"
          onMouseEnter={() => setExpanded('zoom')}
          onMouseLeave={() => handleExpandLeave('zoom')}
        >
          <button
            type="button"
            className={cn('flex h-6 min-w-9 items-center justify-center rounded px-1 text-[10px] leading-none text-muted-foreground hover:text-foreground', expanded === 'zoom' && 'invisible')}
            disabled={riskBlocked}
            aria-label="网页缩放，悬停展开控制"
          >
            {zoomPercent}%
          </button>
          <div
            data-browser-expand
            className={cn(
              'absolute right-0 top-1/2 z-30 flex h-6 -translate-y-1/2 items-center gap-0.5 whitespace-nowrap rounded-lg border bg-popover p-1 shadow-md transition-[opacity,transform] duration-150',
              expanded === 'zoom' ? 'scale-100 opacity-100' : 'pointer-events-none scale-95 opacity-0',
            )}
          >
            <button type="button" onClick={() => changeZoom(-0.1)} disabled={riskBlocked || zoomPercent <= 50} className="flex h-5 w-6 shrink-0 items-center justify-center rounded-md leading-none text-muted-foreground hover:bg-accent disabled:opacity-50" aria-label="缩小网页">−</button>
            <button type="button" onClick={() => changeZoom(0.1)} disabled={riskBlocked || zoomPercent >= 300} className="flex h-5 w-6 shrink-0 items-center justify-center rounded-md leading-none text-muted-foreground hover:bg-accent disabled:opacity-50" aria-label="放大网页">+</button>
            <button type="button" onClick={() => resetZoom()} disabled={riskBlocked} className="flex h-5 shrink-0 items-center justify-center rounded-md px-2 text-[10px] leading-none text-muted-foreground hover:bg-accent disabled:opacity-50" aria-label="重置网页缩放（点击百分比复原）">{zoomPercent}%</button>
          </div>
        </div>
        {state?.loading && <LoaderCircle className="size-3.5 text-muted-foreground animate-spin" />}
        {isBackgroundRun && (
          <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className="size-7 text-amber-600 hover:text-amber-700" onClick={() => void stopBackgroundRun()} aria-label="停止当前后台 Agent"><Square className="size-3.5 fill-current" /></Button></TooltipTrigger><TooltipContent>停止当前{state?.executionSource === 'automation' ? '自动任务' : '委派'}运行</TooltipContent></Tooltip>
        )}
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0" aria-label="在网页中查找" disabled={riskBlocked || !state?.url || !!state?.dialog} onClick={openFind}><Search className="size-3.5" /></Button>
        <BrowserPageMenu pages={state?.tabs ?? []} activeTabId={activeTabId} agentTabId={state?.agentTabId ?? null} disabled={riskBlocked} onSelect={(tabId) => void selectPage(tabId)} />
        <Tooltip><TooltipTrigger asChild><Button type="button" variant="ghost" size="icon" className="size-7 shrink-0" disabled={riskBlocked} onClick={() => void createPage()} aria-label="新建标签页"><Plus className="size-3.5" /></Button></TooltipTrigger><TooltipContent>新建标签页</TooltipContent></Tooltip>
        </div>
      )}
      {findOpen && visible && !tabInteractionBlocked && !state?.dialog && <BrowserFindBar key={activeTabId} state={state?.find ?? null} onFind={findPage} onClose={closeFind} inputRef={findInputRef} />}
      {showActivity && activity && !isFilePreviewMode && (
        <div className="flex min-h-7 items-center gap-2 border-b border-border/25 bg-primary/[0.04] px-3 py-1 text-[11px]" role="status" aria-live="polite">
          <span className="shrink-0 font-medium text-primary">Agent 活动</span>
          <span className="shrink-0 text-muted-foreground">{activityStatus}</span>
          <span className="truncate text-foreground/80">{activity.summary}{activityDomain}</span>
          <span className="ml-auto shrink-0 text-muted-foreground">{activity.tabId === agentTabId ? '工作标签' : `标签 ${activity.tabId}`}</span>
        </div>
      )}
      {riskAcknowledged === true || isFilePreviewMode ? (
        isEmptyTab && !defaultHomeUrl && !isFilePreviewMode ? (
          <BrowserStartPage
            state={startPage ?? { bookmarks: [], recentHistory: [], defaultHomeUrl: null }}
            onNavigate={(url) => void navigateStartPage(url)}
            onRemoveBookmark={removeBookmark}
            onClearHistory={clearHistory}
          />
        ) : (
          <div className="relative flex flex-1 min-h-0">
            <BrowserViewport
              key={`${activeTabId}:${layoutKey}`}
              sessionId={sessionId}
              tabId={activeTabId}
              visible={visible && !showLoadError}
              blocked={!!state?.dialog}
            />
            {visible && state?.dialog && <BrowserScriptDialogCard key={state.dialog.id} dialog={state.dialog} onRespond={respondDialog} />}
            {/* 页面失败态占用宿主覆盖层时，DOM guest 同步停放，不保留命中。 */}
            {showLoadError && (
              <div
                data-browser-blocking
                data-state="open"
                className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-browser-host px-8 text-center"
                role="alert"
              >
                <Globe2 className="size-6 text-muted-foreground" />
                <p className="text-sm font-medium text-foreground">页面加载失败</p>
                <p className="max-w-sm text-xs leading-5 text-muted-foreground">{loadError}</p>
                {state?.url && <p className="max-w-sm truncate text-[10px] text-muted-foreground/70">{state.url}</p>}
                <div className="mt-1 flex items-center gap-2">
                  <Button type="button" size="sm" className="h-7 px-3 text-xs" onClick={() => void retryLoad()}>重试</Button>
                  <Button type="button" size="sm" variant="ghost" className="h-7 px-3 text-xs" onClick={() => void copyUrl()}>复制地址</Button>
                  {canOpenInSystemBrowser && <Button type="button" size="sm" variant="ghost" className="h-7 px-3 text-xs" disabled={openingInSystemBrowser} onClick={() => void openInSystemBrowser()}>在系统浏览器打开</Button>}
                </div>
              </div>
            )}
          </div>
        )
      ) : (
        <div className="flex flex-1 min-h-0 items-center justify-center bg-muted/15 px-8 text-center">
          <div className="max-w-sm space-y-2 text-muted-foreground">
            <ShieldAlert className="mx-auto size-7 text-amber-500/90" />
            <p className="text-sm font-medium text-foreground">使用前请阅读风险告知</p>
            <p className="text-xs leading-5">受管浏览器将在确认后启用，登录状态只保存在本机。</p>
          </div>
        </div>
      )}
      {/* 列里只显示本地文件时不弹风险告知：那是「上网」的门槛（网络/登录态），看本地文件与它无关。
          用户一旦切回浏览器内容（标签/新建/导航），本条件重新成立，该弹的照弹。 */}
      <AlertDialog open={riskAcknowledged === false && !isFilePreviewMode} onOpenChange={(open) => { if (!open && !savingRiskAcknowledgement) closeBrowserPanel() }}>
        <AlertDialogContent className="max-w-xl">
          <AlertDialogHeader>
            <div className="mb-1 flex size-10 items-center justify-center rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400">
              <ShieldAlert className="size-5" />
            </div>
            <AlertDialogTitle className="text-balance">首次使用受管浏览器</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3 text-left leading-6">
                <p>Profer 可让 Agent 在浏览器中读取、搜索、点击和输入。部分平台可能将这些行为或高频操作识别为自动化活动。</p>
                <p>这可能导致验证码、限流、功能限制、账号风控，严重时可能造成账号处罚或封禁。请自行了解并遵守目标平台规则，并自行承担相应风险。</p>
                <p>受管网页不获准读取系统剪贴板等权限；你主动使用复制、粘贴快捷键或原生右键菜单不受影响。</p>
                <p className="text-xs">Profer 不会保证第三方平台接受这些操作；请避免不必要的高频互动，并在重要操作前核对页面状态。</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={savingRiskAcknowledgement}>暂不使用</AlertDialogCancel>
            <Button type="button" disabled={savingRiskAcknowledgement} onClick={() => void acceptRiskDisclaimer()}>
              {savingRiskAcknowledgement ? '正在确认…' : '我已知悉并承担风险'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {state && state.trace.length > 0 && (
        <div className="flex items-center h-7 px-3 gap-2 border-t border-border/30 text-[11px] text-muted-foreground bg-muted/15">
          <span className="shrink-0 text-primary/80">Agent 操作</span>
          <span className="truncate">{state.trace[state.trace.length - 1]?.summary}</span>
          <span className="ml-auto shrink-0 hidden lg:inline">点击与输入目标会短暂高亮</span>
        </div>
      )}
    </div>
  )
}
