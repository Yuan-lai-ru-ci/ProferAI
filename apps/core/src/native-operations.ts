import { createAgentRunContext } from '@profer/agent-runtime'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AgentSessionMeta, SDKMessage, PrepareRewindPlanInput, RefineRewindPlanInput, ExecuteRewindPlanInput, UndoRewindInput, SubmitAfterRewindInput } from '@profer/shared'
import { createRewindStore, createSessionStorePaths, registerOwnedSessionLayout, sessionGraphPath, sessionHarnessPath, WorkspaceShadowRepository, deriveAttachedRootId, normalizeShadowRoots } from '@profer/session-store'
import { buildGraphFromEvents, parseEventsFromJsonl, generateSummary, serializeEvent, type GraphEvent } from '../../../packages/project-core/src/index'
import { replacePiNativeTranscript, preparePiNativeRewind } from '@profer/agent-provider-pi'
import type { CoreConfig } from './config'
import type { CoreAgentPayloadHost } from './core-agent-payload-host'
import type { CoreAgentRuntime } from './runtime'
import { createCoreNativeSessionPorts } from './native-session-store'
import { nativeSessionRevision } from './native-session-service'
import { createCoreRewindService } from './native-rewind-host'
import { resolveWorkspaceShadowRewind, applyWorkspaceShadowRewind } from './native-shadow-rewind'
import { coreWorkspacePrimaryRoot, coreWorkspaceShadowExcludes } from './workspace-shadow-policy'
import type { CoreShadowPorts } from './native-shadow-restore'
import { replayPiHarnessEvents } from './native-harness-reducer'
import { toPiHarnessSnapshotView } from './native-harness-view'
import type { PiHarnessEvent } from './native-harness-types'

export function createCoreNativeOperations(config: CoreConfig, runtime: CoreAgentRuntime, payloadHost: CoreAgentPayloadHost) {
  const paths = createSessionStorePaths(config.configDir)
  const tokens = new Map<string, symbol>()
  const nativePorts = createCoreNativeSessionPorts({ config, sessions: runtime.sessions, workspaces: runtime.workspaces, payloadHost,
    busy: id => { const owner = runtime.coordinator.ownership.getOwner(id); return (!!owner && owner.token !== tokens.get(id)) || runtime.deletions.isWriteBlocked(id) || runtime.goals.list(id).some(goal => goal.status === "active" || goal.status === "stopping") },
    onChanged: meta => runtime.publish({ type: 'message', sessionId: meta.id, payload: { kind: 'session_meta', meta } }) })
  const meta = (id: string) => {
    const value = runtime.sessions.getMeta(id)
    if (!value) throw new Error('会话不存在')
    registerOwnedSessionLayout(value, runtime.workspaces.list().find(w => w.id === value.workspaceId))
    return value
  }
  const exclusive = async <T,>(id: string, action: () => Promise<T>): Promise<T> => {
    meta(id)
    const token = Symbol('native-operation')
    if (nativePorts.busy(id) || runtime.delegations.snapshot().some(record => record.parentSessionId === id && record.status === 'running')) throw new Error('会话被占用，不能修改历史')
    if (!runtime.coordinator.ownership.claim({ sessionId: id, runtime: meta(id).agentRuntime ?? 'claude', token }).ok) throw new Error('会话已被占用')
    tokens.set(id, token)
    try { return await action() } finally { runtime.coordinator.ownership.release(id, token); tokens.delete(id) }
  }
  const update = (id: string, patch: Partial<AgentSessionMeta>) => {
    const state = nativePorts.read(id)
    nativePorts.commit(id, nativeSessionRevision(state), state.messages, patch)
  }
  const shadowDir = (id: string) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('工作区标识无效')
    return join(config.configDir, 'workspace-shadow', id)
  }
  const shadow: CoreShadowPorts = {
    getMeta: id => runtime.sessions.getMeta(id), workspace: id => runtime.workspaces.list().find(w => w.id === id), shadowDir, gitPath: 'git',
    roots: (workspace, sessionId) => {
      const primary = coreWorkspacePrimaryRoot(config, workspace)
      const attached = runtime.sessions.list().filter(session => session.workspaceId === workspace.id && session.id === sessionId).flatMap(session => session.attachedDirectories ?? [])
      const configuration = join(workspace.storageMode === 'project' ? join(primary, '.profer') : join(config.configDir, 'workspaces', workspace.slug), 'config.json')
      if (existsSync(configuration)) {
        const settings = JSON.parse(readFileSync(configuration, 'utf8')) as { attachedDirectories?: unknown }
        if (Array.isArray(settings.attachedDirectories)) attached.push(...settings.attachedDirectories.filter((value): value is string => typeof value === 'string'))
      }
      return normalizeShadowRoots([{ rootId: workspace.id, rootPath: primary, kind: workspace.storageMode === 'project' ? 'project' : 'managed' }, ...attached.filter(path => existsSync(path)).map(path => { const canonical = realpathSync(path); return { rootId: deriveAttachedRootId(canonical), rootPath: canonical, kind: 'attached' as const } })])
    },
    open: workspace => WorkspaceShadowRepository.open({ workspaceId: workspace.id, repoDir: join(shadowDir(workspace.id), 'repo.git'), journalPath: join(shadowDir(workspace.id), 'journal.json'), gitPath: 'git', excludeAbsolutePaths: () => coreWorkspaceShadowExcludes({ configDir: config.configDir, primary: coreWorkspacePrimaryRoot(config, workspace), storageMode: workspace.storageMode, shadowDir: shadowDir(workspace.id) }) }),
  }
  const backupFile = (id: string) => join(paths.rewindDir, id, 'native-full-backup.json')
  const writeConversation = async (id: string, value: { messages: string[]; nativeResume: string }) => {
    const state = nativePorts.read(id), location = state.meta.sdkSessionId ? nativePorts.locate(state.meta) : undefined
    const keep = new Set(value.messages)
    const messages = state.messages.filter(message => keep.has((message as { uuid?: string }).uuid ?? ''))
    if (state.meta.agentRuntime === 'pi' && location) {
      const entryId = value.nativeResume ? state.meta.piEntryBindings?.[value.nativeResume] : undefined
      if (value.nativeResume && !entryId) throw new Error('Pi 回退缺少精确 entry 绑定')
      const original = readFileSync(location.file, 'utf8')
      const content = entryId ? (await preparePiNativeRewind({ ...location, entryId })).content : original.split('\n')[0] + '\n'
      const patch = { resumeAtMessageUuid: value.nativeResume || undefined, piEntryBindings: Object.fromEntries(Object.entries(state.meta.piEntryBindings ?? {}).filter(([uuid]) => keep.has(uuid))) }
      const journalFile = `${location.file}.profer-rewind.json`
      if (existsSync(journalFile)) throw new Error('存在未恢复的 Pi 原生事务')
      replacePiNativeTranscript(journalFile, JSON.stringify({ schema: 1, sessionId: id, expected: nativeSessionRevision(state), original, replacement: content, messages, patch }))
      replacePiNativeTranscript(location.file, content)
      try { nativePorts.commit(id, nativeSessionRevision(state), messages, patch) }
      catch (error) {
        if (error instanceof Error && error.message.startsWith('NATIVE_COMMIT_RECOVERY_REQUIRED:')) throw error
        replacePiNativeTranscript(location.file, original); unlinkSync(journalFile); throw error
      }
      unlinkSync(journalFile)
    } else nativePorts.commit(id, nativeSessionRevision(state), messages, { resumeAtMessageUuid: value.nativeResume || undefined, ...(value.nativeResume ? {} : { sdkSessionId: undefined }) })
  }
  const rewind = createCoreRewindService({ configDir: config.configDir, paths, getMeta: id => runtime.sessions.getMeta(id), messages: id => [...runtime.sessions.readMessages(id)], workspace: id => runtime.workspaces.list().find(w => w.id === id), cwd: id => nativePorts.locate(meta(id)).cwd, messagesPath: payloadHost.messagePath, shadowDir, exclusive, updateMeta: update, writeConversation,
    backupNative: (id, recoveryId) => {
      const state = nativePorts.read(id), location = state.meta.sdkSessionId ? nativePorts.locate(state.meta) : undefined
      const file = join(paths.rewindDir, id, recoveryId, 'native-full-backup.json')
      mkdirSync(dirname(file), { recursive: true })
      replacePiNativeTranscript(file, JSON.stringify({ state, native: location && existsSync(location.file) ? readFileSync(location.file, 'utf8') : undefined, graph: existsSync(sessionGraphPath(paths, id)) ? readFileSync(sessionGraphPath(paths, id), 'utf8') : undefined, harness: existsSync(sessionHarnessPath(paths, id)) ? readFileSync(sessionHarnessPath(paths, id), 'utf8') : undefined }))
    },
    restoreConversation: async (id, messages, _resume, recoveryId) => {
      if (!recoveryId) throw new Error('缺少原生恢复记录标识')
      const backup = JSON.parse(readFileSync(join(paths.rewindDir, id, recoveryId, 'native-full-backup.json'), 'utf8')) as { state: { meta: AgentSessionMeta }; native?: string; graph?: string; harness?: string }
      const state = nativePorts.read(id)
      if (backup.state.meta.id !== id) throw new Error('原生恢复备份归属无效')
      nativePorts.commit(id, nativeSessionRevision(state), messages, backup.state.meta, { ...(backup.native !== undefined ? { native: backup.native } : {}), ...(backup.graph !== undefined ? { graph: backup.graph } : {}), ...(backup.harness !== undefined ? { harness: backup.harness } : {}) })
    }, repairCaches: id => { const m = meta(id); if ((m.lastAnalyzedTurn ?? 0) > runtime.sessions.readMessages(id).length) update(id, { lastAnalyzedTurn: 0 }) },
    resolveShadow: input => resolveWorkspaceShadowRewind(shadow, input), applyShadow: input => applyWorkspaceShadowRewind(shadow, input),
    submit: async input => {
      if (![input.planId, input.requestId, input.submissionId, input.draftId].every(value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value))) throw new Error('回退提交标识无效')
      if (input.recoveryId !== undefined && (typeof input.recoveryId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(input.recoveryId))) throw new Error('恢复记录标识无效')
      if (input.editedText !== undefined && (typeof input.editedText !== 'string' || !input.editedText.trim() || input.editedText.length > 256_000)) throw new Error('修改后的草稿无效')
      const submissionFile = join(paths.rewindDir, input.sessionId, `submission-${createHash('sha256').update(input.submissionId).digest('hex')}.json`)
      // No routing revision, caller metadata or JSON key order in the content fingerprint.
      const fingerprint = createHash('sha256').update(JSON.stringify([input.sessionId, input.planId, input.requestId, input.submissionId, input.draftId, input.recoveryId, input.editedText, input.channelId, input.modelId])).digest('hex')
      const readReceipt = () => {
        if (!existsSync(submissionFile)) return undefined
        const previous = JSON.parse(readFileSync(submissionFile, 'utf8')) as { fingerprint: string; result: import('@profer/shared').SubmitAfterRewindResult }
        if (previous.fingerprint !== fingerprint) throw new Error('submissionId 已绑定不同内容')
        return previous.result
      }
      const previous = readReceipt()
      if (previous && previous.status !== 'dispatch-unknown') return previous
      if (previous && runtime.listRuns().some(run => run.sessionRef === input.sessionId && run.id === input.submissionId && run.startedAt !== undefined)) {
        return { ...previous, status: 'accepted' as const }
      }
      if (previous) return previous
      if (input.statusOnly) return { status: 'failed', submissionId: input.submissionId, planId: input.planId, error: { code: 'SUBMISSION_NOT_FOUND', message: '未找到原提交记录，没有再次派发' } }
      const root = join(paths.rewindDir, input.sessionId)
      const store = createRewindStore(paths, input.sessionId)
      const ids = input.recoveryId ? [input.recoveryId] : existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []
      let proof: { recoveryId: string; sessionRevision: number; stateRevision: number; draft: SDKMessage } | undefined
      for (const recoveryId of ids) {
        const manifest = await store.readManifest(recoveryId)
        const result = manifest?.metadata?.result as import('@profer/shared').RewindResult | undefined
        if (manifest?.metadata?.planId !== input.planId || manifest.status !== 'committed' || manifest.metadata.undone || (manifest.metadata.ownerKey ?? manifest.metadata.callerKey) !== ((input as SubmitAfterRewindInput & { callerKey?: string }).callerKey ?? 'core-native') || !result?.conversation || result.status !== 'committed') continue
        const file = join(root, recoveryId, 'native-full-backup.json')
        if (!existsSync(file)) continue
        const backup = JSON.parse(readFileSync(file, 'utf8')) as { state: { messages: SDKMessage[] } }
        const draft = backup.state.messages.find(message => message.type === 'user' && (message as { uuid?: string }).uuid === input.draftId)
        if (draft) { proof = { recoveryId, sessionRevision: result.revision.session, stateRevision: result.revision.state, draft }; break }
      }
      if (!proof) throw new Error('已提交回退计划中不存在该用户原文引用')
      const content = (proof.draft as { message?: { content?: string | Array<{ type: string; text?: string }> } }).message?.content
      const original = typeof content === 'string' ? content : content?.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
      const prompt = input.editedText ?? original
      if (!original || !prompt) throw new Error('回退原文为空')
      // Re-check after reading the journal and before touching runtime; no await from here to run claim.
      const raced = readReceipt()
      if (raced) return raced
      const session = meta(input.sessionId)
      const messages = runtime.sessions.readMessages(input.sessionId)
      const revision = Number.parseInt(createHash('sha256').update(JSON.stringify(messages)).digest('hex').slice(0, 12), 16)
      if (revision !== proof.sessionRevision || (session.revision ?? 0) !== proof.stateRevision || messages.some(message => (message as { uuid?: string }).uuid === input.draftId)) throw new Error('回退后会话已变化；保留草稿，未派发')
      if (nativePorts.busy(input.sessionId) || runtime.coordinator.ownership.getOwner(input.sessionId) || runtime.deletions.isDeleting(input.sessionId)) throw new Error('会话被占用或正在删除；保留草稿，未派发')
      if (runtime.listRuns().some(run => run.id === input.submissionId)) throw new Error('submissionId 已用于其他运行')
      const context = createAgentRunContext({ sessionId: input.sessionId, uuid: input.submissionId, initiator: 'user' }, randomUUID)
      const query = { ...runtime.createQuery(session, prompt, { uuid: input.submissionId, context, channelId: input.channelId, modelId: input.modelId }), runId: input.submissionId, initiator: 'user' as const }
      const pending = { status: 'dispatch-unknown' as const, submissionId: input.submissionId, planId: input.planId, recoveryId: proof.recoveryId }
      mkdirSync(dirname(submissionFile), { recursive: true })
      const persist = (result: import('@profer/shared').SubmitAfterRewindResult) => replacePiNativeTranscript(submissionFile, JSON.stringify({ fingerprint, result }))
      persist(pending)
      const token = Symbol('rewind-resend')
      let settle!: (error?: string) => void
      const admission = new Promise<string | undefined>(resolve => { settle = resolve })
      const handle = runtime.coordinator.run({ ...query, ownershipToken: token }, {
        onEvent() {}, onRunStarted: () => settle(), onPreparationFailure: failure => settle(failure.message),
      })
      if (runtime.coordinator.ownership.getOwner(input.sessionId)?.token !== token) settle('会话未受理回退重发')
      void handle.promise.then(outcome => settle(outcome.status === 'failed' ? outcome.error : undefined), () => settle('Core 未能启动此轮'))
      const failure = await admission
      const result: import('@profer/shared').SubmitAfterRewindResult = failure
        ? { ...pending, status: 'failed', error: { code: 'SUBMISSION_NOT_FOUND', message: failure } }
        : { ...pending, status: 'accepted' }
      persist(result)
      return result
    } })
  return {
    snapshot: (id: string, since?: string) => runtime.nativeSessions.snapshot(id, since),
    async operation(id: string, operation: string, input: Record<string, unknown> = {}): Promise<unknown> {
      const m = meta(id)
      const args = { ...input, sessionId: id }
      if (operation === 'has_pi_fork') return Boolean(m.piEntryBindings?.[String(input.messageId)])
      if (operation === 'rewind_prepare') return rewind.prepare(args as unknown as PrepareRewindPlanInput)
      if (operation === 'rewind_refine') return rewind.refine(args as unknown as RefineRewindPlanInput)
      if (operation === 'rewind_execute') return rewind.execute(args as unknown as ExecuteRewindPlanInput, String(input.callerKey ?? 'core-native'))
      if (operation === 'rewind_undo') return rewind.undo(args as unknown as UndoRewindInput, String(input.callerKey ?? 'core-native'))
      if (operation === 'rewind_submit') return rewind.submitAfterRewind(args as unknown as SubmitAfterRewindInput)
      if (operation === 'rewind_recoveries') {
        const callerKey = String(input.callerKey ?? 'core-native')
        const records = await createRewindStore(paths, id).listManifestsBySession(id)
        return records.filter(record => ['committed', 'recovery-required'].includes(record.status))
          .filter(record => record.metadata?.planId && (record.metadata.ownerKey ?? record.metadata.callerKey) === callerKey)
          .sort((a, b) => b.createdAt - a.createdAt).slice(0, 50).map(record => {
            const plan = record.metadata?.plan as { shadowTurns?: string[]; mode?: string } | undefined
            const undone = !!record.metadata?.undone
            const shadow = Boolean(plan?.shadowTurns?.length)
            return { recoveryId: record.recoveryId, createdAt: record.createdAt,
              undoable: !undone && !shadow,
              summary: undone ? '已撤销回退' : shadow ? '工作区文件回退（不支持安全撤销）' : record.status === 'recovery-required' ? '回退未完整完成，需要恢复' : plan?.mode === 'conversation' ? '对话回退' : '对话及文件回退',
            } satisfies import('@profer/shared').CoreRewindRecoverySummary
          })
      }
      if (operation === 'fork') {
        const target = typeof input.upToMessageUuid === 'string' ? input.upToMessageUuid : (runtime.sessions.readMessages(id).at(-1) as { uuid?: string } | undefined)?.uuid
        if (!target) throw new Error('会话没有可分叉的原生锚点')
        return m.agentRuntime === 'pi' ? runtime.nativeSessions.forkPi(id, target, String(input.revision), nativePorts.locate(m).sessionDir) : runtime.nativeSessions.forkClaude(id, target, String(input.revision))
      }
      if (operation === 'rewind') {
        const result = await rewind.prepare({ sessionId: id, mode: 'conversation', target: typeof input.assistantMessageUuid === 'string' ? { kind: 'message', messageUuid: input.assistantMessageUuid } : { kind: 'session-start' } })
        const executed = await rewind.execute({ sessionId: id, planId: result.plan.planId, expectedRevision: result.plan.revision })
        return { remainingMessages: executed.conversation?.remainingMessages ?? runtime.sessions.readMessages(id).length }
      }
      if (operation === 'graph' || operation === 'graph_summary') {
        const file = sessionGraphPath(paths, id), graph = buildGraphFromEvents(existsSync(file) ? parseEventsFromJsonl(readFileSync(file, 'utf8')) : [])
        return operation === 'graph' ? graph : generateSummary(graph)
      }
      if (operation === 'graph_append') return exclusive(id, async () => {
        if (runtime.nativeSessions.snapshot(id).revision !== input.revision) throw new Error('REVISION_CONFLICT')
        const event = input.event as GraphEvent
        if (!event || typeof event.type !== 'string' || !Number.isFinite(event.timestamp)) throw new Error('Graph 事件无效')
        const file = sessionGraphPath(paths, id); mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, serializeEvent(event) + '\n')
        return undefined
      })
      if (operation === 'harness') { const file = sessionHarnessPath(paths, id); const events = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as PiHarnessEvent) : []; return toPiHarnessSnapshotView(replayPiHarnessEvents(id, events)) }
      throw new Error(`未知原生操作: ${operation}`)
    },
  }
}
export type CoreNativeOperations = ReturnType<typeof createCoreNativeOperations>
