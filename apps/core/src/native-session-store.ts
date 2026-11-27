import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, copyFileSync } from 'node:fs'
import { dirname, join, resolve, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveEffectivePermissionMode, readSessionBlobRefs, parseSessionBlobPath } from '@profer/shared'
import { createSessionStorePaths, createSyncSessionIndexStore, registerOwnedSessionLayout, resolveOwnedSessionLayout, sessionMessagesPathForLayout, sessionGraphPath, sessionHarnessPath, mirrorProjectSessionIndexes } from '@profer/session-store'
import { locateClaudeNativeSession, relocateClaudeNativeSession } from '@profer/agent-provider-claude'
import { replacePiNativeTranscript } from '@profer/agent-provider-pi'
import type { AgentSessionMeta, SDKMessage } from '@profer/shared'
import { CoreDelegationStore } from './delegation-store'
import { resolveCorePreset } from './preset-resources'
import type { CoreSessionStore } from './runtime'
import type { CoreWorkspaceStore } from './workspaces'
import type { CoreConfig } from './config'
import { resolveNativePiSessionFile } from './native-session-pi'
import { createAgentPayloadCodec, type PayloadWriteContext } from '../../../packages/session-store/src/payload-codec'
import { writeBlobSync, readBlob, readBlobSync, hashBlob } from '../../../packages/session-store/src/blob-store'
import type { CoreAgentPayloadHost } from './core-agent-payload-host'
import { nativeSessionRevision, type NativeSessionPorts, type NativeSessionState } from './native-session-service'

export interface CoreNativeSessionStoreOptions {
  config: CoreConfig
  sessions: CoreSessionStore
  workspaces: CoreWorkspaceStore
  payloadHost?: CoreAgentPayloadHost
  /** 必须覆盖运行 owner、Goal 续跑/调度、委派续跑与删除锁。 */
  busy(sessionId: string): boolean
  onChanged?(meta: AgentSessionMeta): void
}
interface CommitJournal {
  schema: 1
  before: NativeSessionState
  after: NativeSessionState
  artifacts?: Array<{ kind: 'graph' | 'harness' | 'native'; before: string; after: string; nativeSessionId?: string; runtime?: 'pi' | 'claude' }>
}

/** 与 CoreSessionStore 共用磁盘索引；同步提交期间不让出事件循环，启动恢复必须先于运行入口。 */
export function createCoreNativeSessionPorts(options: CoreNativeSessionStoreOptions): NativeSessionPorts & { recover(): void } {
  const { config, sessions, workspaces } = options
  const paths = createSessionStorePaths(config.configDir)
  const index = createSyncSessionIndexStore(() => paths.sessionsIndex)
  const journalDir = join(config.configDir, 'native-session-transactions')
  const sdkConfigDir = join(config.configDir, 'sdk-config')
  const workspace = (meta: AgentSessionMeta) => workspaces.list().find(item => item.id === meta.workspaceId)
  const register = (meta: AgentSessionMeta) => registerOwnedSessionLayout(meta, workspace(meta))
  const read = (id: string): NativeSessionState => {
    const meta = sessions.getMeta(id)
    if (!meta) throw new Error(`会话不存在: ${id}`)
    register(meta)
    return { meta: structuredClone(meta), messages: structuredClone([...sessions.readMessages(id)]) }
  }
  const cwd = (meta: AgentSessionMeta): string => {
    const owner = workspace(meta)
    resolveOwnedSessionLayout(meta, owner)
    if (owner?.storageMode === 'project') return resolve(owner.rootPath!)
    return join(config.workspaceRoot, owner?.slug ?? 'default')
  }
  // 只规划存储投影；比较/验证不得靠写 blob 来制造本来不存在的证据。
  // blob 根取当前 Core 权威 meta/workspace，不借进程级 raw-ID layout registry。
  const blobPathsFor = (meta: AgentSessionMeta) => {
    const layout = resolveOwnedSessionLayout(meta, workspace(meta))
    return layout.kind === 'project' && layout.dataDir
      ? { blobsDir: resolve(layout.dataDir, '..', '..', 'blobs') } : paths
  }
  const verifyStoredObjects = (state: NativeSessionState): void => {
    const blobPaths = blobPathsFor(state.meta)
    for (const message of state.messages) for (const ref of readSessionBlobRefs(message)) {
      const content = readBlobSync(blobPaths, ref.hash)
      if (content === null || content.length !== ref.chars || Buffer.byteLength(content, 'utf8') !== ref.bytes) throw new Error('INVALID_NATIVE_STORED_PAYLOAD')
    }
  }
  const refTarget = (message: SDKMessage, path: string): unknown => {
    const tokens = parseSessionBlobPath(path)
    if (!tokens) throw new Error('INVALID_NATIVE_STORED_PAYLOAD')
    let value: unknown = message
    for (const token of tokens) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, token)) throw new Error('INVALID_NATIVE_STORED_PAYLOAD')
      value = (value as Record<string, unknown>)[token]
    }
    return value
  }
  const planStoredProjection = (state: NativeSessionState, trusted?: NativeSessionState, context?: PayloadWriteContext) => {
    const blobPaths = blobPathsFor(state.meta)
    const inherited = trusted && blobPathsFor(trusted.meta).blobsDir === blobPaths.blobsDir
      ? new Set(trusted.messages.map(message => JSON.stringify(message))) : new Set<string>()
    const originals = new Map<string, string>()
    const codec = context && options.payloadHost ? options.payloadHost.codec : createAgentPayloadCodec({
      write: (_owner, content) => {
        const hash = hashBlob(content)
        originals.set(hash, content)
        return { hash, bytes: Buffer.byteLength(content, 'utf8') }
      },
      read: (_owner, ref) => readBlob(blobPaths, ref.hash),
    })
    const owner = { kind: 'agent' as const, id: state.meta.id }
    const messages = state.messages.map(message => {
      const parsed = codec.parseStored(owner, codec.serialize(owner, message, context))
      if (!parsed.ok || parsed.issues.length) throw new Error('INVALID_NATIVE_STORED_PAYLOAD')
      // codec沿用既存ref时也可能缩短slot；不能让它抹掉未匹配该ref的外部全文。
      for (const ref of readSessionBlobRefs(message)) {
        const original = refTarget(message, ref.path)
        if (original !== refTarget(parsed.message, ref.path) && (typeof original !== 'string'
          || original.length !== ref.chars || Buffer.byteLength(original, 'utf8') !== ref.bytes
          || hashBlob(original) !== ref.hash)) throw new Error('INVALID_NATIVE_STORED_PAYLOAD')
      }
      // 原权威快照的完全相同行可保留历史缺失引用；新引入的 ref 必须验证对象。
      if (!inherited.has(JSON.stringify(parsed.message))) for (const ref of readSessionBlobRefs(parsed.message)) {
        const content = originals.get(ref.hash) ?? readBlobSync(blobPaths, ref.hash)
        if (content === null || content.length !== ref.chars || Buffer.byteLength(content, 'utf8') !== ref.bytes) throw new Error('INVALID_NATIVE_STORED_PAYLOAD')
      }
      return parsed.message
    })
    const projected = { meta: state.meta, messages }
    return { state: projected, publish() { for (const content of originals.values()) writeBlobSync(blobPaths, content) } }
  }
  const storedProjection = (state: NativeSessionState, trusted?: NativeSessionState, context?: PayloadWriteContext): NativeSessionState => {
    const plan = planStoredProjection(state, trusted, context)
    plan.publish()
    return plan.state
  }
  const matchesStoredMessages: NonNullable<NativeSessionPorts['matchesStoredMessages']> = (state, messages) => {
    const planned = planStoredProjection({ meta: state.meta, messages })
    // migration 可在 WAL 或消息文件任一侧先落为 stored；两侧均纯投影后严格比较。
    const current = planStoredProjection(state)
    if (JSON.stringify(planned.state.messages) !== JSON.stringify(current.state.messages)) return false
    verifyStoredObjects(planned.state)
    return true
  }
  const persist = (state: NativeSessionState): void => {
    register(state.meta)
    const file = sessionMessagesPathForLayout(paths, state.meta.id, resolveOwnedSessionLayout(state.meta, workspace(state.meta)))
    mkdirSync(dirname(file), { recursive: true })
    replacePiNativeTranscript(file, state.messages.length ? state.messages.map(message => JSON.stringify(message)).join('\n') + '\n' : '')
    const current = index.read()
    index.write({ ...current, sessions: [...current.sessions.filter(item => item.id !== state.meta.id), state.meta] })
    // 镜像不是事务权威；失败后可由已有项目索引协调器重建。
    try { mirrorProjectSessionIndexes(index.read(), workspaces.list()) }
    catch (error) { console.error('[Core] 原生会话项目镜像保存失败：', error) }
  }
  const artifactPath = (id: string, kind: 'graph' | 'harness' | 'native', identity?: { nativeSessionId?: string; runtime?: 'pi' | 'claude' }) => {
    if (kind === 'graph') return sessionGraphPath(paths, id)
    if (kind === 'harness') return sessionHarnessPath(paths, id)
    const state = read(id)
    return (identity?.runtime ?? state.meta.agentRuntime) === 'pi' ? resolveNativePiSessionFile(config.configDir, identity?.nativeSessionId ?? state.meta.sdkSessionId ?? '') : locateClaudeNativeSession(sdkConfigDir, identity?.nativeSessionId ?? state.meta.sdkSessionId ?? '')
  }
  const persistArtifacts = (id: string, artifacts: CommitJournal['artifacts'], side: 'before' | 'after') => {
    for (const artifact of artifacts ?? []) {
      if ((artifact.kind !== 'graph' && artifact.kind !== 'harness' && artifact.kind !== 'native') || typeof artifact.before !== 'string' || typeof artifact.after !== 'string') throw new Error('原生历史附属日志损坏')
      replacePiNativeTranscript(artifactPath(id, artifact.kind, artifact), artifact[side])
    }
  }
  const recover = (): void => {
    if (!existsSync(journalDir)) return
    for (const entry of readdirSync(journalDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const file = join(journalDir, entry.name)
      const journal = JSON.parse(readFileSync(file, 'utf8')) as CommitJournal
      if (journal.schema !== 1 || !journal.before?.meta?.id || journal.before.meta.id !== journal.after?.meta?.id
        || entry.name !== `${journal.before.meta.id}.json` || !Array.isArray(journal.before.messages) || !Array.isArray(journal.after.messages)) throw new Error('原生会话提交日志损坏')
      const id = journal.before.meta.id
      if (options.busy(id)) throw new Error('会话占用中，禁止恢复原生提交')
      const operation = options.payloadHost?.beginFor(journal.after.meta)
      try {
        if (sessions.getMeta(id)) {
          const current = read(id)
          // 原始 before 永远不规范化；旧 after 只允许严格同根投影等价，不掩盖外部 delta。
          if (![journal.before.meta, journal.after.meta].some(meta => JSON.stringify(meta) === JSON.stringify(current.meta))) throw new Error('原生会话恢复冲突，拒绝覆盖外部写入')
          const rawMatch = [journal.before.messages, journal.after.messages].some(messages => JSON.stringify(messages) === JSON.stringify(current.messages))
          if (!rawMatch && !matchesStoredMessages({ meta: journal.after.meta, messages: current.messages }, journal.after.messages)) throw new Error('原生会话恢复冲突，拒绝覆盖外部写入')
          for (const artifact of journal.artifacts ?? []) {
            const currentArtifact = readFileSync(artifactPath(id, artifact.kind, artifact), 'utf8')
            if (currentArtifact !== artifact.before && currentArtifact !== artifact.after) throw new Error('Graph/Harness 恢复冲突，拒绝覆盖外部写入')
          }
        }
        const after = storedProjection(journal.after, journal.before, operation?.context)
        if (JSON.stringify(after.messages) !== JSON.stringify(journal.after.messages)) {
          journal.after = after
          replacePiNativeTranscript(file, JSON.stringify(journal))
        }
        persist(after)
        persistArtifacts(id, journal.artifacts, 'after')
        operation?.complete()
      } finally { operation?.release() }
      unlinkSync(file)
    }
  }
  const commit: NativeSessionPorts['commit'] = (id, expectedRevision, messages, patch, replacements) => {
    if (options.busy(id)) throw new Error('会话占用中，禁止提交原生历史')
    const before = read(id)
    if (nativeSessionRevision(before) !== expectedRevision) throw new Error('REVISION_CONFLICT: 会话历史已变化')
    const meta = { ...before.meta, ...patch, id, revision: (before.meta.revision ?? 0) + 1, updatedAt: Date.now() }
    const operation = options.payloadHost?.beginFor(meta)
    try {
      const after = storedProjection({ messages, meta }, before, operation?.context)
      const artifacts: NonNullable<CommitJournal['artifacts']> = []
      for (const kind of ['graph', 'harness', 'native'] as const) {
        const replacement = replacements?.[kind]
        if (replacement === undefined) continue
        const identity = kind === 'native' ? { nativeSessionId: after.meta.sdkSessionId ?? before.meta.sdkSessionId, runtime: after.meta.agentRuntime } : {}
        const path = artifactPath(id, kind, identity)
        if (!existsSync(path)) throw new Error('恢复目标附属文件不存在')
        artifacts.push({ kind, before: readFileSync(path, 'utf8'), after: replacement, ...identity })
      }
      if (messages.length < before.messages.length) {
        const timestamp = (messages.at(-1) as { _createdAt?: number } | undefined)?._createdAt
        for (const kind of ['graph', 'harness'] as const) {
          if (replacements?.[kind] !== undefined) continue
          const artifactFile = artifactPath(id, kind)
          if (!existsSync(artifactFile)) continue
          if (messages.length > 0 && (typeof timestamp !== 'number' || !Number.isFinite(timestamp))) throw new Error('回退锚点没有有效时间戳，无法安全截断 Graph/Harness')
          const original = readFileSync(artifactFile, 'utf8')
          const events = original.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as { timestamp?: number })
          if (events.some(event => typeof event.timestamp !== 'number' || !Number.isFinite(event.timestamp))) throw new Error('Graph/Harness 事件缺少有效时间戳，无法安全回退')
          const retained = messages.length === 0 ? [] : events.filter(event => event.timestamp! <= timestamp!)
          artifacts.push({ kind, before: original, after: retained.map(event => JSON.stringify(event)).join('\n') + (retained.length ? '\n' : '') })
        }
      }
      mkdirSync(journalDir, { recursive: true })
      const file = join(journalDir, `${id}.json`)
      if (existsSync(file)) throw new Error('存在未恢复的原生提交事务')
      replacePiNativeTranscript(file, JSON.stringify({ schema: 1, before, after, artifacts } satisfies CommitJournal))
      try { persist(after); persistArtifacts(id, artifacts, 'after') }
      catch (error) {
        // 同步失败回滚两份权威文件；进程崩溃则由日志 redo。回滚失败保留日志并阻止后续写入。
        try { persist(before); persistArtifacts(id, artifacts, 'before'); unlinkSync(file) }
        catch { throw new Error('NATIVE_COMMIT_RECOVERY_REQUIRED: 提交与回滚失败，必须先恢复事务', { cause: error }) }
        throw error
      }
      operation?.complete()
      unlinkSync(file)
    } finally { operation?.release() }
    options.onChanged?.(meta)
  }
  const createFork: NativeSessionPorts['createFork'] = (source, messages, patch) => {
    if (options.busy(source.id)) throw new Error('源会话占用中，禁止分叉')
    const current = read(source.id)
    if (nativeSessionRevision(current) !== nativeSessionRevision({ meta: source, messages: current.messages })) throw new Error('REVISION_CONFLICT: 分叉源已变化')
    // 普通分叉保留可信手动选择；委派分叉脱离归属时不能携带其 user 授权或丢失模式 cap。
    const permissionModeSource = !source.sourceDelegationId && source.permissionModeSource === 'user' ? 'user' : 'preset'
    let permissionMode = resolveCorePreset(config, { ...source, permissionModeSource }, workspace(source)).policy.permissionMode
    if (source.sourceDelegationId) {
      const inherited = new CoreDelegationStore(join(config.configDir, 'core-delegations.json')).read().records
        .find(record => record.delegationId === source.sourceDelegationId && record.childSessionId === source.id)?.parentPolicy
      if (!inherited) throw new Error('委派缺少持久化父级能力上限，禁止分叉')
      permissionMode = resolveEffectivePermissionMode(inherited.permissionMode, permissionMode)
    }
    const now = Date.now()
    // 白名单继承配置，不继承 Goal/委派/自动化/运行态归属。
    const meta: AgentSessionMeta = {
      id: randomUUID(), title: `${source.title} (fork)`, createdAt: now, updatedAt: now, revision: 1,
      workspaceId: source.workspaceId, storageLayout: source.storageLayout,
      agentRuntime: source.agentRuntime, agentRuntimeLocked: true,
      channelId: source.channelId, modelId: source.modelId, presetId: source.presetId, presetReference: source.presetReference,
      permissionMode, permissionModeSource, agentCwdMode: source.agentCwdMode, sessionWorkbenchLayout: source.sessionWorkbenchLayout,
      attachedDirectories: source.attachedDirectories, attachedFiles: source.attachedFiles,
      agentEffort: source.agentEffort, openAIThinkingLevel: source.openAIThinkingLevel, codexFastMode: source.codexFastMode,
      sdkSessionId: patch.sdkSessionId, piSessionFile: patch.piSessionFile, piEntryBindings: patch.piEntryBindings,
      forkSourceSdkSessionId: source.sdkSessionId,
    }
    const operation = options.payloadHost?.beginFor(meta)
    const generated: string[] = []
    try {
      try {
        register(meta)
        const destinationCwd = cwd(meta)
        const nativeFile = meta.agentRuntime === 'pi' && meta.sdkSessionId
          ? resolveNativePiSessionFile(config.configDir, meta.sdkSessionId)
          : undefined
        if (meta.agentRuntime === 'pi' && nativeFile) {
          // SDK 已创建独立 artifact；只更新该副本 header 的 cwd，不修改历史工具参数。
          const lines = readFileSync(nativeFile, 'utf8').split('\n')
          const header = JSON.parse(lines[0]!) as Record<string, unknown>
          lines[0] = JSON.stringify({ ...header, cwd: destinationCwd })
          replacePiNativeTranscript(nativeFile, lines.join('\n'))
          meta.piSessionFile = nativeFile
        } else if (meta.sdkSessionId) {
          relocateClaudeNativeSession({ sdkConfigDir, sessionId: meta.sdkSessionId, sourceCwd: cwd(source), destinationCwd })
        }
        // 检查点归新会话所有；只接管已保留 entry 的引用，不保留源会话路径。
        if (source.piFileCheckpoints && meta.piEntryBindings) {
          const kept = new Set(Object.values(meta.piEntryBindings))
          meta.piFileCheckpoints = {}
          for (const [entry, file] of Object.entries(source.piFileCheckpoints)) {
            if (!kept.has(entry)) continue
            const target = join(paths.checkpointsDir, meta.id, `${entry}-${basename(file)}`)
            mkdirSync(dirname(target), { recursive: true })
            copyFileSync(file, target)
            generated.push(target)
            meta.piFileCheckpoints[entry] = target
          }
        }
        const anchor = messages.at(-1) as { _createdAt?: number } | undefined
        const timestamp = anchor?._createdAt
        for (const path of [sessionGraphPath, sessionHarnessPath]) {
          register(source)
          const original = path(paths, source.id)
          register(meta)
          const target = path(paths, meta.id)
          if (!existsSync(original)) continue
          if (typeof timestamp !== 'number') throw new Error('分叉锚点没有时间戳，无法安全截断 Graph/Harness')
          const events = readFileSync(original, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as { timestamp?: number })
            .filter(event => typeof event.timestamp === 'number' && event.timestamp <= timestamp)
          mkdirSync(dirname(target), { recursive: true })
          replacePiNativeTranscript(target, events.map(event => JSON.stringify(event)).join('\n') + (events.length ? '\n' : ''))
          generated.push(target)
        }
        persist(storedProjection({ meta, messages }, current, operation?.context))
      } catch (error) {
        // 仅清理本次新建记录与文件；原生 SDK artifact 保留，避免误删已有上下文。
        index.write({ ...index.read(), sessions: index.read().sessions.filter(item => item.id !== meta.id) })
        generated.push(sessionMessagesPathForLayout(paths, meta.id, resolveOwnedSessionLayout(meta, workspace(meta))))
        for (const file of generated) if (existsSync(file)) unlinkSync(file)
        throw error
      }
      operation?.complete()
    } finally { operation?.release() }
    options.onChanged?.(meta)
    return meta
  }
  return { read, busy: options.busy, commit, createFork, recover, sdkConfigDir, matchesStoredMessages,
    projectMode: meta => workspace(meta)?.storageMode === 'project',
    locate: meta => { register(meta); return { cwd: cwd(meta), sessionDir: join(config.configDir, 'pi-sessions'),
      file: meta.agentRuntime === 'pi' ? resolveNativePiSessionFile(config.configDir, meta.sdkSessionId ?? '')
        : locateClaudeNativeSession(sdkConfigDir, meta.sdkSessionId ?? '') } },
  }
}
