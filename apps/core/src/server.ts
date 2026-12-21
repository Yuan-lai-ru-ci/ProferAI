import { writeCoreOAuthChannel } from './channel-oauth'
import { coreDomainOperationAllowed, projectCoreDomainError } from './domain-operations'
import { CORE_RESOURCE_OPERATIONS } from './resource-operations'
import { CORE_RESOURCE_OPERATIONS_CAPABILITY, coreResourceOperationCapability, CORE_CHAT_REQUEST_OPERATIONS, CORE_CHAT_REQUESTS_CAPABILITY, CORE_CHAT_TOOL_CREDENTIAL_OPERATIONS, CORE_CHAT_TOOLS_CREDENTIALS_CAPABILITY, type CoreChatPublicErrorV1 } from '@profer/shared'
import { createAgentRunContext } from '@profer/agent-runtime'
import { pairedChannelDisplay, pairedHttpAllowed, type CoreRequestPrincipal } from './paired-policy'
import { readCoreOsId } from './os-identity'
import type { Socket } from 'node:net'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AgentSessionMeta, ChannelCreateInput, ChannelUpdateInput } from '@profer/shared'
import { ChatRequestRejectedError } from './chat'
import { stopCoreAgent } from './agent-stop-operation'
import type { CoreAgentRuntime, CoreEvent } from './runtime'
import { CORE_ATTACHMENT_BODY_MAX_BYTES } from './core-attachment-service'
import { attachCoreWebSocketGateway } from './gateway'
import type { WebSocketServer } from 'ws'
import { reference as validatePresetReference } from './resource-preset-validation'
import { parseCoreMessageOptions } from './message-input'
import { discoverCoreModels, testCoreChannel } from './channel-probe'
import { describeCoreDebugState, resetCoreSessionData, type CoreDebugOptions } from './debug'
import { corePerfMetrics } from './perf-metrics'
import { executeCorePlanningOperation } from './planning-operations'
import { CORE_USER_PROFILE_OPERATIONS } from './user-profile-operations'
import { validateProfileAccessPassword } from './profile-access'
import { CORE_HOST_CAPABILITIES } from './host-capabilities'
import { createCoreDirectory, describeCoreFileSystem, listCoreDirectories, planCoreProject, probeCoreDirectory } from './core-fs-service'
import { parseExecutionPreferences, buildAgentSessionUiProjection, PLANNING_CONFLICT_ERROR, PROVIDER_CAPABILITIES, assertPiExecution, classifyAgentHistory } from '@profer/shared'
import { projectSessionForTransport } from './session-transport'

export interface CoreHealth {
  status: 'ok'
  service: 'profer-core'
  version: string
}

export interface CoreServerOptions {
  version: string
  runtime?: CoreAgentRuntime
  apiKey?: string
  coreId?: string
  /** 自定义设备认证；成功仅授予paired权限，不得提升为本机owner。 */
  authorizeRequest?: (request: IncomingMessage) => boolean
  connectionHandler?: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>
  onEvent?: (event: CoreEvent) => void
  /** 仅 PROFER_CORE_DEBUG=1 时传入；不存在时不挂载 /debug/*。 */
  debug?: CoreDebugOptions
}

interface Subscriber {
  sessionId: string
  response: ServerResponse
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.statusCode = statusCode
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('content-length', Buffer.byteLength(payload))
  response.end(payload)
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return readBoundedJson(request, 4 * 1024 * 1024, 'Core')
}

class BoundedBodyError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message) }
}

/** 读取期间限制字节总量；只对显式调用方启用，不改变消息/图片接口契约。 */
function readBoundedJson(request: IncomingMessage, maxBytes: number, label: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      request.off('data', onData); request.off('end', onEnd)
      request.off('error', onError); request.off('aborted', onAborted)
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      chunks.length = 0
      cleanup()
      // 响应错误后仍可能收到socket reset，不能让未监听的流error成为进程异常。
      request.once('error', () => {})
      request.resume(); reject(error)
    }
    const onError = (error: Error): void => fail(error)
    const onAborted = (): void => fail(new BoundedBodyError(`${label} request aborted`, 400))
    const onData = (chunk: Buffer): void => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) { fail(new BoundedBodyError(`${label} request body too large`, 413)); return }
      chunks.push(chunk)
    }
    const onEnd = (): void => {
      if (settled) return
      settled = true
      cleanup()
      try {
        const value: unknown = size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('request body must be a JSON object')
        resolve(value as Record<string, unknown>)
      } catch (error) { reject(error) }
    }
    const timer = setTimeout(() => fail(new BoundedBodyError(`${label} request body timed out`, 408)), 30_000)
    const declaredLength = request.headers['content-length']
    if (declaredLength !== undefined && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > maxBytes)) {
      fail(new BoundedBodyError(`${label} request body too large`, 413))
      return
    }
    request.on('data', onData); request.once('end', onEnd)
    request.once('error', onError); request.once('aborted', onAborted)
  })
}

function readPlanningJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return readBoundedJson(request, 1024 * 1024, 'Planning')
}

function authorized(request: IncomingMessage, apiKey?: string): boolean {
  if (!apiKey) return true
  return request.headers.authorization === `Bearer ${apiKey}`
}

function sessionIdFromPath(pathname: string, suffix: string): string | undefined {
  const prefix = '/sessions/'
  if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) return undefined
  const value = pathname.slice(prefix.length, pathname.length - suffix.length)
  return value || undefined
}

function sendEvent(response: ServerResponse, event: unknown): void {
  response.write(`data: ${JSON.stringify(event)}\n\n`)
}

export function createCoreServer(options: CoreServerOptions): Server {
  const subscribers = new Set<Subscriber>()
  // 配对连接的档案密码失败计数按来源地址收敛；连续失败后短暂锁定，避免在线暴力尝试。
  const profileAccessFailures = new Map<string, { failures: number; lockedUntil: number }>()
  const PROFILE_ACCESS_MAX_FAILURES = 5
  const PROFILE_ACCESS_LOCK_MS = 60_000
  const PROFILE_ACCESS_OPERATIONS = new Set<string>(CORE_USER_PROFILE_OPERATIONS)
  const runtime = options.runtime
  const emit = (event: CoreEvent): void => {
    options.onEvent?.(event)
    for (const subscriber of subscribers) {
      if (subscriber.sessionId === event.sessionId) sendEvent(subscriber.response, event)
    }
  }
  const unsubscribe = runtime?.subscribe(emit)

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (options.connectionHandler && await options.connectionHandler(request, response)) return
    if (request.method === 'GET' && url.pathname === '/health') {
      sendJson(response, 200, { status: 'ok', service: 'profer-core', version: options.version } satisfies CoreHealth)
      return
    }
    if (!(options.authorizeRequest ? options.authorizeRequest(request) : authorized(request, options.apiKey))) {
      sendJson(response, 401, { error: 'unauthorized' })
      return
    }
    const principal: CoreRequestPrincipal = options.authorizeRequest ? 'paired' : 'owner'
    if (principal === 'paired' && !pairedHttpAllowed(request.method, url.pathname)) {
      sendJson(response, 403, { error: 'owner_only' }); return
    }
    if (url.pathname === '/account/operations') {
      const address = request.socket.remoteAddress
      // authorizeRequest 是配对/LAN 的设备授权，绝不能提升为本机 owner。
      if (!runtime?.accountAvailable || options.authorizeRequest || !options.apiKey || !authorized(request, options.apiKey) || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address ?? '')) {
        sendJson(response, 403, { error: '账号操作仅允许本机 owner' }); return
      }
      if (request.method !== 'POST') { sendJson(response, 405, { error: 'method not allowed' }); return }
      try {
        const body = await readBoundedJson(request, 64 * 1024, 'Core account')
        if (typeof body.operation !== 'string' || !Array.isArray(body.args)) throw new Error('账号操作参数无效')
        sendJson(response, 200, { result: await runtime.accountOperation(body.operation, body.args) })
      } catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : '账号操作失败' }) }
      return
    }
    if (request.method === 'GET' && url.pathname === '/identity') {
      sendJson(response, 200, {
        protocolVersion: 1,
        coreId: options.coreId ?? 'test-core',
        version: options.version,
        /** 所属 Core 的运行平台；桌面据此决定路径文案和“本机/对面”行为。 */
        platform: process.platform,
        osId: readCoreOsId(),
        hostCapabilities: CORE_HOST_CAPABILITIES,
        capabilities: [
          // 以下能力都依赖运行时装配；没有运行时只剩 /health 与身份查询可用。
          ...(runtime ? ['sessions.read', 'sessions.write', 'workspaces.read',
            // paired 只允许读取与新建工作区，不能改写或删除；桌面宿主 RPC 同样仅限 owner。
            ...(principal === 'owner' ? ['workspaces.write', 'desktop.host'] : []),
            'agent.turn-skills.v1',
            'agent.work-contract.v1',
            'agent.turn-user-mcp.v1',
            'agent.pi', 'agent.events', 'agent.stop', 'agent.stop.run.v1', 'agent.rewind.recovery.v1', 'agent.processes.v1',
            'planning', 'planning.todo-execution.v1', 'task.execution.v1', 'automation', 'automation.feishu_destinations.v1', 'delegation', 'agent.events.resume'] : []),
          // 资源管理（预设/Skills/MCP/工作区能力）属于同一 Core 的执行授权，owner 与配对连接都可使用；
          // 账号凭据、渠道写入与用户画像不在此列（画像由领域操作单独管控）。
          ...(runtime ? ['resources.manage', CORE_RESOURCE_OPERATIONS_CAPABILITY, ...CORE_RESOURCE_OPERATIONS.map(coreResourceOperationCapability)] : []),
          // 渠道 OAuth 凭据回写仅 owner server（本机 apiKey）可用。
          ...(principal === 'owner' && runtime && options.apiKey ? ['channels.oauth'] : []),
          ...(runtime?.domainOperation ? runtime.domainOperation.capabilities(principal) : []),
          ...(runtime?.chat ? ['chat', 'chat.stop.run.v1',
            // 凭据写入只对 owner 放行（见下方 /chat/operations 门禁），能力广告必须同口径：
            // 否则配对连接的设置页会显示「保存凭据」按钮，点击后才收到 403。
            ...runtime.chat.chatToolCapabilities.filter(capability => principal === 'owner' || capability !== CORE_CHAT_TOOLS_CREDENTIALS_CAPABILITY)] : []),
          ...(runtime?.chat && 'requestProtocolVersion' in runtime.chat && runtime.chat.requestProtocolVersion === 1 ? [CORE_CHAT_REQUESTS_CAPABILITY] : []),
        ],
      })
      return
    }
    if (!runtime) {
      if (request.method === 'GET' && url.pathname !== '/health') sendJson(response, 404, { error: 'not_found' })
      else sendJson(response, 503, { error: 'runtime_unavailable' })
      return
    }
    try {
      if (request.method === 'POST' && url.pathname === '/chat/operations') {
        let body: Record<string, unknown>
        try { body = await readBoundedJson(request, CORE_ATTACHMENT_BODY_MAX_BYTES, 'Core Chat') } catch (error) {
          // 尚未解析不能猜operation；只固定解析错误，保留限额/超时的状态及关闭连接语义。
          if (error instanceof BoundedBodyError) throw error
          throw new Error('Core Chat请求正文无效')
        }
        if (body.operation === CORE_CHAT_REQUEST_OPERATIONS.SUBMIT || body.operation === CORE_CHAT_REQUEST_OPERATIONS.STATUS) {
          // 只有明确的写入前拒绝可确认未受理；其余失败不推断可重放。
          if (!Array.isArray(body.args) || Object.keys(body).some(key => key !== 'operation' && key !== 'args')) {
            sendJson(response, 400, { error: { version: 1, code: 'INVALID_CHAT_REQUEST', message: 'Core Chat请求参数无效', disposition: 'rejected' } satisfies CoreChatPublicErrorV1 })
            return
          }
          try {
            const result = await runtime.chat.operation(body.operation, body.args)
            sendJson(response, 200, { result: result ?? null })
          } catch (error) {
            if (error instanceof ChatRequestRejectedError) {
              sendJson(response, 409, { error: { version: 1, code: 'INVALID_CHAT_REQUEST', message: error.message, disposition: 'rejected' } satisfies CoreChatPublicErrorV1 })
              return
            }
            // 仅记录已收窄的操作名，不读取可能含敏感信息的原始错误。
            try {
              console.error(`[Core] Chat请求操作失败 operation=${body.operation}（详情已隐藏）`)
            } catch {
              // 诊断失败不能改变固定 unknown 响应。
            }
            sendJson(response, 400, { error: { version: 1, code: 'CHAT_REQUEST_UNAVAILABLE', message: 'Core Chat请求状态未知，请查询原请求', disposition: 'unknown' } satisfies CoreChatPublicErrorV1 })
          }
          return
        }
        if (typeof body.operation !== 'string' || !Array.isArray(body.args)) throw new Error('Core Chat操作或参数无效')
        // 凭据读写只属于 owner：配对连接可以聊天，但不能改写当前 Core 的搜索凭据。
        if (principal !== 'owner' && CORE_CHAT_TOOL_CREDENTIAL_OPERATIONS.has(body.operation)) {
          sendJson(response, 403, { error: '该 Chat 工具操作仅限 Core 所有者' })
          return
        }
        const result = await runtime.chat.operation(body.operation, body.args)
        sendJson(response, 200, { result: result ?? null })
        return
      }
      if (request.method === 'POST' && url.pathname === '/domain/operations' && runtime.domainOperation) {
        try {
          const body = await readBoundedJson(request, 2 * 1024 * 1024 + 4096, 'Core domain')
          const operation = body.operation
          const args = body.args
          if (typeof operation !== 'string' || !Array.isArray(args)
            || Object.keys(body).some(key => !['operation', 'args', 'profilePassword'].includes(key))
            || (body.profilePassword !== undefined && (!PROFILE_ACCESS_OPERATIONS.has(operation) || typeof body.profilePassword !== 'string' || body.profilePassword.length > 200))) {
            throw new Error('INVALID_DOMAIN_REQUEST')
          }
          if (!coreDomainOperationAllowed(principal, operation)) {
            // 用户档案对配对连接不直接开放：owner 设置访问密码后，凭密码放行
            // getUserProfile / updateUserProfile；其余 owner 专属领域操作仍然拒绝。
            if (!(principal === 'paired' && PROFILE_ACCESS_OPERATIONS.has(operation)) || !runtime.profileAccess) {
              sendJson(response, 403, { code: 'FORBIDDEN_DOMAIN_OPERATION', error: '无权执行此 Core 领域操作' }); return
            }
            const access = runtime.profileAccess
            if (!access.configured()) {
              sendJson(response, 403, { code: 'PROFILE_ACCESS_NOT_CONFIGURED', error: '该 Core 尚未设置用户档案访问密码' }); return
            }
            // 配对连接的档案密码失败计数按「连接凭据」收敛；无凭据的旧调用回落到来源地址。
          // 只按地址会在中继/隧道后把所有设备并进同一桶：一台输错会连坐其它设备。
          const authorization = typeof request.headers.authorization === 'string' ? request.headers.authorization.trim() : ''
          const source = authorization
            ? `credential:${createHash('sha256').update(authorization).digest('hex').slice(0, 24)}`
            : `address:${request.socket.remoteAddress ?? 'unknown'}`
            const bucket = profileAccessFailures.get(source)
            const now = Date.now()
            if (bucket && bucket.lockedUntil > now) {
              sendJson(response, 429, { code: 'PROFILE_ACCESS_LOCKED', error: '档案访问密码尝试过多，请稍后再试' }); return
            }
            const password = body.profilePassword
            if (typeof password !== 'string' || !password) {
              sendJson(response, 403, { code: 'PROFILE_ACCESS_REQUIRED', error: '该 Core 的用户档案已设置访问密码' }); return
            }
            if (!access.verify(password)) {
              const failures = (bucket?.failures ?? 0) + 1
              const locked = failures >= PROFILE_ACCESS_MAX_FAILURES
              profileAccessFailures.set(source, { failures: locked ? 0 : failures, lockedUntil: locked ? now + PROFILE_ACCESS_LOCK_MS : 0 })
              // 计数表按凭据记账，理论上可被大量伪造凭据撑大；只保留最近 1024 个桶。
              while (profileAccessFailures.size > 1024) {
                const oldest = profileAccessFailures.keys().next().value
                if (oldest === undefined) break
                profileAccessFailures.delete(oldest)
              }
              sendJson(response, 403, {
                code: locked ? 'PROFILE_ACCESS_LOCKED' : 'PROFILE_ACCESS_DENIED',
                error: locked ? '档案访问密码尝试过多，请稍后再试' : '档案访问密码错误',
              })
              return
            }
            profileAccessFailures.delete(source)
          }
          const result = await runtime.domainOperation(operation, args)
          sendJson(response, 200, { result: result ?? null })
        } catch (error) {
          if (error instanceof BoundedBodyError) throw error
          const { status, ...data } = projectCoreDomainError(error)
          sendJson(response, status, data)
        }
        return
      }
      if (url.pathname === '/profile/access' && (request.method === 'GET' || request.method === 'POST')) {
        if (!runtime?.profileAccess) {
          sendJson(response, 404, { code: 'NOT_FOUND', error: '该 Core 未装配用户档案访问密码' }); return
        }
        // 配对连接可以读取「是否已设置密码」，但设置/清除只允许 owner。
        if (request.method === 'GET') {
          sendJson(response, 200, { ...runtime.profileAccess.state(), owner: principal === 'owner' }); return
        }
        if (principal !== 'owner') {
          sendJson(response, 403, { code: 'FORBIDDEN_PROFILE_ACCESS', error: '仅 Core owner 可管理用户档案访问密码' }); return
        }
        try {
          const body = await readBoundedJson(request, 4096, 'Core profile access')
          if (!('password' in body) || Object.keys(body).some(key => key !== 'password')) throw new Error('INVALID_PROFILE_ACCESS_REQUEST')
          const password = body.password === null ? null : validateProfileAccessPassword(body.password)
          sendJson(response, 200, runtime.profileAccess.setPassword(password))
        } catch (error) {
          if (error instanceof BoundedBodyError) throw error
          sendJson(response, 400, { code: 'INVALID_PROFILE_ACCESS_REQUEST', error: error instanceof Error ? error.message : '档案访问密码无效' })
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/resources/operations') {
        const body = await readBoundedJson(request, 2 * 1024 * 1024, 'Core resources')
        if (typeof body.operation !== 'string' || !Array.isArray(body.args)) throw new Error('Core资源操作或参数无效')
        const result = await runtime.resourceOperation({ operation: body.operation, args: body.args })
        sendJson(response, 200, { result: result ?? null })
        return
      }
      if (request.method === 'POST' && url.pathname === '/planning/operations') {
        try {
          const body = await readPlanningJson(request)
          const result = executeCorePlanningOperation(runtime, body)
          sendJson(response, 200, { result })
          if (typeof body.operation === 'string' && !/^(list|get)/.test(body.operation)) {
            runtime.publish({ type: 'planning', sessionId: '', payload: { type: 'changed', resources: ['todos', 'calendar_events', 'todo_groups', 'calendar_groups', 'tags', 'reminders'] } })
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          sendJson(response, error instanceof BoundedBodyError ? error.statusCode : message === PLANNING_CONFLICT_ERROR ? 409 : 400, { error: message })
        }
        return
      }
      if (options.debug && request.method === 'GET' && url.pathname === '/debug/state') {
        sendJson(response, 200, describeCoreDebugState(runtime, options.debug))
        return
      }
      if (options.debug && request.method === 'GET' && url.pathname === '/debug/metrics') {
        sendJson(response, 200, corePerfMetrics().snapshot())
        return
      }
      if (options.debug && request.method === 'POST' && url.pathname === '/debug/reset') {
        const body = await readJson(request)
        if (body.confirm !== 'reset') { sendJson(response, 400, { error: 'confirm_required' }); return }
        sendJson(response, 200, { reset: true, ...resetCoreSessionData(options.debug.configDir) })
        return
      }
      if (request.method === 'POST' && url.pathname === '/channels/discover') {
        const body = await readJson(request)
        if (typeof body.provider !== 'string' || !Object.hasOwn(PROVIDER_CAPABILITIES, body.provider) || typeof body.baseUrl !== 'string' || typeof body.apiKey !== 'string') {
          sendJson(response, 400, { error: 'invalid_probe_input' }); return
        }
        sendJson(response, 200, await discoverCoreModels(body as unknown as import('@profer/shared').FetchModelsInput))
        return
      }
      if (request.method === 'POST' && url.pathname === '/channels/test') {
        const body = await readJson(request)
        if (typeof body.provider !== 'string' || !Object.hasOwn(PROVIDER_CAPABILITIES, body.provider) || typeof body.baseUrl !== 'string' || typeof body.apiKey !== 'string') {
          sendJson(response, 400, { error: 'invalid_probe_input' }); return
        }
        sendJson(response, 200, await testCoreChannel(body as unknown as import('@profer/shared').FetchModelsInput))
        return
      }
      if (request.method === 'GET' && url.pathname === '/channels') {
        sendJson(response, 200, { channels: principal === 'paired' ? runtime.channels.map(pairedChannelDisplay) : runtime.channels.map(channel => ({
          ...channel,
          ...(channel.serverManaged ? { apiKey: undefined } : {}),
          models: channel.models ?? [],
          enabled: channel.enabled !== false,
        })) })
        return
      }
      if (request.method === 'POST' && url.pathname === '/channels') {
        const body = await readJson(request)
        if (typeof body.name !== 'string' || typeof body.provider !== 'string' || !Object.hasOwn(PROVIDER_CAPABILITIES, body.provider) || typeof body.apiKey !== 'string') {
          sendJson(response, 400, { error: 'invalid_channel' }); return
        }
        // 显式确认的 Pi 独立 Agent 地址：只接受与本次保存的 agentBaseUrl 完全相等的非空字符串，
        // 不匹配/空值/清空一律拒绝，不创建渠道也不改任何已确认数据。
        const hasConfirmation = body.confirmedPiAgentBaseUrl !== undefined
        const confirmed = body.confirmedPiAgentBaseUrl
        const agentBaseUrl = typeof body.agentBaseUrl === 'string' ? body.agentBaseUrl : undefined
        if (hasConfirmation && !(typeof confirmed === 'string' && confirmed !== '' && agentBaseUrl !== undefined && confirmed === agentBaseUrl)) {
          throw new Error('Pi 独立地址确认无效：需与当前 agentBaseUrl 一致')
        }
        const created = runtime.createChannel({
          name: body.name.trim(), provider: body.provider as ChannelCreateInput['provider'], apiKey: body.apiKey,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : '',
          ...(agentBaseUrl !== undefined ? { agentBaseUrl } : {}),
          ...(hasConfirmation ? { confirmedPiAgentBaseUrl: confirmed as string } : {}),
          ...(body.credentialMode === 'api-key' || body.credentialMode === 'oauth' ? { credentialMode: body.credentialMode } : {}),
          ...(body.apiProtocol === 'responses' || body.apiProtocol === 'chat-completions' ? { apiProtocol: body.apiProtocol } : {}),
          ...(typeof body.agentExperimentalEnabled === 'boolean' ? { agentExperimentalEnabled: body.agentExperimentalEnabled } : {}),
          ...(Array.isArray(body.agentRuntimes) ? { agentRuntimes: body.agentRuntimes.filter((item): item is 'claude' | 'pi' => item === 'claude' || item === 'pi') } : {}),
          models: Array.isArray(body.models) ? body.models.filter((model): model is NonNullable<ChannelCreateInput['models']>[number] => Boolean(model && typeof model.id === 'string' && typeof model.name === 'string' && typeof model.enabled === 'boolean')) : [],
          enabled: body.enabled !== false,
        })
        const { apiKey: _apiKey, codexOAuthCredentials: _codex, xaiOAuthCredentials: _xai, ...safe } = created
        sendJson(response, 201, safe)
        return
      }
      if (request.method === 'POST' && url.pathname === '/channels/oauth') {
        if (principal !== 'owner' || !options.apiKey) { sendJson(response, 403, { error: 'owner_only' }); return }
        try {
          const body = await readBoundedJson(request, 64 * 1024, 'Core channel OAuth')
          sendJson(response, typeof body.channelId === 'string' ? 200 : 201, writeCoreOAuthChannel(runtime, body))
        } catch (error) {
          if (error instanceof BoundedBodyError) throw error
          sendJson(response, 400, { error: 'Core OAuth 渠道未保存；请检查渠道和凭据' })
        }
        return
      }
      if (url.pathname.startsWith('/channels/')) {
        const id = decodeURIComponent(url.pathname.slice('/channels/'.length))
        if (!id) { sendJson(response, 400, { error: 'channel_id_required' }); return }
        if (request.method === 'DELETE') {
          runtime.deleteChannel(id)
          sendJson(response, 204, {})
          return
        }
        if (request.method === 'PATCH' || request.method === 'PUT') {
          const body = await readJson(request)
          const patch: Partial<import('./config').CoreChannelConfig> = {}
          for (const field of ['name', 'baseUrl', 'agentBaseUrl'] as const) if (typeof body[field] === 'string') patch[field] = body[field] as string
          if (typeof body.apiKey === 'string' && body.apiKey) patch.apiKey = body.apiKey
          if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
          if (typeof body.agentExperimentalEnabled === 'boolean') patch.agentExperimentalEnabled = body.agentExperimentalEnabled
          if (typeof body.agentBaseUrl === 'string' && body.agentBaseUrl !== runtime.listChannelConfigs().find(channel => channel.id === id)?.agentBaseUrl) {
            // 地址变化后旧确认自动失效：同一次请求下发的新确认只对最终地址生效，否则不继承旧值。
            patch.confirmedPiAgentBaseUrl = undefined
          }
          // 仅接受显式确认且与最终 agentBaseUrl 完全相等（同次修改时对新地址）的 Pi 独立端点；不匹配/旧值/清空都拒绝，不写本次任何变更。
          if (body.confirmedPiAgentBaseUrl !== undefined) {
            const existing = runtime.listChannelConfigs().find(channel => channel.id === id)
            if (!existing) throw new Error('渠道不存在')
            const target = patch.agentBaseUrl !== undefined ? patch.agentBaseUrl : existing.agentBaseUrl
            const confirmed = body.confirmedPiAgentBaseUrl
            if (typeof confirmed === 'string' && target !== undefined && confirmed === target) patch.confirmedPiAgentBaseUrl = confirmed
            else throw new Error('Pi 独立地址确认无效：需与当前 agentBaseUrl 一致')
          }
          if (body.credentialMode === 'api-key' || body.credentialMode === 'oauth') patch.credentialMode = body.credentialMode
          if (body.apiProtocol === 'responses' || body.apiProtocol === 'chat-completions') patch.apiProtocol = body.apiProtocol
          if (Array.isArray(body.agentRuntimes)) patch.agentRuntimes = body.agentRuntimes.filter((item): item is 'claude' | 'pi' => item === 'claude' || item === 'pi')
          if (Array.isArray(body.models)) patch.models = body.models.filter((model): model is NonNullable<ChannelCreateInput['models']>[number] => Boolean(model && typeof model.id === 'string' && typeof model.name === 'string' && typeof model.enabled === 'boolean'))
          const updated = runtime.updateChannel(id, patch)
          const { apiKey: _apiKey, codexOAuthCredentials: _codex, xaiOAuthCredentials: _xai, ...safe } = updated
          sendJson(response, 200, safe)
          return
        }
      }
      if (request.method === 'GET' && url.pathname === '/execution-preferences') {
        if (!runtime.workspaces.getGlobalExecutionPreferences) throw new Error('当前 Core 不支持全局执行偏好')
        sendJson(response, 200, runtime.workspaces.getGlobalExecutionPreferences())
        return
      }
      if (request.method === 'PUT' && url.pathname === '/execution-preferences') {
        if (!runtime.workspaces.updateGlobalExecutionPreferences) throw new Error('当前 Core 不支持全局执行偏好')
        const body = await readJson(request)
        if (typeof body.expectedUpdatedAt !== 'number') throw new Error('全局执行偏好版本无效')
        sendJson(response, 200, runtime.workspaces.updateGlobalExecutionPreferences(body.preferences, body.expectedUpdatedAt))
        return
      }
      if (request.method === 'GET' && url.pathname === '/workspaces') {
        sendJson(response, 200, { workspaces: runtime.workspaces.list() })
        return
      }
      if (request.method === 'POST' && url.pathname === '/workspaces') {
        const body = await readJson(request)
        const workspace = runtime.workspaces.createManaged(typeof body.name === 'string' ? body.name : '')
        sendJson(response, 201, workspace)
        return
      }
      if (request.method === 'POST' && url.pathname === '/workspaces/projects') {
        const body = await readJson(request)
        const result = runtime.workspaces.bindProject({
          rootPath: typeof body.rootPath === 'string' ? body.rootPath : '',
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          open: body.open === true,
        })
        runtime.automations.workspaceBindingsChanged()
        sendJson(response, result.created ? 201 : 200, result)
        return
      }
      if (request.method === 'GET' && url.pathname === '/sessions') {
        // 归档会话默认不随列表下发：常规视图只传活动会话，PC 端切到“已归档”再单独取。
        const mode = url.searchParams.get('archived')
        const includeArchived = url.searchParams.get('includeArchived') !== '0' && mode !== 'exclude' && mode !== 'only'
        const sessions = runtime.sessions.list()
        const filtered = mode === 'only'
          ? sessions.filter(session => session.archived === true)
          : includeArchived ? sessions : sessions.filter(session => session.archived !== true)
        sendJson(response, 200, { sessions: filtered.map(projectSessionForTransport) })
        return
      }
      if (request.method === 'POST' && (url.pathname === '/sessions' || url.pathname === '/sessions/configured')) {
        const body = await readJson(request)
        const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : undefined
        if (!workspaceId) { sendJson(response, 400, { error: 'workspace_id_required' }); return }
        const workspace = runtime.workspaces.list().find(workspace => workspace.id === workspaceId)
        if (!workspace) {
          sendJson(response, 404, { error: 'workspace_not_found' }); return
        }
        // 显式写入在normal/configured分叉前严格校验，不能把坏引用丢弃为默认岗位。
        const presetReference = body.presetReference !== undefined ? validatePresetReference(body.presetReference, workspace.slug) : undefined
        if (presetReference && body.presetId !== undefined && body.presetId !== presetReference.presetId) throw new Error('预设ID与严格引用不一致')
        if ('permissionModeSource' in body || 'userPermissionMode' in body) throw new Error('权限来源仅可由Core写入')
        if (body.useCoreDefaults !== undefined && typeof body.useCoreDefaults !== 'boolean') throw new Error('invalid useCoreDefaults')
        // 新会话只允许 Pi：显式传来的旧引擎/未知值在创建前拒绝，不按缺省回退，也不落任何会话或设置。
        assertPiExecution(body.runtime)
        if (url.pathname === '/sessions/configured' || body.useCoreDefaults === true) {
          for (const key of ['title', 'workspaceId', 'channelId', 'modelId', 'presetId', 'runtime', 'permissionMode'] as const) {
            if (body[key] !== undefined && typeof body[key] !== 'string') throw new Error(`invalid ${key}`)
          }
          if (body.permissionMode !== undefined && body.permissionMode !== 'auto' && body.permissionMode !== 'plan' && body.permissionMode !== 'bypassPermissions') throw new Error('invalid permission mode')
          const session = runtime.createConfiguredSession({ title: body.title as string | undefined, workspaceId,
            channelId: body.channelId as string | undefined, modelId: body.modelId as string | undefined, presetId: body.presetId as string | undefined, presetReference,
            runtime: body.runtime as 'claude' | 'pi' | undefined, permissionMode: body.permissionMode as AgentSessionMeta['permissionMode'] })
          sendJson(response, 201, session)
          return
        }
        const session = runtime.sessions.create({
          title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'New session',
          modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
          channelId: typeof body.channelId === 'string' ? body.channelId : undefined,
          workspaceId,
          presetId: typeof body.presetId === 'string' ? body.presetId : undefined,
          presetReference,
          permissionMode: body.permissionMode === 'auto' || body.permissionMode === 'plan' || body.permissionMode === 'bypassPermissions' ? body.permissionMode : undefined,
        })
        sendJson(response, 201, session)
        return
      }
      if (request.method === 'POST' && url.pathname === '/workspaces/projects/relocate') {
        const body = await readJson(request)
        if (typeof body.id !== 'string' || !body.id || typeof body.rootPath !== 'string') throw new Error('项目重新定位参数无效')
        const relocated = runtime.workspaces.relocateProject({ id: body.id, rootPath: body.rootPath })
        runtime.automations.workspaceBindingsChanged()
        sendJson(response, 200, relocated)
        return
      }
      if (request.method === 'POST' && url.pathname === '/workspaces/reorder') {
        const body = await readJson(request)
        if (!Array.isArray(body.orderedIds) || body.orderedIds.some(id => typeof id !== 'string')) throw new Error('工作区排序ID无效')
        sendJson(response, 200, { workspaces: runtime.workspaces.reorder(body.orderedIds as string[]) })
        return
      }
      if (request.method === 'GET' && url.pathname === '/automation-project-mirrors') {
        sendJson(response, 200, { mirrors: runtime.automations.projectMirrorStatuses() })
        return
      }
      if (request.method === 'POST' && url.pathname === '/automation-project-mirrors/retry') {
        runtime.automations.retryProjectMirrors()
        sendJson(response, 200, { mirrors: runtime.automations.projectMirrorStatuses() })
        return
      }
      if (request.method === 'GET' && url.pathname === '/workspace-deletions') {
        sendJson(response, 200, { operations: runtime.listWorkspaceDeleteOperations().map(item => ({ operationId: item.operationId, workspaceId: item.workspace.id,
          workspaceName: item.workspace.name, status: item.status, revision: item.revision, requestedAt: item.requestedAt,
          sessionCount: item.sessionIds.length, automationCount: item.automationIds.length, ...(item.error ? { error: item.error } : {}) })) })
        return
      }
      if (request.method === 'POST' && url.pathname === '/workspaces/delete/retry') {
        const body = await readJson(request)
        if (typeof body.operationId !== 'string' || !body.operationId) throw new Error('工作区删除operationId无效')
        await runtime.retryWorkspaceDelete(body.operationId)
        sendJson(response, 204, {})
        return
      }
      if (request.method === 'DELETE' && url.pathname.startsWith('/workspaces/projects/')) {
        const id = decodeURIComponent(url.pathname.slice('/workspaces/projects/'.length))
        if (!id) { sendJson(response, 400, { error: 'workspace_id_required' }); return }
        await runtime.deleteWorkspace(id, { projectOnly: true })
        sendJson(response, 204, {})
        return
      }
      if (request.method === 'PATCH' && url.pathname.startsWith('/workspaces/')) {
        const id = decodeURIComponent(url.pathname.slice('/workspaces/'.length))
        if (!id) { sendJson(response, 400, { error: 'workspace_id_required' }); return }
        const body = await readJson(request)
        if (body.name !== undefined && typeof body.name !== 'string') throw new Error('invalid workspace name')
        if (body.archived !== undefined && typeof body.archived !== 'boolean') throw new Error('invalid workspace archived')
        if (body.expectedUpdatedAt !== undefined && typeof body.expectedUpdatedAt !== 'number') throw new Error('invalid workspace revision')
        sendJson(response, 200, runtime.updateWorkspace(id, {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.archived !== undefined ? { archived: body.archived } : {}),
          ...(body.executionPreferences !== undefined ? { executionPreferences: parseExecutionPreferences(body.executionPreferences), expectedUpdatedAt: body.expectedUpdatedAt } : {}),
        }))
        return
      }
      if (request.method === 'DELETE' && url.pathname.startsWith('/workspaces/')) {
        const id = decodeURIComponent(url.pathname.slice('/workspaces/'.length))
        if (!id) { sendJson(response, 400, { error: 'workspace_id_required' }); return }
        await runtime.deleteWorkspace(id)
        sendJson(response, 204, {})
        return
      }
      if (request.method === 'POST' && (url.pathname === '/project-draft-sessions' || url.pathname === '/project-draft-sessions/configured')) {
        const body = await readJson(request)
        const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
        if (!workspaceId || !runtime.workspaces.list().some(workspace => workspace.id === workspaceId)) {
          sendJson(response, 404, { error: 'workspace_not_found' }); return
        }
        for (const field of ['channelId', 'modelId'] as const) {
          if (body[field] !== undefined && typeof body[field] !== 'string') throw new Error(`invalid ${field}`)
        }
        if ('permissionModeSource' in body || 'userPermissionMode' in body) throw new Error('权限来源仅可由Core写入')
        if (body.useCoreDefaults !== undefined && typeof body.useCoreDefaults !== 'boolean') throw new Error('invalid useCoreDefaults')
        const session = runtime.ensureProjectDraftSession({ workspaceId,
          useCoreDefaults: url.pathname === '/project-draft-sessions/configured' || body.useCoreDefaults === true,
          channelId: typeof body.channelId === 'string' ? body.channelId : undefined,
          modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
        })
        sendJson(response, 200, session)
        return
      }
      if (request.method === 'POST' && url.pathname === '/workspace-sessions') {
        const body = await readJson(request)
        const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
        if (!workspaceId || !runtime.workspaces.list().some(workspace => workspace.id === workspaceId)) {
          sendJson(response, 404, { error: 'workspace_not_found' }); return
        }
        const session = runtime.ensureWorkspaceSession({
          workspaceId,
          channelId: typeof body.channelId === 'string' ? body.channelId : undefined,
          modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
        })
        sendJson(response, 200, session)
        return
      }
      if (request.method === 'PATCH' && url.pathname.startsWith('/sessions/')) {
        const sessionId = sessionIdFromPath(url.pathname, '')
        if (!sessionId) { sendJson(response, 400, { error: 'session_id_required' }); return }
        const body = await readJson(request)
        if ('permissionModeSource' in body || 'userPermissionMode' in body) throw new Error('权限来源仅可由Core写入')
        const patch: Parameters<CoreAgentRuntime['updateSessionMeta']>[1] = {}
        if (typeof body.channelId === 'string' || body.channelId === null) patch.channelId = body.channelId || undefined
        if (typeof body.modelId === 'string' || body.modelId === null) patch.modelId = body.modelId || undefined
        if (body.presetId !== undefined) {
          if (typeof body.presetId !== 'string' || !body.presetId.trim()) throw new Error('预设ID不能为空')
          patch.presetId = body.presetId.trim()
        }
        if (body.presetReference !== undefined) {
          if (!body.presetReference || typeof body.presetReference !== 'object' || Array.isArray(body.presetReference)) throw new Error('无效的预设引用')
          patch.presetReference = body.presetReference as AgentSessionMeta['presetReference']
        }
        if (body.agentRuntime !== undefined) {
          if (body.agentRuntime !== 'pi') throw new Error(body.agentRuntime === 'claude' ? '不支持指定的执行引擎，请使用 Pi 或新建 Pi 会话。' : '无效的 Agent runtime')
          // 引擎已不可改：只允许显式 pi 的幂等声明（不改记录、不推进 revision），历史与未知来源保持只读。
          const current = runtime.sessions.getMeta(sessionId)
          if (!current) throw new Error('Agent 会话不存在')
          if (classifyAgentHistory(current.agentRuntime) !== 'pi') throw new Error('此历史会话仅可查看或导出，不能修改引擎。')
          patch.agentRuntime = 'pi'
        }
        if (body.permissionMode === 'auto' || body.permissionMode === 'plan' || body.permissionMode === 'bypassPermissions') patch.permissionMode = body.permissionMode
        if (body.permissionMode !== undefined && !['auto', 'plan', 'bypassPermissions'].includes(String(body.permissionMode))) throw new Error('invalid permission mode')
        if (body.codexFastMode !== undefined) {
          if (typeof body.codexFastMode !== 'boolean') throw new Error('无效的 Codex Fast Mode 状态')
          patch.codexFastMode = body.codexFastMode
        }
        if (body.openAIThinkingLevel !== undefined) {
          const levels = [null, 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
          if (body.openAIThinkingLevel !== null && (typeof body.openAIThinkingLevel !== 'string' || !levels.includes(body.openAIThinkingLevel as typeof levels[number]))) throw new Error('无效的推理档位')
          patch.openAIThinkingLevel = body.openAIThinkingLevel as AgentSessionMeta['openAIThinkingLevel']
        }
        if (body.agentEffort !== undefined) {
          const efforts = [null, 'low', 'medium', 'high', 'max'] as const
          if (body.agentEffort !== null && (typeof body.agentEffort !== 'string' || !efforts.includes(body.agentEffort as typeof efforts[number]))) throw new Error('无效的推理强度')
          patch.agentEffort = body.agentEffort as AgentSessionMeta['agentEffort']
        }
        if (body.title !== undefined) {
          if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 200) throw new Error('无效的会话标题')
          patch.title = body.title.trim()
        }
        if (body.expectedRevision !== undefined && (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision) || body.expectedRevision < 0)) throw new Error('invalid expected revision')
        const updated = await runtime.updateSessionMeta(sessionId, patch, body.expectedRevision as number | undefined)
        sendJson(response, 200, updated)
        return
      }
      if (request.method === 'POST' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/attachments')) {
        const sessionId = sessionIdFromPath(url.pathname, '/attachments')
        if (!sessionId || !runtime.sessions.getMeta(sessionId)) { sendJson(response, 404, { error: 'session_not_found' }); return }
        const body = await readBoundedJson(request, CORE_ATTACHMENT_BODY_MAX_BYTES, 'Attachment')
        if (typeof body.filename !== 'string' || typeof body.base64 !== 'string') throw new Error('invalid attachment')
        sendJson(response, 201, runtime.saveAttachment(sessionId, body.filename, body.base64))
        return
      }
      // 会话文件区导入：直接落会话工作台根目录，与消息附件（attachments/<上传ID>/）区分。
      if (request.method === 'POST' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/files/import')) {
        const sessionId = sessionIdFromPath(url.pathname, '/files/import')
        if (!sessionId || !runtime.sessions.getMeta(sessionId)) { sendJson(response, 404, { error: 'session_not_found' }); return }
        const body = await readBoundedJson(request, CORE_ATTACHMENT_BODY_MAX_BYTES, 'SessionFile')
        if (typeof body.filename !== 'string' || typeof body.base64 !== 'string') throw new Error('invalid session file')
        sendJson(response, 201, runtime.importSessionFile(sessionId, body.filename, body.base64))
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/work-policy')) {
        const sessionId = sessionIdFromPath(url.pathname, '/work-policy')
        const session = sessionId ? runtime.sessions.getMeta(sessionId) : undefined
        if (!session || runtime.deletions.isDeleting(session.id)) { sendJson(response, 404, { error: 'session_not_found' }); return }
        sendJson(response, 200, runtime.getWorkPolicy(session))
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/detail')) {
        const sessionId = sessionIdFromPath(url.pathname, '/detail')
        const session = sessionId ? runtime.sessions.getMeta(sessionId) : undefined
        if (!session || runtime.deletions.isDeleting(session.id)) { sendJson(response, 404, { error: 'session_not_found' }); return }
        sendJson(response, 200, { session: buildAgentSessionUiProjection(session), active: Boolean(runtime.coordinator.ownership.getOwner(session.id)) })
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/files/search')) {
        const sessionId = sessionIdFromPath(url.pathname, '/files/search')
        if (!sessionId) { sendJson(response, 400, { error: 'session_id_required' }); return }
        const query = url.searchParams.get('query') ?? ''
        const rawLimit = Number(url.searchParams.get('limit') ?? '200')
        sendJson(response, 200, runtime.searchFiles(sessionId, query, Number.isFinite(rawLimit) ? rawLimit : 200))
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/files/read')) {
        const sessionId = sessionIdFromPath(url.pathname, '/files/read')
        const filePath = url.searchParams.get('path') ?? ''
        if (!sessionId || !filePath) { sendJson(response, 400, { error: 'file_path_required' }); return }
        const result = runtime.readFile(sessionId, filePath)
        if (!result) { sendJson(response, 404, { error: 'file_not_found' }); return }
        sendJson(response, 200, result)
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/files/roots')) {
        const sessionId = sessionIdFromPath(url.pathname, '/files/roots')
        if (!sessionId) { sendJson(response, 400, { error: 'session_id_required' }); return }
        sendJson(response, 200, runtime.describeFileRoots(sessionId))
        return
      }
      if (request.method === 'POST' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/files/rename')) {
        const sessionId = sessionIdFromPath(url.pathname, '/files/rename')
        if (!sessionId) { sendJson(response, 400, { error: 'session_id_required' }); return }
        const body = await readJson(request)
        sendJson(response, 200, runtime.renameSessionEntry(sessionId, typeof body.path === 'string' ? body.path : '', typeof body.name === 'string' ? body.name : ''))
        return
      }
      if (request.method === 'POST' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/files/move')) {
        const sessionId = sessionIdFromPath(url.pathname, '/files/move')
        if (!sessionId) { sendJson(response, 400, { error: 'session_id_required' }); return }
        const body = await readJson(request)
        sendJson(response, 200, runtime.moveSessionEntry(sessionId, typeof body.path === 'string' ? body.path : '', typeof body.toDir === 'string' ? body.toDir : '', body.overwrite === true))
        return
      }
      if (request.method === 'POST' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/files/copy')) {
        const sessionId = sessionIdFromPath(url.pathname, '/files/copy')
        if (!sessionId) { sendJson(response, 400, { error: 'session_id_required' }); return }
        const body = await readJson(request)
        sendJson(response, 200, runtime.copySessionEntry(sessionId, typeof body.path === 'string' ? body.path : '', typeof body.toDir === 'string' ? body.toDir : '', body.overwrite === true))
        return
      }
      if (request.method === 'POST' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/files/trash')) {
        const sessionId = sessionIdFromPath(url.pathname, '/files/trash')
        if (!sessionId) { sendJson(response, 400, { error: 'session_id_required' }); return }
        const body = await readJson(request)
        sendJson(response, 200, runtime.trashSessionEntry(sessionId, typeof body.path === 'string' ? body.path : ''))
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/files/preview')) {
        const sessionId = sessionIdFromPath(url.pathname, '/files/preview')
        const filePath = url.searchParams.get('path') ?? ''
        if (!sessionId || !filePath) { sendJson(response, 400, { error: 'file_path_required' }); return }
        const result = runtime.previewSessionFile(sessionId, filePath)
        if (!result) { sendJson(response, 415, { error: 'unsupported_preview' }); return }
        sendJson(response, 200, result)
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/files/entries')) {
        const sessionId = sessionIdFromPath(url.pathname, '/files/entries')
        const dirPath = url.searchParams.get('path') ?? ''
        if (!sessionId) { sendJson(response, 400, { error: 'session_id_required' }); return }
        if (!dirPath) { sendJson(response, 400, { error: 'path_required' }); return }
        sendJson(response, 200, { entries: runtime.listDirectoryEntries(sessionId, dirPath) })
        return
      }
      if (request.method === 'GET' && url.pathname === '/fs/roots') {
        sendJson(response, 200, describeCoreFileSystem())
        return
      }
      if (request.method === 'GET' && url.pathname === '/fs/entries') {
        sendJson(response, 200, listCoreDirectories(url.searchParams.get('path') ?? '', url.searchParams.get('includeFiles') === '1'))
        return
      }
      if (request.method === 'POST' && url.pathname === '/fs/rename') {
        const body = await readJson(request)
        sendJson(response, 200, runtime.renameSystemEntry(typeof body.path === 'string' ? body.path : '', typeof body.name === 'string' ? body.name : ''))
        return
      }
      if (request.method === 'POST' && url.pathname === '/fs/move') {
        const body = await readJson(request)
        sendJson(response, 200, runtime.moveSystemEntry(typeof body.path === 'string' ? body.path : '', typeof body.toDir === 'string' ? body.toDir : '', body.overwrite === true))
        return
      }
      if (request.method === 'POST' && url.pathname === '/fs/copy') {
        const body = await readJson(request)
        sendJson(response, 200, runtime.copySystemEntry(typeof body.path === 'string' ? body.path : '', typeof body.toDir === 'string' ? body.toDir : '', body.overwrite === true))
        return
      }
      if (request.method === 'POST' && url.pathname === '/fs/trash') {
        const body = await readJson(request)
        sendJson(response, 200, runtime.trashSystemEntry(typeof body.path === 'string' ? body.path : ''))
        return
      }
      if (request.method === 'GET' && url.pathname === '/fs/preview') {
        const result = runtime.previewSystemFile(url.searchParams.get('path') ?? '')
        if (!result) { sendJson(response, 415, { error: 'unsupported_preview' }); return }
        sendJson(response, 200, result)
        return
      }
      if (request.method === 'GET' && url.pathname === '/fs/probe') {
        sendJson(response, 200, probeCoreDirectory(url.searchParams.get('path') ?? ''))
        return
      }
      if (request.method === 'POST' && url.pathname === '/fs/plan') {
        const body = await readJson(request)
        sendJson(response, 200, planCoreProject({
          basePath: typeof body.basePath === 'string' ? body.basePath : '',
          ...(typeof body.projectName === 'string' ? { projectName: body.projectName } : {}),
        }))
        return
      }
      if (request.method === 'POST' && url.pathname === '/fs/dirs') {
        const body = await readJson(request)
        sendJson(response, 201, createCoreDirectory(typeof body.path === 'string' ? body.path : ''))
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/messages/page')) {
        const sessionId = sessionIdFromPath(url.pathname, '/messages/page')
        if (!sessionId) { sendJson(response, 404, { error: 'session_not_found' }); return }
        if ([...url.searchParams.keys()].some(key => !['tail', 'before', 'turns'].includes(key))
          || ['tail', 'before', 'turns'].some(key => url.searchParams.getAll(key).length > 1)) throw new Error('INVALID_PAYLOAD_REQUEST')
        const input: { tail?: number; before?: number; turns?: number } = {}
        for (const key of ['tail', 'before', 'turns'] as const) {
          const value = url.searchParams.get(key)
          if (value !== null) {
            if (!/^(0|[1-9]\d*)$/.test(value)) throw new Error('INVALID_PAYLOAD_REQUEST')
            input[key] = Number(value)
          }
        }
        try { sendJson(response, 200, runtime.payloads.page(sessionId, input)) }
        catch (error) {
          if (error instanceof Error && error.message === 'SESSION_NOT_FOUND') sendJson(response, 404, { error: 'session_not_found' })
          else throw error
        }
        return
      }
      if (request.method === 'POST' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/messages/payload')) {
        const sessionId = sessionIdFromPath(url.pathname, '/messages/payload')
        if (!sessionId) { sendJson(response, 404, { error: 'session_not_found' }); return }
        if (url.search) throw new Error('INVALID_PAYLOAD_REQUEST')
        const body = await readBoundedJson(request, 16 * 1024, 'Core payload')
        // session 身份只来自已授权路由；客户端不能传同名字段覆盖或给出hash/path/ref。
        if (Object.keys(body).some(key => !['messageUuid', 'expectedRevision'].includes(key))) throw new Error('INVALID_PAYLOAD_REQUEST')
        try { sendJson(response, 200, await runtime.payloads.resolve({ ...body, sessionId })) }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (message === 'PAYLOAD_REVISION_CONFLICT') sendJson(response, 409, { error: message })
          else if (message === 'SESSION_NOT_FOUND' || message === 'MESSAGE_NOT_FOUND') sendJson(response, 404, { error: message })
          else throw error
        }
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/messages')) {
        const sessionId = sessionIdFromPath(url.pathname, '/messages')
        const session = sessionId ? runtime.sessions.getMeta(sessionId) : undefined
        if (!session) { sendJson(response, 404, { error: 'session_not_found' }); return }
        sendJson(response, 200, { messages: runtime.sessions.readMessages(session.id) })
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/events')) {
        const sessionId = sessionIdFromPath(url.pathname, '/events')
        if (!sessionId || !runtime.sessions.getMeta(sessionId)) { sendJson(response, 404, { error: 'session_not_found' }); return }
        response.statusCode = 200
        response.setHeader('content-type', 'text/event-stream; charset=utf-8')
        response.setHeader('cache-control', 'no-cache')
        response.setHeader('connection', 'keep-alive')
        response.flushHeaders()
        const subscriber = { sessionId, response }
        subscribers.add(subscriber)
        response.on('close', () => subscribers.delete(subscriber))
        sendEvent(response, { type: 'ready', sessionId })
        return
      }
      if (request.method === 'POST' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/messages')) {
        const sessionId = sessionIdFromPath(url.pathname, '/messages')
        const session = sessionId ? runtime.sessions.getMeta(sessionId) : undefined
        if (!session) { sendJson(response, 404, { error: 'session_not_found' }); return }
        const body = await readJson(request)
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
        if (!prompt) { sendJson(response, 400, { error: 'prompt_required' }); return }
        // 历史来源在解析选项、准备 Goal 或取得执行权前先拒绝：旧引擎/未知来源只读，不写消息不发终态。
        assertPiExecution(undefined, classifyAgentHistory(session.agentRuntime))
        // 共享入口已经校验了设备绑定，但它不是 owner。允许桌面发起用户轮次，
        // 由 Core 按真实会话生成来源；不采用客户端声明的身份、授权或凭据。
        const pairedContext = principal === 'paired'
        if (pairedContext && body.context !== undefined) {
          const claimed = body.context as { trigger?: { kind?: unknown; actor?: { type?: unknown } } }
          if (claimed.trigger?.kind !== 'user_message' || claimed.trigger.actor?.type !== 'user') {
            sendJson(response, 403, { error: 'paired_user_message_required' }); return
          }
        }
        const input = parseCoreMessageOptions(pairedContext ? { ...body, context: undefined } : body, principal === 'owner' && Boolean(options.apiKey),
          pairedContext ? createAgentRunContext({ sessionId: session.id, uuid: typeof body.uuid === 'string' ? body.uuid : undefined, initiator: 'user' }, () => crypto.randomUUID()) : undefined)
        const actor = input.context?.trigger.actor.type
        const initiator = actor === 'automation' ? 'automation' : actor === 'agent' ? 'delegation' : actor === 'system' || actor === 'external' ? 'external' : 'user'
        runtime.assertAcceptingRuns()
        if (initiator === 'user' || initiator === 'external') await runtime.goals.prepareUserTurn(session.id)
        runtime.assertAcceptingRuns()
        const ownershipToken = Symbol(`core-http-message:${session.id}`)
        let settleAdmission!: (failure?: string) => void
        const admission = new Promise<string | undefined>(resolve => { settleAdmission = resolve })
        const handle = runtime.coordinator.run({ ...runtime.createQuery(session, prompt, input), initiator, ownershipToken }, {
          onEvent() {},
          onRunStarted() { settleAdmission() },
          onPreparationFailure(failure) { settleAdmission(failure.message) },
          onComplete(outcome) { settleAdmission(outcome.status === 'failed' ? outcome.error : undefined) },
          onError() {},
        })
        // 占用登记在 run() 内同步取得：持有者不是本次请求的 token，说明这一轮根本没启动
        // （典型是同一会话已有活跃运行）。这种请求不能回 202，否则桌面会把界面留在“运行中”，
        // 且永远等不到终态事件。
        if (runtime.coordinator.ownership.getOwner(session.id)?.token !== ownershipToken) {
          const failure = await handle.promise.then(() => undefined, (error: unknown) => error)
          sendJson(response, 409, { error: failure instanceof Error ? failure.message : '运行未能启动' })
          return
        }
        void handle.promise.then(outcome => settleAdmission(outcome.status === 'failed' ? outcome.error : undefined), error => settleAdmission(error instanceof Error ? error.message : String(error)))
        const preparationError = await admission
        if (preparationError) { sendJson(response, 400, { error: preparationError }); return }
        sendJson(response, 202, { accepted: true, sessionId: session.id })
        return
      }
      if (request.method === 'POST' && url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/stop')) {
        const sessionId = sessionIdFromPath(url.pathname, '/stop')
        if (!sessionId || !runtime.sessions.getMeta(sessionId) || runtime.deletions.isDeleting(sessionId)) { sendJson(response, 404, { error: 'session_not_found' }); return }
        const runId = url.searchParams.get('runId') ?? undefined
        if (runId !== undefined && (!runId || runId.length > 200)) throw new Error('invalid runId')
        const result = await stopCoreAgent(runtime, sessionId, runId)
        sendJson(response, 202, result)
        return
      }
      sendJson(response, 404, { error: 'not_found' })
    } catch (error) {
      if (response.destroyed || response.writableEnded) return
      if (error instanceof BoundedBodyError) response.setHeader('connection', 'close')
      sendJson(response, error instanceof BoundedBodyError ? error.statusCode : 400, { error: error instanceof Error ? error.message : String(error) })
    }
  })
  server.once('close', () => unsubscribe?.())
  // HTTP close 不会回收已升级的 WebSocket；统一追踪底层连接以关闭准入。
  const sockets = new Set<Socket>()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  coreServerSockets.set(server, sockets)
  if (runtime) coreServerBeginShutdown.set(server, () => runtime.beginShutdown())
  if (options.runtime && options.apiKey) coreServerGateways.set(server, attachCoreWebSocketGateway({ server, runtime: options.runtime, token: options.apiKey }))
  return server
}

export function listenCoreServer(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => { server.off('listening', onListening); reject(error) }
    const onListening = (): void => { server.off('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

const coreServerBeginShutdown = new WeakMap<Server, () => void>()
const coreServerGateways = new WeakMap<Server, WebSocketServer>()

const coreServerSockets = new WeakMap<Server, Set<Socket>>()
const coreServerClosures = new WeakMap<Server, Promise<void>>()

export function closeCoreServer(server: Server): Promise<void> {
  coreServerBeginShutdown.get(server)?.()
  const gateway = coreServerGateways.get(server)
  if (gateway) {
    coreServerGateways.delete(server)
    try { gateway.close() } catch { /* 已关闭或仍有客户端时由连接销毁收敛 */ }
  }
  const pending = coreServerClosures.get(server)
  if (pending) return pending
  if (!server.listening) return Promise.resolve()
  const closed = new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    // 先停止监听，再断开传输；运行的取消与持久化由 runtime.shutdown 等待。
    for (const socket of coreServerSockets.get(server) ?? []) socket.destroy()
  })
  coreServerClosures.set(server, closed)
  return closed
}
