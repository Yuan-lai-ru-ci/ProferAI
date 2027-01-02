import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AgentHostStartRejectedError, createRunService, type AgentHostRun, type TerminalCatalog, type StartRunInput, type RunAnswer, type RunExecuteCallbacks } from '@profer/agent-host'
import { AgentRuntimeCoordinator, createAgentRunContext, createAgentRuntimeProviderAdapter, type RuntimePermissionResult } from '@profer/agent-runtime'
import { PiAgentAdapter, type PiAgentQueryOptions } from '@profer/agent-provider-pi/pi-agent-adapter'
import { sharedLedger, withSession } from './embedded-concurrency'
import { getSessionStorageLayout } from '@profer/session-store'
import { registerIndependentWriter } from '@profer/session-store/execution-lock'
import { createProfer, type ProferOpenOptions, type SDKMessage } from './api'
import { codexCredential, embeddedChannels } from './embedded-channels'
import { assertPiExecution, classifyAgentHistory, compactProviderFields, getEffectiveDisabledToolNames, resolvePiThinkingLevel } from '@profer/shared'
import { buildUserContext, readGlobalMemoryFile, readUserProfile } from '@profer/user-memory'
import { GLOBAL_MEMORY_INDEX_FILE } from '@profer/user-memory'
import { GLOBAL_MEMORY_TOOL_NAMES, loadPiMemoryTools } from '@profer/agent-provider-pi/memory-tools'
import { createEmbeddedResources } from './embedded-resources'
import { nativeFile } from './embedded-history'
import { terminalFeatures } from './embedded-terminal'
import { createEmbeddedStore, selectModel, supportedChannel } from './embedded-store'

import { createAcpFileRecorder } from './acp-file-rewind'
import { acpSessions } from './embedded-acp'
import { ClientToolScope, type ClientServer, type ResourceApproval, validateClientServers } from './acp-resources'
import { authorizeDirectories } from './acp-directories'
import { sessionImages, validateImages } from './embedded-images'
import { supportsPiImages } from '@profer/agent-provider-pi/pi/model-registry'
export { validateClientServers, validateImages }
export type { ClientServer }
export { directoryCandidates } from './acp-directories'

type AcpTurn = {
  cwd: string; servers: ClientServer[]; directories: string[]; approve: ResourceApproval
  expected: { channelId?: string; modelId?: string; permission: TerminalCatalog['permission'] }
  fileChanged?: (toolCallId: string, path: string) => void
}
type ClientRun = AcpTurn & {
  recorder?: ReturnType<typeof createAcpFileRecorder>
  tools: ClientToolScope
  access?: Awaited<ReturnType<typeof authorizeDirectories>>
}

export { createRequestId, ProferSdkError } from './api'
export type * from './api'
export { loginCodex } from './codex-auth'

/** 独立 SDK 仅使用调用方显式提供或已保存的本地渠道。未接入的产品服务不向模型声明。 */
const unsupportedTools = ['EnterPlanMode', 'ExitPlanMode', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TodoRead', 'TodoWrite']
const triggerFor = (requestId: string) => `programmatic:${requestId}`
const isMemoryToolName = (name: string): name is typeof GLOBAL_MEMORY_TOOL_NAMES[number] => (GLOBAL_MEMORY_TOOL_NAMES as readonly string[]).includes(name)

/** 兼容原非交互 SDK 的安全读取；只认托管根内的普通文件，不推断 Pi 路径简写。 */
function managedReadPath(root: string, path: unknown): string | undefined {
  if (typeof path !== 'string' || /^[@~]/.test(path) || /[^\S ]/u.test(path)) return
  try {
    const file = realpathSync(resolve(root, path))
    const local = relative(root, file)
    if (local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local) || !statSync(file).isFile()) return
    return file
  } catch { return undefined }
}

function createEmbeddedHost(configDir: string, options: ProferOpenOptions, release: () => void | Promise<void>, terminal: boolean, channelDir: string) {
  const channels = embeddedChannels(channelDir, options.channels, !terminal && options.channels !== undefined)
  let closing: Promise<void> | undefined
  const assertOpen = () => { if (closing) throw new Error('本地 SDK 已关闭') }
  const clientRuns = new Map<string, ClientRun>()
  const resources = createEmbeddedResources(configDir)
  const store = createEmbeddedStore(configDir, channels, options.preferredModel)
  const pi = new PiAgentAdapter({ host: { modelRegistry: { modifyCodex: channels.modifyCodex } } })
  const runLedger = sharedLedger(configDir)
  const active = new Map<string, { sessionId: string; callbacks: RunExecuteCallbacks; readRoot?: string }>()
  const pending = new Map<string, { runId: string; decide(answer: RunAnswer): void }>()
  const coordinator = new AgentRuntimeCoordinator({
    runLedger,
    adapters: { pi: createAgentRuntimeProviderAdapter('pi', pi) },
    ports: {
      sessions: store.port,
      providerQueryPreparation: {
        async prepare(input, prepared, signal) {
          const { workspace, policy, system, mode } = store.context(input.sessionId)
          const disabled = [...unsupportedTools, ...getEffectiveDisabledToolNames(policy)]
          if (options.askUser === false) disabled.push('AskUserQuestion')
          const memoryEnabled = !policy.disabledToolGroups.includes('memory')
          const memoryTools = await loadPiMemoryTools({
            configDir, disabledTools: policy.disabledTools, disabledToolGroups: policy.disabledToolGroups,
            workspaceConfigDir: workspace.storageMode === 'project' && workspace.rootPath ? join(workspace.rootPath, '.profer') : join(configDir, 'agent-workspaces', workspace.slug),
            workspaceStorageMode: workspace.storageMode === 'project' ? 'project' : 'managed',
            getPermissionMode: () => store.context(input.sessionId).mode, signal,
          })
          if (mode === 'plan') disabled.push('write', 'edit', 'bash', 'PowerShell')
          const additions = mode === 'plan' || input.providerInput?.compactRequest || workspace.storageMode === 'project'
            ? { system: '', prompt: input.prompt, tools: [] }
            : await resources.prepare(workspace, policy, input.prompt, signal)
          const client = input.runId ? clientRuns.get(input.runId) : undefined
          const tools = [...additions.tools, ...memoryTools]
          if (client) {
            // 即使计划模式、压缩或没有额外目录，也不能让文件工具失去主目录约束。
            const requested = mode === 'plan' || input.providerInput?.compactRequest ? [] : client.directories
            client.access = await authorizeDirectories(client.cwd, requested, client.approve, signal)
          }
          if (client && mode !== 'plan' && !input.providerInput?.compactRequest) {
            const external = await client.tools.prepare(configDir, input.sessionId, policy, signal)
            const names = new Set(tools.map(t => t.name))
            for (const tool of external) if (!names.has(tool.name)) tools.push(tool)
          }
          signal.throwIfAborted()
          prepared.tools = tools
          prepared.prompt = additions.prompt
          const identity = memoryEnabled ? buildUserContext({ userName: readUserProfile(configDir).userName,
            memoryIndex: readGlobalMemoryFile(configDir, GLOBAL_MEMORY_INDEX_FILE).content }) : ''
          prepared.systemPrompt = [input.providerInput?.systemPrompt, identity, system, additions.system,
            mode === 'plan' ? '计划模式：只可读取、分析和提出计划。' : ''].filter(Boolean).join('\n\n')
          const access = client?.access
          const observe: PiAgentQueryOptions['onFileChangeObserved'] = (id, fact) => {
            if (!access) return
            client?.recorder?.observe(id, fact)
            if (signal.aborted) return
            try { client?.fileChanged?.(id, access.target(fact.path, true)) }
            catch { /* 路径已失效或不在授权范围，不上报。 */ }
          }
          const providerInput = {
            ...input.providerInput,
            ...(access && {
              ...(access.additional.length > 0 && { additionalDirectories: access.additional }),
              onFileMutation: client?.recorder?.observe,
              onFileWrite: observe, onFileChangeObserved: observe,
            }),
            customTools: tools,
            disallowedTools: disabled,
            enforceToolPermissions: true,
          }
          return providerInput
        },
      },
      events: {
        emit(sessionId, payload) {
          if (payload.kind !== 'profer_event' || (payload.event.type !== 'permission_request' && payload.event.type !== 'ask_user_request')) return
          const request = payload.event.request
          const run = request.runId && active.get(request.runId)
          if (run && run.sessionId === sessionId) run.callbacks.onInteraction?.({ type: payload.event.type, requestId: request.requestId, data: request })
        },
      },
      permissions: {
        createCanUseTool({ sessionId, runId, signal, sendPermissionRequest, sendAskUserRequest, runLifecycle }) {
          return async (toolName, toolInput, tool) => {
            const denied = { behavior: 'deny' as const, message: '本次工具调用未获授权' }
            if (!runId || !active.has(runId)) return denied
            const stop = signal ? AbortSignal.any([signal, tool.signal]) : tool.signal
            if (stop.aborted) return denied
            const { policy, mode } = store.context(sessionId)
            const ask = toolName === 'AskUserQuestion'
            if (isMemoryToolName(toolName)) {
              const short = toolName.split('__').at(-1) ?? toolName
              if (policy.disabledToolGroups.includes('memory') || policy.disabledTools?.includes(short) || policy.disabledTools?.includes(toolName)) return denied
              if (toolName !== 'mcp__global-memory__append_global_memory') return { behavior: 'allow', updatedInput: toolInput }
              if (!options.interactive || mode === 'plan') return denied
            }
            const client = clientRuns.get(runId)
            const fileTool = client && ['Read', 'Write', 'Edit', 'MultiEdit', 'Grep', 'Glob', 'LS'].includes(toolName)
            const originalPath = toolInput.path ?? '.'
            const guardedInput = () => {
              if (!fileTool) return toolInput
              if (!client.access || typeof originalPath !== 'string' || stop.aborted) throw new Error('未授权')
              const file = client.access.target(originalPath, toolName === 'Write')
              return { ...toolInput, path: file, file_path: file }
            }
            try { toolInput = guardedInput() } catch { return denied }
            if (!ask && mode === 'bypassPermissions') {
              return { behavior: 'allow', updatedInput: toolInput }
            }
            const root = active.get(runId)?.readRoot
            if (root && toolName === 'Read') {
              const path = managedReadPath(root, toolInput.path)
              if (path) return { behavior: 'allow', updatedInput: { ...toolInput, file_path: path, path } }
            }
            const requestId = randomUUID()
            const answer = Promise.withResolvers<RuntimePermissionResult>()
            const abort = () => answer.resolve(denied)
            if (ask && (!sendAskUserRequest || !Array.isArray(toolInput.questions) || !toolInput.questions.length || toolInput.proferConfirmation)) return denied
            pending.set(requestId, { runId, decide(answerData) {
              if (ask && 'answers' in answerData) answer.resolve({ behavior: 'allow', updatedInput: { ...toolInput, answers: answerData.answers } })
              else answer.resolve('decision' in answerData && answerData.decision === 'allow' ? { behavior: 'allow' } : denied)
            } })
            stop.addEventListener('abort', abort, { once: true })
            try {
              runLifecycle?.wait(requestId)
              if (ask && sendAskUserRequest && Array.isArray(toolInput.questions)) {
                sendAskUserRequest({ requestId, sessionId, runId, questions: toolInput.questions, toolInput })
              } else sendPermissionRequest({ requestId, sessionId, runId, toolName, toolInput, toolUseID: tool.toolUseID,
                description: tool.description ?? toolName, dangerLevel: toolName === 'Bash' ? 'dangerous' : 'normal' })
              const result = await answer.promise
              if (result.behavior === 'allow' && fileTool) {
                try {
                  const checked = guardedInput()
                  if (checked.path !== toolInput.path) return denied
                  return { behavior: 'allow', updatedInput: checked }
                } catch { return denied }
              }
              return result
            } finally {
              pending.delete(requestId)
              stop.removeEventListener('abort', abort)
              runLifecycle?.resume(requestId)
            }
          }
        },
      },
    },
  })
  const features = terminalFeatures(configDir, channels, store, resources, id => !!coordinator.ownership.getOwner(id), assertOpen)
  const inputs = new Map<string, ReturnType<typeof inputQueueFor>>()
  function inputContext(sessionId: string, uuid: string, triggerId?: string) {
    if (terminal) return createAgentRunContext({ sessionId, initiator: 'user', uuid, triggerId }, randomUUID)
    const source = { type: 'request' as const, id: uuid }
    return createAgentRunContext({ sessionId, initiator: 'external', triggerId,
      taskOrigin: { actor: { type: 'external', id: 'programmatic' }, source },
      taskAuthorization: { kind: 'external', sourceRef: source } }, randomUUID)
  }
  function inputQueueFor(sessionId: string) {
    let native: Parameters<NonNullable<PiAgentQueryOptions['onInputQueue']>>[0] | undefined
    const waiting: string[] = []
    // 只有 Pi 真正消费后才向 Coordinator 记账；取回或停止的输入不进入会话历史。
    function delivered(text: string) {
      const index = waiting.indexOf(text)
      if (index === -1) return
      waiting.splice(index, 1)
      const uuid = randomUUID()
      const context = inputContext(sessionId, uuid)
      const message = { type: 'user', uuid, session_id: sessionId, parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text }] }, _createdAt: Date.now() } as SDKMessage
      void coordinator.queueMessage({ sessionId, context, message, receive: async () => {} })
        .catch(error => console.warn('[SDK] 追加输入已交付，未能同步记录', error))
    }
    const controls: NonNullable<AgentHostRun['inputQueue']> = {
      async send(text, mode) {
        if (!native?.isStreaming || text.trimStart().startsWith('/')) throw new Error('本轮暂不能追加此输入，请在结束后再发送。')
        waiting.push(text)
        try { await native[mode](text) }
        catch (error) { const index = waiting.lastIndexOf(text); if (index >= 0) waiting.splice(index, 1); throw error }
      },
      take() {
        const items = native?.clearQueue()
        const pending = items ? [...items.steering, ...items.followUp] : []
        for (const value of pending) { const i = waiting.indexOf(value); if (i >= 0) waiting.splice(i, 1) }
        return pending
      },
      counts() { return { steering: native?.getSteeringMessages().length ?? 0, followUp: native?.getFollowUpMessages().length ?? 0 } },
    }
    return { controls, onInputQueue(queue: NonNullable<typeof native>) { native = queue }, onQueuedInputStarted: delivered }
  }
  const incoming = new Map<string, AcpTurn & { userUuid?: string; queue: ReturnType<typeof inputQueueFor> }>()
  const service = createRunService({
    supportsImages: !terminal,
    sessions: { get: store.port.getMeta },
    interactivity: options.interactive ? 'supported' : 'unsupported',
    interactionTimeoutMs: options.interactionTimeoutMs,
    validateStart({ requestId, sessionId, blocks }) {
      if (blocks) validateImages(blocks)
      if (features.editing.has(sessionId)) throw new AgentHostStartRejectedError('invalid_input', '会话历史正在更新')
      if (runLedger.findByTrigger(triggerFor(requestId))) throw new AgentHostStartRejectedError('request_replayed', '此请求已执行，不能重复提交')
    },
    async execute({ sessionId, runId, requestId, prompt, blocks }, callbacks) {
      const turn = incoming.get(requestId)
      return withSession(configDir, sessionId, async () => {
        const { session: meta, workspace, cwd, policy, mode } = turn ? store.acpContext(sessionId, turn.cwd) : store.context(sessionId)
        if (turn && (meta.channelId !== turn.expected.channelId || meta.modelId !== turn.expected.modelId)) throw new Error('会话模型已变更，请重新加载')
        if (turn && mode !== turn.expected.permission.mode) throw new Error('会话权限已变更，请重新加载')
        if (meta.sourceDelegationId || meta.parentSessionId) throw new Error('请在原宿主中续接子会话')
        assertPiExecution('pi', classifyAgentHistory(meta.agentRuntime))
        const rows = channels.read()
        if (terminal && (!meta.channelId || !rows.some(row => row.id === meta.channelId))) {
          throw new Error('原渠道在本机终端不可用，请用 /model 确认要使用的渠道，或连接桌面后续聊。')
        }
        const { channel, model } = selectModel(rows, meta.channelId, meta.modelId)
        if (blocks && !turn && !await supportsPiImages(channel.provider, model.id)) throw new Error('模型不支持图片')
        const images = sessionImages(configDir, sessionId)
        const content = blocks?.map(block => block.type === 'text' ? block : {
          type: 'image', mimeType: block.mimeType, proferImageRef: images.save(block.data),
        }) ?? [{ type: 'text', text: prompt }]
        const context = inputContext(sessionId, requestId, triggerFor(requestId))
        const layout = getSessionStorageLayout(sessionId)
        const piSessionDir = layout?.kind === 'project' && layout.dataDir ? join(layout.dataDir, 'pi')
          : terminal ? join(configDir, 'sdk-config', 'sessions', 'pi') : join(configDir, 'pi-sessions')
        const inputQueue = turn?.queue ?? inputs.get(requestId)
        const providerInput = {
          onInputQueue: inputQueue?.onInputQueue, onQueuedInputStarted: inputQueue?.onQueuedInputStarted,
          apiKey: channel.apiKey, baseUrl: channel.baseUrl, provider: channel.provider, channelId: channel.id,
          codexOAuthCredentials: codexCredential(channel),
          channelName: channel.name, context1m: model.context1m, xaiApiProtocol: channel.apiProtocol,
          permissionMode: mode, getPermissionMode: () => store.context(sessionId).mode, skillSlugs: [], ...(blocks ? {} : compactProviderFields(prompt)),
          orderedInput: blocks, imageStore: images, refreshToolSelection: !!turn,
          thinkingLevel: resolvePiThinkingLevel(meta.openAIThinkingLevel, { agentThinking: true, agentEffort: policy.effort }, channel.provider),
          ...(meta.openAIThinkingLevel != null && { openAIThinkingLevel: meta.openAIThinkingLevel }),
          runtimeEnv: { env: {}, shellKind: 'posix', shellPath: '/bin/bash' },
          resumeSessionFile: nativeFile(configDir, meta),
          systemPrompt: '你是 Profer，正在本地工作区中协助用户。只使用当前提供的工具并遵循当前会话的权限模式。',
          piAgentDir: join(configDir, 'pi'), piSessionDir, resumeSessionId: meta.sdkSessionId,
          onSessionId: (sdkSessionId, piSessionFile) => store.port.updateMeta(sessionId, { sdkSessionId, piSessionFile }),
          onPiEntryBindings: bindings => store.port.updateMeta(sessionId, { piEntryBindings: { ...store.port.getMeta(sessionId)?.piEntryBindings, ...bindings } }),
        } satisfies Omit<PiAgentQueryOptions, 'sessionId' | 'prompt'>
        if (terminal && meta.title === '新会话' && !meta.sdkSessionId) store.port.updateMeta(sessionId, { title: prompt.trim().split('\n')[0]!.slice(0, 56) || '新会话' })
        const userUuid = terminal ? requestId : randomUUID()
        if (turn) turn.userUuid = userUuid
        const recorder = turn && mode !== 'plan' ? createAcpFileRecorder(configDir, sessionId, cwd, userUuid) : undefined
        const releaseResources = resources.beginRun(workspace)
        if (turn) clientRuns.set(runId, { ...turn, recorder, tools: new ClientToolScope(turn.servers, turn.approve) })
        active.set(runId, { sessionId, callbacks, readRoot: !options.interactive && workspace.storageMode !== 'project' ? cwd : undefined })
        try {
          const handle = coordinator.run({ sessionId, runId, context, initiator: terminal ? 'user' : 'external', prompt, runtime: 'pi', cwd,
            channelId: channel.id, modelId: model.id, workspaceId: meta.workspaceId, providerInput,
            persistedUserMessage: { type: 'user', uuid: userUuid, parent_tool_use_id: null, message: { content } },
          }, {
            onEvent() {}, onRunStarted: callbacks.onAdmitted, onMessage: callbacks.onMessage,
          })
          return await handle.promise
        } finally {
          active.delete(runId)
          const client = clientRuns.get(runId)
          clientRuns.delete(runId)
          await Promise.all([client?.tools.close(), releaseResources()])
        }
      })
    },
    async stop(runId) {
      const run = active.get(runId)
      if (run) await coordinator.captureStop(run.sessionId, runId)?.()
    },
    respond(runId, requestId, answer) {
      const request = pending.get(requestId)
      if (request?.runId !== runId) return false
      request.decide(answer)
      return true
    },
  })
  async function close() {
    await service.shutdown()
    await coordinator.stopAll()
    if (coordinator.ownership.ownerCount() || features.editing.size) throw new Error('运行资源尚未释放，保留实例登记')
    try { await resources.close() } finally {
      pi.dispose()
      store.flush()
      await release()
    }
  }
  return {
    acp: {
      ...acpSessions(configDir, store, channels, features),
      async start(input: StartRunInput, turn: AcpTurn) {
        assertOpen()
        if (!options.interactive || terminal) throw new Error('ACP 需要独立交互宿主')
        validateClientServers(turn.servers)
        const { session } = store.acpContext(input.sessionId, turn.cwd)
        if (input.blocks) {
          const { channel, model } = selectModel(channels.read(), session.channelId, session.modelId)
          if (!await supportsPiImages(channel.provider, model.id)) throw new Error('模型不支持图片')
        }
        const queue = inputQueueFor(input.sessionId)
        const pendingTurn: AcpTurn & { userUuid?: string; queue: typeof queue } = { ...turn, queue }
        incoming.set(input.requestId, pendingTurn)
        try {
          const run = await service.start(input)
          const cleanup = () => incoming.delete(input.requestId)
          void run.result().then(cleanup, cleanup)
          // 仅供本次 ACP 运行追加入队，不向客户端开放终端的取回、检查或 followUp。
          return { ...run, get userUuid() { return pendingTurn.userUuid }, steer: (text: string) => queue.controls.send(text, 'steer') }
        } catch (error) {
          incoming.delete(input.requestId)
          throw error
        }
      },
    },
    channels: features.channels, workspaces: store.workspaces, sessions: features.sessions,
    runs: {
      async start(input: StartRunInput) {
        if (!terminal) return service.start(input)
        const queue = inputQueueFor(input.sessionId)
        inputs.set(input.requestId, queue)
        try {
          const run = await service.start(input)
          return { ...run, inputQueue: queue.controls }
        } finally { inputs.delete(input.requestId) }
      },
      async get(id: string) { return service.get(id) },
    },
    close() { return closing ??= close() },
  }
}

async function open(options: ProferOpenOptions, terminal: boolean) {
  if (!options.configDir?.trim()) throw new Error('需要明确的配置根')
  const ms = options.interactionTimeoutMs
  if (ms !== undefined && (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)) throw new Error('交互超时无效')
  if (process.platform === 'win32') throw new Error('独立宿主暂不支持 Windows 原生写锁')
  const dir = resolve(options.configDir)
  const release = registerIndependentWriter(dir)
  try { return createEmbeddedHost(dir, options, release, terminal, resolve(options.channelDir ?? dir)) }
  catch (error) { release(); throw error }
}

/** CLI 只读查询不启动执行宿主，不创建工作区、写锁或渠道文件。 */
export function listSavedChannels(configDir: string) {
  return embeddedChannels(configDir).read().filter(supportedChannel).map(
    ({ id, name, provider, models, enabled, agentRuntimes }) => ({ id, name, provider, models, enabled, agentRuntimes }),
  )
}

/** 终端入口与程序调用共享同一执行/持久化，不把 SDK 请求冒充成人类消息。 */
export async function openTerminal(options: Pick<ProferOpenOptions, 'configDir' | 'channels' | 'channelDir'>) {
  const { acp: _acp, ...host } = await open({ ...options, mode: 'local', interactive: true }, true)
  return host
}
/** ACP 使用独立、非终端宿主，禁止借此入口获取渠道编辑及全局会话管理能力。 */
export async function openAcp(options: Pick<ProferOpenOptions, 'configDir' | 'channels' | 'channelDir' | 'preferredModel'>) {
  const { acp, close } = await open({ ...options, mode: 'local', interactive: true, askUser: false }, false)
  return { ...acp, close }
}
export const Profer = createProfer(options => open(options, false))
export default Profer
