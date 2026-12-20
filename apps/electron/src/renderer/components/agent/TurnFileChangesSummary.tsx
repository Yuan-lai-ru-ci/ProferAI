/**
 * TurnFileChangesSummary — Turn 底部文件改动汇总
 *
 * 数据源是主进程的「受控写入账本」：Pi 的 write/edit 在落盘后上报路径，
 * Bash 通过执行前后目录快照兜底；主进程把这些事实挂到对应 tool_result block 的
 * `proferFileChanges` 上，随消息一起落盘。
 *
 * 渲染层不再从命令文本推断路径——那正是过去产生 `<meta>` / `%{http_code}` /
 * `=` 这类假 chip 的根因。每次调用没有账本字段时，只回退到 Edit/Write 的
 * tool_use 参数；是否回退按 tool_use_id 判断，不能因为一条账本记录就丢掉整轮的其他修改。
 * Bash 命令文本始终不参与推断，避免生成假路径 chip。
 *
 * 子代理（Agent/Task）的修改也会冒泡到此处——因为 SDK 的子代理 assistant
 * 消息同样存在于 turn.turnMessages 中（通过 parent_tool_use_id 关联）。
 *
 * placement=current 的独立执行会话通过派工结果关联到发起回合，单独订阅其历史和实时消息。
 *
 * 文件 chip 直接复用 FilePathChip（与 Agent 消息中的渲染完全一致）。
 *
 * 仅排除内部目录，普通报告、截图等即使写入会话目录也可供用户查看。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { agentMessageRefreshAtom, agentSessionsAtom, liveMessagesAtomFamily } from '@/atoms/agent-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { turnDelegationIds } from '@/lib/current-delegation-projection'
import { isInternalChipPath } from '@profer/shared'
import type {
  SDKMessage,
  SDKAssistantMessage,
  SDKUserMessage,
  SDKToolUseBlock,
  SDKToolResultBlock,
} from '@profer/shared'
import { FilePathChip } from '@/components/ai-elements/file-path-chip'
import { getFileBaseName, isAbsoluteFilePath, normalizeFilePathSegments, resolveRelativeToAbsolute } from '@/lib/file-utils'

// Claude Code 用 Edit/Write/...；Pi runtime 内置工具名是小写 edit/write/...。
// 两套名字都要收进来，否则 Pi 会话的文件改动汇总永远是空的。
const MUTATING_TOOLS = new Set([
  'Edit', 'Write', 'MultiEdit', 'NotebookEdit',
  'edit', 'write', 'multi_edit', 'multiEdit', 'notebook_edit', 'notebookEdit',
])

/**
 * 本轮实际触及的文件：除改动类工具外也纳入 Read，供正文中裸文件名补全绝对路径。
 * Grep/Glob 的命中文件只存在于结果文本中，无法安全地归入此映射。
 */
const READ_TOOLS = new Set(['Read', 'read'])
const TOUCHED_TOOLS = new Set([...MUTATING_TOOLS, ...READ_TOOLS])

/** 主进程挂在 tool_result block 上的写入事实。 */
interface ProferFileChange {
  path: string
  source: string
}

function getFilePath(toolName: string, input: Record<string, unknown>): string | null {
  if (toolName === 'NotebookEdit' || toolName === 'notebook_edit' || toolName === 'notebookEdit') {
    const fp = input.notebook_path ?? input.notebookPath ?? input.path
    return typeof fp === 'string' ? fp : null
  }
  const fp = input.file_path ?? input.filePath ?? input.path
  return typeof fp === 'string' ? fp : null
}

/**
 * 读取主进程账本：本轮每个 tool_result 上挂的写入事实。
 *
 * 按 turnMessages 顺序去重，保留首次出现的位置，避免同一文件被多次编辑时
 * chip 重复。
 */
export function collectAuthoritativeFileChanges(turnMessages: SDKMessage[]): string[] {
  const paths = new Set<string>()
  function append(changes?: ProferFileChange[]): void {
    if (!Array.isArray(changes)) return
    for (const change of changes) {
      if (typeof change?.path === 'string' && change.path.trim()) paths.add(change.path)
    }
  }
  for (const msg of turnMessages) {
    append((msg as SDKMessage & { proferFileChanges?: ProferFileChange[] }).proferFileChanges)
    if (msg.type !== 'user') continue
    const blocks = (msg as SDKUserMessage).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block.type === 'tool_result') append((block as SDKToolResultBlock & { proferFileChanges?: ProferFileChange[] }).proferFileChanges)
    }
  }
  return [...paths]
}

function collectFilePaths(
  turnMessages: SDKMessage[],
  tools: Set<string> = MUTATING_TOOLS,
  coveredToolUseIds: ReadonlySet<string> = new Set(),
): string[] {
  const failed = new Set<string>()
  for (const msg of turnMessages) {
    if (msg.type !== 'user') continue
    const blocks = (msg as SDKUserMessage).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block.type !== 'tool_result') continue
      const rb = block as SDKToolResultBlock
      if (rb.is_error === true) failed.add(rb.tool_use_id)
    }
  }

  const seen = new Set<string>()
  const paths: string[] = []
  for (const msg of turnMessages) {
    if (msg.type !== 'assistant') continue
    const blocks = (msg as SDKAssistantMessage).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block.type !== 'tool_use') continue
      const tu = block as SDKToolUseBlock
      if (failed.has(tu.id) || coveredToolUseIds.has(tu.id)) continue
      if (!tools.has(tu.name)) continue

      const filePath = getFilePath(tu.name, tu.input as Record<string, unknown>)
      if (!filePath || seen.has(filePath)) continue
      seen.add(filePath)
      paths.push(filePath)
    }
  }
  return paths
}

/**
 * 本轮修改类工具触及的文件（按出现顺序去重，失败调用已排除）。
 *
 * 每次调用优先用主进程账本；仅未被账本覆盖的 Edit/Write 回退到 tool_use 参数。
 * 空账本同样表示该调用已覆盖，不能把未发生的写入从参数重新补回。
 */
export function collectModifiedFilePaths(turnMessages: SDKMessage[]): string[] {
  const coveredToolUseIds = new Set<string>()
  for (const msg of turnMessages) {
    if (msg.type !== 'user') continue
    const blocks = (msg as SDKUserMessage).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block.type !== 'tool_result') continue
      const result = block as SDKToolResultBlock & { proferFileChanges?: ProferFileChange[] }
      if (Array.isArray(result.proferFileChanges)) coveredToolUseIds.add(result.tool_use_id)
    }
  }
  return [...new Set([
    ...collectAuthoritativeFileChanges(turnMessages),
    ...collectFilePaths(turnMessages, MUTATING_TOOLS, coveredToolUseIds),
  ])]
}

/**
 * 构建「文件名 → 绝对路径」映射，供 Assistant turn 正文的行内文件引用使用。
 * 同名文件无法仅凭裸文件名区分，因此直接剔除，维持既有 basePaths 降级解析，避免误预览。
 */
export function buildTurnFileNameMap(turnMessages: SDKMessage[]): Map<string, string> {
  const paths = collectFilePaths(turnMessages, TOUCHED_TOOLS)
  const map = new Map<string, string>()
  const conflicted = new Set<string>()

  for (const filePath of paths) {
    const filename = getFileBaseName(filePath)
    if (conflicted.has(filename)) continue

    const existing = map.get(filename)
    if (existing && existing !== filePath) {
      map.delete(filename)
      conflicted.add(filename)
      continue
    }
    map.set(filename, filePath)
  }

  return map
}

export interface TurnFileChangesSummaryProps {
  sessionId?: string
  turnMessages: SDKMessage[]
  /** 相对路径解析基准（UI 根：managed = 会话目录，project = 项目根） */
  basePath?: string
  /** 内部目录判定基准（storageDir），与相对路径基准不同。 */
  draftRoot?: string
}

export function resolveVisibleFileChanges(
  paths: readonly string[],
  draftRoot?: string,
  basePath?: string,
): string[] {
  const visible = new Map<string, string>()
  for (const path of paths) {
    const resolved = !isAbsoluteFilePath(path) && basePath ? resolveRelativeToAbsolute(path, [basePath]) : path
    const normalized = normalizeFilePathSegments(resolved)
    if (!normalized || isInternalChipPath(normalized, draftRoot)) continue
    const canonical = normalized.replaceAll('\\', '/')
    const key = /^(?:[A-Za-z]:\/|\/\/)/.test(canonical) ? canonical.toLowerCase() : canonical
    if (!visible.has(key)) visible.set(key, normalized)
  }
  return [...visible.values()]
}

export function delegatedFilePaths(history: SDKMessage[], live: SDKMessage[], draftRoot?: string, basePath?: string): string[] {
  return resolveVisibleFileChanges(collectModifiedFilePaths([...history, ...live]), draftRoot, basePath)
}

/** 子会话读取与实时订阅按执行 ID 隔离。只向父汇总发布路径。 */
function DelegatedPaths({ id, publish }: { id: string; publish: (id: string, paths: string[]) => void }) {
  const target = useAtomValue(coreTargetsAtom)
  const selected = target.targets.find(item => item.id === target.currentId)
  const session = useAtomValue(agentSessionsAtom).find(item => item.id === id)
  const refresh = useAtomValue(agentMessageRefreshAtom).get(id)
  const live = useAtomValue(liveMessagesAtomFamily(id))
  const [history, setHistory] = React.useState<SDKMessage[]>([])
  const [basePath, setBasePath] = React.useState<string>()
  const [draftRoot, setDraftRoot] = React.useState<string>()
  React.useEffect(() => {
    let active = true
    if (session?.workspaceId) void window.electronAPI.getAgentSessionPath(session.workspaceId, id)
      .then(root => { if (active) setBasePath(root ?? undefined) }).catch(() => {})
    if (session?.workspaceId) void window.electronAPI.getAgentSessionStoragePath(session.workspaceId, id)
      .then(root => { if (active) setDraftRoot(root ?? undefined) }).catch(() => {})
    return () => { active = false }
  }, [id, session?.workspaceId])
  React.useEffect(() => {
    let active = true
    if (selected?.status === 'connected' || selected?.executionOwner === 'legacy') {
      void window.electronAPI.getAgentSessionSDKMessages(id).then(messages => {
        if (active) setHistory(messages)
      }).catch(() => {})
    }
    return () => { active = false }
  }, [id, refresh, session?.delegationStatus, target.currentId, target.generation, selected?.status, selected?.executionOwner])
  React.useEffect(() => {
    publish(id, delegatedFilePaths(history, live, draftRoot, basePath).filter(isAbsoluteFilePath))
  }, [id, publish, history, live, draftRoot, basePath])
  return null
}

export function TurnFileChangesSummary({
  sessionId,
  turnMessages,
  basePath,
  draftRoot,
}: TurnFileChangesSummaryProps): React.ReactElement | null {
  const paths = React.useMemo(() => collectModifiedFilePaths(turnMessages), [turnMessages])
  const ids = React.useMemo(() => sessionId ? turnDelegationIds(sessionId, turnMessages) : [], [sessionId, turnMessages])
  const [projected, setProjected] = React.useState<Map<string, string[]>>(() => new Map())
  const publish = React.useCallback((id: string, changes: string[]) => {
    setProjected(previous => new Map(previous).set(id, changes))
  }, [])
  const visiblePaths = resolveVisibleFileChanges([...paths, ...ids.flatMap(id => projected.get(id) ?? [])], draftRoot, basePath)

  return (
    <div className="file-changes-summary mt-3">
      {ids.map(id => <DelegatedPaths key={id} id={id} publish={publish} />)}
      <div className="pt-3 border-t-2 border-dashed border-border/60">
        {visiblePaths.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {visiblePaths.map((filePath) => (
              <FilePathChip key={filePath} filePath={filePath} basePath={basePath} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
