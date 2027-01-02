import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { SessionPort } from '@profer/agent-runtime'
import { createSessionStorePaths, mirrorProjectSessionIndexes, registerOwnedSessionLayout, sessionMessagesPath, createSyncSessionIndexStore, createSyncSessionMessageStore } from '@profer/session-store'
import { resolveEffectivePermissionMode, resolveProviderNativeProtocol, resolveSessionModelPreference, type AgentSessionMeta, type AgentWorkspace, type SDKMessage } from '@profer/shared'
import { codexCredential, type EmbeddedChannels } from './embedded-channels'
import { transaction } from './embedded-concurrency'
import type { AcpOrigin } from './embedded-acp-history'
import { resolveEmbeddedPreset } from './embedded-presets'
import type { ProferChannelConfig, ProferOpenOptions, ProferSessions, ProferWorkspaces, ProgrammaticSessionInput } from './api'

/** 独立模式允许已登录的 Codex 或 API Key 渠道，不把 OAuth 或代管渠道当作普通密钥。 */
export function supportedChannel(channel: ProferChannelConfig) {
  if (channel.provider === 'openai-codex') return channel.enabled !== false && !!codexCredential(channel)
  return channel.enabled !== false && !channel.serverManaged && !channel.directDataPlane && channel.credentialMode !== 'oauth'
    && !channel.codexOAuthCredentials && !channel.xaiOAuthCredentials
    && !!channel.apiKey?.trim() && !channel.apiKey.trim().startsWith('{')
}

export function selectModel(channels: ProferChannelConfig[], channelId?: string, modelId?: string) {
  for (const channel of channels) {
    if (!supportedChannel(channel) || (channelId !== undefined && channel.id !== channelId)) continue
    // 无目录时沿用调用方显式模型；已有目录不能绕过启用状态。
    const model = channel.models === undefined && modelId?.trim()
      ? { id: modelId, name: modelId, enabled: true, context1m: undefined }
      : channel.models?.find(m => m.enabled && (modelId === undefined || m.id === modelId))
    if (!model) continue
    const target = channel.agentBaseUrl?.trim()
    if (target && resolveProviderNativeProtocol(channel.provider, channel.baseUrl, channel.apiProtocol) === 'anthropic-messages') {
      if (target.replace(/\/+$/, '') !== channel.baseUrl?.trim().replace(/\/+$/, '') && channel.confirmedPiAgentBaseUrl !== target) {
        throw new Error('请先确认独立 Agent 地址')
      }
      return { channel: { ...channel, baseUrl: target }, model }
    }
    return { channel, model }
  }
  throw new Error('找不到已启用的渠道和模型，请通过 Profer.open 传入 channels')
}

export function createEmbeddedStore(configDir: string, channels: EmbeddedChannels, preferredModel?: ProferOpenOptions['preferredModel']) {
  const root = join(configDir, 'agent-workspaces')
  const file = join(configDir, 'agent-workspaces.json')
  const paths = createSessionStorePaths(configDir)
  const index = createSyncSessionIndexStore(() => paths.sessionsIndex)
  const messages = createSyncSessionMessageStore(() => paths)
  function readCatalog() {
    const current: { version: number; workspaces: AgentWorkspace[] } = existsSync(file)
      ? JSON.parse(readFileSync(file, 'utf8')) : { version: 4, workspaces: [] }
    if (current.version !== 4 || !Array.isArray(current.workspaces)) throw new Error('不支持的工作区索引')
    for (const workspace of current.workspaces) {
      if (workspace.rootPath || ('degradedFromProject' in workspace && workspace.degradedFromProject)) workspace.storageMode = 'project'
    }
    return current
  }
  let catalog = readCatalog()
  function updateCatalog<T>(fn: () => T) {
    return transaction(configDir, 'workspaces', () => { catalog = readCatalog(); return fn() })
  }
  // 同步索引读取可能执行旧 Pi 状态拆分，和写入使用同一短事务。
  const indexed = <T>(fn: () => T) => transaction(configDir, 'sessions', fn)

  function workspaceFor(workspaceId?: string) {
    if (!catalog.workspaces.some(w => w.id === workspaceId)) catalog = readCatalog()
    const w = catalog.workspaces.find(w => w.id === workspaceId)
    if (!w || w.archived || w.isDeleted || !w.slug || /[/\\:\x00-\x1f]/.test(w.slug) || ['.', '..'].includes(w.slug)) throw new Error('工作区不可用')
    return w
  }
  const cwdFor = (workspaceId?: string) => {
    const workspace = workspaceFor(workspaceId)
    if (workspace.storageMode === 'project' || workspace.rootPath) {
      if (!workspace.rootPath || !isAbsolute(workspace.rootPath)) throw new Error('项目工作区根目录不可用')
      return realpathSync(workspace.rootPath)
    }
    const cwd = realpathSync(join(root, workspace.slug))
    if (dirname(cwd) !== realpathSync(root)) throw new Error('工作区目录超出托管根目录')
    return cwd
  }
  function registerWorkspace(workspace: AgentWorkspace) {
    const next = [workspace, ...catalog.workspaces]
    const temp = `${file}.${workspace.id}.tmp`
    writeFileSync(temp, JSON.stringify({ ...catalog, workspaces: next }, null, 2), { mode: 0o600 })
    renameSync(temp, file)
    catalog.workspaces = next
    return structuredClone(workspace)
  }
  function createManaged(input: string) {
    const name = input.trim()
    if (!name || name.length > 80 || catalog.workspaces.some(w => w.name.toLowerCase() === name.toLowerCase())) throw new Error('工作区名称过长或重复')
    const now = Date.now()
    const id = randomUUID()
    const base = name === '默认工作区' ? 'default' : name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-|-$/g, '') || 'workspace'
    let slug = base
    for (let i = 2; catalog.workspaces.some(w => w.slug === slug) || existsSync(join(root, slug)); i++) slug = `${base}-${i}`
    const workspace: AgentWorkspace = { id, name, slug, storageMode: 'managed', type: 'personal', createdAt: now, updatedAt: now }
    mkdirSync(root, { recursive: true, mode: 0o700 })
    mkdirSync(join(root, slug), { mode: 0o700 })
    return registerWorkspace(workspace)
  }
  function directoryWorkspace(cwd?: string) {
    if (cwd === undefined) {
      const managed = catalog.workspaces.filter(w => w.storageMode !== 'project' && !w.archived && !w.isDeleted)
      const existing = managed.find(w => w.slug === 'default') ?? managed.find(w => w.name === '默认工作区')
      return existing ? structuredClone(existing) : createManaged('默认工作区')
    }
    if (!isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error('需要已存在的项目绝对目录')
    const rootPath = realpathSync(cwd)
    const existing = catalog.workspaces.find(w => w.rootPath === rootPath || (w.rootPath && isAbsolute(w.rootPath)
      && existsSync(w.rootPath) && realpathSync(w.rootPath) === rootPath))
    if (existing) return structuredClone(workspaceFor(existing.id))
    const id = randomUUID(), now = Date.now()
    const base = (basename(rootPath) || 'Project').slice(0, 68)
    let name = base
    for (let i = 2; catalog.workspaces.some(w => w.name.toLowerCase() === name.toLowerCase()); i++) name = `${base} (${i})`
    const slug = base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    const unique = slug && slug !== 'default' && !catalog.workspaces.some(w => w.slug === slug) && !existsSync(join(root, slug))
    return registerWorkspace({ id, name, slug: unique ? slug : `project-${id}`, rootPath, storageMode: 'project', type: 'personal', createdAt: now, updatedAt: now })
  }
  const workspaces: ProferWorkspaces = {
    async list() {
      catalog = readCatalog()
      return structuredClone(catalog.workspaces.filter(w => !w.archived && !w.isDeleted))
    },
    async createManaged(input) { return updateCatalog(() => createManaged(input)) },
    async resolveDirectory(cwd) { return updateCatalog(() => directoryWorkspace(cwd)) },
  }
  const port: SessionPort = {
    getMeta(id) {
      const meta = indexed(() => index.get(id))
      if (meta) registerOwnedSessionLayout(meta, workspaceFor(meta.workspaceId))
      return meta
    },
    getMessages: id => messages.read(id),
    lockRuntime(id, runtime) {
      port.updateMeta(id, { agentRuntime: runtime, agentRuntimeLocked: true })
      return indexed(() => index.get(id)!)
    },
    appendMessages(id, batch) { messages.append(id, batch) },
    updateMeta(id, patch) {
      indexed(() => {
        const current = index.get(id)
        if (!current) throw new Error('会话不存在')
        save({ ...current, ...patch, revision: (current.revision ?? 0) + 1, updatedAt: Date.now() })
      })
    },
  }
  function save(meta: AgentSessionMeta) {
    const workspace = workspaceFor(meta.workspaceId)
    registerOwnedSessionLayout(meta, workspace)
    const snapshot = index.read()
    const next = { ...snapshot, sessions: [meta, ...snapshot.sessions.filter(s => s.id !== meta.id)] }
    index.write(next)
    if (meta.storageLayout === 'project') {
      // 索引已提交，镜像失败不能触发消息文件单独回滚。
      try { mirrorProjectSessionIndexes(next, [workspace]) }
      catch (error) { console.error('[Profer SDK] 项目会话镜像未保存', error) }
    }
  }
  function context(id: string) {
    const session = port.getMeta(id)
    if (!session || session.archived || session.draft) throw new Error('找不到可用会话')
    const workspace = workspaceFor(session.workspaceId)
    const cwd = cwdFor(workspace.id)
    const preset = resolveEmbeddedPreset(configDir, workspace, session)
    const requested = session.permissionMode === 'plan' || session.permissionMode === 'bypassPermissions'
      ? session.permissionMode
      : 'auto'
    const mode = resolveEffectivePermissionMode(preset.policy.permissionMode, requested)
    return { session, workspace, cwd, mode, ...preset }
  }
  function newSessionModel({ channelId, modelId }: Pick<ProgrammaticSessionInput, 'channelId' | 'modelId'>) {
    const rows = channels.read()
    const pref = channelId === undefined && modelId === undefined ? preferredModel?.() : undefined
    const choice = resolveSessionModelPreference({ channelId, modelId }, pref, rows, supportedChannel)
    return selectModel(rows, choice.channelId, choice.modelId)
  }
  function createSession(input: ProgrammaticSessionInput, layout?: 'managed', selected = newSessionModel(input), acpOrigin?: AcpOrigin) {
    const { workspaceId, title, presetReference } = input
    cwdFor(workspaceId)
    const workspace = workspaceFor(workspaceId)
    const { reference, policy } = resolveEmbeddedPreset(configDir, workspace, { presetReference })
    const { channel, model } = selected
    const now = Date.now()
    const meta: AgentSessionMeta & { acpOrigin?: typeof acpOrigin } = { id: acpOrigin?.id ?? randomUUID(), ...(acpOrigin && { acpOrigin }), workspaceId, title: title?.trim() || '新会话',
      agentRuntime: 'pi', agentRuntimeLocked: false, storageLayout: layout ?? workspace.storageMode ?? 'managed',
      presetId: reference.presetId, presetReference: reference,
      channelId: channel.id, modelId: model.id, permissionMode: acpOrigin?.side ? 'plan' : resolveEffectivePermissionMode(policy.permissionMode, 'auto'), createdAt: now, updatedAt: now }
    indexed(() => save(meta))
    return structuredClone(meta)
  }
  const sessions: ProferSessions = {
    async create(input) { return createSession(input, input.storageLayout === 'managed' ? 'managed' : undefined) },
    async createInDirectory(cwd, input = {}) {
      const selected = newSessionModel(input)
      const workspace = updateCatalog(() => directoryWorkspace(cwd))
      return createSession({ ...input, workspaceId: workspace.id }, 'managed', selected)
    },
    async get(id) {
      const meta = port.getMeta(id)
      if (!meta) return undefined
      return structuredClone({ ...meta, permissionMode: context(id).mode })
    },
    async messages(id) {
      const meta = port.getMeta(id)
      if (!meta) throw new Error('会话不存在')
      cwdFor(meta.workspaceId)
      return messages.read(id)
    },
  }
  function list() {
    catalog = readCatalog()
    const visible = new Set(catalog.workspaces.filter(w => !w.archived && !w.isDeleted).map(w => w.id))
    return structuredClone(indexed(() => index.list()).filter(s => !s.draft && s.workspaceId && visible.has(s.workspaceId)))
  }
  function commitHistory(meta: AgentSessionMeta, retained: SDKMessage[], original: SDKMessage[]) {
    registerOwnedSessionLayout(meta, workspaceFor(meta.workspaceId))
    messages.replace(meta.id, retained)
    try { indexed(() => save(meta)) } catch (error) { messages.replace(meta.id, original); throw error }
  }
  /** fork 出的新会话：消息与索引一次提交，索引失败时清掉本次写入。 */
  function insertSession(meta: AgentSessionMeta, rows: SDKMessage[]) {
    registerOwnedSessionLayout(meta, workspaceFor(meta.workspaceId))
    messages.replace(meta.id, rows)
    try { indexed(() => save(meta)) }
    catch (error) {
      try { messages.replace(meta.id, []) } catch { /* 保留原始写入错误 */ }
      throw error
    }
  }
  /** 只删除已通过侧聊归属校验的会话索引与消息文件；原生文件由调用方校验后清理。 */
  function deleteSession(id: string) {
    const removed = indexed(() => {
      const snapshot = index.read()
      const found = snapshot.sessions.find(session => session.id === id)
      if (!found) throw new Error('找不到可用会话')
      index.write({ ...snapshot, sessions: snapshot.sessions.filter(session => session.id !== id) })
      return found
    })
    try { unlinkSync(sessionMessagesPath(paths, id)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    return removed
  }
  // 来源只由本机 ACP 入口生成，与会话在同一次索引写入中提交，不接受调用方传入的标记。
  function createAcp(cwd: string, input: Pick<ProgrammaticSessionInput, 'channelId' | 'modelId'>, hidden = false) {
    const selected = newSessionModel(input)
    const workspace = updateCatalog(() => directoryWorkspace(cwd))
    const origin = { id: randomUUID(), ...(hidden && { side: { parentId: 'standalone' } }), configRoot: realpathSync(configDir), cwd: realpathSync(cwd) }
    return createSession({ workspaceId: workspace.id }, 'managed', selected, origin)
  }
  function acpContext(id: string, cwd: string) {
    if (!id || !id.trim() || id.length > 128) throw new Error('会话 ID 无效')
    catalog = readCatalog()
    const current = context(id)
    const meta = current.session
    const origin = 'acpOrigin' in meta ? meta.acpOrigin : undefined
    if (!origin || typeof origin !== 'object' || !('id' in origin) || origin.id !== id || !meta.channelId || !meta.modelId
      || !('configRoot' in origin) || origin.configRoot !== realpathSync(configDir)
      || !('cwd' in origin) || origin.cwd !== current.cwd || current.cwd !== realpathSync(cwd)
      || !statSync(current.cwd).isDirectory() || current.workspace.storageMode !== 'project'
      || meta.storageLayout !== 'managed' || meta.agentRuntime !== 'pi' || meta.sourceDelegationId || meta.parentSessionId) {
      throw new Error('无法确认 ACP 会话归属')
    }
    const side = 'side' in origin ? origin.side : undefined
    if (side !== undefined && (typeof side !== 'object' || !side || !('parentId' in side)
      || typeof side.parentId !== 'string' || !side.parentId.trim() || side.parentId.length > 128 || side.parentId === id)) {
      throw new Error('无法确认 ACP 会话归属')
    }
    return current
  }
  return { workspaces, sessions, port, context, createAcp, acpContext, list, messages, commitHistory, insertSession, deleteSession, flush: () => index.flushSync() }
}
