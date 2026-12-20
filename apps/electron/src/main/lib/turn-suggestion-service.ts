/**
 * 回合结束后的「下一句输入建议」服务。
 *
 * 触发：Agent 一轮正常运行结束（用户发起、未停止、无错误、无后台任务、有窗口）。
 * 生成：复用标题生成的渠道/鉴权/适配器链，发一次非流式的短请求，取回一句建议。
 * 展示：通过 `turn_suggestion` 事件交给渲染层；与 Plan 模式的 `prompt_suggestion` 分开。
 *
 * 约束：
 * - 只在桌面窗口已绑定该会话时生成，避免后台会话白烧 token；
 * - 生成期间用户若发了新一轮，结果直接丢弃；
 * - 任何失败都静默跳过，绝不影响本轮终态或输入框。
 */

import type { AgentMessage, AgentStreamCompletePayload } from '@profer/shared'
import { strip1MContextSuffix } from '@profer/shared'
import type { WebContents } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAdapter } from '@profer/core'
import { agentEventBus, emitSessionStreamEvent, getSessionWebContents, isAgentSessionActive } from './agent-service'
import { getAgentSessionMeta, getAgentSessionMessages } from './agent-session-manager'
import { listChannels, decryptApiKey } from './channel-manager'
import { editionProviders } from './edition'
import { getFetchFn } from './proxy-fetch'
import { getEffectiveProxyUrl } from './proxy-settings-service'
import { getSettings } from './settings-service'
import { getConfigDir } from './config-root'
import { buildOneShotBody, resolveOneShotProtocol } from './one-shot-llm'
import {
  buildTurnSuggestionPrompt,
  collectTurnSuggestionMessages,
  lastUserMessageText,
  sanitizeTurnSuggestion,
  shouldGenerateTurnSuggestion,
} from './turn-suggestion'

/** 等 UI 收完终态再请求，避免和 STREAM_COMPLETE 的渲染抢时间。 */
const SUGGESTION_DELAY_MS = 500
const SUGGESTION_TIMEOUT_MS = 8_000
const MAX_TOKENS = 200

/** 走 Anthropic 协议 proxy 的供应商（代管模式用 /v1/proxy/messages，其余 /v1/proxy/chat）。 */
const ANTHROPIC_PROXY_PROVIDERS = new Set([
  'anthropic', 'anthropic-compatible', 'kimi-api', 'kimi-coding',
  'minimax', 'xiaomi', 'xiaomi-token-plan', 'zhipu-coding',
])

const timers = new Map<string, ReturnType<typeof setTimeout>>()
const versions = new Map<string, number>()
let registered = false

/** 诊断开关：PROFER_TURN_SUGGESTION_DEBUG=1 时输出门禁与调用结果，默认不增加噪音。 */
function debugLog(message: string, data?: Record<string, unknown>): void {
  if (process.env.PROFER_TURN_SUGGESTION_DEBUG !== '1') return
  console.log('[输入建议][debug]', message, data ?? '')
}

interface PersistedTurnSuggestions {
  version: 1
  suggestions: Record<string, { suggestion: string; updatedAt: number }>
}

function suggestionStorePath(): string {
  return join(getConfigDir(), 'turn-suggestions.json')
}

/** 文件签名（mtimeMs + size + ino）：文件未变时直接命中缓存，不重复 JSON.parse。 */
function suggestionFileSignature(path: string): string {
  try {
    const stat = statSync(path)
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`
  } catch {
    return 'missing'
  }
}

/**
 * 解析结果缓存（性能 P0-5b）：键为文件路径，值为文件签名 + 解析后的存储。
 *
 * 写入后同步更新缓存，避免写后立刻读又 parse 一次；外部修改 / 删除时签名变化，
 * 下一次读自动刷新。
 */
let suggestionStoreCache: { path: string; signature: string; store: PersistedTurnSuggestions } | null = null

function emptySuggestionStore(): PersistedTurnSuggestions {
  return { version: 1, suggestions: {} }
}

function readSuggestionStore(): PersistedTurnSuggestions {
  const path = suggestionStorePath()
  const signature = suggestionFileSignature(path)
  if (suggestionStoreCache && suggestionStoreCache.path === path && suggestionStoreCache.signature === signature) {
    return suggestionStoreCache.store
  }
  let store = emptySuggestionStore()
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<PersistedTurnSuggestions>
    if (parsed.version === 1 && parsed.suggestions && typeof parsed.suggestions === 'object') {
      store = { version: 1, suggestions: parsed.suggestions }
    }
  } catch {
    // 文件不存在 / 损坏：返回空存储（保持原有降级行为）。
  }
  suggestionStoreCache = { path, signature, store }
  return store
}

function writeSuggestionStore(store: PersistedTurnSuggestions): void {
  const dir = getConfigDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = suggestionStorePath()
  const temporary = `${path}.${process.pid}.tmp`
  let written = false
  try {
    writeFileSync(temporary, JSON.stringify(store), { mode: 0o600 })
    renameSync(temporary, path)
    written = true
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* 临时文件可能未创建 */ }
    throw error
  } finally {
    if (written) {
      // 写入后同步更新缓存（重新签名，避免下次读又 parse）。
      suggestionStoreCache = { path, signature: suggestionFileSignature(path), store }
    } else {
      // 写入失败时丢弃缓存，下次读以磁盘为准。
      suggestionStoreCache = null
    }
  }
}

/** 读取某会话最近一次持久化的输入建议；重启后由渲染层恢复。 */
export function getPersistedTurnSuggestion(sessionId: string): string | null {
  const entry = readSuggestionStore().suggestions[sessionId]
  return entry && typeof entry.suggestion === 'string' && entry.suggestion.trim()
    ? entry.suggestion
    : null
}

/** 用户接受/忽略建议，或新一轮开始时清除持久化值。 */
export function clearPersistedTurnSuggestion(sessionId: string): void {
  const store = readSuggestionStore()
  if (!store.suggestions[sessionId]) return
  delete store.suggestions[sessionId]
  try { writeSuggestionStore(store) } catch (error) {
    console.warn('[输入建议] 清理持久化建议失败:', error)
  }
}

function persistTurnSuggestion(sessionId: string, suggestion: string): void {
  const store = readSuggestionStore()
  store.suggestions[sessionId] = { suggestion, updatedAt: Date.now() }
  try { writeSuggestionStore(store) } catch (error) {
    console.warn('[输入建议] 持久化建议失败:', error)
  }
}

function cancel(sessionId: string): void {
  const timer = timers.get(sessionId)
  if (timer) clearTimeout(timer)
  timers.delete(sessionId)
  versions.set(sessionId, (versions.get(sessionId) ?? 0) + 1)
}

function schedule(sessionId: string, messages?: AgentMessage[], target?: WebContents | null): void {
  cancel(sessionId)
  const version = versions.get(sessionId) ?? 0
  const timer = setTimeout(() => {
    timers.delete(sessionId)
    void generate(sessionId, version, messages, target).catch((error) => {
      console.warn('[输入建议] 生成失败，跳过:', error)
    })
  }, SUGGESTION_DELAY_MS)
  timers.set(sessionId, timer)
}

function isCurrent(sessionId: string, version: number): boolean {
  return versions.get(sessionId) === version && !isAgentSessionActive(sessionId)
}

async function requestSuggestion(
  systemPrompt: string,
  userPrompt: string,
  channelId: string,
  modelId: string,
): Promise<string | null> {
  // 独立/远程 Core 的渠道凭据只存在 Core 内，桌面侧 listChannels 可能找不到；此时静默跳过。
  const channel = listChannels().find((candidate) => candidate.id === channelId)
  if (!channel || channel.enabled === false) return null

  let apiKey: string
  let proxyBaseUrl = ''
  try {
    if (editionProviders.credentials.shouldUseManagedRoute(channel)) {
      const auth = await editionProviders.account.getSession()
      if (!auth) return null
      const proxyPath = editionProviders.credentials.managedPath(
        ANTHROPIC_PROXY_PROVIDERS.has(channel.provider) ? 'messages' : 'chat',
      )
      proxyBaseUrl = `${auth.baseUrl}${proxyPath}`
      apiKey = auth.proxyToken || auth.token
    } else {
      apiKey = decryptApiKey(channelId)
    }
  } catch (error) {
    console.warn('[输入建议] 解析渠道凭据失败，跳过:', error)
    return null
  }

  let adapter: ReturnType<typeof getAdapter>
  try {
    adapter = getAdapter(channel.provider, channel.apiProtocol, proxyBaseUrl || channel.baseUrl)
  } catch (error) {
    console.warn('[输入建议] 没有可用的 provider 适配器，跳过:', error)
    return null
  }
  // 借 buildTitleRequest 拿到正确的 url + 鉴权头 + provider 请求体骨架，再改写成纯文本请求。
  let request: ReturnType<typeof adapter.buildTitleRequest>
  try {
    request = adapter.buildTitleRequest({
      baseUrl: proxyBaseUrl || channel.baseUrl,
      apiKey,
      modelId,
      prompt: userPrompt,
    })
  } catch (error) {
    console.warn('[输入建议] 构建请求失败，跳过:', error)
    return null
  }
  if (proxyBaseUrl) request.url = proxyBaseUrl

  let body: Record<string, unknown>
  try {
    body = JSON.parse(request.body) as Record<string, unknown>
  } catch {
    body = { model: modelId }
  }
  request.body = JSON.stringify(buildOneShotBody(
    body,
    resolveOneShotProtocol(adapter),
    systemPrompt,
    userPrompt,
    MAX_TOKENS,
    false,
  ))

  try {
    const fetchFn = getFetchFn(await getEffectiveProxyUrl())
    const response = await fetchFn(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(SUGGESTION_TIMEOUT_MS),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => 'unknown')
      console.warn('[输入建议] 模型请求失败:', response.status, detail.slice(0, 200))
      return null
    }
    return adapter.parseTitleResponse(await response.json())
  } catch (error) {
    console.warn('[输入建议] 模型调用异常:', error)
    return null
  }
}

async function generate(sessionId: string, version: number, completionMessages?: AgentMessage[], target?: WebContents | null): Promise<void> {
  debugLog('generate start', { sessionId, version, hasTarget: Boolean(target && !target.isDestroyed()) })
  if (!isCurrent(sessionId, version)) {
    debugLog('generate skip: stale run', { sessionId, version })
    return
  }

  const settings = getSettings()
  if (settings.turnSuggestionsEnabled === false) return

  const meta = getAgentSessionMeta(sessionId)
  if (!meta || meta.archived || meta.draft || meta.parentSessionId || meta.sourceAutomationId) return
  // 本轮结束时绑定的窗口可能已被 finishActiveStreamBacklog 清掉；延迟发送必须用捕获的 target。
  if (!target || target.isDestroyed()) {
    debugLog('generate skip: no target', { sessionId })
    return
  }

  // 终态 payload 里的 messages 比重新读盘更可靠：Core 镜像落盘可能晚于 run_complete。
  // 但 headless 的 callbacks 只收集 assistant，没有 user；缺少任一角色时回退读完整会话。
  const hasBothRoles = (list: AgentMessage[]): boolean =>
    list.some((message) => message.role === 'user') && list.some((message) => message.role === 'assistant')
  const messages = completionMessages && hasBothRoles(completionMessages)
    ? completionMessages
    : getAgentSessionMessages(sessionId)
  const recent = collectTurnSuggestionMessages(messages)
  const prompt = buildTurnSuggestionPrompt(recent)
  if (!prompt) {
    debugLog('generate skip: no prompt', { sessionId, messageCount: messages.length })
    return
  }
  // 斜杠命令（/compact 等）不是普通对话，不给下一句建议。
  if (lastUserMessageText(recent)?.trim().startsWith('/')) return

  const channelId = meta.channelId ?? settings.agentChannelId
  const modelId = strip1MContextSuffix(meta.modelId ?? settings.agentModelId ?? '')
  if (!channelId || !modelId) return
  debugLog('generating', { sessionId, channelId, modelId })

  const raw = await requestSuggestion(prompt.system, prompt.user, channelId, modelId)
  if (!isCurrent(sessionId, version)) return
  if (!target || target.isDestroyed()) return

  const suggestion = sanitizeTurnSuggestion(raw ?? '', lastUserMessageText(recent))
  debugLog('result', { sessionId, raw: raw?.slice(0, 120), suggestion })
  if (!suggestion) return
  persistTurnSuggestion(sessionId, suggestion)

  emitSessionStreamEvent(sessionId, {
    kind: 'profer_event',
    event: { type: 'turn_suggestion', suggestion },
  }, target)
}

function handleRunComplete(sessionId: string, completion: AgentStreamCompletePayload): void {
  const meta = getAgentSessionMeta(sessionId)
  if (!meta) return
  // 必须在 run_complete 同帧捕获窗口：finishActiveStreamBacklog 随后会清掉 sessionWebContents。
  const target = getSessionWebContents(sessionId)
  const gate = {
    initiator: completion.initiator,
    stoppedByUser: completion.stoppedByUser,
    resultErrors: completion.resultErrors,
    backgroundTasksPending: completion.backgroundTasksPending,
    endReason: completion.endReason,
    outcomeStatus: completion.outcomeStatus,
    archived: meta.archived,
    draft: meta.draft,
    parentSessionId: meta.parentSessionId,
    sourceAutomationId: meta.sourceAutomationId,
    permissionMode: meta.permissionMode,
    hasWindow: target !== null,
  }
  if (!shouldGenerateTurnSuggestion(gate)) {
    debugLog('gate skip', { sessionId, ...gate })
    return
  }
  debugLog('scheduled', { sessionId, initiator: completion.initiator })
  schedule(sessionId, completion.messages, target)
}

/**
 * 注册回合结束建议服务。幂等；由主进程 IPC 初始化时调用一次。
 */
export function registerTurnSuggestionService(): void {
  if (registered) return
  registered = true

  agentEventBus.on((sessionId, payload) => {
    // 会话删除后不再保留任何定时器/版本占位。
    if (payload.kind === 'profer_event' && payload.event.type === 'session_deleted') {
      cancel(sessionId)
      timers.delete(sessionId)
      versions.delete(sessionId)
      clearPersistedTurnSuggestion(sessionId)
      return
    }
    // 新一轮开始时立刻作废旧建议，避免上一轮的异步结果在新一轮期间冒出来。
    if (payload.kind === 'profer_event'
      && (payload.event.type === 'runtime_started' || payload.event.type === 'external_run_started')) {
      cancel(sessionId)
      clearPersistedTurnSuggestion(sessionId)
      return
    }
    if (payload.kind === 'run_complete') handleRunComplete(sessionId, payload.completion)
  })
}
