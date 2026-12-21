import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { ChevronDown, ChevronRight, Code2, Eye, FileText, FolderOpen, Loader2, RefreshCw, Save, Search, Sparkles } from 'lucide-react'
import type { SkillFileNode, WorkspaceMemorySummary, MemoryWikilinkTarget, MemoryBacklink } from '@profer/shared'
import { Button } from '@profer/ui/primitives/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@profer/ui/primitives/select'
import { DefaultAppOpenButton } from '@/components/diff/DefaultAppOpenButton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@profer/ui/primitives/tooltip'
import { MessageResponse, remarkWikilinks, WikilinkClickProvider } from '@/components/ai-elements/message'
import { agentPendingPromptAtom } from '@/atoms/agent-atoms'
import { coreTargetsAtom, coreDomainAccess, coreDomainAccessBlocked, coreDomainAccessMessage } from '@/atoms/core-target-atoms'
import { useCreateSession } from '@/hooks/useCreateSession'
import { cn } from '@/lib/utils'
import { getFileBaseName } from '@/lib/file-utils'

// 历史内部 kind 仍叫 'claude'（表示工作区资料 profile），用户可见文件名取自真实落盘路径，不再硬编码 CLAUDE.md。
type SelectedMemoryFile =
  | { kind: 'claude'; relativePath: string; title: string; absolutePath: string }
  | { kind: 'auto'; relativePath: string; title: string; absolutePath: string }
  | { kind: 'archive'; relativePath: string; title: string; absolutePath: string }

interface WorkspaceMemoryTabProps {
  workspaceSlug: string
  search: string
}

const AUTO_MEMORY_INDEX = 'MEMORY.md'

type MemoryHistoryRange = '1m' | '2m' | '3m' | 'all'

const MEMORY_HISTORY_RANGE_OPTIONS: Array<{ value: MemoryHistoryRange; label: string; promptLabel: string }> = [
  { value: '1m', label: '近 1 个月', promptLabel: '最近 1 个月内' },
  { value: '2m', label: '近 2 个月', promptLabel: '最近 2 个月内' },
  { value: '3m', label: '近 3 个月', promptLabel: '最近 3 个月内' },
  { value: 'all', label: '全部', promptLabel: '全部可用历史' },
]

/** 工作区资料的真实落盘文件名：managed = workspace-profile.md，project = profile.md；旧 CLAUDE.md 仅只读兼容。 */
function profileDisplayName(summary: WorkspaceMemorySummary): string {
  const base = getFileBaseName(summary.workspaceProfile.path).trim()
  return base || 'workspace-profile.md'
}

function getMemoryHistoryRangeLabel(value: MemoryHistoryRange): string {
  return MEMORY_HISTORY_RANGE_OPTIONS.find((option) => option.value === value)?.promptLabel ?? '最近 1 个月内'
}

function buildWorkspaceMemoryInitPrompt(historyRange: MemoryHistoryRange, paths: {
  profilePath: string
  profileName: string
  autoMemoryDir: string
}): string {
  const rangeLabel = getMemoryHistoryRangeLabel(historyRange)
  const rangeGuidance = historyRange === 'all'
    ? '用户已授权处理全部可用历史；仍先查看会话元信息，首批只选至多 3 个近期、高信号且与当前工作区直接相关的已完成会话，按需读取局部片段，证据足够即停止。'
    : `用户仅授权处理${rangeLabel}的历史；先查看会话元信息，首批只选至多 3 个近期、高信号且与当前工作区直接相关的已完成会话，按需读取局部片段，证据足够即停止。若证据不足，在最终回复说明缺口并建议用户扩大范围，不得自行越过${rangeLabel}。`

  return `请帮我初始化并沉淀当前工作区的长期记忆。

目标：
1. 读取当前工作区${rangeLabel}的 Agent 工作会话，优先关注最新、最有代表性、用户实际完成工作的会话。如果证据不足，请说明而不是编造。
2. 同时检查会话级 Context（各会话 cwd 下的 .context/）和工作区级 Context（工作区 workspace-files/.context/ 及相关本地文档），区分当前任务临时产物与跨会话长期资料。
3. 从这些会话和 Context 中提炼工作区级别的稳定知识，包括项目结构、常用命令、架构约定、用户偏好、踩坑经验、重要决策和未来 Agent 必须知道的注意事项。
4. 更新 Profer 工作区资料（${paths.profileName}，绝对路径 ${paths.profilePath}）：只写稳定、跨会话有价值的项目指令和工作方式，避免写临时过程和聊天流水账。用户项目中的 CLAUDE.md / AGENTS.md 属于用户资产，不要在本次记忆初始化里改写。
5. 更新 Profer Memory 索引 ${paths.autoMemoryDir}/MEMORY.md，必要时在该目录创建主题文件：MEMORY.md 只放主题索引和路由，详细内容拆到主题文件；只记录未来 Agent 应长期回忆的经验。更新前先读索引及相关主题，修订旧结论而不是追加冲突版本。
6. 沉淀并持续迭代一份「用户画像」记忆，写入 ${paths.autoMemoryDir}/user-profile.md（并在 MEMORY.md 索引中登记）。这份画像用于让未来的 Agent 越来越懂用户，应包含：
   - 用户的角色、技术背景与擅长领域
   - 稳定的工作方式与协作偏好（沟通风格、语言、颗粒度、对确认/自动化的偏好等）
   - 反复出现的关注点、常用工具链和技术栈倾向
   - 明确表达过的好恶、约束和"下次请这样做"的要求
   迭代原则：这是一份会被反复更新的活文档——基于已有内容做增量合并，只在有新证据时新增或修订对应条目，保留仍然成立的旧结论，不要整体推倒重写；对不确定或仅出现一次的信号，标注为"待确认"而非当成稳定画像。
7. 写入长期记忆前先做筛选：只有明确重复出现、用户明确要求记住，或删掉后未来 Agent 明显会犯错的信息才写入；单次弱信号、临时过程和证据不足的判断不要写入，放到最终回复的待确认点里。
8. 对时间敏感、状态会变化或具有后续判断价值的阶段性进展，在对应记忆正文相邻写明发生、生效或截至日期；日内顺序、截止点或时区影响判断时一并记录时间和时区。不能用文件修改时间代替事实时间；稳定事实无需强行加日期。
9. 维护时顺带检查主题边界：一个主题文件包含 3 个以上可独立命名的议题，或新内容明显越出标题范围时，拆分/迁移到合适主题，并同步 MEMORY.md 索引；合并重复结论，修订冲突或已被推翻的内容。
10. ${rangeGuidance}

要求：
- 先查看当前工作区可用的会话和文件（包括已有的 user-profile.md），再决定如何写。
- 写入内容要简洁、可维护、方便用户审阅；用户画像要条目化、可追溯，避免笼统空话。
- 优先小幅增量修改，不要为了显得完整而重写已有记忆；MEMORY.md 保持短索引，避免承载长正文。
- 不要删除用户已有的有效内容；发现过时内容时先保守修订或标注。删除可能仍有价值的历史结论、进行大段覆盖、处理敏感信息或无法消除的冲突时，先在最终回复提出候选并等待确认。
- 完成后回复：读取了哪些范围、更新了哪些文件、沉淀了哪些关键主题、用户画像这次有哪些新增或修订、还有哪些建议用户确认的点。`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatTime(ts?: number): string {
  if (!ts) return '尚未创建'
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function autoMemoryPath(summary: WorkspaceMemorySummary, relativePath: string): string {
  const directory = summary.autoMemory.directory
  // directory 由主进程 join() 生成，Windows 上使用反斜杠；沿用其分隔符风格，
  // 并把 relativePath 里的正斜杠归一化，避免拼出 C:\...\memory/MEMORY.md 这类混合路径。
  const sep = directory.includes('\\') && !directory.includes('/') ? '\\' : '/'
  const normalizedRelative = relativePath.replace(/[\\/]/g, sep)
  const trimmedDir = directory.replace(/[\\/]+$/, '')
  return `${trimmedDir}${sep}${normalizedRelative}`
}

/**
 * 拼出 memory-archive 主题记忆文件的绝对路径。
 * 目录来自摘要的 autoMemory.memoryArchivePath（Windows 用反斜杠）；
 * 与 autoMemoryPath 的分隔符归一化规则保持一致。
 */
function joinArchivePath(summary: WorkspaceMemorySummary, relativePath: string): string {
  const directory = summary.autoMemory.memoryArchivePath
  if (!directory) return relativePath
  const sep = directory.includes('\\') && !directory.includes('/') ? '\\' : '/'
  const normalizedRelative = relativePath.replace(/[\\/]/g, sep)
  const trimmedDir = directory.replace(/[\\/]+$/, '')
  return `${trimmedDir}${sep}${normalizedRelative}`
}

/** 取绝对路径的父目录，兼容 / 与 \ 两种分隔符 */
/** 头部展示用：把 home 目录压成 ~，避免一行全是绝对路径。 */
function shortDisplayPath(absolutePath: string): string {
  return absolutePath.replace(/^\/(?:Users|home)\/[^/]+/, '~')
}

function dirnameOf(absolutePath: string): string {
  const idx = Math.max(absolutePath.lastIndexOf('/'), absolutePath.lastIndexOf('\\'))
  return idx < 0 ? absolutePath : absolutePath.slice(0, idx)
}

function filterNodes(nodes: SkillFileNode[], query: string): SkillFileNode[] {
  const q = query.trim().toLowerCase()
  if (!q) return nodes
  const result: SkillFileNode[] = []
  for (const node of nodes) {
    const children = node.children ? filterNodes(node.children, query) : undefined
    const selfMatch =
      node.name.toLowerCase().includes(q) ||
      node.relativePath.toLowerCase().includes(q)
    if (selfMatch || (children && children.length > 0)) {
      result.push({ ...node, children })
    }
  }
  return result
}

function withVirtualMemoryIndex(nodes: SkillFileNode[]): SkillFileNode[] {
  if (nodes.some((node) => node.relativePath === AUTO_MEMORY_INDEX)) return nodes
  return [
    {
      relativePath: AUTO_MEMORY_INDEX,
      name: AUTO_MEMORY_INDEX,
      type: 'file',
      size: 0,
      isText: true,
    },
    ...nodes,
  ]
}

export function WorkspaceMemoryTab({ workspaceSlug, search }: WorkspaceMemoryTabProps): React.ReactElement {
  const { createAgent } = useCreateSession()
  const setPendingPrompt = useSetAtom(agentPendingPromptAtom)
  const coreTargets = useAtomValue(coreTargetsAtom)
  const access = coreDomainAccess(coreTargets, 'getWorkspaceMemorySummary')
  // legacy（本机不启用 Core）由主进程直接实现，不参与 Core 能力位判定。
  const blocked = coreDomainAccessBlocked(access)
  const [summary, setSummary] = React.useState<WorkspaceMemorySummary | null>(null)
  const [autoFiles, setAutoFiles] = React.useState<SkillFileNode[]>([])
  const [archiveFiles, setArchiveFiles] = React.useState<SkillFileNode[]>([])
  const [selected, setSelected] = React.useState<SelectedMemoryFile | null>(null)
  const [editText, setEditText] = React.useState('')
  const [loading, setLoading] = React.useState(!blocked)
  const [loadingFile, setLoadingFile] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set())
  const [isDirty, setIsDirty] = React.useState(false)
  const [viewMode, setViewMode] = React.useState<'preview' | 'edit'>('preview')
  const [initializing, setInitializing] = React.useState(false)
  const [historyRange, setHistoryRange] = React.useState<MemoryHistoryRange>('1m')
  const [backlinks, setBacklinks] = React.useState<MemoryBacklink[]>([])
  const [archiveSearchResults, setArchiveSearchResults] = React.useState<Array<{ relativePath: string; content: string }>>([])
  const [archiveSearching, setArchiveSearching] = React.useState(false)

  // 自动保存：用 ref 持有最新的编辑状态，供防抖定时器与"切换文件前 flush"复用，
  // 避免把 selected/editText 塞进一堆回调的依赖数组里。
  const saveStateRef = React.useRef<{ selected: SelectedMemoryFile | null; editText: string; isDirty: boolean }>({
    selected: null,
    editText: '',
    isDirty: false,
  })
  React.useEffect(() => {
    saveStateRef.current = { selected, editText, isDirty }
  }, [selected, editText, isDirty])
  const autoSaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const persistInFlightRef = React.useRef<Promise<void> | null>(null)
  React.useEffect(() => {
    const query = search.trim()
    if (!query) {
      setArchiveSearchResults([])
      return
    }
    let cancelled = false
    setArchiveSearching(true)
    const timer = setTimeout(() => {
      void window.electronAPI.searchMemoryArchive(workspaceSlug, query, 20).then((results) => {
        if (!cancelled) setArchiveSearchResults(results.map((result) => ({ relativePath: result.relativePath, content: result.content })))
      }).catch((err) => {
        if (!cancelled) toast.error(err instanceof Error ? err.message : '搜索记忆失败')
      }).finally(() => {
        if (!cancelled) setArchiveSearching(false)
      })
    }, 180)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [search, workspaceSlug])

  const historyRangeLabel = React.useMemo(
    () => MEMORY_HISTORY_RANGE_OPTIONS.find((option) => option.value === historyRange)?.label ?? '近 1 个月',
    [historyRange],
  )

  const refreshSummaryAndTree = React.useCallback(async (): Promise<WorkspaceMemorySummary> => {
    const [nextSummary, files, archive] = await Promise.all([
      window.electronAPI.getWorkspaceMemorySummary(workspaceSlug),
      window.electronAPI.listWorkspaceAutoMemoryFiles(workspaceSlug),
      window.electronAPI.listWorkspaceMemoryArchiveFiles(workspaceSlug),
    ])
    setSummary(nextSummary)
    setAutoFiles(files)
    setArchiveFiles(archive)
    return nextSummary
  }, [workspaceSlug])

  /** 底层写入：把指定内容写回目标文件并刷新摘要，供手动保存与自动保存复用 */
  const persistTarget = React.useCallback(async (target: SelectedMemoryFile, text: string): Promise<void> => {
    if (target.kind === 'claude') {
      await window.electronAPI.writeWorkspaceProfile(workspaceSlug, text)
    } else if (target.kind === 'archive') {
      await window.electronAPI.writeWorkspaceMemoryArchiveFile(workspaceSlug, target.relativePath, text)
    } else {
      await window.electronAPI.writeWorkspaceAutoMemoryFile(workspaceSlug, target.relativePath, text)
    }
    const nextSummary = await refreshSummaryAndTree()
    let nextAbsolute: string
    if (target.kind === 'claude') {
      nextAbsolute = nextSummary.workspaceProfile.path
    } else if (target.kind === 'archive') {
      nextAbsolute = joinArchivePath(nextSummary, target.relativePath)
    } else {
      nextAbsolute = autoMemoryPath(nextSummary, target.relativePath)
    }
    // 仅当用户仍停留在同一文件时才回写 absolutePath，避免覆盖已切换到别处的 selected
    setSelected((prev) => (prev && prev.kind === target.kind && prev.relativePath === target.relativePath
      ? { ...prev, absolutePath: nextAbsolute }
      : prev))
  }, [workspaceSlug, refreshSummaryAndTree])

  /**
   * 把待保存的脏内容立即刷盘（静默，失败才提示）。
   * showSaving=true 时（防抖自动保存路径）在保存按钮上展示 loading 动画并保证最短可见时长；
   * 切换文件/刷新/卸载前的 flush 传 false，保持即时不拖慢手感。
   */
  const flushPendingSave = React.useCallback(async (opts?: { showSaving?: boolean }): Promise<void> => {
    const showSaving = opts?.showSaving ?? false
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = null
    }
    if (persistInFlightRef.current) {
      await persistInFlightRef.current.catch(() => {})
    }
    const { selected: curSelected, editText: curText, isDirty: curDirty } = saveStateRef.current
    if (!curSelected || !curDirty) return
    setIsDirty(false)
    if (showSaving) setSaving(true)
    // 写入通常很快，saving 一闪而过看不到动画；自动保存时保证"保存中"至少显示一小段时间
    const startedAt = performance.now()
    try {
      const p = persistTarget(curSelected, curText)
      persistInFlightRef.current = p
      await p
    } catch (err) {
      console.error('[工作区记忆] 自动保存失败:', err)
      toast.error(err instanceof Error ? err.message : '自动保存失败')
      setIsDirty(true)
    } finally {
      persistInFlightRef.current = null
      if (showSaving) {
        const elapsed = performance.now() - startedAt
        const MIN_SAVING_MS = 450
        if (elapsed < MIN_SAVING_MS) {
          await new Promise((r) => setTimeout(r, MIN_SAVING_MS - elapsed))
        }
        setSaving(false)
      }
    }
  }, [persistTarget])

  const openClaude = React.useCallback(async (knownSummary?: WorkspaceMemorySummary): Promise<void> => {
    await flushPendingSave()
    setLoadingFile(true)
    try {
      const currentSummary = knownSummary ?? summary ?? await window.electronAPI.getWorkspaceMemorySummary(workspaceSlug)
      const file = await window.electronAPI.readWorkspaceProfile(workspaceSlug)
      const profileName = profileDisplayName(currentSummary)
      setSelected({
        kind: 'claude',
        relativePath: profileName,
        title: profileName,
        absolutePath: currentSummary.workspaceProfile.path,
      })
      setEditText(file.content ?? '')
      setIsDirty(false)
    } catch (err) {
      console.error('[工作区记忆] 读取工作区资料失败:', err)
      toast.error(err instanceof Error ? err.message : '读取工作区资料失败')
    } finally {
      setLoadingFile(false)
    }
  }, [summary, workspaceSlug, flushPendingSave])

  const openAutoFile = React.useCallback(async (relativePath: string, knownSummary?: WorkspaceMemorySummary): Promise<void> => {
    await flushPendingSave()
    setLoadingFile(true)
    try {
      const currentSummary = knownSummary ?? summary ?? await window.electronAPI.getWorkspaceMemorySummary(workspaceSlug)
      const file = await window.electronAPI.readWorkspaceAutoMemoryFile(workspaceSlug, relativePath)
      setSelected({
        kind: 'auto',
        relativePath: file.relativePath,
        title: file.relativePath,
        absolutePath: autoMemoryPath(currentSummary, file.relativePath),
      })
      setEditText(file.content ?? '')
      setIsDirty(false)
    } catch (err) {
      console.error('[工作区记忆] 读取 auto memory 文件失败:', err)
      toast.error(err instanceof Error ? err.message : '读取 auto memory 文件失败')
    } finally {
      setLoadingFile(false)
    }
  }, [summary, workspaceSlug, flushPendingSave])

  const openArchiveFile = React.useCallback(async (relativePath: string, knownSummary?: WorkspaceMemorySummary): Promise<void> => {
    await flushPendingSave()
    setLoadingFile(true)
    try {
      const currentSummary = knownSummary ?? summary ?? await window.electronAPI.getWorkspaceMemorySummary(workspaceSlug)
      const file = await window.electronAPI.readWorkspaceMemoryArchiveFile(workspaceSlug, relativePath)
      setSelected({
        kind: 'archive',
        relativePath: file.relativePath,
        title: file.relativePath,
        absolutePath: joinArchivePath(currentSummary, file.relativePath),
      })
      setEditText(file.content ?? '')
      setIsDirty(false)
    } catch (err) {
      console.error('[工作区记忆] 读取 memory-archive 文件失败:', err)
      toast.error(err instanceof Error ? err.message : '读取 memory-archive 文件失败')
    } finally {
      setLoadingFile(false)
    }
  }, [summary, workspaceSlug, flushPendingSave])

  const refresh = React.useCallback(async (): Promise<void> => {
    await flushPendingSave()
    setLoading(true)
    try {
      const nextSummary = await refreshSummaryAndTree()
      if (selected?.kind === 'auto') {
        await openAutoFile(selected.relativePath, nextSummary)
      } else if (selected?.kind === 'archive') {
        await openArchiveFile(selected.relativePath, nextSummary)
      } else {
        await openClaude(nextSummary)
      }
    } catch (err) {
      console.error('[工作区记忆] 刷新失败:', err)
      toast.error('刷新工作区记忆失败')
    } finally {
      setLoading(false)
    }
  }, [openAutoFile, openClaude, refreshSummaryAndTree, selected, flushPendingSave])

  /** 双链 [[...]] 点击：解析名称 → 打开命中的记忆文件 */
  const handleWikilinkClick = React.useCallback((name: string): void => {
    void (async () => {
      try {
        const target = await window.electronAPI.resolveMemoryWikilink(workspaceSlug, name)
        if (!target) {
          toast.error(`未找到记忆：${name}`)
          return
        }
        if (target.kind === 'archive') {
          await openArchiveFile(target.relativePath, summary ?? undefined)
        } else if (target.kind === 'auto') {
          await openAutoFile(target.relativePath, summary ?? undefined)
        } else {
          await openClaude(summary ?? undefined)
        }
      } catch (err) {
        console.error('[工作区记忆] 双链跳转失败:', err)
        toast.error(err instanceof Error ? err.message : '双链跳转失败')
      }
    })()
  }, [workspaceSlug, summary, openAutoFile, openArchiveFile, openClaude])

  /** 加载当前选中文件的反链 */
  React.useEffect(() => {
    let cancelled = false
    setBacklinks([])
    if (!selected || selected.kind === 'claude') return
    // 反链匹配名 = 当前文件 stem（文件名不含扩展）
    const currentStem = getFileBaseName(selected.relativePath).replace(/\.md$/i, '')
    if (!currentStem) return
    void (async () => {
      try {
        const links = await window.electronAPI.getMemoryBacklinks(workspaceSlug, selected.absolutePath, currentStem)
        if (!cancelled) setBacklinks(links)
      } catch (err) {
        console.error('[工作区记忆] 加载反链失败:', err)
      }
    })()
    return () => { cancelled = true }
  }, [selected?.kind, selected?.relativePath, selected?.absolutePath, workspaceSlug])

  React.useEffect(() => {
    let cancelled = false
    setSelected(null)
    setEditText('')
    setIsDirty(false)
    setExpanded(new Set())
    // 当前连接未开放工作区记忆（典型：配对到远程 Core 的只读身份）时不发请求，
    // 直接给出可读说明；请求本身会被主进程以能力位拒绝，变成一条误以为故障的错误。
    if (blocked) { setLoading(false); return }
    setLoading(true)
    void (async () => {
      try {
        const [nextSummary, files, archive, claudeFile] = await Promise.all([
          window.electronAPI.getWorkspaceMemorySummary(workspaceSlug),
          window.electronAPI.listWorkspaceAutoMemoryFiles(workspaceSlug),
          window.electronAPI.listWorkspaceMemoryArchiveFiles(workspaceSlug),
          window.electronAPI.readWorkspaceProfile(workspaceSlug),
        ])
        if (cancelled) return
        setSummary(nextSummary)
        setAutoFiles(files)
        setArchiveFiles(archive)
        const profileName = profileDisplayName(nextSummary)
        setSelected({
          kind: 'claude',
          relativePath: profileName,
          title: profileName,
          absolutePath: nextSummary.workspaceProfile.path,
        })
        setEditText(claudeFile.content ?? '')
        setIsDirty(false)
      } catch (err) {
        console.error('[工作区记忆] 加载失败:', err)
        toast.error('加载工作区记忆失败')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [access, blocked, workspaceSlug])

  // 防抖自动保存：编辑内容变脏后 800ms 内无新输入则自动保存（按钮显示 loading 动画）
  React.useEffect(() => {
    if (!selected || !isDirty || loadingFile) return
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
    autoSaveTimerRef.current = setTimeout(() => {
      void flushPendingSave({ showSaving: true })
    }, 800)
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current)
        autoSaveTimerRef.current = null
      }
    }
  }, [editText, selected, isDirty, loadingFile, flushPendingSave])

  // 组件卸载（如切走 Tab）时，把未保存内容刷盘，防止编辑丢失
  React.useEffect(() => {
    return () => {
      void flushPendingSave()
    }
  }, [flushPendingSave])

  const handleSave = async (): Promise<void> => {
    if (!selected) return
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = null
    }
    setSaving(true)
    try {
      setIsDirty(false)
      await persistTarget(selected, editText)
      toast.success('记忆文件已保存')
    } catch (err) {
      console.error('[工作区记忆] 保存失败:', err)
      toast.error(err instanceof Error ? err.message : '保存失败')
      setIsDirty(true)
    } finally {
      setSaving(false)
    }
  }

  const handleInitializeMemory = async (): Promise<void> => {
    if (initializing || !summary) return
    setInitializing(true)
    try {
      const sessionId = await createAgent()
      if (!sessionId) {
        toast.error('创建 Agent 会话失败')
        return
      }
      // 初始化提示词写入真实落盘目标（Profer 资料 / Profer Memory），不再写死旧 Claude 路径。
      const profileName = profileDisplayName(summary)
      setPendingPrompt({
        sessionId,
        message: buildWorkspaceMemoryInitPrompt(historyRange, {
          profilePath: summary.workspaceProfile.path,
          profileName,
          autoMemoryDir: summary.autoMemory.directory,
        }),
      })
      toast.success('已创建工作区记忆初始化会话')
    } catch (err) {
      console.error('[工作区记忆] 创建初始化会话失败:', err)
      toast.error(err instanceof Error ? err.message : '创建初始化会话失败')
    } finally {
      setInitializing(false)
    }
  }

  // 顶部搜索框统一搜索 archive 正文；文件树始终完整展示，避免文件名筛选与正文检索产生双重语义。
  const visibleAutoFiles = React.useMemo(
    () => withVirtualMemoryIndex(autoFiles),
    [autoFiles],
  )

  const visibleArchiveFiles = React.useMemo(
    () => archiveFiles,
    [archiveFiles],
  )

  // 连接未开放该领域操作（配对只读身份）或尚未连接：给说明而不是无限加载或错误弹窗。
  if (blocked) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-24 text-center text-sm text-muted-foreground">
        <FileText size={18} className="text-muted-foreground/50" />
        <p>{coreDomainAccessMessage(access, '查看工作区记忆') ?? '当前连接暂不能查看工作区记忆'}</p>
      </div>
    )
  }

  if (loading || !summary) {
    return (
      <div className="flex items-center justify-center gap-2 py-24 text-sm text-muted-foreground">
        <Loader2 size={15} className="animate-spin" />
        加载工作区记忆...
      </div>
    )
  }

  return (
    /* 整页只有一块面板，直接撑满可用高度；标题/统计都不再占版面。 */
    <section className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-surface-border/50 bg-surface-raised shadow-sm">
        <div className="flex min-h-0 flex-1 flex-col min-[900px]:flex-row">
          <div className="flex min-h-0 flex-col border-b border-surface-border/50 min-[900px]:w-[240px] min-[900px]:shrink-0 min-[900px]:border-b-0 min-[900px]:border-r">
            <div className="flex items-center justify-between gap-2 border-b border-surface-border/50 px-3 py-2.5">
              <div className="text-[13px] font-medium text-foreground/80">记忆文件</div>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="刷新记忆文件列表"
                    onClick={() => void refresh()}
                    className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <RefreshCw size={14} />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom">刷新列表</TooltipContent>
              </Tooltip>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              <FileButton
                active={selected?.kind === 'claude'}
                icon={<FileText size={14} />}
                label={profileDisplayName(summary)}
                meta="Profer 工作区资料（旧 CLAUDE.md 仅只读兼容）"
                onClick={() => void openClaude(summary)}
              />
              <div className="mt-4 flex items-center gap-1.5 px-2 pb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground/60">
                <span>Auto Memory</span>
                <span className="tabular-nums">{visibleAutoFiles.length}</span>
                <span className="h-px flex-1 bg-surface-border/60" />
              </div>
              <div className="space-y-0.5">
                {visibleAutoFiles.length === 0 ? (
                  <div className="px-2 py-6 text-center text-xs text-muted-foreground">没有匹配的记忆文件</div>
                ) : (
                  visibleAutoFiles.map((node) => (
                    <MemoryTreeNode
                      key={node.relativePath}
                      node={node}
                      level={0}
                      selectedPath={selected?.kind === 'auto' ? selected.relativePath : null}
                      expanded={expanded}
                      onToggle={(path) => {
                        setExpanded((prev) => {
                          const next = new Set(prev)
                          if (next.has(path)) next.delete(path)
                          else next.add(path)
                          return next
                        })
                      }}
                      onOpen={(path) => void openAutoFile(path, summary)}
                    />
                  ))
                )}
              </div>
              <div className="mt-4 flex items-center gap-1.5 px-2 pb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground/60">
                <span>Memory Archive</span>
                <span className="tabular-nums">{visibleArchiveFiles.length}</span>
                <span className="h-px flex-1 bg-surface-border/60" />
              </div>
              {visibleArchiveFiles.length === 0 ? (
                <div className="px-2 py-6 text-center text-xs text-muted-foreground">暂无主题记忆文件</div>
              ) : (
                <div className="space-y-0.5">
                  {visibleArchiveFiles.map((node) => (
                    <MemoryTreeNode
                      key={node.relativePath}
                      node={node}
                      level={0}
                      selectedPath={selected?.kind === 'archive' ? selected.relativePath : null}
                      expanded={expanded}
                      onToggle={(path) => {
                        setExpanded((prev) => {
                          const next = new Set(prev)
                          if (next.has(path)) next.delete(path)
                          else next.add(path)
                          return next
                        })
                      }}
                      onOpen={(path) => void openArchiveFile(path, summary)}
                    />
                  ))}
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5 border-t border-surface-border/50 p-2">
              <Select value={historyRange} onValueChange={(value) => setHistoryRange(value as MemoryHistoryRange)} disabled={initializing}>
                <SelectTrigger className="h-8 flex-1 text-xs" aria-label="生成记忆的历史范围"><SelectValue /></SelectTrigger>
                <SelectContent>{MEMORY_HISTORY_RANGE_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
              </Select>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button size="sm" className="shrink-0" onClick={handleInitializeMemory} disabled={initializing}>
                    <Sparkles size={13} className="mr-1.5" />{initializing ? '生成中...' : '生成记忆'}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">从历史会话生成并更新工作区记忆（{historyRangeLabel}）</TooltipContent>
              </Tooltip>
            </div>
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-surface-border/50 px-3 py-2.5 sm:px-4">
              <div className="flex min-w-0 items-center gap-2">
                <FileText size={14} className="shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-foreground">
                      {search.trim() ? '正文搜索结果' : (selected?.title ?? '未选择文件')}
                    </span>
                    {isDirty && (
                      <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                        未保存
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground/80" title={selected?.absolutePath}>
                    {search.trim()
                      ? `「${search.trim()}」`
                      : (selected ? shortDisplayPath(selected.absolutePath) : '')}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {selected && (
                  <div className="flex items-center gap-0.5 rounded-lg bg-foreground/[0.05] p-0.5">
                    <button
                      type="button"
                      aria-pressed={viewMode === 'preview'}
                      aria-label="预览模式"
                      onClick={() => setViewMode('preview')}
                      className={cn(
                        'flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                        viewMode === 'preview' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <Eye size={13} />
                      预览
                    </button>
                    <button
                      type="button"
                      aria-pressed={viewMode === 'edit'}
                      aria-label="编辑模式"
                      onClick={() => setViewMode('edit')}
                      className={cn(
                        'flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                        viewMode === 'edit' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <Code2 size={13} />
                      编辑
                    </button>
                  </div>
                )}
                {selected && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="text-muted-foreground"
                        aria-label="在文件夹中显示"
                        onClick={() => window.electronAPI.showItemInFolder(selected.absolutePath)}
                      >
                        <FolderOpen size={14} />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">在文件夹中显示</TooltipContent>
                  </Tooltip>
                )}
                {selected && (
                  <DefaultAppOpenButton
                    filePath={selected.absolutePath}
                    // SYSTEM_OPEN_FILE 采用默认拒绝策略；记忆文件不属于会话目录，
                    // 必须显式携带工作区授权上下文，否则按钮可渲染但主进程会静默拒绝打开。
                    access={{ workspaceSlug }}
                    variant="labeled"
                    className="h-8 max-w-[150px] border border-border/60 bg-background px-2 shadow-sm"
                  />
                )}
                {selected && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button size="sm" onClick={handleSave} disabled={!selected || saving || loadingFile}>
                        {saving ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <Save size={14} className="mr-1.5" />}
                        {saving ? '保存中...' : '保存'}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">编辑后会自动保存，也可点此立即保存</TooltipContent>
                  </Tooltip>
                )}
              </div>
            </div>
            {search.trim() ? (
              <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
                <div className="mb-3 flex items-center gap-2 text-sm font-medium text-foreground">
                  <Search size={15} className="text-muted-foreground" />
                  正文搜索结果
                  <span className="text-xs font-normal text-muted-foreground">{archiveSearching ? '搜索中...' : `${archiveSearchResults.length} 条`}</span>
                </div>
                {archiveSearching ? (
                  <div className="flex h-36 items-center justify-center text-sm text-muted-foreground">搜索记忆中...</div>
                ) : archiveSearchResults.length === 0 ? (
                  <div className="flex h-36 items-center justify-center rounded-lg border border-dashed border-border/70 text-sm text-muted-foreground">没有命中的主题正文</div>
                ) : (
                  <div className="space-y-1.5">
                    {archiveSearchResults.map((result) => (
                      <button key={result.relativePath} type="button" onClick={() => void openArchiveFile(result.relativePath, summary)} className="block w-full rounded-lg border border-border/50 px-3 py-2.5 text-left transition-colors hover:border-primary/30 hover:bg-accent/50">
                        <div className="truncate text-[13px] font-medium text-foreground">{result.relativePath}</div>
                        <div className="mt-1 line-clamp-3 text-xs leading-relaxed text-muted-foreground">{result.content}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : loadingFile ? (
              <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">读取文件中...</div>
            ) : selected && viewMode === 'edit' ? (
              <textarea
                value={editText}
                onChange={(event) => {
                  setIsDirty(true)
                  setEditText(event.target.value)
                }}
                spellCheck={false}
                className="min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-[13px] leading-6 text-foreground outline-none placeholder:text-muted-foreground"
                placeholder={selected.kind === 'claude'
                  ? '# 项目指令\n\n写下未来 Agent 必须知道的项目规范、命令和决策。'
                  : '# MEMORY\n\n写下稳定、可复用的自动记忆索引。'}
              />
            ) : selected ? (
              <div className="min-h-0 flex-1 overflow-y-auto p-5">
                <WikilinkClickProvider onClick={handleWikilinkClick}>
                  {editText.trim() ? (
                    <MessageResponse
                      className="text-[14px] prose-headings:scroll-mt-4"
                      basePath={dirnameOf(selected.absolutePath)}
                      remarkPlugins={[remarkWikilinks]}
                    >
                      {editText}
                    </MessageResponse>
                  ) : (
                    <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 px-6 text-center">
                      <div className="text-sm text-muted-foreground">还没有内容</div>
                      <Button size="sm" variant="outline" onClick={() => setViewMode('edit')}>
                        <Code2 size={14} className="mr-1.5" />
                        开始编辑
                      </Button>
                    </div>
                  )}
                </WikilinkClickProvider>
                {backlinks.length > 0 && (
                  <div className="mt-5 border-t border-border/60 pt-4">
                    <div className="mb-2 px-2 pb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground/70">
                      被引用自
                    </div>
                    <div className="space-y-1">
                      {backlinks.map((link) => (
                        <button
                          key={link.absolutePath}
                          type="button"
                          onClick={() => {
                            if (link.kind === 'archive') void openArchiveFile(link.relativePath, summary ?? undefined)
                            else void openAutoFile(link.relativePath, summary ?? undefined)
                          }}
                          className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[13px] text-foreground/80 transition-colors hover:bg-accent/60"
                        >
                          <FileText size={13} className="shrink-0 text-muted-foreground" />
                          <span className="min-w-0 flex-1 truncate">{link.name}</span>
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {link.kind === 'archive' ? 'Memory Archive' : 'Auto Memory'}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
                <div className="text-[13px] text-muted-foreground">还没有打开文件</div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void openAutoFile(AUTO_MEMORY_INDEX, summary)}
                >
                  打开 MEMORY.md
                </Button>
              </div>
            )}
          </div>
        </div>
    </section>
  )
}

function FileButton({
  active,
  icon,
  label,
  meta,
  onClick,
}: {
  active: boolean
  icon: React.ReactNode
  label: string
  meta?: string
  onClick: () => void
}): React.ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        active ? 'bg-accent text-accent-foreground' : 'text-foreground/80 hover:bg-accent/60',
      )}
    >
      <span className="shrink-0 text-muted-foreground">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {meta && <span className="truncate text-[11px] text-muted-foreground">{meta}</span>}
    </button>
  )
}

function MemoryTreeNode({
  node,
  level,
  selectedPath,
  expanded,
  onToggle,
  onOpen,
}: {
  node: SkillFileNode
  level: number
  selectedPath: string | null
  expanded: Set<string>
  onToggle: (path: string) => void
  onOpen: (path: string) => void
}): React.ReactElement {
  const isDirectory = node.type === 'directory'
  const isExpanded = expanded.has(node.relativePath)
  const isActive = selectedPath === node.relativePath
  const paddingLeft = 8 + level * 14

  return (
    <div>
      <button
        type="button"
        onClick={() => isDirectory ? onToggle(node.relativePath) : onOpen(node.relativePath)}
        className={cn(
          'flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
          isActive ? 'bg-accent text-accent-foreground' : 'text-foreground/80 hover:bg-accent/60',
        )}
        style={{ paddingLeft }}
      >
        {isDirectory ? (
          isExpanded ? <ChevronDown size={13} className="shrink-0 text-muted-foreground" /> : <ChevronRight size={13} className="shrink-0 text-muted-foreground" />
        ) : (
          <FileText size={13} className="shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate">{node.name}</span>
        {!isDirectory && node.size != null && (
          <span className="shrink-0 text-[10px] text-muted-foreground/75">{formatBytes(node.size)}</span>
        )}
      </button>
      {isDirectory && isExpanded && node.children && (
        <div className="space-y-0.5">
          {node.children.map((child) => (
            <MemoryTreeNode
              key={child.relativePath}
              node={child}
              level={level + 1}
              selectedPath={selectedPath}
              expanded={expanded}
              onToggle={onToggle}
              onOpen={onOpen}
            />
          ))}
        </div>
      )}
    </div>
  )
}
