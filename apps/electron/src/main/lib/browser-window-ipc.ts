import { shell } from 'electron'
import { AGENT_IPC_CHANNELS, normalizeOfvThemePayload, type OfvThemeTokens, type BrowserTabListResult, type BrowserViewState, type BrowserGuestVisibility, type BrowserNavigateInput, type BrowserTabInput, type BrowserCreateTabInput, type BrowserTranslateResult, type FileAccessOptions } from '@profer/shared'
import type { BrowserWindowRegistry } from './browser-controller'
import { resolveBrowserProfileKey } from './browser-profile-policy'

/** IPC 只使用事件携带的宿主；Core 元数据与文件授权统一由现有主进程路由提供。 */
export function registerBrowserWindowIpc(ipcMain: Pick<Electron.IpcMain, 'handle' | 'on'>, browserWindows: BrowserWindowRegistry, {
  assertCoreScope, loadSession, assertLocalWorkspaceFiles, normalizeFileAccessOptions, getAllowedCandidateBasePaths,
}: {
  assertCoreScope(id: string): void
  loadSession(id: string): Promise<{ workspaceId?: string; sourceDelegationId?: unknown; sourceAutomationId?: unknown }>
  assertLocalWorkspaceFiles(): void
  normalizeFileAccessOptions(value?: FileAccessOptions): FileAccessOptions | undefined
  getAllowedCandidateBasePaths(options?: FileAccessOptions): string[] | undefined
}): void {
  // 受管浏览器：renderer 只能投影状态和更新 slot 布局，不能取得 WebContents/CDP。
  // 浏览器前台声明必须同步完成：布局 IPC 紧随其后，不能让异步鉴权把新布局
  // 排在旧 foregroundSessionId 后面，否则切换会话后原生页面会停在空白背景。
  type BrowserEvent = Electron.IpcMainInvokeEvent | Electron.IpcMainEvent
  const browserHost = (event: BrowserEvent) => browserWindows.fromEvent(event)
  const assertBrowserScope = (event: BrowserEvent, id: string): void => {
    browserHost(event)
    if (typeof id !== 'string' || !id || id.length > 200) throw new Error('浏览器会话标识无效。')
    assertCoreScope(id)
    browserWindows.assertSessionOwner(event, id)
  }
  // 先向会话的真实 Core 鉴权。异步返回后重新检查 Core 代际、窗口身份和标签归属。
  const browserForSession = async (event: BrowserEvent, id: string) => {
    assertBrowserScope(event, id)
    const meta = await loadSession(id)
    assertCoreScope(id)
    const host = browserWindows.forRendererSession(event, id)
    host.configureSession(id, {
      profileKey: resolveBrowserProfileKey(meta.workspaceId, id),
      executionSource: meta.sourceDelegationId ? 'delegation' : meta.sourceAutomationId ? 'automation' : 'user',
    })
    return host
  }
  ipcMain.handle(AGENT_IPC_CHANNELS.CONNECT_BROWSER_GUEST_HOST, (event) => {
    const host = browserHost(event)
    return host.connectGuestHost()
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.BIND_BROWSER_GUEST, (event, raw: unknown) => {
    const host = browserHost(event)
    if (!raw || typeof raw !== 'object') throw new Error('浏览器绑定参数无效。')
    const claim = raw as Record<string, unknown>
    if (typeof claim.sessionId !== 'string' || typeof claim.tabId !== 'string' || typeof claim.ticket !== 'string'
      || !Number.isSafeInteger(claim.guestId) || (claim.guestId as number) <= 0) throw new Error('浏览器绑定参数无效。')
    assertBrowserScope(event, claim.sessionId)
    host.bindGuest({ sessionId: claim.sessionId, tabId: claim.tabId, ticket: claim.ticket, guestId: claim.guestId as number })
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.GET_BROWSER_GUESTS, (event) => {
    const host = browserHost(event)
    return host.getGuestRequests()
  })
  ipcMain.on(AGENT_IPC_CHANNELS.SET_BROWSER_GUEST_VISIBILITY, (event, raw: unknown) => {
    try {
      const host = browserHost(event)
      if (!Array.isArray(raw) || raw.length > 200) return
      const pages: BrowserGuestVisibility[] = []
      for (const page of raw) {
        if (!page || typeof page !== 'object' || typeof page.sessionId !== 'string' || typeof page.tabId !== 'string' || typeof page.ticket !== 'string' || typeof page.visible !== 'boolean') return
        assertBrowserScope(event, page.sessionId)
        pages.push({ sessionId: page.sessionId, tabId: page.tabId, ticket: page.ticket, visible: page.visible })
      }
      host.setGuestVisibility(pages)
    } catch { /* 过期或非顶层宿主声明不应用。 */ }
  })

  ipcMain.on(AGENT_IPC_CHANNELS.SET_BROWSER_SHORTCUT_CONTEXT, (event, raw: unknown) => {
    try {
      const host = browserHost(event)
      if (!raw || typeof raw !== 'object') return
      const context = raw as Record<string, unknown>
      if (typeof context.scopeId !== 'string' || context.scopeId.length > 100 || !Number.isSafeInteger(context.revision)
        || !Array.isArray(context.bindings) || context.bindings.length > 100) return
      const bindings: import('@profer/shared').BrowserShortcutBinding[] = []
      for (const item of context.bindings) {
        if (!item || typeof item !== 'object' || typeof item.id !== 'string' || item.id.length > 100
          || typeof item.key !== 'string' || item.key.length > 50 || typeof item.meta !== 'boolean'
          || typeof item.control !== 'boolean' || typeof item.shift !== 'boolean' || typeof item.alt !== 'boolean') return
        bindings.push({ id: item.id, key: item.key, meta: item.meta, control: item.control, shift: item.shift, alt: item.alt })
      }
      let target: { sessionId: string; tabId: string } | undefined
      if (context.target !== undefined) {
        if (!context.target || typeof context.target !== 'object') return
        const input = context.target as Record<string, unknown>
        if (typeof input.sessionId !== 'string' || typeof input.tabId !== 'string') return
        assertBrowserScope(event, input.sessionId)
        target = { sessionId: input.sessionId, tabId: input.tabId }
      }
      host.setShortcutContext({ scopeId: context.scopeId, revision: context.revision as number, target, bindings })
    } catch { /* 过期宿主的快捷键声明丢弃。 */ }
  })

  ipcMain.on(
    AGENT_IPC_CHANNELS.SET_BROWSER_FOREGROUND,
    (event, sessionId: unknown): void => {
      const targetSessionId = sessionId === null ? null : typeof sessionId === 'string' ? sessionId : undefined
      if (targetSessionId === undefined) return
      try {
        if (targetSessionId !== null) assertBrowserScope(event, targetSessionId)
        browserHost(event).setForegroundSession(targetSessionId)
      } catch {
        // 单向 IPC 没有调用方可接收错误；非法或过期声明直接丢弃。
      }
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_BROWSER,
    async (event, sessionId: string): Promise<BrowserViewState> => {
      const host = await browserForSession(event, sessionId)
      return host.open(sessionId)
    },
  )
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_BROWSER_STATE,
    async (event, sessionId: string): Promise<BrowserViewState | null> => {
      const host = await browserForSession(event, sessionId)
      return host.getState(sessionId)
    },
  )
  ipcMain.handle(
    AGENT_IPC_CHANNELS.NAVIGATE_BROWSER,
    async (event, input: BrowserNavigateInput): Promise<BrowserViewState> => {
      const host = await browserForSession(event, input.sessionId)
      return host.navigateDisplay(input.sessionId, input.url, input.tabId)
    },
  )
  ipcMain.handle(AGENT_IPC_CHANNELS.GO_BACK_BROWSER, async (event, sessionId: string, tabId?: string) => {
    const host = await browserForSession(event, sessionId)
    return host.goBackDisplay(sessionId, tabId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.GO_FORWARD_BROWSER, async (event, sessionId: string, tabId?: string) => {
    const host = await browserForSession(event, sessionId)
    return host.goForwardDisplay(sessionId, tabId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.RELOAD_BROWSER, async (event, sessionId: string, tabId?: string) => {
    const host = await browserForSession(event, sessionId)
    return host.reloadDisplay(sessionId, tabId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.STOP_BROWSER_PAGE, async (event, input: BrowserTabInput) => {
    const host = await browserForSession(event, input.sessionId)
    if (!input.tabId) throw new Error('tabId 必填。')
    return host.stopDisplay(input.sessionId, input.tabId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.FIND_BROWSER_PAGE, async (event, input: BrowserTabInput & import('@profer/shared').BrowserFindInput) => {
    const host = await browserForSession(event, input.sessionId)
    if (!input.tabId || typeof input.query !== 'string' || input.query.length > 1000) throw new Error('查找参数无效。')
    return host.findDisplay(input.sessionId, input.tabId, input)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.CLEAR_BROWSER_FIND, async (event, input: BrowserTabInput) => {
    const host = await browserForSession(event, input.sessionId)
    if (!input.tabId) throw new Error('tabId 必填。')
    host.clearFindDisplay(input.sessionId, input.tabId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.RESPOND_BROWSER_DIALOG, async (event, input: BrowserTabInput & import('@profer/shared').BrowserDialogResponse) => {
    const host = await browserForSession(event, input.sessionId)
    if (!input.tabId || typeof input.dialogId !== 'string' || typeof input.accept !== 'boolean'
      || (input.promptText !== undefined && (typeof input.promptText !== 'string' || input.promptText.length > 10_000))) throw new Error('网页确认参数无效。')
    return host.respondToDialog(input.sessionId, input.tabId, input)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.TRANSLATE_BROWSER, async (event, input: BrowserTabInput): Promise<BrowserTranslateResult> => {
    const host = await browserForSession(event, input.sessionId)
    return host.translatePage(input.sessionId, input.tabId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.PASTE_BROWSER_CLIPBOARD, async (event, input: BrowserTabInput): Promise<BrowserTranslateResult> => {
    const host = await browserForSession(event, input.sessionId)
    return host.pasteClipboard(input.sessionId, input.tabId)
  })
  // 用户侧：把受管浏览器当前页面交给系统默认浏览器。
  // 不复用 OPEN_EXTERNAL：那里为防 SSRF 拒绝本机/私网地址，而受管浏览器本来就允许用户
  // 显式访问 localhost / 局域网开发地址；复用会让开发页面在系统浏览器里静默打不开。
  // 地址只从主进程按 tab 读取，不接受渲染进程传入的任意 URL。
  ipcMain.handle(AGENT_IPC_CHANNELS.OPEN_BROWSER_IN_SYSTEM, async (event, input: BrowserTabInput): Promise<void> => {
    const host = await browserForSession(event, input.sessionId)
    const url = host.getDisplayUrl(input.sessionId, input.tabId)
    if (!url) throw new Error('当前页面没有可以交给系统浏览器的地址。')
    await shell.openExternal(url)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.SET_BROWSER_ZOOM, async (event, input: BrowserTabInput & { zoomFactor: number }): Promise<BrowserViewState> => {
    const host = await browserForSession(event, input.sessionId)
    if (!input.tabId || typeof input.zoomFactor !== 'number') throw new Error('tabId 和 zoomFactor 必填。')
    return host.setZoom(input.sessionId, input.tabId, input.zoomFactor)
  })
  // 用户侧：把已授权文件在受管浏览器里打开（HTML 直接加载；其它扩展名走内置 viewer 页 → Open File Viewer）。
  // 主题由渲染进程算好一起送来（viewer 页无 preload，主题只能烘进 URL）：
  // theme = 明暗，tokens = app 文档上真实生效的 token 值（皮肤配色由此到达预览页）。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_FILE_IN_BROWSER,
    async (
      event,
      input: {
        sessionId: string
        filePath: string
        theme?: 'light' | 'dark'
        tokens?: OfvThemeTokens
        access?: FileAccessOptions
      },
    ): Promise<import('@profer/shared').BrowserViewState> => {
      assertLocalWorkspaceFiles()
      if (
        !input
        || typeof input.sessionId !== 'string'
        || input.sessionId.length === 0
        || typeof input.filePath !== 'string'
        || input.filePath.trim().length === 0
      ) {
        throw new Error('文件预览参数无效。')
      }
      const host = await browserForSession(event, input.sessionId)
      const options = normalizeFileAccessOptions(input.access)
      if (options?.sessionId && options.sessionId !== input.sessionId) throw new Error('文件授权不属于当前会话。')
      // getAllowedCandidateBasePaths 在没有候选根时返回 undefined；浏览器侧要求 string[]。
      const allowedRoots = getAllowedCandidateBasePaths(options) ?? []
      return host.previewOpenDisplay(
        input.sessionId,
        input.filePath,
        allowedRoots,
        // IPC 边界收口（未知 token / 可疑值在这里被丢掉，见 shared 的 ofv-theme-bridge）
        normalizeOfvThemePayload(input) ?? undefined,
      )
    },
  )

  ipcMain.handle(AGENT_IPC_CHANNELS.HIDE_BROWSER, async (event, sessionId: string): Promise<void> => {
    const host = await browserForSession(event, sessionId)
    host.hide(sessionId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.CLOSE_BROWSER, async (event, sessionId: string): Promise<void> => {
    const host = await browserForSession(event, sessionId)
    await host.close(sessionId)
  })
  // 皮肤切换：viewer 页的主题烘在 URL 里（那页无 preload），只能按新主题重载本地预览。
  // 全局生效且只影响本地预览标签 —— 普通网页永远不跟随 app 皮肤。
  // 除了重载已打开的预览，主进程还会记住这次的主题，供之后由 Agent 打开、没有主题来源的预览使用。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.REFRESH_BROWSER_PREVIEW_THEME,
    async (event, input: { theme?: unknown; tokens?: unknown }): Promise<number> => {
      const host = browserHost(event)
      const previewTheme = normalizeOfvThemePayload(input)
      if (!previewTheme) return 0
      return host.refreshLocalPreviewThemes(previewTheme)
    },
  )
  ipcMain.handle(AGENT_IPC_CHANNELS.LIST_BROWSER_TABS, async (event, sessionId: string): Promise<BrowserTabListResult> => {
    const host = await browserForSession(event, sessionId)
    return host.listDisplayTabs(sessionId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.CREATE_BROWSER_TAB, async (event, input: BrowserCreateTabInput): Promise<BrowserViewState> => {
    const host = await browserForSession(event, input.sessionId)
    return host.createDisplayTab(input.sessionId, input.url)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.SET_BROWSER_MANUAL_CONTROL, async (event, input: import('@profer/shared').BrowserManualControlInput) => {
    const host = await browserForSession(event, input.sessionId)
    if (!input.tabId || typeof input.manual !== 'boolean') throw new Error('接管参数无效。')
    return host.setManualControl(input.sessionId, input.tabId, input.manual)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.SELECT_BROWSER_TAB, async (event, input: BrowserTabInput): Promise<BrowserViewState> => {
    const host = await browserForSession(event, input.sessionId)
    if (!input.tabId) throw new Error('tabId 必填。')
    return host.selectTab(input.sessionId, input.tabId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.CLOSE_BROWSER_TAB, async (event, input: BrowserTabInput): Promise<BrowserViewState | null> => {
    const host = await browserForSession(event, input.sessionId)
    if (!input.tabId) throw new Error('tabId 必填。')
    return host.closeTab(input.sessionId, input.tabId)
  })
}
