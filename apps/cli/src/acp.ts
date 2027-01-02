import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError, type AgentContext, type NewSessionRequest, type ResumeSessionRequest } from '@agentclientprotocol/sdk/unstable'
import { createRequestId } from '@profer/sdk'
import { openAcp, directoryCandidates, type ClientServer } from '@profer/sdk/embedded'
import { isAbsolute } from 'node:path'
import { realpathSync, statSync } from 'node:fs'
import { version } from '../package.json'
import { readProferChannels } from './programmatic-config'
import { readTuiPreferences } from './tui/preferences'
import { forwardTurn } from './acp-turn'
import { approveResource, clientServers, configOptions, modelValue, promptInput, replay, steeringInput, hiddenSession, forkPoint, rewindInput, type ModelState } from './acp-mapping'

interface Turn { controller: AbortController; finished: Promise<void>; steer?: (text: string) => Promise<void> }
interface Session {
  cwd: string; servers: ClientServer[]; directories: string[]; model: ModelState
  turn?: Turn; switching?: boolean; hidden?: boolean
}

// 握手声明的是 CLI 可接收的内容类型；每轮仍按当前模型检查视觉能力。
const capabilities = {
  loadSession: true,
  sessionCapabilities: { fork: { _meta: { forkAtMessage: true } }, close: {}, resume: {}, additionalDirectories: {} },
  promptCapabilities: { image: true },
  mcpCapabilities: { http: true, sse: true },
}

function resources(params: NewSessionRequest | ResumeSessionRequest) {
  if (params.systemPrompt || params.configOptions?.length) throw RequestError.invalidParams(undefined, '暂不支持系统提示或初始配置覆盖')
  const servers = clientServers(params.mcpServers ?? [])
  try {
    if (!isAbsolute(params.cwd) || !statSync(params.cwd).isDirectory()) throw new Error()
    const cwd = realpathSync(params.cwd)
    const directories = directoryCandidates(cwd, params.additionalDirectories ?? [])
    return { cwd, servers, directories }
  } catch { throw RequestError.invalidParams(undefined, '请使用存在的绝对工作目录') }
}

/** 连接只持有通过本地归属检查的会话。临时资源不保存到工作区。 */
export async function serveAcp(configDir: string, model: { channelId?: string; modelId?: string }, channelDir?: string) {
  const sessions = new Map<string, Session>()
  const loading = new Set<string>()
  const disconnected = new AbortController()
  let opening: ReturnType<typeof openAcp> | undefined
  const { session, initialize } = methods.agent
  function host() {
    return opening ??= openAcp({ configDir, channelDir, channels: readProferChannels(),
      preferredModel: () => readTuiPreferences(channelDir ?? configDir).selection })
      .catch(error => { opening = undefined; throw error })
  }
  function idle(id: string) {
    const state = sessions.get(id)
    if (loading.has(id) || state?.turn || state?.switching) throw RequestError.invalidRequest(undefined, '会话正在运行或恢复')
    if (!state) throw RequestError.sessionNotFound(id)
    return state
  }
  async function setup(params: NewSessionRequest | ResumeSessionRequest, client: AgentContext, signal: AbortSignal, load: boolean) {
    const input = resources(params)
    const id = 'sessionId' in params ? params.sessionId : undefined
    if (id !== undefined) {
      if (!id.trim()) throw RequestError.invalidParams(undefined, '需要会话 ID')
      if (sessions.has(id) || loading.has(id)) throw RequestError.invalidRequest(undefined, '会话已绑定或正在恢复')
      loading.add(id)
    }
    try {
      const sdk = await host()
      const stop = AbortSignal.any([signal, disconnected.signal])
      stop.throwIfAborted()
      const restored = id ? await sdk.restore(id, input.cwd) : undefined
      if (restored?.hidden) throw RequestError.sessionNotFound(restored.sessionId)
      const hidden = !id && hiddenSession(params._meta)
      const selected = restored ?? sdk.create(input.cwd, model, hidden)
      if (load && restored) await replay(client, restored.sessionId, restored.messages, stop)
      stop.throwIfAborted()
      const pending = []
      // 创建和恢复时只登记候选资源；在本轮获得明确授权后才启用。
      if (input.servers.length) pending.push('MCP 服务')
      if (input.directories.length) pending.push('额外目录')
      if (pending.length) process.stderr.write(`[ACP] 客户端资源待本轮授权：${pending.join('、')}。\n`)
      const { sessionId, revision, channelId, modelId, models, permission } = selected
      sessions.set(sessionId, { ...input, hidden, model: { revision, channelId, modelId, models, permission } })
      return { sessionId, configOptions: configOptions(selected) }
    } catch (error) {
      if (id && error instanceof Error && error.message.includes('另一个窗口执行')) throw RequestError.invalidRequest(undefined, '会话正在使用')
      if (id) throw RequestError.sessionNotFound(id)
      throw RequestError.internalError(undefined, '无法创建会话，请检查项目目录和模型配置，确认没有旧 Core 独占配置根')
    } finally { if (id) loading.delete(id) }
  }
  async function configure(id: string, key: string, value: unknown) {
    const state = idle(id)
    const { model } = state
    const selected = key === 'mode' ? model.permission.options.find(option => option === value)
      : key === 'model' ? model.models.find(row => modelValue(row) === value) : undefined
    if (!selected) throw RequestError.invalidParams(undefined, '无效的模型或权限选项')
    state.switching = true
    try {
      const sdk = await host()
      state.model = typeof selected === 'string' ? await sdk.switchMode(id, state.cwd, model.revision, selected)
        : await sdk.switchModel(id, state.cwd, model.revision, selected)
      return { configOptions: configOptions(state.model) }
    } catch { throw RequestError.invalidRequest(undefined, '会话忙碌、已变更或选项已失效，请重新加载') }
    finally { state.switching = false }
  }
  const app = agent({ name: 'profer' })
    .onRequest(initialize, ({ params }) => {
      if (params.protocolVersion < PROTOCOL_VERSION) throw RequestError.unsupportedProtocolVersion(params.protocolVersion, [PROTOCOL_VERSION])
      return { protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'profer', title: 'Profer', version },
        agentCapabilities: capabilities, authMethods: [], _meta: { steering: { supported: true }, profer: { rewind: true, fileRewind: true, sideChat: true } } }
    })
    .onRequest(session.new, ({ params, client, signal }) => setup(params, client, signal, false))
    .onRequest(session.load, async ({ params, client, signal }) => {
      const { configOptions } = await setup(params, client, signal, true)
      return { configOptions }
    })
    .onRequest(session.resume, async ({ params, client, signal }) => {
      const { configOptions } = await setup(params, client, signal, false)
      return { configOptions }
    })
    .onRequest(session.fork, async ({ params }) => {
      const hidden = hiddenSession(params._meta)
      const source = hidden ? sessions.get(params.sessionId) : idle(params.sessionId)
      if (!source || source.hidden) throw RequestError.sessionNotFound(params.sessionId)
      const input = resources(params)
      if (source.cwd !== input.cwd || params.cursorId != null) throw RequestError.invalidParams(undefined, '分叉目录或锚点无效')
      const point = forkPoint(params._meta)
      const sdk = await host()
      try {
        const { messages: _messages, sessionId, ...model } = await sdk.fork(params.sessionId, input.cwd, point, hidden)
        sessions.set(sessionId, { ...input, model, hidden })
        return { sessionId, configOptions: configOptions(model) }
      } catch { throw RequestError.invalidRequest(undefined, '无法从此回复分叉，请确认会话已有完整回复并重新加载') }
    })
    .onRequest('_profer/rewind', rewindInput, async ({ params: { sessionId, cwd, ref, restoreFiles } }) => {
      const state = idle(sessionId)
      if (state.hidden || realpathSync(cwd) !== state.cwd) throw RequestError.invalidParams(undefined, '回退目录或会话无效')
      state.switching = true
      try {
        const sdk = await host()
        const { messages: _messages, ...updated } = await sdk.rewind(sessionId, state.cwd, { ref, revision: state.model.revision }, restoreFiles)
        state.model = updated
        return { sessionId }
      } catch { throw RequestError.invalidRequest(undefined, '回退失败：会话或文件已变化，或缺少安全恢复记录，请检查后重试') }
      finally { state.switching = false }
    })
    .onRequest(session.setConfigOption, ({ params }) => configure(params.sessionId, params.configId, params.value))
    .onRequest(session.setMode, async ({ params }) => {
      await configure(params.sessionId, 'mode', params.modeId)
      return {}
    })
    .onRequest('_session/steering', steeringInput, async ({ params: { sessionId, text }, signal }) => {
      const state = sessions.get(sessionId)
      if (!state) throw RequestError.sessionNotFound(sessionId)
      const turn = state.turn
      if (!text || !turn?.steer || signal.aborted || turn.controller.signal.aborted) return { outcome: 'promptRequired' }
      try {
        await turn.steer(text)
        return { outcome: 'injected' }
      } catch { return { outcome: 'promptRequired' } }
    })
    .onRequest(session.prompt, async ({ params, client, signal }) => {
      const { sessionId } = params
      const state = idle(sessionId)
      const input = promptInput(params.prompt)
      const abort = new AbortController(), done = Promise.withResolvers<void>()
      const turn: Turn = { controller: abort, finished: done.promise }
      state.turn = turn
      const stop = AbortSignal.any([signal, abort.signal, disconnected.signal])
      try {
        const sdk = await host()
        if (stop.aborted) return { stopReason: 'cancelled' }
        if (sdk.current(sessionId, state.cwd).permission.mode !== state.model.permission.mode) {
          throw RequestError.invalidRequest(undefined, '会话权限已变更，请重新加载')
        }
        const changes = new Map<string, Set<string>>()
        const run = await sdk.start({ sessionId, requestId: createRequestId(), ...input }, {
          fileChanged(id, path) {
            const paths = changes.get(id) ?? new Set<string>()
            paths.add(path)
            changes.set(id, paths)
          },
          cwd: state.cwd, servers: state.servers, directories: state.directories, expected: state.model,
          approve: approveResource(client, sessionId, stop),
        })
        turn.steer = run.steer
        const cancel = () => { turn.steer = undefined; void run.cancel() }
        if (stop.aborted) cancel()
        else stop.addEventListener('abort', cancel, { once: true })
        try {
          const response = await forwardTurn(client, run, stop, changes)
          return { ...response, _meta: { ...response._meta, proferUserId: run.userUuid } }
        }
        catch (error) { await run.cancel(); throw error }
        finally {
          stop.removeEventListener('abort', cancel)
          if (sessions.has(sessionId)) {
            const next = sdk.current(sessionId, state.cwd)
            // 不可把另一窗口的新权限悄悄当成本窗口已确认的权限，尤其在执行失败后的重试。
            if (next.permission.mode === state.model.permission.mode) state.model = next
          }
        }
      } catch (error) {
        if (stop.aborted) return { stopReason: 'cancelled' }
        if (error instanceof RequestError) throw error
        if (error instanceof Error && error.message === '模型不支持图片') throw RequestError.invalidParams(undefined, '当前模型不支持图片或未确认视觉能力')
        throw RequestError.internalError(undefined, '会话执行失败，请检查模型和目录')
      } finally { state.turn = undefined; done.resolve() }
    })
    .onNotification(session.cancel, ({ params }) => { sessions.get(params.sessionId)?.turn?.controller.abort() })
    .onRequest(session.close, async ({ params }) => {
      const state = sessions.get(params.sessionId)
      if (!state) throw RequestError.sessionNotFound(params.sessionId)
      if (state.switching) throw RequestError.invalidRequest(undefined, '正在切换会话配置')
      sessions.delete(params.sessionId)
      state.turn?.controller.abort()
      await state.turn?.finished
      if (state.hidden) await (await host()).deleteSide(params.sessionId, state.cwd)
      return {}
    })
  const output = new WritableStream<Uint8Array>({
    write(bytes) { return new Promise<void>((resolve, reject) => process.stdout.write(bytes, error => error ? reject(error) : resolve())) },
  })
  const connection = app.connect(ndJsonStream(output, Bun.stdin.stream()))
  const close = () => connection.close()
  process.on('SIGTERM', close).on('SIGINT', close).on('SIGHUP', close)
  try { await connection.closed }
  finally {
    disconnected.abort()
    for (const state of sessions.values()) state.turn?.controller.abort()
    const sdk = await opening?.catch(() => undefined)
    if (sdk) for (const [id, state] of sessions) {
      if (!state.hidden) continue
      await state.turn?.finished
      await sdk.deleteSide(id, state.cwd).catch(() => process.stderr.write('[ACP] 未能清理临时会话。\n'))
    }
    await sdk?.close()
    process.off('SIGTERM', close).off('SIGINT', close).off('SIGHUP', close)
  }
}
