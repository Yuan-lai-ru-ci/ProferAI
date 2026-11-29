import { isAbsolute, join, relative, resolve } from 'node:path'
import type { AgentSessionMeta } from '@profer/shared'
import type { AgentRuntimeQuery } from '@profer/agent-runtime'
import type { PiAgentQueryOptions } from '@profer/agent-provider-pi'
import { createSessionStorePaths, WorkspaceShadowRepository, createGitRunner, diffShadowCommits, buildShadowTurnAttribution, appendShadowTurnAttribution, type ShadowTurnEvidenceItem, type ShadowTurnDiagnostics } from '@profer/session-store'
import type { CoreConfig } from './config'
import type { CoreAgentRuntime } from './runtime'
import { loadPiRewindTracker, persistPiRewindTracker } from './native-rewind-pi'
import { coreWorkspacePrimaryRoot, coreWorkspaceShadowExcludes, coreWorkspaceShadowRoots } from './workspace-shadow-policy'

/**
 * 能精确定位到单个文件的跳过原因。
 *
 * 只有这些可以「逐条标记」：树里看不到该路径不等于被删。
 * 目录不可读/超总量截断无法枚举缺失路径，只能整轮 partial 兜底。
 */
const FILE_LEVEL_SKIP_REASONS = new Set(['file-too-large', 'not-regular-file', 'symlink'])

/** 聚合采集 root 的 skipped/partial，供归属记录诊断与逐条标记用。 */
export function captureDiagnostics(roots: ReadonlyArray<{
  rootId: string
  skipped?: ReadonlyArray<{ path: string; reason: string }>
  partial?: boolean
}>): {
  /** 整轮不可信（根级不可读、超总量截断）。文件级超限不算。 */
  capturePartial: boolean
  /** 可逐条标记的文件级跳过。 */
  fileSkips: Array<{ path: string; reason: string }>
  skippedFiles: number
  skippedReasons: Record<string, number>
} {
  let capturePartial = false
  let skippedFiles = 0
  const fileSkips: Array<{ path: string; reason: string }> = []
  const skippedReasons: Record<string, number> = {}
  for (const root of roots) {
    const skipped = root.skipped ?? []
    const explainedByFiles = skipped.length > 0 && skipped.every(entry => FILE_LEVEL_SKIP_REASONS.has(normalizeSkipReason(entry.reason)))
    // 根 partial 但所有跳过都能落到具体文件 → 交给逐条标记；否则整轮不可信。
    if (root.partial && !explainedByFiles) capturePartial = true
    for (const entry of skipped) {
      skippedFiles += 1
      const reason = normalizeSkipReason(entry.reason)
      skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1
      if (FILE_LEVEL_SKIP_REASONS.has(reason) && entry.path.startsWith(`${root.rootId}/`)) {
        fileSkips.push({ path: entry.path, reason: entry.reason })
      } else {
        // 定位不到具体文件（目录不可读等）：无法逐条标记，整轮保守处理。
        capturePartial = true
      }
    }
  }
  return { capturePartial, fileSkips, skippedFiles, skippedReasons }
}

function normalizeSkipReason(reason: string): string {
  // `unreadable: EACCES` 之类聚到同一类，否则每个错误码都成了新分类。
  return reason.split(':')[0]?.trim() || reason
}

function describeFailure(error: unknown): { code?: string; message: string } {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code
    return { ...(typeof code === 'string' && code ? { code } : {}), message: error.message }
  }
  return { message: String(error) }
}

/** 每次 prepareRun 对应一个实际 run；finalize 必须在 provider 终态后调用。 */
export function createCoreRewindRuntime(config: CoreConfig, runtime: CoreAgentRuntime) {
  const paths = createSessionStorePaths(config.configDir)
  return {
    async prepareRun(session: AgentSessionMeta, query: AgentRuntimeQuery, cwd: string) {
      const workspace = runtime.workspaces.list().find(item => item.id === session.workspaceId)
      if (!workspace) throw new Error('回退证据缺少所属工作区')
      const turnId = query.context?.trigger.id
      if (!turnId) throw new Error('运行缺少稳定用户消息身份')
      const startedAt = Date.now()
      const primary = coreWorkspacePrimaryRoot(config, workspace)
      // 采集与回退校验共用同一个根集合（主根 + 工作区级/会话级附加目录）。
      const roots = coreWorkspaceShadowRoots(config, workspace, session.attachedDirectories ?? [])
      const shadowDir = join(config.configDir, 'workspace-shadow', workspace.id)
      const repoDir = join(shadowDir, 'repo.git')
      const repository = await WorkspaceShadowRepository.open({ workspaceId: workspace.id, repoDir, journalPath: join(shadowDir, 'journal.json'), gitPath: 'git', excludeAbsolutePaths: () => coreWorkspaceShadowExcludes({ configDir: config.configDir, primary, storageMode: workspace.storageMode, shadowDir }) })
      const before = await repository.capture({ reason: 'turn-before', roots })
      if (!before.ok) throw new Error(`回退证据开始快照失败: ${before.error}`)
      const evidence: ShadowTurnEvidenceItem[] = []
      let queue: Promise<void> = Promise.resolve()
      const failures: unknown[] = []
      const serial = (action: () => Promise<void>) => { const result = queue.then(action); queue = result.catch(error => { failures.push(error) }); return result }
      const trackerFile = join(paths.rewindDir, session.id, 'pi-tracker.json')
      const scope = (path: string) => {
        const absolute = resolve(cwd, path)
        for (const root of roots) { const rel = relative(root.rootPath, absolute); if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return { rootId: root.rootId, relativePath: rel, coverage: root.kind === 'project' ? 'project' as const : 'managed' as const } }
        throw new Error('写入证据路径越出当前运行授权根')
      }
      const pi: Pick<PiAgentQueryOptions, 'metadata' | 'onRewindTurn' | 'onFileMutation'> = {
        metadata: { rewindTurnId: turnId },
        onRewindTurn: event => serial(async () => {
          const tracker = await loadPiRewindTracker(trackerFile, session.id)
          if (event.phase === 'begin') tracker.beginTurn(event.turnId, event.timestamp)
          else if (event.phase === 'complete') tracker.completeTurn(event.turnId, event.terminalEntryId, event.timestamp)
          else tracker.failTurn(event.turnId, event.timestamp)
          await persistPiRewindTracker(trackerFile, tracker)
        }),
        onFileMutation: fact => serial(async () => {
          // 只校路径是否在授权根内；前后内容不再备份——
          // 内容统一以 git 树里的 blob 为准，避免同一份内容存两遍。
          scope(fact.path)
          evidence.push({
            seq: evidence.length + 1,
            toolUseId: fact.toolCallId,
            path: resolve(cwd, fact.path),
            source: fact.source,
            ...(fact.before ? { beforeExisted: fact.before.kind === 'file' } : {}),
          })
        }),
      }
      let finalization: Promise<void> | undefined
      return { pi, claude: { enableFileCheckpointing: true }, finalize: (options: { failed?: boolean } = {}) => finalization ??= (async () => {
        await queue
        const tracker = await loadPiRewindTracker(trackerFile, session.id)
        if (session.agentRuntime === 'pi' && options.failed) { tracker.failTurn(turnId); await persistPiRewindTracker(trackerFile, tracker) }
        const after = await repository.capture({ reason: 'turn-after', roots })
        if (!after.ok) throw new Error(`回退证据结束快照失败: ${after.error}`)
        const diff = await diffShadowCommits(createGitRunner({ gitPath: 'git' }), repoDir, before.commitId, after.commitId)
        if (!diff.ok) throw new Error(diff.error)
        const capture = captureDiagnostics([...before.roots, ...after.roots])
        const evidenceFailures = failures.map(describeFailure)
        const diagnostics: ShadowTurnDiagnostics = {
          ...(evidenceFailures.length > 0 ? {
            evidenceFailures: evidenceFailures.slice(0, 5),
            evidenceFailureCount: evidenceFailures.length,
          } : {}),
          ...(capture.capturePartial ? { capturePartial: true } : {}),
          ...(capture.skippedFiles > 0 ? { skippedFiles: capture.skippedFiles, skippedReasons: capture.skippedReasons } : {}),
        }
        // 只有「无法定位到具体文件」的采集缺失才让整轮 partial；
        // 文件级超限由 fileSkips 逐条标记，不能因此冻结整轮的文件撤销。
        const partial = !!options.failed || evidenceFailures.length > 0 || capture.capturePartial
        const notes: string[] = []
        if (options.failed) notes.push('本轮运行未正常结束')
        if (evidenceFailures.length > 0) {
          const first = evidenceFailures[0]!
          notes.push(`写入证据持久化失败 ${evidenceFailures.length} 次（首个：${first.code ? `${first.code} ` : ''}${first.message.slice(0, 120)}）`)
        }
        if (capture.capturePartial) {
          const top = Object.entries(capture.skippedReasons).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([reason, count]) => `${reason}×${count}`).join('，')
          notes.push(`快照不完整：跳过 ${capture.skippedFiles} 个文件${top ? `（${top}）` : ''}`)
        } else if (capture.fileSkips.length > 0) {
          notes.push(`${capture.fileSkips.length} 个文件超出采集限制，相关条目不参与回退`)
        }
        appendShadowTurnAttribution(shadowDir, buildShadowTurnAttribution({ workspaceId: workspace.id, sessionId: session.id, turnId, runtime: session.agentRuntime ?? query.runtime, beforeCommitId: before.commitId, afterCommitId: after.commitId, roots, evidence, diff: diff.entries, startedAt, endedAt: Date.now(), beforeTreeSha: before.treeSha, afterTreeSha: after.treeSha, partial, ...(capture.fileSkips.length > 0 ? { skipped: capture.fileSkips } : {}), ...(notes.length > 0 ? { note: notes.join('；') } : {}), ...(Object.keys(diagnostics).length > 0 ? { diagnostics } : {}) }))
      })() }
    },
  }
}
