/**
 * useOpenPreview — 统一的文件预览入口（Tab 化）
 *
 * 文件链接统一开成会话绑定的预览 Tab：每文件一个 Tab，内容统一由
 * DiffTabContent 渲染（长尾格式经其内置 OfvPreview 渲染）。
 *
 * 历史路由已退役：
 * - BrowserInlinePreview 与 browserInlinePreviewMapAtom 随之删除；
 * - `openFileInBrowser` IPC 与 `viewer.html` 保留在主进程，仅服务浏览器列
 *   （`browser-controller.previewOpen` 的 `BrowserPreviewOpen` 路径），
 *   renderer 文件预览不再走这条路。
 */

import * as React from 'react'
import { getDefaultStore, useStore } from 'jotai'
import { toast } from 'sonner'
import { previewFileMapAtom, previewFilesByTabAtom, type PreviewFile } from '@/atoms/preview-atoms'
import { agentSessionPathMapAtom } from '@/atoms/agent-atoms'
import { MAIN_SPLIT_VIEW_ENABLED } from '@/lib/product-feature-flags'
import { previewOpenModeAtom } from '@/atoms/ui-preferences'
import { isAbsoluteFilePath, normalizeFilePathSegments } from '@/lib/file-utils'
import {
  activeTabIdAtom,
  createPreviewTabId,
  getPreviewTabTitle,
  openTab,
  tabsAtom,
} from '@/atoms/tab-atoms'
import { planPreviewSplit, tabGroupsAtom } from '@/atoms/tab-group-atoms'
import { changeWorkSurface, showRightWorkTab } from '@/lib/right-workspace'

/** Jotai store 类型（从 useStore 推导，避免直接 import 内部 Store 类型） */
type JotaiStore = ReturnType<typeof useStore>

function normalizePreviewPath(filePath: string): string {
  if (!/^[A-Za-z]:[\\/]/.test(filePath)) return filePath
  const normalized = filePath
    .replace(/\\/g, '/')
    .replace(/^([A-Za-z]:)\/+/, '$1/')
  return normalized.replace(
    /^([A-Za-z]:\/Users\/[^/]+)\.(profer(?:-dev)?)(?=\/|$)/i,
    '$1/.$2',
  )
}

function joinPreviewPath(basePath: string, filePath: string): string {
  const joined = `${basePath.replace(/[\\/]+$/, '')}/${filePath.replace(/^[\\/]+/, '')}`
  // 折叠 `..`：调用方常传 `../同名兄弟文件`（文件在会话目录上一级），不折叠会让预览 Tab
  // 顶着一条带 `/../` 的路径（顶栏点击复制也是它），且同一文件两种写法会开成两个 Tab。
  return normalizeFilePathSegments(normalizePreviewPath(joined))
}

/** 将所有预览入口的相对路径归一为真实绝对路径，保证默认应用探测使用同一目标。 */
function normalizePreviewFile(store: JotaiStore, sessionId: string, file: PreviewFile): PreviewFile {
  if (isAbsoluteFilePath(file.filePath)) {
    const filePath = normalizeFilePathSegments(normalizePreviewPath(file.filePath))
    return filePath === file.filePath ? file : { ...file, filePath }
  }

  const sessionPath = store.get(agentSessionPathMapAtom).get(sessionId) ?? ''
  const basePath = file.basePaths?.find(Boolean) ?? file.dirPath ?? sessionPath
  if (!basePath || !file.filePath) return file

  return {
    ...file,
    filePath: joinPreviewPath(basePath, file.filePath),
    dirPath: file.dirPath ?? basePath,
  }
}

/**
 * 打开（或聚焦）一个文件预览 Tab。所有文件预览的唯一入口：
 * - 归一化路径，更新会话「最近文件」指针（高亮/聚焦刷新/PPTX 回执使用）；
 * - 写入该 Tab 的完整 PreviewFile 元数据（PreviewTabContent 按 tabId 读取）；
 * - 每文件一个 Tab，重复打开同一文件 = 聚焦既有 Tab（元数据仍会刷新）；
 * - 主区分屏启用后，用户主动打开且设置为「与对话分屏」时，额外把该预览与所属会话摆成左右并排。
 *
 * activate 默认 true；普通后台推送传 false，只登记工作页。
 */
export function openFilePreviewTab(
  store: JotaiStore,
  sessionId: string,
  file: PreviewFile,
  options: { activate?: boolean } = {},
): string {
  // 独立会话窗口没有 TabContent 承载预览页；直接提示回主窗口，避免创建看不见的预览 Tab。
  if (typeof window !== 'undefined' && window.location?.search?.includes('window=session')) {
    toast.info('独立窗口暂不支持文件预览，请在主窗口打开')
    return ''
  }
  const normalizedFile = normalizePreviewFile(store, sessionId, file)
  store.set(previewFileMapAtom, (prev) => {
    const m = new Map(prev)
    m.set(sessionId, normalizedFile)
    return m
  })
  const tabId = createPreviewTabId(sessionId, normalizedFile.filePath)
  const formal = !!(normalizedFile.previewRequestId && normalizedFile.previewRevision)
  // 正式回执请求应一直在主区。若同一普通预览仍在编辑，不卸载编辑器；由请求方回执 error。
  if (formal && store.get(tabsAtom).some(tab => tab.id === tabId && tab.workSurface === 'right')
    && !changeWorkSurface(store, tabId, 'main')) throw new Error('文件仍在编辑，暂不能打开正式预览')
  const userInitiated = options.activate !== false
  const split = MAIN_SPLIT_VIEW_ENABLED && userInitiated && store.get(previewOpenModeAtom) === 'split'
  store.set(previewFilesByTabAtom, previous => {
    // 普通写文件进度不能覆盖同一文件正在使用的正式 viewer/回执元数据。
    if (!formal && previous.get(tabId)?.previewRequestId) return previous
    return new Map(previous).set(tabId, normalizedFile)
  })
  const existing = store.get(tabsAtom).find(tab => tab.id === tabId)
  if (!existing) {
    const result = openTab(store.get(tabsAtom), {
      type: 'preview',
      sessionId,
      title: getPreviewTabTitle(normalizedFile.filePath),
      filePath: normalizedFile.filePath,
      workSurface: formal || split ? 'main' : 'right',
    })
    store.set(tabsAtom, result.tabs)
  }
  if (!userInitiated) return tabId
  const tab = store.get(tabsAtom).find(item => item.id === tabId)
  if (!tab) return tabId
  if (!formal && !split && tab.workSurface === 'right' && showRightWorkTab(store, tab)) return tabId
  if (!changeWorkSurface(store, tabId, 'main')) return tabId
  store.set(activeTabIdAtom, tabId)
  if (split) applyPreviewOpenMode(store, sessionId, tabId)
  return tabId
}

/**
 * 「与对话分屏」模式：把刚打开的预览 Tab 与所属会话摆成左右并排。
 *
 * 仅由明确使用分屏偏好的打开动作调用。会话入口 Tab 尚未打开、
 * 或用户已把会话/预览编进别的组合时保持原样（见 planPreviewSplit）。
 */
function applyPreviewOpenMode(
  store: JotaiStore,
  sessionId: string,
  previewTabId: string,
): void {
  const tabs = store.get(tabsAtom)
  if (!tabs.some((tab) => tab.id === sessionId)) return
  const plan = planPreviewSplit({
    groups: store.get(tabGroupsAtom),
    tabs,
    agentTabId: sessionId,
    workTabId: previewTabId,
    focus: 'preview',
  })
  if (!plan) return
  store.set(tabGroupsAtom, plan.groups)
  store.set(activeTabIdAtom, plan.focusedTabId)
}

/** 模块级入口（与 usePanelAutoLayout 的模块级函数同一模式），供非 React 上下文调用。 */
export function openFilePreviewTabForSession(sessionId: string, file: PreviewFile, options?: { activate?: boolean }): string {
  return openFilePreviewTab(getDefaultStore(), sessionId, file, options)
}

export function useOpenPreview() {
  const store = useStore()

  return React.useCallback(
    (sessionId: string, file: PreviewFile) => {
      openFilePreviewTab(store, sessionId, file)
    },
    [store],
  )
}
