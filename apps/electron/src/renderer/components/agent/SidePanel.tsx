/**
 * SidePanel — Agent 侧面板容器
 *
 * 直接展示文件浏览器，默认打开状态。
 * 切换按钮在面板关闭时显示活动指示点。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { X, FolderOpen, ExternalLink, ChevronRight, MoreHorizontal, FolderSearch, Pencil, FolderInput, Info, FolderHeart, MessageSquarePlus, Trash2, GitMerge, GitFork, Split } from 'lucide-react'
import { Button } from '@profer/ui/primitives/button'
import { toast } from 'sonner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@profer/ui/primitives/tooltip'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@profer/ui/primitives/alert-dialog'
import { WindowControlsHost } from '@/components/WindowControlsTemplate'
import { TOPBAR_CONTENT_HEIGHT, TOPBAR_CONTENT_OFFSET, TOPBAR_HEIGHT } from '@/components/tabs/topbar-layout'
import { resolveWindowControlsRightInset } from '@/lib/window-controls-layout'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@profer/ui/primitives/dropdown-menu'
import { cn } from '@/lib/utils'
import { markdownToHtml } from '@/lib/markdown-rich-text'
import { interfaceVariantAtom } from '@/atoms/theme'
import { panelVisibilityAtom } from '@/atoms/panel-layout-atoms'
import { FileBrowser, FileDropZone, FileTypeIcon, FileSearchBar, computeRevealAncestors, isPathUnderRoot, computeTreeRowLayout, AncestorGuides, STICKY_ROW_BASE_CLASS, canBeSticky } from '@/components/file-browser'
import { CoreSystemFilesPanel } from '@/components/file-browser/CoreSystemFilesPanel'
import { DiffChangesList } from '@/components/diff/DiffChangesList'
import { resolveSidePanelTab } from '@/lib/side-panel-tab'
import {
  workspaceFilesVersionAtom,
  seenFilesVersionAtom,
  currentAgentWorkspaceIdAtom,
  agentWorkspacesAtom,
  agentAttachedDirectoriesMapAtom,
  agentAttachedFilesMapAtom,
  workspaceAttachedDirectoriesMapAtom,
  workspaceAttachedFilesMapAtom,
  agentPendingFilesAtomFamily,
  agentDiffRefreshVersionAtom,
  agentNonGitFileChangesAtom,
  agentFileChangesCurrentRunAtom,
  fileBrowserAutoRevealAtom,
  agentSelectedWorktreeAtom,
  agentSessionsAtom,
  agentSDKMessagesCacheAtom,
  liveMessagesMapAtom,
  agentSessionDraftsAtom,
  agentSessionDraftHtmlAtom,
  agentSessionIndicatorMapAtom,
  type AgentSidePanelTab,
  coreSystemRevealAtom,
} from '@/atoms/agent-atoms'
import { previewFileMapAtom } from '@/atoms/preview-atoms'
import { coreTargetsAtom, ownsCoreResources } from '@/atoms/core-target-atoms'
import { useOpenPreview } from '@/components/diff/preview-opener'
import { detectIsWindows } from '@profer/ui'
import { getFileBaseName, getFileParentPath, getLastPathSegments } from '@/lib/file-utils'
import type { FileEntry, AgentPendingFile, AgentSessionMeta, SDKMessage, AgentSavedFile } from '@profer/shared'
import { AgentView } from './AgentView'

function getMediaTypeFromFilename(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? ''
  const imageExts = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'])
  if (!imageExts.has(ext)) return 'application/octet-stream'
  const mimeExt = ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext
  return `image/${mimeExt}`
}

/** 使用原路径的分隔符拼接路径，兼容 Windows 与 Unix。 */
function appendPath(parentPath: string, name: string): string {
  const separator = parentPath.includes('\\') ? '\\' : '/'
  return `${parentPath.replace(/[\\/]+$/, '')}${separator}${name}`
}

/** 根据原路径和新名称生成同级路径。 */
function getSiblingPath(filePath: string, newName: string): string {
  const parentPath = getFileParentPath(filePath)
  return parentPath ? appendPath(parentPath, newName) : newName
}

/** 把目录移动到目标目录后得到的新绝对路径。 */
function getMovedPath(filePath: string, targetDir: string): string {
  return appendPath(targetDir, getFileBaseName(filePath))
}

interface SidePanelProps {
  sessionId: string
  sessionPath: string | null
  activeTab: AgentSidePanelTab
  onTabChange: (tab: AgentSidePanelTab) => void
  width?: number
  workspaceTabs?: React.ReactNode
  workspacePage?: React.ReactNode
}

const filePanelActionButtonClass = 'h-6 w-6 flex-shrink-0 rounded-md text-muted-foreground/75 hover:bg-accent/70 hover:text-foreground [&_svg]:size-3.5'

export function SidePanel(props: SidePanelProps): React.ReactElement {
  const target = useAtomValue(coreTargetsAtom)
  // 切换目标即销毁旧面板，文件树展开态及路径不能跨 Core 复用。
  return <CoreSidePanel key={`${target.currentId}:${target.generation}:${props.sessionId}`} {...props} />
}

function CoreSidePanel({ sessionId, sessionPath, activeTab, onTabChange, width = 280, workspaceTabs, workspacePage }: SidePanelProps): React.ReactElement {
  const interfaceVariant = useAtomValue(interfaceVariantAtom)
  const sessions = useAtomValue(agentSessionsAtom)
  const target = useAtomValue(coreTargetsAtom)
  const isRemoteCore = target.currentId !== 'local'
  const hasCoreFiles = ownsCoreResources(target)
  const effectiveSessionPath = isRemoteCore ? null : sessionPath

  // legacy 使用 storageDir；Core 使用工作台。项目根只是相对路径基准，不能当会话私有根。
  const [sessionStoragePath, setSessionStoragePath] = React.useState<string | null>(null)
  React.useEffect(() => {
    if (hasCoreFiles) {
      setSessionStoragePath(null)
      return
    }
    const workspaceId = sessions.find((item) => item.id === sessionId)?.workspaceId
    if (!workspaceId) {
      setSessionStoragePath(null)
      return
    }
    let cancelled = false
    window.electronAPI
      .getAgentSessionStoragePath(workspaceId, sessionId)
      .then((path) => { if (!cancelled) setSessionStoragePath(path) })
      .catch(() => { if (!cancelled) setSessionStoragePath(null) })
    return () => { cancelled = true }
  }, [sessions, sessionId, hasCoreFiles])
  // 本机和远程 Core 同源：桌面不臆造路径，也不回落到旧会话目录。
  const [coreFileRoots, setCoreFileRoots] = React.useState<import('@profer/shared').CoreSessionFileRoots | null>(null)
  const [fileRootsError, setFileRootsError] = React.useState<string | null>(null)
  React.useEffect(() => {
    setFileRootsError(null)
    if (!hasCoreFiles) {
      setCoreFileRoots(null)
      return
    }
    let cancelled = false
    window.electronAPI.getCoreSessionFileRoots(sessionId)
      .then((roots) => { if (!cancelled) setCoreFileRoots(roots) })
      .catch((error: unknown) => {
        if (!cancelled) {
          setCoreFileRoots(null)
          setFileRootsError(error instanceof Error ? error.message : '会话文件目录加载失败')
        }
      })
    return () => { cancelled = true }
  }, [hasCoreFiles, sessionId])
  /** Core 会话目录加载器；本机也不再读取桌面旧目录。 */
  const loadCoreDirectory = React.useCallback(
    (dirPath: string): Promise<FileEntry[]> => window.electronAPI.listCoreSessionDirectory({ sessionId, path: dirPath }),
    [sessionId],
  )
  const setCoreSystemReveal = useSetAtom(coreSystemRevealAtom)
  /** 从会话/工作区文件跳到“系统文件”页并打开所在目录。 */
  const revealInSystemFiles = React.useCallback((filePath: string): void => {
    const dir = getFileParentPath(filePath) ?? filePath
    setCoreSystemReveal({ dir, ts: Date.now() })
    onTabChange('system')
  }, [setCoreSystemReveal, onTabChange])
  /** Core 会话文件写操作：重命名与删除（删除进 Core 回收站）。 */
  const coreFileOps = React.useMemo(() => hasCoreFiles ? {
    rename: async (filePath: string, newName: string): Promise<void> => {
      await window.electronAPI.coreSessionFsOp({ sessionId, op: 'rename', path: filePath, name: newName })
    },
    remove: async (filePath: string): Promise<void> => {
      await window.electronAPI.coreSessionFsOp({ sessionId, op: 'trash', path: filePath })
    },
  } : undefined, [hasCoreFiles, sessionId])
  const sessionFileRoot = hasCoreFiles ? (coreFileRoots?.workbench ?? null) : (sessionStoragePath ?? effectiveSessionPath)
  const sessionIndicators = useAtomValue(agentSessionIndicatorMapAtom)
  const isClassic = interfaceVariant === 'classic'

  // 显示状态（B）= 展开意图 A（agentSidePanelOpenAtom）且窗口宽度足够。
  // 宽度过渡动画基于 isOpen（B）：手动开/关与窗口 resize 导致的可见性变化都会平滑过渡；
  // 关闭动作（onClose）只改 A（意图），窗口不足时 B 自动为 false、A 保持不变。
  // 非本机内核没有本机 git 信息，“文件改动”Tab 不展示；若历史状态停在它上面，回落到会话文件。
  // 非本机内核没有本机 git 信息（无“文件改动”）；本机内核没有“系统文件”。
  // 历史状态落在不可见的 Tab 上时回落到会话文件。
  const visibleTab: AgentSidePanelTab = resolveSidePanelTab(activeTab, isRemoteCore)
  const isOpen = useAtomValue(panelVisibilityAtom).filePanel
  // 懒挂载：首次展开时才渲染面板内容（避免启动即渲染右侧面板），收起后保活不重挂载
  const [everOpened, setEverOpened] = React.useState(isOpen)
  React.useEffect(() => {
    if (isOpen) setEverOpened(true)
  }, [isOpen])
  const isWindows = React.useMemo(() => detectIsWindows(), [])
  const windowControlsInset = resolveWindowControlsRightInset(isWindows)
  const headerDragWidth = isWindows ? 16 : 0

  // 收起右侧边栏时，若焦点仍停留在面板内的控件上，把焦点移出回输入框，
  // 避免焦点悬空在 `opacity-0/pointer-events-none` 的隐藏面板里，导致后续方向导航/确认落空。
  const prevOpenRef = React.useRef(isOpen)
  React.useEffect(() => {
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = isOpen
    if (wasOpen && !isOpen) {
      const activeEl = document.activeElement
      if (activeEl instanceof HTMLElement
        && activeEl.closest('[data-profer-navigation-region="right-panel"]')) {
        const mirror = document.querySelector<HTMLElement>(
          '[data-input-mode="agent"] .ProseMirror, [data-input-mode="chat"] .ProseMirror',
        )
        if (mirror) mirror.focus()
        else (document.activeElement as HTMLElement | null)?.blur()
      }
    }
  }, [isOpen])


  // Tab 系统
  const previewFileMap = useAtomValue(previewFileMapAtom)
  const selectedFilePath = previewFileMap.get(sessionId)?.filePath

  const openPreview = useOpenPreview()

  // 用 ref 存 basePaths 相关值，避免声明顺序问题
  const basePathsRef = React.useRef<string[]>([])

  const handleFilePreview = React.useCallback((filePath: string) => {
    const bp = basePathsRef.current
    openPreview(sessionId, {
      filePath,
      previewOnly: true,
      basePaths: bp.length > 0 ? bp : undefined,
    })
  }, [sessionId, openPreview])

  // Worktree 选择状态（仅用于 diff 文件点击时传递 baseRef，选取逻辑已下沉至 DiffChangesList）
  const selectedWorktreeMap = useAtomValue(agentSelectedWorktreeAtom)
  const selectedWorktreePath = selectedWorktreeMap.get(sessionId) ?? null

  const handleDiffFileClick = React.useCallback((filePath: string, _isUntracked: boolean, gitRoot?: string) => {
    openPreview(sessionId, {
      filePath,
      dirPath: sessionPath || undefined,
      gitRoot,
      baseRef: selectedWorktreePath ? 'origin/main' : undefined,
    })
  }, [openPreview, sessionId, sessionPath, selectedWorktreePath])

  // 动画标志：isOpen 变化时启用过渡动画，切换会话时即时显示
  const prevIsOpenRef = React.useRef(isOpen)
  const prevSessionIdRef = React.useRef(sessionId)
  const shouldAnimate = prevSessionIdRef.current === sessionId && prevIsOpenRef.current !== isOpen
  React.useEffect(() => {
    prevIsOpenRef.current = isOpen
    prevSessionIdRef.current = sessionId
  })

  const filesVersion = useAtomValue(workspaceFilesVersionAtom)
  const setFilesVersion = useSetAtom(workspaceFilesVersionAtom)
  const setAutoReveal = useSetAtom(fileBrowserAutoRevealAtom)
  const setSeenFilesVersion = useSetAtom(seenFilesVersionAtom)
  const diffRefreshVersionMap = useAtomValue(agentDiffRefreshVersionAtom)
  const diffRefreshVersion = diffRefreshVersionMap.get(sessionId) ?? 0
  const nonGitFileChangesMap = useAtomValue(agentNonGitFileChangesAtom)
  const nonGitFileChanges = nonGitFileChangesMap.get(sessionId) ?? []
  const fileChangesCurrentRunMap = useAtomValue(agentFileChangesCurrentRunAtom)
  const fileChangesCurrentRunId = fileChangesCurrentRunMap.get(sessionId)
  const hasFileChanges = filesVersion > 0

  // 打开文件面板时把「已读文件版本」同步到当前版本，文件面板按钮红点只在有新变化时显示
  React.useEffect(() => {
    if (isOpen) setSeenFilesVersion(filesVersion)
  }, [isOpen, filesVersion, setSeenFilesVersion])

  // 派生当前工作区信息
  const currentWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const currentWorkspace = workspaces.find((w) => w.id === currentWorkspaceId)
  const workspaceSlug = currentWorkspace?.slug
  // project 模式下「工作区」就是绑定的项目文件夹，工作区文件直接展示项目根；
  // 此时不再提供「添加到工作区」入口（文件本来就在项目里，上传到 .profer/workspace-files 反而看不到）。
  const isProjectWorkspace = currentWorkspace?.storageMode === 'project'

  // 附加目录列表（会话级）
  const attachedDirsMap = useAtomValue(agentAttachedDirectoriesMapAtom)
  const setAttachedDirsMap = useSetAtom(agentAttachedDirectoriesMapAtom)
  const attachedDirs = isRemoteCore ? [] : (attachedDirsMap.get(sessionId) ?? [])
  const attachedFilesMap = useAtomValue(agentAttachedFilesMapAtom)
  const setAttachedFilesMap = useSetAtom(agentAttachedFilesMapAtom)
  const attachedFiles = isRemoteCore ? [] : (attachedFilesMap.get(sessionId) ?? [])

  // 附加目录列表（工作区级）
  const wsAttachedDirsMap = useAtomValue(workspaceAttachedDirectoriesMapAtom)
  const setWsAttachedDirsMap = useSetAtom(workspaceAttachedDirectoriesMapAtom)
  const wsAttachedDirs = !isRemoteCore && currentWorkspaceId ? (wsAttachedDirsMap.get(currentWorkspaceId) ?? []) : []
  const wsAttachedFilesMap = useAtomValue(workspaceAttachedFilesMapAtom)
  const setWsAttachedFilesMap = useSetAtom(workspaceAttachedFilesMapAtom)
  const wsAttachedFiles = !isRemoteCore && currentWorkspaceId ? (wsAttachedFilesMap.get(currentWorkspaceId) ?? []) : []

  const extraPathsMemo = React.useMemo(
    () => [...attachedDirs, ...wsAttachedDirs],
    [attachedDirs, wsAttachedDirs]
  )

  const fileAccessPathsMemo = React.useMemo(
    () => [...extraPathsMemo, ...attachedFiles, ...wsAttachedFiles],
    [extraPathsMemo, attachedFiles, wsAttachedFiles]
  )

  // 加载工作区级附件；组件卸载后忽略返回值，避免旧 Core 写回共享缓存。
  React.useEffect(() => {
    let cancelled = false
    if (isRemoteCore || !workspaceSlug || !currentWorkspaceId) return
    void window.electronAPI.getWorkspaceDirectories(workspaceSlug)
      .then(dirs => { if (!cancelled) setWsAttachedDirsMap(prev => new Map(prev).set(currentWorkspaceId, dirs)) })
      .catch(error => { if (!cancelled) console.error(error) })
    return () => { cancelled = true }
  }, [workspaceSlug, currentWorkspaceId, setWsAttachedDirsMap, isRemoteCore])

  React.useEffect(() => {
    let cancelled = false
    if (isRemoteCore || !workspaceSlug || !currentWorkspaceId) return
    void window.electronAPI.getWorkspaceAttachedFiles(workspaceSlug)
      .then(files => { if (!cancelled) setWsAttachedFilesMap(prev => new Map(prev).set(currentWorkspaceId, files)) })
      .catch(error => { if (!cancelled) console.error(error) })
    return () => { cancelled = true }
  }, [workspaceSlug, currentWorkspaceId, setWsAttachedFilesMap, isRemoteCore])

  // === 会话级：附加/移除目录 ===

  const attachSessionDir = React.useCallback(async (dirPath: string) => {
    const updated = await window.electronAPI.attachDirectory({ sessionId, directoryPath: dirPath })
    setAttachedDirsMap((prev) => {
      const map = new Map(prev)
      map.set(sessionId, updated)
      return map
    })
  }, [sessionId, setAttachedDirsMap])

  const handleAttachFolder = React.useCallback(async () => {
    try {
      const result = await window.electronAPI.openFolderDialog()
      if (result) await attachSessionDir(result.path)
    } catch (error) {
      console.error('[SidePanel] 附加文件夹失败:', error)
    }
  }, [attachSessionDir])

  const handleSessionFoldersDropped = React.useCallback(async (folderPaths: string[]) => {
    for (const dirPath of folderPaths) {
      try { await attachSessionDir(dirPath) } catch (error) {
        console.error('[SidePanel] 拖拽附加文件夹失败:', error)
      }
    }
  }, [attachSessionDir])

  const handleDetachDirectory = React.useCallback(async (dirPath: string) => {
    try {
      const updated = await window.electronAPI.detachDirectory({ sessionId, directoryPath: dirPath })
      setAttachedDirsMap((prev) => {
        const map = new Map(prev)
        if (updated.length > 0) { map.set(sessionId, updated) } else { map.delete(sessionId) }
        return map
      })
    } catch (error) {
      console.error('[SidePanel] 移除附加目录失败:', error)
    }
  }, [sessionId, setAttachedDirsMap])

  const replaceSessionDirectory = React.useCallback(async (oldPath: string, newPath: string): Promise<void> => {
    await window.electronAPI.detachDirectory({ sessionId, directoryPath: oldPath })
    const updated = await window.electronAPI.attachDirectory({ sessionId, directoryPath: newPath })
    setAttachedDirsMap((prev) => {
      const map = new Map(prev)
      map.set(sessionId, updated)
      return map
    })
  }, [sessionId, setAttachedDirsMap])

  const handleRenameSessionDirectory = React.useCallback(async (dirPath: string, newName: string): Promise<void> => {
    const newPath = getSiblingPath(dirPath, newName)
    try {
      await window.electronAPI.renameAttachedFile(dirPath, newName, { sessionId, candidateBasePaths: basePathsRef.current })
      await replaceSessionDirectory(dirPath, newPath)
      setFilesVersion((prev) => prev + 1)
    } catch (error) {
      console.error('[SidePanel] 重命名附加目录失败:', error)
    }
  }, [sessionId, replaceSessionDirectory, setFilesVersion])

  const handleMoveSessionDirectory = React.useCallback(async (dirPath: string, targetDir: string): Promise<void> => {
    const newPath = getMovedPath(dirPath, targetDir)
    try {
      await window.electronAPI.moveAttachedFile(dirPath, targetDir, { sessionId, candidateBasePaths: basePathsRef.current })
      await replaceSessionDirectory(dirPath, newPath)
      setFilesVersion((prev) => prev + 1)
    } catch (error) {
      console.error('[SidePanel] 移动附加目录失败:', error)
    }
  }, [sessionId, replaceSessionDirectory, setFilesVersion])

  const handleDeleteSessionDirectory = React.useCallback(async (dirPath: string): Promise<void> => {
    try {
      await window.electronAPI.deleteAttachedFile(dirPath, { sessionId, candidateBasePaths: basePathsRef.current })
      await handleDetachDirectory(dirPath)
      setFilesVersion((prev) => prev + 1)
    } catch (error) {
      console.error('[SidePanel] 删除附加目录失败:', error)
    }
  }, [sessionId, handleDetachDirectory, setFilesVersion])

  const handleMoveSessionDirectoryToTrash = React.useCallback(async (dirPath: string): Promise<void> => {
    try {
      await window.electronAPI.moveAttachedToTrash(dirPath, { sessionId, candidateBasePaths: basePathsRef.current })
      await handleDetachDirectory(dirPath)
      setFilesVersion((prev) => prev + 1)
    } catch (error) {
      console.error('[SidePanel] 移入回收站失败:', error)
    }
  }, [sessionId, handleDetachDirectory, setFilesVersion])

  const attachSessionFile = React.useCallback(async (filePath: string) => {
    const updated = await window.electronAPI.attachFile({ sessionId, filePath })
    setAttachedFilesMap((prev) => {
      const map = new Map(prev)
      map.set(sessionId, updated)
      return map
    })
  }, [sessionId, setAttachedFilesMap])

  const handleSessionFilesAttached = React.useCallback(async (filePaths: string[]) => {
    for (const filePath of filePaths) {
      try { await attachSessionFile(filePath) } catch (error) {
        console.error('[SidePanel] 附加文件失败:', error)
      }
    }
  }, [attachSessionFile])

  const handleDetachFile = React.useCallback(async (filePath: string) => {
    try {
      const updated = await window.electronAPI.detachFile({ sessionId, filePath })
      setAttachedFilesMap((prev) => {
        const map = new Map(prev)
        if (updated.length > 0) { map.set(sessionId, updated) } else { map.delete(sessionId) }
        return map
      })
    } catch (error) {
      console.error('[SidePanel] 移除附加文件失败:', error)
    }
  }, [sessionId, setAttachedFilesMap])

  // === 工作区级：附加/移除目录 ===

  const attachWorkspaceDir = React.useCallback(async (dirPath: string) => {
    if (!workspaceSlug || !currentWorkspaceId) return
    const updated = await window.electronAPI.attachWorkspaceDirectory({ workspaceSlug, directoryPath: dirPath })
    setWsAttachedDirsMap((prev) => {
      const map = new Map(prev)
      map.set(currentWorkspaceId, updated)
      return map
    })
  }, [workspaceSlug, currentWorkspaceId, setWsAttachedDirsMap])

  const handleAttachWorkspaceFolder = React.useCallback(async () => {
    try {
      const result = await window.electronAPI.openFolderDialog()
      if (result) await attachWorkspaceDir(result.path)
    } catch (error) {
      console.error('[SidePanel] 附加工作区文件夹失败:', error)
    }
  }, [attachWorkspaceDir])

  const handleWorkspaceFoldersDropped = React.useCallback(async (folderPaths: string[]) => {
    for (const dirPath of folderPaths) {
      try { await attachWorkspaceDir(dirPath) } catch (error) {
        console.error('[SidePanel] 拖拽附加工作区文件夹失败:', error)
      }
    }
  }, [attachWorkspaceDir])

  const handleDetachWorkspaceDirectory = React.useCallback(async (dirPath: string) => {
    if (!workspaceSlug || !currentWorkspaceId) return
    try {
      const updated = await window.electronAPI.detachWorkspaceDirectory({ workspaceSlug, directoryPath: dirPath })
      setWsAttachedDirsMap((prev) => {
        const map = new Map(prev)
        if (updated.length > 0) { map.set(currentWorkspaceId, updated) } else { map.delete(currentWorkspaceId) }
        return map
      })
    } catch (error) {
      console.error('[SidePanel] 移除工作区附加目录失败:', error)
    }
  }, [workspaceSlug, currentWorkspaceId, setWsAttachedDirsMap])

  const replaceWorkspaceDirectory = React.useCallback(async (oldPath: string, newPath: string): Promise<void> => {
    if (!workspaceSlug || !currentWorkspaceId) return
    await window.electronAPI.detachWorkspaceDirectory({ workspaceSlug, directoryPath: oldPath })
    const updated = await window.electronAPI.attachWorkspaceDirectory({ workspaceSlug, directoryPath: newPath })
    setWsAttachedDirsMap((prev) => {
      const map = new Map(prev)
      map.set(currentWorkspaceId, updated)
      return map
    })
  }, [workspaceSlug, currentWorkspaceId, setWsAttachedDirsMap])

  const handleRenameWorkspaceDirectory = React.useCallback(async (dirPath: string, newName: string): Promise<void> => {
    if (!workspaceSlug || !currentWorkspaceId) return
    const newPath = getSiblingPath(dirPath, newName)
    try {
      await window.electronAPI.renameAttachedFile(dirPath, newName, { sessionId, workspaceSlug, candidateBasePaths: basePathsRef.current })
      await replaceWorkspaceDirectory(dirPath, newPath)
      setFilesVersion((prev) => prev + 1)
    } catch (error) {
      console.error('[SidePanel] 重命名工作区附加目录失败:', error)
    }
  }, [sessionId, workspaceSlug, currentWorkspaceId, replaceWorkspaceDirectory, setFilesVersion])

  const handleMoveWorkspaceDirectory = React.useCallback(async (dirPath: string, targetDir: string): Promise<void> => {
    if (!workspaceSlug || !currentWorkspaceId) return
    const newPath = getMovedPath(dirPath, targetDir)
    try {
      await window.electronAPI.moveAttachedFile(dirPath, targetDir, { sessionId, workspaceSlug, candidateBasePaths: basePathsRef.current })
      await replaceWorkspaceDirectory(dirPath, newPath)
      setFilesVersion((prev) => prev + 1)
    } catch (error) {
      console.error('[SidePanel] 移动工作区附加目录失败:', error)
    }
  }, [sessionId, workspaceSlug, currentWorkspaceId, replaceWorkspaceDirectory, setFilesVersion])

  const handleDeleteWorkspaceDirectory = React.useCallback(async (dirPath: string): Promise<void> => {
    if (!workspaceSlug || !currentWorkspaceId) return
    try {
      await window.electronAPI.deleteAttachedFile(dirPath, { sessionId, workspaceSlug, candidateBasePaths: basePathsRef.current })
      await handleDetachWorkspaceDirectory(dirPath)
      setFilesVersion((prev) => prev + 1)
    } catch (error) {
      console.error('[SidePanel] 删除工作区附加目录失败:', error)
    }
  }, [sessionId, workspaceSlug, currentWorkspaceId, handleDetachWorkspaceDirectory, setFilesVersion])

  const handleMoveWorkspaceDirectoryToTrash = React.useCallback(async (dirPath: string): Promise<void> => {
    if (!workspaceSlug || !currentWorkspaceId) return
    try {
      await window.electronAPI.moveAttachedToTrash(dirPath, { sessionId, workspaceSlug, candidateBasePaths: basePathsRef.current })
      await handleDetachWorkspaceDirectory(dirPath)
      setFilesVersion((prev) => prev + 1)
    } catch (error) {
      console.error('[SidePanel] 移入工作区附加目录回收站失败:', error)
    }
  }, [sessionId, workspaceSlug, currentWorkspaceId, handleDetachWorkspaceDirectory, setFilesVersion])

  const attachWorkspaceFile = React.useCallback(async (filePath: string) => {
    if (!workspaceSlug || !currentWorkspaceId) return
    const updated = await window.electronAPI.attachWorkspaceFile({ workspaceSlug, filePath })
    setWsAttachedFilesMap((prev) => {
      const map = new Map(prev)
      map.set(currentWorkspaceId, updated)
      return map
    })
  }, [workspaceSlug, currentWorkspaceId, setWsAttachedFilesMap])

  const handleWorkspaceFilesAttached = React.useCallback(async (filePaths: string[]) => {
    for (const filePath of filePaths) {
      try { await attachWorkspaceFile(filePath) } catch (error) {
        console.error('[SidePanel] 附加工作区文件失败:', error)
      }
    }
  }, [attachWorkspaceFile])

  const handleDetachWorkspaceFile = React.useCallback(async (filePath: string) => {
    if (!workspaceSlug || !currentWorkspaceId) return
    try {
      const updated = await window.electronAPI.detachWorkspaceFile({ workspaceSlug, filePath })
      setWsAttachedFilesMap((prev) => {
        const map = new Map(prev)
        if (updated.length > 0) { map.set(currentWorkspaceId, updated) } else { map.delete(currentWorkspaceId) }
        return map
      })
    } catch (error) {
      console.error('[SidePanel] 移除工作区附加文件失败:', error)
    }
  }, [workspaceSlug, currentWorkspaceId, setWsAttachedFilesMap])

  // 文件上传完成后递增版本号，触发 FileBrowser 刷新；带返回结果时定位到新导入的文件，
  // 「导入必须能在当前文件树里看见」不依赖用户自己展开目录。
  const handleFilesUploaded = React.useCallback((saved?: AgentSavedFile[]) => {
    setFilesVersion((prev) => prev + 1)
    const first = saved?.[0]
    if (!first) return
    setAutoReveal({ sessionId, path: first.targetPath, ts: Date.now() })
  }, [sessionId, setAutoReveal, setFilesVersion])

  // 添加文件到聊天
  const pendingFiles = useAtomValue(agentPendingFilesAtomFamily(sessionId))
  const setPendingFiles = useSetAtom(agentPendingFilesAtomFamily(sessionId))
  const handleAddToChat = React.useCallback((entry: FileEntry) => {
    // 先在 setter 外部检查去重，避免在 updater 函数内执行不可逆副作用
    if (pendingFiles.some((f) => f.sourcePath === entry.path)) return

    const pending: AgentPendingFile = {
      id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      filename: entry.name,
      mediaType: getMediaTypeFromFilename(entry.name),
      size: entry.size ?? 0,
      sourcePath: entry.path,
    }

    // 有 sourcePath 的文件发送时直接引用原路径，不需要存 base64
    setPendingFiles((prev) => [...prev, pending])
  }, [pendingFiles, setPendingFiles])

  // 面包屑：显示根路径最后两段（公共实现 R5）
  const breadcrumb = React.useMemo(() => getLastPathSegments(sessionFileRoot ?? sessionPath ?? ''), [sessionFileRoot, sessionPath])

  // 工作区文件目录路径：清空旧值，且不接受已经卸载的面板请求。
  const [workspaceFilesPath, setWorkspaceFilesPath] = React.useState<string | null>(null)
  React.useEffect(() => {
    let cancelled = false
    setWorkspaceFilesPath(null)
    if (isRemoteCore) {
      if (coreFileRoots?.workspaceFiles) setWorkspaceFilesPath(coreFileRoots.workspaceFiles)
      return () => { cancelled = true }
    }
    if (workspaceSlug) {
      void window.electronAPI.getWorkspaceFilesPath(workspaceSlug)
        .then(path => { if (!cancelled) setWorkspaceFilesPath(path) })
        .catch(() => { if (!cancelled) setWorkspaceFilesPath(null) })
    }
    return () => { cancelled = true }
  }, [workspaceSlug, isRemoteCore, coreFileRoots])

  const worktreeRepoPathsMemo = React.useMemo(
    () => [effectiveSessionPath, workspaceFilesPath, ...extraPathsMemo].filter(Boolean) as string[],
    [effectiveSessionPath, workspaceFilesPath, extraPathsMemo]
  )

  // Agent 写文件触发自动定位时，把 Tab 切到该文件所在的面板（session / workspace），
  // 让"最近修改"高亮落在用户当前可见的 Tab 上。仅响应 Agent 写入（select 未置位）的 reveal，
  // 用户搜索点击（select=true）不抢占 Tab；ts 去重确保用户手动切回后不会被重新抢占。
  const autoRevealSignal = useAtomValue(fileBrowserAutoRevealAtom)
  const consumedTabRevealTsRef = React.useRef(0)
  React.useEffect(() => {
    if (!autoRevealSignal || autoRevealSignal.select) return
    if (autoRevealSignal.sessionId !== sessionId) return
    if (autoRevealSignal.ts <= consumedTabRevealTsRef.current) return
    const path = autoRevealSignal.path
    const inSession =
      (!!sessionFileRoot && (path === sessionFileRoot || isPathUnderRoot(sessionFileRoot, path)))
      || attachedDirs.some((d) => isPathUnderRoot(d, path))
      || attachedFiles.includes(path)
    const inWorkspace =
      (!!workspaceFilesPath && (path === workspaceFilesPath || isPathUnderRoot(workspaceFilesPath, path)))
      || wsAttachedDirs.some((d) => isPathUnderRoot(d, path))
      || wsAttachedFiles.includes(path)
    const targetTab = inSession ? 'session' : inWorkspace ? 'workspace' : null
    if (!targetTab) return
    consumedTabRevealTsRef.current = autoRevealSignal.ts
    if (activeTab !== targetTab) onTabChange(targetTab)
  }, [autoRevealSignal, sessionId, sessionFileRoot, workspaceFilesPath, attachedDirs, attachedFiles, wsAttachedDirs, wsAttachedFiles, activeTab, onTabChange])

  // RightSidePanel 完全由用户控制，不因 Agent 文件变更自动打开

  // 同步 basePaths ref（供 handleFilePreview 使用，避免 hooks 声明顺序问题）
  basePathsRef.current = isRemoteCore ? [] : [effectiveSessionPath, sessionFileRoot, workspaceFilesPath, ...fileAccessPathsMemo].filter(Boolean) as string[]
  const hasSessionAttachedItems = attachedDirs.length > 0 || attachedFiles.length > 0
  const hasWorkspaceAttachedItems = wsAttachedDirs.length > 0 || wsAttachedFiles.length > 0

  return (
    <div
      data-profer-navigation-region="right-panel"
      className={cn(
        // 与主区共用同一张工作台卡片：自身不再上背景/圆角/阴影，只留一条左边线作分隔。
        'relative z-0 h-full flex-shrink-0 overflow-hidden',
        !isWindows && 'titlebar-drag-region',
        isOpen && 'border-l border-[hsl(var(--surface-border))]',
        shouldAnimate && 'transition-[width] duration-300 sidebar-collapse-ease',
        isOpen ? '' : '!w-0',
      )}
      style={isOpen ? { width } : undefined}
    >
      {/* 与主栏操作区共用胶囊样式和内容行基线。 */}
      {isWindows && (
        <div
          className="topbar-editorial pointer-events-none absolute inset-x-0 z-30"
          style={{ top: TOPBAR_CONTENT_OFFSET, height: TOPBAR_CONTENT_HEIGHT }}
        >
          <div className={cn('topbar-actions-slot pointer-events-auto items-center titlebar-no-drag', isOpen ? 'flex' : 'hidden')}>
            <WindowControlsHost id="right-side-panel" active={isOpen} priority={30} />
          </div>
        </div>
      )}
      {/* 标签和内容使用相邻的布局区域，保证标题带与内容区的 Electron 命中区域不重叠。 */}
      {everOpened && (
        <div
          className={cn(
            'absolute inset-x-0 top-0 z-20',
            isOpen ? 'visible' : 'pointer-events-none invisible',
          )}
          style={{ height: TOPBAR_HEIGHT }}
          ref={element => { if (element) element.inert = !isOpen }}
        >
          {/* 底色与标签轨道铺满顶栏；窗口按钮以更高层级覆盖轨道尾部。 */}
          <div className="topbar-editorial tabbar-bg h-full">
            {workspaceTabs}
          </div>
          {isWindows && (
            <div
              aria-hidden="true"
              className="absolute inset-y-0 titlebar-drag-region"
              style={{ right: windowControlsInset, width: headerDragWidth }}
            />
          )}
        </div>
      )}
      {everOpened && (
      <div
        className={cn(
          // no-drag 内容从标题带下方开始布局；padding 盒会覆盖顶部，不能用 pt-[40px]。
          'absolute inset-x-0 bottom-0',
          'flex flex-col titlebar-no-drag',
          // visibility 走 transition 离散语义：淡出结束后才 hidden（Tab 不再聚焦），展开时立即 visible
          shouldAnimate && 'transition-[opacity,visibility] duration-300 sidebar-collapse-ease',
          isOpen ? 'opacity-100 visible' : 'opacity-0 pointer-events-none invisible',
        )}
        style={{ top: TOPBAR_HEIGHT }}
        ref={element => { if (element) element.inert = !isOpen }}
        >
          {workspacePage}
          <div hidden={!!workspacePage} className={cn('min-h-0 flex-1 flex-col', !workspacePage && 'flex')}>
          {visibleTab === 'changes' ? (
            effectiveSessionPath ? (
              <DiffChangesList
                key={sessionId}
                dirPath={effectiveSessionPath}
                sessionId={sessionId}
                sessionPath={effectiveSessionPath}
                workspaceFilesPath={workspaceFilesPath || undefined}
                extraPaths={fileAccessPathsMemo}
                refreshVersion={diffRefreshVersion}
                selectedFilePath={selectedFilePath}
                onFileClick={handleDiffFileClick}
                workspaceSlug={workspaceSlug || undefined}
                worktreeRepoPaths={worktreeRepoPathsMemo}
                nonGitFileChanges={nonGitFileChanges}
                currentFileChangeRunId={fileChangesCurrentRunId}
                onPlainFileClick={handleFilePreview}
              />
            ) : (
              <div className="flex-1 flex items-center justify-center text-muted-foreground text-xs">等待会话初始化...</div>
            )
          ) : visibleTab === 'session' ? (
            <div className="flex-1 min-h-0 flex flex-col pt-0.5 mx-2 mb-2">
              {sessionFileRoot ? (
                <>
                  <div className="flex items-center gap-1 px-2 h-[32px] flex-shrink-0">
                    <FolderOpen className="size-3 text-muted-foreground" />
                    <span className="text-[11px] font-medium text-muted-foreground">会话文件</span>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Info className="size-3 text-muted-foreground/50 cursor-help" />
                      </TooltipTrigger>
                      <TooltipContent side="bottom" className="max-w-[200px]">
                        <p>当前会话的专属文件，仅本次对话的 Agent 可以访问</p>
                      </TooltipContent>
                    </Tooltip>
                    <span className="text-[10px] text-muted-foreground/70 truncate flex-1 min-w-0" title={sessionFileRoot}>
                      {breadcrumb}
                    </span>
                    {!isRemoteCore && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className={filePanelActionButtonClass}
                            onClick={() => window.electronAPI.openFile(sessionFileRoot).catch(console.error)}
                          >
                            <FolderSearch />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">
                          <p>在 Finder 中打开</p>
                        </TooltipContent>
                      </Tooltip>
                    )}
                  </div>
                  {!isRemoteCore && (
                    <FileSearchBar
                      workspaceFilesPath={null}
                      sessionPath={sessionFileRoot}
                      sessionAttachedDirs={attachedDirs}
                      workspaceAttachedDirs={[]}
                      placeholder="搜索会话文件..."
                      sessionId={sessionId}
                      onFilePreview={handleFilePreview}
                    />
                  )}
                  <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin">
                    {attachedFiles.length > 0 && (
                      <AttachedFilesSection
                        attachedFiles={attachedFiles}
                        onDetach={handleDetachFile}
                        onAddToChat={handleAddToChat}
                        onFilePreview={handleFilePreview}
                        allowedPaths={basePathsRef.current}
                        sessionId={sessionId}
                      />
                    )}
                    {attachedDirs.length > 0 && (
                      <AttachedDirsSection
                        attachedDirs={attachedDirs}
                        onDetach={handleDetachDirectory}
                        onRename={handleRenameSessionDirectory}
                        onMove={handleMoveSessionDirectory}
                        onDelete={handleDeleteSessionDirectory}
                        onMoveToTrash={handleMoveSessionDirectoryToTrash}
                        refreshVersion={filesVersion}
                        onAddToChat={handleAddToChat}
                        onFilePreview={handleFilePreview}
                        allowedPaths={basePathsRef.current}
                        sessionId={sessionId}
                      />
                    )}
                    <>
                      {hasSessionAttachedItems && (
                        <div className="text-[11px] font-medium text-muted-foreground mb-1 px-3 pt-2">工作文件（存储于该工作区目录）</div>
                      )}
                      <FileBrowser
                        rootPath={sessionFileRoot}
                        hideToolbar
                        embedded
                        hideEmpty={hasSessionAttachedItems}
                        onAddToChat={isRemoteCore ? undefined : handleAddToChat}
                        onFilePreview={isRemoteCore ? undefined : handleFilePreview}
                        {...(hasCoreFiles ? { loadDirectory: loadCoreDirectory, fileOps: coreFileOps } : {})}
                        {...(isRemoteCore ? { onRevealInSystemFiles: revealInSystemFiles } : {})}
                      />
                    </>
                    {!isRemoteCore && (
                      <FileDropZone
                        workspaceSlug={workspaceSlug ?? ''}
                        sessionId={sessionId}
                        target="session"
                        onFilesUploaded={handleFilesUploaded}
                        onFilesAttached={handleSessionFilesAttached}
                        onAttachFolder={handleAttachFolder}
                        onFoldersDropped={handleSessionFoldersDropped}
                      />
                    )}
                  </div>
                </>
              ) : (
                <div role={fileRootsError ? 'alert' : undefined} className="flex-1 flex items-center justify-center text-muted-foreground text-xs">{fileRootsError ?? '等待会话初始化...'}</div>
              )}
            </div>
          ) : visibleTab === 'system' ? (
            <CoreSystemFilesPanel />
          ) : (
            <div className="flex-1 min-h-0 flex flex-col pt-0.5">
              <div className="flex-1 min-h-0 flex flex-col mx-2 mb-2">
                <div className="flex items-center gap-1 px-2 h-[32px] flex-shrink-0">
                  <FolderHeart className="size-3 text-muted-foreground" />
                  <span className="text-[11px] font-medium text-muted-foreground">工作区文件</span>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Info className="size-3 text-muted-foreground/50 cursor-help" />
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="max-w-[220px]">
                      <p>{isProjectWorkspace ? '项目文件夹中的文件，当前工作区的会话可直接读取' : '工作区内所有会话可访问的文件和文件夹，每个新对话都可以自动读取'}</p>
                    </TooltipContent>
                  </Tooltip>
                  <div className="flex-1" />
                  {!isRemoteCore && workspaceFilesPath && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className={filePanelActionButtonClass}
                          onClick={() => window.electronAPI.openFile(workspaceFilesPath).catch(console.error)}
                        >
                          <FolderSearch />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        <p>{isProjectWorkspace ? '在文件管理器中打开项目文件夹' : '在文件管理器中打开工作区文件目录'}</p>
                      </TooltipContent>
                    </Tooltip>
                  )}
                </div>
                {!isRemoteCore && (
                  <FileSearchBar
                    workspaceFilesPath={workspaceFilesPath}
                    sessionPath={null}
                    sessionAttachedDirs={[]}
                    workspaceAttachedDirs={wsAttachedDirs}
                    placeholder="搜索工作区文件..."
                    sessionId={sessionId}
                    onFilePreview={handleFilePreview}
                  />
                )}
                <div className="flex-1 min-h-0 overflow-y-auto pb-1 scrollbar-thin">
                  {wsAttachedFiles.length > 0 && (
                    <AttachedFilesSection
                      attachedFiles={wsAttachedFiles}
                      onDetach={handleDetachWorkspaceFile}
                      onAddToChat={handleAddToChat}
                      onFilePreview={handleFilePreview}
                      allowedPaths={basePathsRef.current}
                      sessionId={sessionId}
                    />
                  )}
                  {wsAttachedDirs.length > 0 && (
                    <AttachedDirsSection
                      attachedDirs={wsAttachedDirs}
                      onDetach={handleDetachWorkspaceDirectory}
                      onRename={handleRenameWorkspaceDirectory}
                      onMove={handleMoveWorkspaceDirectory}
                      onDelete={handleDeleteWorkspaceDirectory}
                      onMoveToTrash={handleMoveWorkspaceDirectoryToTrash}
                      refreshVersion={filesVersion}
                      onAddToChat={handleAddToChat}
                      onFilePreview={handleFilePreview}
                      allowedPaths={basePathsRef.current}
                      sessionId={sessionId}
                    />
                  )}
                  {workspaceFilesPath && (
                    <>
                      {hasWorkspaceAttachedItems && (
                        <div className="text-[11px] font-medium text-muted-foreground mb-1 px-3 pt-2">工作文件（存储于该工作区目录）</div>
                      )}
                      <FileBrowser
                        rootPath={workspaceFilesPath!}
                        hideToolbar
                        embedded
                        hideEmpty={hasWorkspaceAttachedItems}
                        onAddToChat={isRemoteCore ? undefined : handleAddToChat}
                        onFilePreview={isRemoteCore ? undefined : handleFilePreview}
                        {...(isRemoteCore ? { loadDirectory: loadCoreDirectory, fileOps: coreFileOps, onRevealInSystemFiles: revealInSystemFiles } : {})}
                      />
                    </>
                  )}
                  {!isProjectWorkspace && !isRemoteCore && (
                    <FileDropZone
                      workspaceSlug={workspaceSlug ?? ''}
                      target="workspace"
                      onFilesUploaded={handleFilesUploaded}
                      onFilesAttached={handleWorkspaceFilesAttached}
                      onAttachFolder={handleAttachWorkspaceFolder}
                      onFoldersDropped={handleWorkspaceFoldersDropped}
                    />
                  )}
                </div>
              </div>
            </div>
          )}
          </div>
        </div>
      )}
    </div>
  )
}

// ===== 附加文件容器 =====

interface AttachedFilesSectionProps {
  attachedFiles: string[]
  onDetach: (filePath: string) => void
  onAddToChat?: (entry: FileEntry) => void
  onFilePreview?: (filePath: string) => void
  allowedPaths?: string[]
  sessionId: string
}

function AttachedFilesSection({ attachedFiles, onDetach, onAddToChat, onFilePreview, allowedPaths, sessionId }: AttachedFilesSectionProps): React.ReactElement {
  return (
    <div className="pt-2.5 pb-1 flex-shrink-0">
      <div className="text-[11px] font-medium text-muted-foreground mb-1 px-3">附加文件（Agent 可以按原路径读取）</div>
      {attachedFiles.map((filePath) => {
        const name = getFileBaseName(filePath)
        const entry: FileEntry = { name, path: filePath, isDirectory: false }
        return (
          <div
            key={filePath}
            className="flex items-center gap-1 py-1 pl-2 pr-2 text-sm cursor-pointer hover:bg-accent/50 group mx-2 rounded-lg"
            onClick={() => onFilePreview?.(filePath)}
          >
            <span className="w-3.5 flex-shrink-0" />
            <FileTypeIcon name={name} isDirectory={false} />
            <span className="text-xs truncate flex-1" title={filePath}>{name}</span>
            <div
              className="flex-shrink-0"
              onClick={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
            >
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="h-6 w-6 rounded flex items-center justify-center hover:bg-accent/70 text-muted-foreground hover:text-foreground invisible group-hover:visible focus-visible:visible data-[state=open]:visible"
                    title="更多操作"
                    aria-label="更多操作"
                  >
                    <MoreHorizontal className="size-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-40 z-[9999] min-w-0 p-0.5">
                  {onAddToChat && (
                    <DropdownMenuItem
                      className="text-xs py-1 [&>svg]:size-3.5"
                      onSelect={() => onAddToChat(entry)}
                    >
                      <MessageSquarePlus />
                      添加到聊天
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    className="text-xs py-1 [&>svg]:size-3.5"
                    onSelect={() => window.electronAPI.showAttachedInFolder(filePath, { sessionId, candidateBasePaths: allowedPaths }).catch(console.error)}
                  >
                    <FolderSearch />
                    在文件夹中显示
                  </DropdownMenuItem>
                  {onFilePreview && (
                    <DropdownMenuItem
                      className="text-xs py-1 [&>svg]:size-3.5"
                      onSelect={() => onFilePreview(filePath)}
                    >
                      <ExternalLink />
                      打开文件
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    className="text-xs py-1 text-destructive focus:text-destructive [&>svg]:size-3.5"
                    onSelect={() => onDetach(filePath)}
                  >
                    <X />
                    移除附加
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        )
      })}
    </div>
  )
}

// ===== 附加目录容器（管理选中状态） =====

interface AttachedDirsSectionProps {
  attachedDirs: string[]
  onDetach: (dirPath: string) => void
  onRename: (dirPath: string, newName: string) => Promise<void>
  onMove: (dirPath: string, targetDir: string) => Promise<void>
  onDelete: (dirPath: string) => Promise<void>
  onMoveToTrash: (dirPath: string) => Promise<void>
  /** 文件版本号，用于自动刷新已展开的目录 */
  refreshVersion: number
  onAddToChat?: (entry: FileEntry) => void
  onFilePreview?: (filePath: string) => void
  /** 所有允许访问的路径（传给 IPC 做路径校验） */
  allowedPaths?: string[]
  sessionId: string
}

/** 附加目录区域：统一管理所有子项的选中状态 */
function AttachedDirsSection({ attachedDirs, onDetach, onRename, onMove, onDelete, onMoveToTrash, refreshVersion, onAddToChat, onFilePreview, allowedPaths, sessionId }: AttachedDirsSectionProps): React.ReactElement {
  const [selectedPaths, setSelectedPaths] = React.useState<Set<string>>(new Set())

  // ===== 接入搜索点击触发的 reveal：附加目录文件搜到后，需要展开/选中目标 =====
  const autoReveal = useAtomValue(fileBrowserAutoRevealAtom)
  // 找到 reveal target 命中的那个附加目录根。如果用户附加了嵌套目录（如同时附加 /a 和 /a/b），
  // 取"最深匹配"——只让真正包含该文件的最近一棵树展开，避免外层 /a 树被无谓打开。
  const revealRoot = React.useMemo(() => {
    if (!autoReveal) return null
    let best: string | null = null
    for (const dir of attachedDirs) {
      if (!isPathUnderRoot(dir, autoReveal.path)) continue
      if (!best || dir.length > best.length) best = dir
    }
    return best
  }, [autoReveal, attachedDirs])
  const revealTarget = revealRoot ? autoReveal!.path : null
  const revealTs = revealRoot ? autoReveal!.ts : 0
  const revealSelect = revealRoot ? !!autoReveal!.select : false

  // 命中本区域 + select=true：把目标加入选中态（与 FileBrowser 行为对齐）
  const consumedSelectTsRef = React.useRef(0)
  React.useEffect(() => {
    if (!revealSelect || !revealTarget || revealTs === 0) return
    if (revealTs <= consumedSelectTsRef.current) return
    consumedSelectTsRef.current = revealTs
    setSelectedPaths(new Set([revealTarget]))
  }, [revealTs, revealSelect, revealTarget])

  const handleSelect = React.useCallback((path: string, ctrlKey: boolean) => {
    setSelectedPaths((prev) => {
      if (ctrlKey) {
        // Ctrl+点击：切换选中
        const next = new Set(prev)
        if (next.has(path)) {
          next.delete(path)
        } else {
          next.add(path)
        }
        return next
      }
      // 普通点击：单选
      return new Set([path])
    })
  }, [])

  return (
    <div className="pt-2.5 pb-1 flex-shrink-0">
      <div className="text-[11px] font-medium text-muted-foreground mb-1 px-3">附加目录（Agent 可以读取并操作此外部文件夹）</div>
      {attachedDirs.map((dir) => {
        const isRevealRoot = dir === revealRoot
        return (
          <AttachedDirTree
            key={dir}
            dirPath={dir}
            onDetach={() => onDetach(dir)}
            onRename={onRename}
            onMove={onMove}
            onDelete={onDelete}
            onMoveToTrash={onMoveToTrash}
            selectedPaths={selectedPaths}
            onSelect={handleSelect}
            refreshVersion={refreshVersion}
            onAddToChat={onAddToChat}
            onFilePreview={onFilePreview}
            allowedPaths={allowedPaths}
            sessionId={sessionId}
            revealTarget={isRevealRoot ? revealTarget : null}
            revealTs={isRevealRoot ? revealTs : 0}
          />
        )
      })}
    </div>
  )
}

// ===== 附加目录树组件 =====

interface AttachedDirTreeProps {
  dirPath: string
  onDetach: () => void
  onRename: (dirPath: string, newName: string) => Promise<void>
  onMove: (dirPath: string, targetDir: string) => Promise<void>
  onDelete: (dirPath: string) => Promise<void>
  onMoveToTrash: (dirPath: string) => Promise<void>
  selectedPaths: Set<string>
  onSelect: (path: string, ctrlKey: boolean) => void
  refreshVersion: number
  onAddToChat?: (entry: FileEntry) => void
  onFilePreview?: (filePath: string) => void
  allowedPaths?: string[]
  sessionId: string
  /** 自动定位目标（仅当落在此 dirPath 之下时由父级传入，否则为 null） */
  revealTarget?: string | null
  /** 自动定位脉冲时间戳，变化时重新触发 */
  revealTs?: number
}

function AttachedDirTree({ dirPath, onDetach, onRename, onMove, onDelete, onMoveToTrash, selectedPaths, onSelect, refreshVersion, onAddToChat, onFilePreview, allowedPaths, sessionId, revealTarget = null, revealTs = 0 }: AttachedDirTreeProps): React.ReactElement {
  const [expanded, setExpanded] = React.useState(false)
  const [children, setChildren] = React.useState<FileEntry[]>([])
  const [loaded, setLoaded] = React.useState(false)
  const [isRenaming, setIsRenaming] = React.useState(false)
  const [renameValue, setRenameValue] = React.useState('')
  const [deleteOpen, setDeleteOpen] = React.useState(false)
  const renameInputRef = React.useRef<HTMLInputElement>(null)
  const renameSubmittingRef = React.useRef(false)

  const dirName = getFileBaseName(dirPath)
  const rootEntry: FileEntry = { name: dirName, path: dirPath, isDirectory: true }

  const startRename = (): void => {
    setRenameValue(dirName)
    setIsRenaming(true)
    setTimeout(() => renameInputRef.current?.select(), 50)
  }

  const confirmRename = async (): Promise<void> => {
    const newName = renameValue.trim()
    if (!newName || newName === dirName || renameSubmittingRef.current) {
      setIsRenaming(false)
      return
    }
    renameSubmittingRef.current = true
    try {
      await onRename(dirPath, newName)
    } finally {
      renameSubmittingRef.current = false
      setIsRenaming(false)
    }
  }

  const handleMove = async (): Promise<void> => {
    try {
      const result = await window.electronAPI.openFolderDialog()
      if (result) await onMove(dirPath, result.path)
    } catch (error) {
      console.error('[AttachedDirTree] 移动失败:', error)
    }
  }

  const confirmDelete = async (): Promise<void> => {
    setDeleteOpen(false)
    await onDelete(dirPath)
  }

  const confirmMoveToTrash = async (): Promise<void> => {
    setDeleteOpen(false)
    await onMoveToTrash(dirPath)
  }

  // 计算从 dirPath 到 revealTarget 之间的祖先目录集合（用于子项决定是否自动展开）
  const revealAncestors = React.useMemo(
    () => revealTarget ? computeRevealAncestors(dirPath, revealTarget) : new Set<string>(),
    [dirPath, revealTarget],
  )

  // 当 refreshVersion 变化时，已展开的目录自动重新加载
  React.useEffect(() => {
    if (expanded && loaded) {
      window.electronAPI.listAttachedDirectory(dirPath, { sessionId, candidateBasePaths: allowedPaths })
        .then((items) => setChildren(items))
        .catch((err) => console.error('[AttachedDirTree] 刷新失败:', err))
    }
  }, [refreshVersion]) // eslint-disable-line react-hooks/exhaustive-deps

  // ===== 自动定位：reveal target 命中时自动加载子项 + 展开 =====
  React.useEffect(() => {
    if (revealTs === 0 || !revealTarget) return
    let cancelled = false
    const run = async (): Promise<void> => {
      if (!loaded) {
        try {
          const items = await window.electronAPI.listAttachedDirectory(dirPath, { sessionId, candidateBasePaths: allowedPaths })
          if (!cancelled) {
            setChildren(items)
            setLoaded(true)
          }
        } catch (err) {
          console.error('[AttachedDirTree] reveal 加载失败:', err)
          return
        }
      }
      if (!cancelled) setExpanded(true)
    }
    void run()
    return () => { cancelled = true }
  }, [revealTs]) // eslint-disable-line react-hooks/exhaustive-deps

  const toggleExpand = async (): Promise<void> => {
    if (!expanded && !loaded) {
      try {
        const items = await window.electronAPI.listAttachedDirectory(dirPath, { sessionId, candidateBasePaths: allowedPaths })
        setChildren(items)
        setLoaded(true)
      } catch (err) {
        console.error('[AttachedDirTree] 加载失败:', err)
      }
    }
    setExpanded(!expanded)
  }

  // depth=0 的根行，与 FileBrowser 保持一致的布局：铺满、无外边距、可 sticky
  const { paddingLeft, guideLeft } = computeTreeRowLayout(0)
  const isSticky = expanded

  return (
    <div className="relative">
      <div
        data-sticky-row={isSticky ? 'true' : undefined}
        className={cn(
          'relative flex h-8 items-center gap-1 pr-2 text-sm cursor-pointer group transition-colors',
          isSticky && cn(STICKY_ROW_BASE_CLASS, 'top-0 z-10'),
          // sticky 行 hover 用不透明色，避免下方滚动内容透出；普通行保持半透明柔和感
          isSticky ? 'hover:bg-accent' : 'hover:bg-accent/50',
        )}
        style={{ paddingLeft }}
        onClick={toggleExpand}
      >
        <ChevronRight
          className={cn(
            'size-3.5 text-muted-foreground flex-shrink-0 transition-transform duration-150',
            expanded && 'rotate-90',
          )}
        />
        <FileTypeIcon name={dirName} isDirectory isOpen={expanded} />
        {isRenaming ? (
          <input
            ref={renameInputRef}
            autoFocus
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') { event.preventDefault(); void confirmRename() }
              if (event.key === 'Escape') { event.preventDefault(); setIsRenaming(false) }
              event.stopPropagation()
            }}
            onBlur={() => { void confirmRename() }}
            onClick={(event) => event.stopPropagation()}
            className="min-w-0 flex-1 rounded border border-primary bg-background px-1 py-0.5 text-xs outline-none"
            maxLength={255}
          />
        ) : (
          <span className="text-xs truncate flex-1" title={dirPath}>
            {dirName}
          </span>
        )}
        {!isRenaming && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="更多操作"
              title="更多操作"
              className="h-6 w-6 rounded flex items-center justify-center text-muted-foreground hover:bg-accent/70 hover:text-foreground invisible group-hover:visible focus-visible:visible data-[state=open]:visible flex-shrink-0"
              onClick={(event) => event.stopPropagation()}
            >
              <MoreHorizontal className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-40 z-[9999] min-w-0 p-0.5">
            {onAddToChat && (
              <DropdownMenuItem
                className="text-xs py-1 [&>svg]:size-3.5"
                onSelect={() => onAddToChat(rootEntry)}
              >
                <MessageSquarePlus />
                添加到聊天
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              className="text-xs py-1 [&>svg]:size-3.5"
              onSelect={() => window.electronAPI.showAttachedInFolder(dirPath, { sessionId, candidateBasePaths: allowedPaths }).catch(console.error)}
            >
              <FolderSearch />
              在文件夹中显示
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-xs py-1 [&>svg]:size-3.5"
              onSelect={() => { void handleMove() }}
            >
              <FolderInput />
              移动到...
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-xs py-1 [&>svg]:size-3.5"
              onSelect={startRename}
            >
              <Pencil />
              重命名
            </DropdownMenuItem>
            <DropdownMenuSeparator className="my-0.5" />
            <DropdownMenuItem
              className="text-xs py-1 text-destructive focus:text-destructive [&>svg]:size-3.5"
              onSelect={() => setDeleteOpen(true)}
            >
              <Trash2 />
              删除
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-xs py-1 text-yellow-600 hover:text-yellow-600 focus:text-yellow-600 dark:text-yellow-400 dark:hover:text-yellow-400 dark:focus:text-yellow-400 [&>svg]:size-3.5"
              onSelect={onDetach}
            >
              <X />
              移除附加
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除附加目录</AlertDialogTitle>
            <AlertDialogDescription>
              确定要删除「{dirName}」及其全部内容吗？可选择移入回收站以便恢复，或永久删除磁盘上的实际文件夹。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => { void confirmMoveToTrash() }} className="bg-secondary text-secondary-foreground hover:bg-secondary/80">
              移动到回收站
            </AlertDialogAction>
            <AlertDialogAction onClick={() => { void confirmDelete() }} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {expanded && (
        <div className="relative">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-1 top-0 w-px bg-border/70"
            style={{ left: guideLeft }}
          />
          {children.length === 0 && loaded && (
            <div
              className="text-[11px] text-muted-foreground/50 py-1"
              style={{ paddingLeft: paddingLeft + 24 }}
            >
              空文件夹
            </div>
          )}
          {children.map((child) => (
            <AttachedDirItem key={child.path} entry={child} depth={1} selectedPaths={selectedPaths} onSelect={onSelect} refreshVersion={refreshVersion} onAddToChat={onAddToChat} onFilePreview={onFilePreview} allowedPaths={allowedPaths} sessionId={sessionId} revealTarget={revealTarget} revealTs={revealTs} revealAncestors={revealAncestors} />
          ))}
        </div>
      )}
    </div>
  )
}

interface AttachedDirItemProps {
  entry: FileEntry
  depth: number
  selectedPaths: Set<string>
  onSelect: (path: string, ctrlKey: boolean) => void
  refreshVersion: number
  onAddToChat?: (entry: FileEntry) => void
  onFilePreview?: (filePath: string) => void
  allowedPaths?: string[]
  sessionId: string
  /** 自动定位目标路径，命中则滚动到中心 */
  revealTarget?: string | null
  /** 自动定位脉冲时间戳，变化时重新触发 */
  revealTs?: number
  /** 祖先目录集合，命中则自动展开 */
  revealAncestors?: Set<string>
}

function AttachedDirItem({ entry, depth, selectedPaths, onSelect, refreshVersion, onAddToChat, onFilePreview, allowedPaths, sessionId, revealTarget = null, revealTs = 0, revealAncestors }: AttachedDirItemProps): React.ReactElement {
  const [expanded, setExpanded] = React.useState(false)
  const [children, setChildren] = React.useState<FileEntry[]>([])
  const [loaded, setLoaded] = React.useState(false)
  // 重命名状态
  const [isRenaming, setIsRenaming] = React.useState(false)
  const [renameValue, setRenameValue] = React.useState(entry.name)
  const renameInputRef = React.useRef<HTMLInputElement>(null)
  // 当前显示的名称和路径（重命名后更新）
  const [currentName, setCurrentName] = React.useState(entry.name)
  const [currentPath, setCurrentPath] = React.useState(entry.path)
  const rowRef = React.useRef<HTMLDivElement>(null)

  const isSelected = selectedPaths.has(currentPath)

  // 当 refreshVersion 变化时，已展开的文件夹自动重新加载子项
  React.useEffect(() => {
    if (expanded && loaded && entry.isDirectory) {
      window.electronAPI.listAttachedDirectory(currentPath, { sessionId, candidateBasePaths: allowedPaths })
        .then((items) => setChildren(items))
        .catch((err) => console.error('[AttachedDirItem] 刷新子目录失败:', err))
    }
  }, [refreshVersion]) // eslint-disable-line react-hooks/exhaustive-deps

  // ===== 自动定位：祖先目录自动展开 + 目标行滚动到中心 =====
  React.useEffect(() => {
    if (revealTs === 0 || !revealTarget) return

    const isAncestor = !!revealAncestors && revealAncestors.has(currentPath)
    const isTarget = currentPath === revealTarget

    const scrollToTarget = (): void => {
      requestAnimationFrame(() => {
        rowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    }

    // 自身需要展开：祖先目录 OR 目标本身就是目录
    const willExpand = entry.isDirectory && (isAncestor || isTarget) && !expanded
    if (willExpand) {
      let cancelled = false
      const run = async (): Promise<void> => {
        if (!loaded) {
          try {
            const items = await window.electronAPI.listAttachedDirectory(currentPath, { sessionId, candidateBasePaths: allowedPaths })
            if (!cancelled) {
              setChildren(items)
              setLoaded(true)
            }
          } catch (err) {
            console.error('[AttachedDirItem] reveal 加载子目录失败:', err)
            return
          }
        }
        if (cancelled) return
        setExpanded(true)
        // 目标自身就是这个目录时，等展开成功后再滚动，避免子项渲染改变行高使
        // smooth scroll 偏离；加载失败路径自然跳过滚动。
        if (isTarget) scrollToTarget()
      }
      void run()
      return () => { cancelled = true }
    }

    // 目标行：滚动到可视区中心（不打 flash，直接靠选中态高亮）
    if (isTarget) scrollToTarget()
  }, [revealTs]) // eslint-disable-line react-hooks/exhaustive-deps

  const toggleDir = async (): Promise<void> => {
    if (!entry.isDirectory) return
    if (!expanded && !loaded) {
      try {
        const items = await window.electronAPI.listAttachedDirectory(currentPath, { sessionId, candidateBasePaths: allowedPaths })
        setChildren(items)
        setLoaded(true)
      } catch (err) {
        console.error('[AttachedDirItem] 加载子目录失败:', err)
      }
    }
    setExpanded(!expanded)
  }

  const handleClick = (e: React.MouseEvent): void => {
    const isMulti = e.ctrlKey || e.metaKey
    onSelect(currentPath, isMulti)
    if (isMulti) return
    if (entry.isDirectory) {
      void toggleDir()
    } else {
      onFilePreview?.(currentPath)
    }
  }

  // 开始重命名
  const startRename = (): void => {
    setRenameValue(currentName)
    setIsRenaming(true)
    // 延迟聚焦，等待 DOM 渲染
    setTimeout(() => renameInputRef.current?.select(), 50)
  }

  // 确认重命名
  const confirmRename = async (): Promise<void> => {
    const newName = renameValue.trim()
    if (!newName || newName === currentName) {
      setIsRenaming(false)
      return
    }
    try {
      await window.electronAPI.renameAttachedFile(currentPath, newName, { sessionId, candidateBasePaths: allowedPaths })
      // 更新本地显示
      const lastSlash = currentPath.lastIndexOf('/')
      const parentDir = lastSlash === -1 ? '' : currentPath.substring(0, lastSlash)
      const newPath = parentDir ? `${parentDir}/${newName}` : newName
      // 更新选中状态中的路径
      onSelect(newPath, false)
      setCurrentName(newName)
      setCurrentPath(newPath)
    } catch (err) {
      console.error('[AttachedDirItem] 重命名失败:', err)
    }
    setIsRenaming(false)
  }

  // 取消重命名
  const cancelRename = (): void => {
    setIsRenaming(false)
    setRenameValue(currentName)
  }

  // 移动到文件夹
  const handleMove = async (): Promise<void> => {
    try {
      const result = await window.electronAPI.openFolderDialog()
      if (!result) return
      await window.electronAPI.moveAttachedFile(currentPath, result.path, { sessionId, candidateBasePaths: allowedPaths })
      // 移动后更新路径
      const newPath = `${result.path}/${currentName}`
      setCurrentPath(newPath)
    } catch (err) {
      console.error('[AttachedDirItem] 移动失败:', err)
    }
  }

  const { paddingLeft, guideLeft, stickyTop, stickyZIndex } = computeTreeRowLayout(depth)
  const isSticky = entry.isDirectory && expanded && canBeSticky(depth)

  return (
    <>
      <div
        ref={rowRef}
        data-sticky-row={isSticky ? 'true' : undefined}
        className={cn(
          'relative flex h-8 items-center gap-1 pr-2 text-sm cursor-pointer group transition-colors',
          isSticky && STICKY_ROW_BASE_CLASS,
          // sticky 行 hover 用不透明色，避免下方滚动内容透出；普通行保持半透明柔和感
          isSelected
            ? 'bg-accent'
            : isSticky
              ? 'hover:bg-accent'
              : 'hover:bg-accent/50',
        )}
        style={{
          paddingLeft,
          top: isSticky ? stickyTop : undefined,
          zIndex: isSticky ? stickyZIndex : undefined,
        }}
        onClick={handleClick}
      >
        {/* sticky 行祖先链竖线，逻辑见 tree-row-layout.tsx 的 AncestorGuides。
            选中态下 bg-accent 不透明背景会盖住原 border 色，组件内部已切到 accent-foreground。 */}
        {isSticky && <AncestorGuides depth={depth} isSelected={isSelected} />}
        {entry.isDirectory ? (
          <ChevronRight
            className={cn(
              'size-3.5 text-muted-foreground flex-shrink-0 transition-transform duration-150',
              expanded && 'rotate-90',
            )}
          />
        ) : (
          <span className="w-3.5 flex-shrink-0" />
        )}
        <FileTypeIcon name={currentName} isDirectory={entry.isDirectory} isOpen={expanded} />

        {/* 名称：正常显示 / 重命名输入框 */}
        {isRenaming ? (
          <input
            ref={renameInputRef}
            className="text-xs flex-1 min-w-0 bg-background border border-primary rounded px-1 py-0.5 outline-none"
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') confirmRename()
              if (e.key === 'Escape') cancelRename()
              e.stopPropagation()
            }}
            onBlur={confirmRename}
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <span className="truncate text-xs flex-1">{currentName}</span>
        )}

        {/* 右侧操作按钮占位 */}
        <div
          className="flex-shrink-0"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {/* 悬浮/选中状态：三点菜单 */}
          {!isRenaming && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={cn(
                  'h-6 w-6 rounded flex items-center justify-center hover:bg-accent/70 text-muted-foreground hover:text-foreground',
                  !isSelected && 'invisible group-hover:visible focus-visible:visible data-[state=open]:visible',
                )}
                title="更多操作"
                aria-label="更多操作"
                onClick={() => {
                  if (!isSelected) onSelect(currentPath, false)
                }}
              >
                <MoreHorizontal className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-40 z-[9999] min-w-0 p-0.5">
                {onAddToChat && !entry.isDirectory && (
                  <DropdownMenuItem
                    className="text-xs py-1 [&>svg]:size-3.5"
                    onSelect={() => onAddToChat({ ...entry, path: currentPath, name: currentName })}
                  >
                    <MessageSquarePlus />
                    添加到聊天
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  className="text-xs py-1 [&>svg]:size-3.5"
                  onSelect={() => window.electronAPI.showAttachedInFolder(currentPath, { sessionId, candidateBasePaths: allowedPaths }).catch(console.error)}
                >
                  <FolderSearch />
                  在文件夹中显示
                </DropdownMenuItem>
                {!entry.isDirectory && onFilePreview && (
                  <DropdownMenuItem
                    className="text-xs py-1 [&>svg]:size-3.5"
                    onSelect={() => onFilePreview(currentPath)}
                  >
                    <ExternalLink />
                    打开文件
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  className="text-xs py-1 [&>svg]:size-3.5"
                  onSelect={startRename}
                >
                  <Pencil />
                  重命名
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="text-xs py-1 [&>svg]:size-3.5"
                  onSelect={handleMove}
                >
                  <FolderInput />
                  移动到...
                </DropdownMenuItem>
              </DropdownMenuContent>
          </DropdownMenu>
          )}
        </div>
      </div>
      {expanded && (
        <div className="relative">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-1 top-0 w-px bg-border/70"
            style={{ left: guideLeft }}
          />
          {children.length === 0 && loaded && (
            <div
              className="text-[11px] text-muted-foreground/50 py-1"
              style={{ paddingLeft: paddingLeft + 24 }}
            >
              空文件夹
            </div>
          )}
          {children.map((child) => (
            <AttachedDirItem key={child.path} entry={child} depth={depth + 1} selectedPaths={selectedPaths} onSelect={onSelect} refreshVersion={refreshVersion} onAddToChat={onAddToChat} onFilePreview={onFilePreview} allowedPaths={allowedPaths} sessionId={sessionId} revealTarget={revealTarget} revealTs={revealTs} revealAncestors={revealAncestors} />
          ))}
        </div>
      )}
    </>
  )
}
