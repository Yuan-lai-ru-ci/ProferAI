/**
 * Claude Agent SDK 适配器
 *
 * 实现 AgentProviderAdapter 接口，直接透传 SDK 的 SDKMessage 流。
 * 使用 includePartialMessages: false 获取完整 JSON 对象，无需逐 chunk 翻译。
 *
 * 宿主边界：本文件由 apps/electron/src/main/lib/adapters/claude-agent-adapter.ts 迁入
 * packages/agent-provider-claude，禁止 import apps/electron 或 Electron API。
 * SDK 加载、进程生命周期、认证环境与权限回调全部由宿主注入（见 ClaudeProviderDependencies）。
 */

import type {
  AgentQueryInput,
  AgentProviderAdapter,
  SendQueuedMessageOptions,
  SDKUserMessageInput,
  TypedError,
  ErrorCode,
  ThinkingConfig,
  AgentEffort,
  AgentDefinition,
  SdkBeta,
  JsonSchemaOutputFormat,
  SDKMessage,
  ProferPermissionMode,
  ProviderType,
} from '@profer/shared'
import {
  THINKING_SIGNATURE_ERROR_MESSAGE,
  THINKING_SIGNATURE_ERROR_TITLE,
  OPENAI_UPSTREAM_BUSY_MESSAGE,
  isOpenAIUpstreamBusyText,
  isThinkingSignatureError as matchesThinkingSignatureError,
  resolveContextWindowFromModelUsage,
} from '@profer/shared'
import { normalizeAnthropicBaseUrlForSdk } from '@profer/core/providers'
import type {
  AgentRuntimePreparedContext,
  ProcessLifecyclePort,
  RuntimeCanUseToolOptions,
  RuntimePermissionResult,
} from '@profer/agent-runtime'
import { TRANSIENT_NETWORK_PATTERN, isMalformedResponseError } from '@profer/agent-runtime/error-patterns'
import { spawn as spawnChild, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve, win32 } from 'node:path'
import { applyAgentSdkAuthEnv } from './agent-sdk-auth-env'
import { normalizeClaudeTaskEvent } from './task-events'
import { BackgroundTaskManager } from './background-task-manager'
import { validateWriteTargetParent } from './write-target-guard'
import { createClaudeRewindEvidenceHooks, type ClaudeRewindEvidencePort } from './rewind-evidence'

/** SDK 模块形状；宿主可用替身替换，用于非 Electron 环境验证与测试。 */
export type ClaudeSdkModule = typeof import('@anthropic-ai/claude-agent-sdk')

/** 子进程替身需要的最小形状（adapter 只使用 pid / stderr / once('exit')）。 */
export interface ClaudeSpawnedProcessLike {
  readonly pid?: number
  readonly stderr?: { on(event: 'data', listener: (chunk: Buffer) => void): unknown; resume(): unknown } | null
  once(event: 'exit', listener: () => void): unknown
}

/** 进程启动替身形状；默认使用 node:child_process.spawn。 */
export type ClaudeSpawnProcessLike = (
  command: string,
  args: readonly string[],
  options: {
    cwd?: string
    env?: Record<string, string | undefined>
    signal?: AbortSignal
    stdio: readonly ['pipe', 'pipe', 'pipe']
  },
) => ClaudeSpawnedProcessLike

/** 依赖注入选项：宿主提供进程生命周期、应用版本、SDK 加载方式与进程启动。 */
export interface ClaudeProviderDependencies {
  /** 每次软空闲的固定预算；未传时沿用 SDK 活动续期策略。 */
  backgroundWaitMs?: number
  beforeBackgroundWake?: (sessionId: string) => boolean
  onDetachedResult?: (sessionId: string, text: string) => void
  processLifecycle?: ProcessLifecyclePort
  /** 应用版本；仅用于 Anthropic-compatible 计划渠道的 User-Agent，省略时用宿主已初始化的版本。 */
  appVersion?: string
  /** SDK 加载器；默认动态 import 真实 @anthropic-ai/claude-agent-sdk。 */
  sdkLoader?: () => Promise<ClaudeSdkModule>
  /** 进程启动器；默认 node:child_process.spawn，宿主可用替身替换以验证非 Electron 环境。 */
  spawnProcess?: ClaudeSpawnProcessLike
}

/** SDK Query 对象类型（从动态导入中推断） */
type SDKQuery = ReturnType<typeof import('@anthropic-ai/claude-agent-sdk').query>

/** SDK 用户消息类型 */
type SDKUserMessage = import('@anthropic-ai/claude-agent-sdk').SDKUserMessage

// ============================================================================
// 长生命周期消息通道
// ============================================================================

/**
 * 异步消息队列，作为 SDK streamInput 的持久化 AsyncGenerator。
 *
 * 解决的问题：SDK 的 streamInput() 在消费完 AsyncGenerator 后会调用 endInput()
 * 关闭 CLI 的 stdin。如果使用单次 yield 的 generator，第一轮对话结束后 stdin 即关闭，
 * 导致后续所有工具权限请求（sendRequest）因 inputClosed=true 而抛出 "Stream closed"。
 *
 * Generator 在会话期间保持活跃以支持工具权限注入。收到 result 后由 adapter 调用 close()，
 * 让 SDK 自然调用 endInput() 关闭 stdin，子进程检测到 EOF 后退出，iterator 返回 done:true。
 */
interface MessageChannel {
  onQueued?: () => void
  /** 向队列推送消息（非阻塞） */
  enqueue: (msg: SDKUserMessage) => void
  /** 供 SDK streamInput() 消费的长生命周期 AsyncGenerator */
  generator: AsyncGenerator<SDKUserMessage>
  /** 优雅关闭：标记 generator 结束，排空剩余消息后返回，让 SDK 自然调用 endInput() 关闭 stdin */
  close: () => void
}

function createMessageChannel(signal: AbortSignal): MessageChannel {
  const queue: SDKUserMessage[] = []
  let resolver: ((value: void) => void) | null = null
  let done = signal.aborted // 防御：signal 已 aborted 时直接标记结束

  // abort 时标记结束，唤醒可能阻塞的 generator
  if (!done) {
    signal.addEventListener('abort', () => {
      done = true
      if (resolver) {
        const r = resolver
        resolver = null
        r()
      }
    }, { once: true })
  }

  async function* generator(): AsyncGenerator<SDKUserMessage> {
    while (!done) {
      if (queue.length > 0) {
        yield queue.shift()!
      } else {
        // 等待新消息入队或 abort 信号
        await new Promise<void>((resolve) => { resolver = resolve })
      }
    }
    // 排空剩余消息
    while (queue.length > 0) {
      yield queue.shift()!
    }
  }

  return {
    enqueue: (msg: SDKUserMessage) => {
      queue.push(msg)
      if (resolver) {
        const r = resolver
        resolver = null
        r()
      }
    },
    generator: generator(),
    close: () => {
      done = true
      if (resolver) {
        const r = resolver
        resolver = null
        r()
      }
    },
  }
}

// ============================================================================
// Claude 适配器专用查询选项
// ============================================================================

/** Claude SDK 查询选项（扩展通用 AgentQueryInput） */
export interface ClaudeAgentQueryOptions extends AgentQueryInput {
  /** SDK native binary 路径（claude 或 claude.exe） */
  sdkCliPath: string
  /** 环境变量（含 API Key、Base URL、代理等） */
  env: Record<string, string | undefined>
  /** 最大轮次（undefined = SDK 默认） */
  maxTurns?: number
  /** SDK 权限模式（Profer 当前三种模式直接映射 SDK 原生模式） */
  sdkPermissionMode: ProferPermissionMode
  /** 是否跳过权限检查 */
  allowDangerouslySkipPermissions: boolean
  /** Claude 回退 evidence port；只记录受控 Write/Edit 的可靠前后版本，不改变工具执行结果。 */
  rewindEvidence?: ClaudeRewindEvidencePort
  /** 仅供文件 chip 展示的成功 Write/Edit 观察，不参与回退或 Shadow 归属。 */
  onFileChangeObserved?: (toolCallId: string, fact: { path: string; source: 'write' | 'edit' }) => void
  /** 自定义权限处理器（匹配 SDK CanUseTool 签名；类型复用 runtime 权限契约） */
  canUseTool?: (
    toolName: string,
    input: Record<string, unknown>,
    options: RuntimeCanUseToolOptions,
  ) => Promise<RuntimePermissionResult>
  /** 本轮工具装载；空数组表示纯对话，不改变预设权限。 */
  tools?: string[]
  /** 只读工具白名单 */
  allowedTools?: string[]
  /** SDK Skill 白名单；undefined 表示不覆盖 SDK 默认行为，空数组表示显式禁用 */
  skills?: string[]
  /** 系统提示词（字符串为自定义提示词，对象为 claude_code preset） */
  systemPrompt: string | { type: 'preset'; preset: 'claude_code'; append?: string }
  /** SDK session ID（用于 resume） */
  resumeSessionId?: string
  /** resume 时从指定消息 uuid 处截断（配合 forkSession 实现分叉） */
  resumeSessionAt?: string
  /** MCP 服务器配置 */
  mcpServers?: Record<string, unknown>
  /** 插件配置 */
  plugins?: Array<{ type: 'local'; path: string }>
  /** stderr 回调 */
  onStderr?: (data: string) => void
  /** SDK session ID 捕获回调 */
  onSessionId?: (sdkSessionId: string) => void
  /** 模型确认回调 */
  onModelResolved?: (model: string) => void
  /** 上下文窗口缓存回调 */
  onContextWindow?: (contextWindow: number) => void

  // ===== SDK 0.2.52 ~ 0.2.63 新增选项 =====

  /** 思考模式配置（替代已废弃的 maxThinkingTokens） */
  thinking?: ThinkingConfig
  /** 推理深度等级（与 adaptive thinking 配合使用） */
  effort?: AgentEffort
  /** 自定义子代理定义 */
  agents?: Record<string, AgentDefinition>
  /** 主线程使用的代理名称（必须在 agents 中定义） */
  agent?: string
  /** 启用文件检查点（支持 rewindFiles 回退） */
  enableFileCheckpointing?: boolean
  /** 禁止使用的工具名称列表 */
  disallowedTools?: string[]
  /** 备用模型（主模型不可用时使用） */
  fallbackModel?: string
  /** 最大预算（美元），超出后停止查询 */
  maxBudgetUsd?: number
  /** 结构化 JSON 输出格式 */
  outputFormat?: JsonSchemaOutputFormat
  /** Beta 特性（如 1M context window） */
  betas?: SdkBeta[]
  /** 是否持久化会话到磁盘（默认 true） */
  persistSession?: boolean
  /** resume 时是否 fork 为新会话 */
  forkSession?: boolean
  /** 指定 SDK 会话 ID（替代自动生成，与 AgentQueryInput.sessionId 区分） */
  sdkSessionId?: string
  /** 附加的外部目录（SDK additionalDirectories） */
  additionalDirectories?: string[]
  /**
   * 内联 SDK 设置（等价 CLI `--settings`，落在 **flag settings** 层，优先级高于所有用户可控层）。
   *
   * 存在的理由：SDK 只从 `cwd/.claude/settings.json` 读项目设置。宿主在 project 模式下 cwd 是用户
   * 项目根，而 Profer 自己的设置（plansDirectory / autoMemoryDirectory / skipWebFetchPreflight）写在
   * 中央 storageDir，那份文件对 SDK 是惰性的；把同一组值内联透传才能让它们真正生效。
   * managed 模式不传（文件就在 cwd 下，`settingSources: ['project']` 已经读得到）。
   */
  settings?: import('@anthropic-ai/claude-agent-sdk').Settings
  prepared?: AgentRuntimePreparedContext
  processLifecycle?: ProcessLifecyclePort
}

export function applyClaudePreparedQuery(
  input: ClaudeAgentQueryOptions,
  dependencies: Pick<ClaudeProviderDependencies, 'appVersion'> = {},
): ClaudeAgentQueryOptions {
  const prepared = input.prepared
  if (!prepared) return input
  const env = prepared.credentials ? { ...input.env } : undefined
  if (env && prepared.credentials) {
    // SDK options.env 叠加 process.env；显式空值阻止旧认证/端点回流。
    for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS']) env[key] = ''
    const { apiKey, baseUrl, provider, forceBearerAuth } = prepared.credentials
    applyAgentSdkAuthEnv(env, provider, apiKey, forceBearerAuth, dependencies.appVersion)
    if (baseUrl && baseUrl !== 'https://api.anthropic.com') env.ANTHROPIC_BASE_URL = normalizeAnthropicBaseUrlForSdk(baseUrl)
  }
  return {
    ...input,
    ...(env && { env }),
    ...(prepared.systemPrompt !== undefined
      ? { systemPrompt: prepared.systemPrompt }
      : prepared.resources?.systemPrompt !== undefined ? { systemPrompt: prepared.resources.systemPrompt } : {}),
    ...(prepared.mcpServers && { mcpServers: prepared.mcpServers }),
    ...(prepared.plugins && { plugins: [...prepared.plugins] }),
    ...(prepared.skills && { skills: [...prepared.skills] }),
    ...(prepared.allowedTools && { allowedTools: [...prepared.allowedTools] }),
    ...((input.disallowedTools || prepared.disallowedTools) && {
      disallowedTools: [...new Set([...(input.disallowedTools ?? []), ...(prepared.disallowedTools ?? [])])],
    }),
    ...(preparedCanUseTool(prepared) && { canUseTool: preparedCanUseTool(prepared) }),
  }
}

function preparedCanUseTool(prepared: AgentRuntimePreparedContext): ClaudeAgentQueryOptions['canUseTool'] | undefined {
  if (!prepared.canUseTool) return undefined
  return (toolName, toolInput, options) => prepared.canUseTool!(toolName, toolInput, options)
}



/** 已知 SDK 错误 → 用户友好提示映射 */
const FRIENDLY_ERROR_MESSAGES: Array<{ pattern: RegExp; message: string }> = [
  {
    pattern: /no user query found in messages/i,
    message: 'Ollama 在工具结果回传时中断了流式请求。当前多见于 Qwen3.8 + Ollama 0.32/0.33 的兼容性问题，请更新 Ollama 或暂时关闭思考模式后重试；普通对话不受影响。',
  },
  {
    pattern: /not logged in|please run \/login/i,
    message: '请检查是否选择了正确的 Profer 供应渠道和模型',
  },
  {
    pattern: /validation error/i,
    message: 'API 请求格式校验失败，请重试或开启新会话',
  },
]

/** 错误消息最大保留长度（超出部分截断，防止存储膨胀） */
const MAX_ERROR_MESSAGE_LENGTH = 5000

/** 将 SDK 原始错误消息转换为用户友好的提示（无匹配则返回原文） */
export function friendlyErrorMessage(raw: string): string {
  const isLong = raw.length > MAX_ERROR_MESSAGE_LENGTH
  const sample = isLong ? raw.slice(0, MAX_ERROR_MESSAGE_LENGTH) : raw
  for (const { pattern, message } of FRIENDLY_ERROR_MESSAGES) {
    if (pattern.test(sample)) return message
  }
  return isLong
    ? sample + `\n\n[错误详情过长 (${(raw.length / 1024).toFixed(0)}KB)，已截断]`
    : raw
}

// ============================================================================
// Terminal reason 白名单
// ============================================================================

/**
 * 表示"本轮结束但会话应继续"的 terminal_reason 白名单。
 *
 * SDK 0.2.96+ 在 SDKResultMessage 引入 `terminal_reason` 字段后，某些值并不代表
 * 会话真正结束，而是期望 host 保留 stdin 通道、驱动下一轮：
 * - `aborted_streaming` / `aborted_tools`：query.interrupt() 软中断，等队列续轮
 * - `tool_deferred`：工具被延迟执行（配套 result.deferred_tool_use），等异步回填
 * - `hook_stopped` / `stop_hook_prevented`：hook 层面的暂停，host 可继续注入消息
 *
 * 未列在此集合中的 terminal_reason（含 `undefined` 的旧版行为、`completed`、
 * `max_turns`、`prompt_too_long`、各类 error 等）一律按"本轮结束 + 关闭通道"处理。
 */
export const CONTINUABLE_TERMINAL_REASONS: ReadonlySet<string> = new Set([
  'aborted_streaming',
  'aborted_tools',
  'tool_deferred',
  'hook_stopped',
  'stop_hook_prevented',
])

/** 判断 result.terminal_reason 是否应保留消息通道以等待下一轮 */
export function shouldKeepChannelOpen(terminalReason: string | undefined): boolean {
  return terminalReason != null && CONTINUABLE_TERMINAL_REASONS.has(terminalReason)
}

// ============================================================================
// 错误映射
// ============================================================================

/** Prompt too long 错误关键词匹配 */
const PROMPT_TOO_LONG_PATTERNS = [
  'prompt is too long',
  'prompt_too_long',
  'input is too long',
  'context_length_exceeded',
  'maximum context length',
  'token limit',
  'exceeds the model',
] as const

/** 检测错误消息是否为 prompt too long 类型 */
export function isPromptTooLongError(...messages: string[]): boolean {
  const combined = messages.join(' ').toLowerCase()
  return PROMPT_TOO_LONG_PATTERNS.some((p) => combined.includes(p))
}

export function isThinkingSignatureError(...messages: string[]): boolean {
  return matchesThinkingSignatureError(...messages)
}

/** 从 assistant.error 文本中兜底提取 HTTP 状态码 */
function extractHttpStatusFromErrorText(...messages: string[]): number | null {
  const combined = messages.filter(Boolean).join('\n')
  const patterns = [
    /API Error:\s*(\d{3})/i,
    /API error[^:]*:\s+(\d{3})/i,
    /\b(?:HTTP|status|statusCode)\s*[:=]?\s*(\d{3})\b/i,
    /\b(\d{3})\s+\{[^}]*"error"/is,
    // 与 Pi adapter 保持一致：兼容 "503: {...}" / "520 status code (no body)" 这类
    // 没有 HTTP/status 前缀、响应体也不含字面量 "error" 的中转形态。
    /(?:^|\n)\s*(\d{3})\s*[:\-]/,
    /\b(\d{3})\s+status code\b/i,
  ]

  for (const pattern of patterns) {
    const match = combined.match(pattern)
    const statusCode = match?.[1] ? parseInt(match[1], 10) : NaN
    if (statusCode >= 400 && statusCode < 600) return statusCode
  }

  return null
}

/** 将 SDK 错误映射为 TypedError */
/**
 * 额度不足识别器（由宿主按发行版注入）。
 *
 * 为什么不在本包里判断：额度、充值、402 引导都是商业版语义，开源版没有额度体系。
 * 本包属于开源代码，不能内置这段解析，否则开源包里会带上「额度不足，请充值」文案。
 * 宿主注入后，商业版仍得到结构化引导；开源版传 undefined，错误按普通上游错误处理。
 */
export type InsufficientCreditsDetector = (
  error: unknown,
  status?: number,
) => { message?: string } | null

export function mapSDKErrorToTypedError(
  errorCode: string,
  detailedMessage: string,
  originalError: string,
  detectCredits?: InsufficientCreditsDetector,
): TypedError {
  if (isThinkingSignatureError(detailedMessage, originalError)) {
    return {
      code: 'thinking_signature_invalid',
      title: THINKING_SIGNATURE_ERROR_TITLE,
      message: THINKING_SIGNATURE_ERROR_MESSAGE,
      actions: [
        { key: 'n', label: '在新对话继续', action: 'retry_in_new_session' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: true,
      retryDelayMs: 1000,
      originalError,
    }
  }

  const errorMap: Record<string, { code: ErrorCode; title: string; message: string; canRetry: boolean }> = {
    'authentication_failed': {
      code: 'invalid_api_key',
      title: '认证失败',
      message: '无法通过 API 认证，API Key 可能无效或已过期',
      canRetry: true,
    },
    'billing_error': {
      code: 'billing_error',
      title: '账单错误',
      message: '你的账户存在账单问题',
      canRetry: false,
    },
    'model_not_found': {
      code: 'invalid_model',
      title: '模型不可用',
      message: '当前渠道无法使用所选模型，请检查模型名称或切换模型',
      canRetry: false,
    },
    'invalid_request': {
      code: 'invalid_request',
      title: '请求无效',
      message: 'API 请求参数无效，请检查当前渠道与模型配置',
      canRetry: false,
    },
    'rate_limit': {
      code: 'rate_limited',
      title: '请求频率限制',
      message: '请求过于频繁，请稍后再试',
      canRetry: true,
    },
    'rate_limited': {
      code: 'rate_limited',
      title: '请求频率限制',
      message: '请求过于频繁，请稍后再试',
      canRetry: true,
    },
    'overloaded': {
      code: 'provider_error',
      title: '服务繁忙',
      message: 'API 服务当前过载，请稍后再试',
      canRetry: true,
    },
    'provider_error': {
      code: 'provider_error',
      title: '服务繁忙',
      message: 'API 服务当前过载或暂时异常，请稍后再试',
      canRetry: true,
    },
    'service_error': {
      code: 'service_error',
      title: '服务错误',
      message: 'API 服务暂时异常，请稍后再试',
      canRetry: true,
    },
    'api_error': {
      code: 'service_error',
      title: '服务错误',
      message: 'API 服务暂时异常，请稍后再试',
      canRetry: true,
    },
    'service_unavailable': {
      code: 'service_unavailable',
      title: '服务暂时不可用',
      message: 'API 服务暂时不可用，请稍后再试',
      canRetry: true,
    },
    'server_error': {
      code: 'service_error',
      title: '服务错误',
      message: 'API 服务暂时异常，请稍后再试',
      canRetry: true,
    },
    'prompt_too_long': {
      code: 'prompt_too_long',
      title: '上下文过长',
      message: '当前对话的上下文已超出模型限制，请压缩上下文或开启新会话',
      canRetry: false,
    },
  }

  // OpenAI 官方上游繁忙统一使用固定用户文案，避免把临时服务问题误导为
  // 账户或本地配置故障；编排层会据此展示「重试 n/8」。
  if (isOpenAIUpstreamBusyText(`${detailedMessage}\n${originalError}`)) {
    return {
      code: 'provider_error',
      title: 'OpenAI 官方服务繁忙',
      message: OPENAI_UPSTREAM_BUSY_MESSAGE,
      actions: [
        { key: 's', label: '设置', action: 'settings' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: true,
      retryDelayMs: 1000,
      originalError,
    }
  }

  // Ollama 工具结果续请求的已知上游协议错误不是网络瞬断，不能自动重试：
  // Qwen3.8 在该错误后重试相同请求可能再次占满 Ollama runner，形成更长的假性超时。
  if (/no user query found in messages/i.test(`${detailedMessage}\n${originalError}`)) {
    return {
      code: 'provider_error',
      title: 'Ollama 工具流兼容性错误',
      message: friendlyErrorMessage(detailedMessage),
      actions: [
        { key: 's', label: '设置', action: 'settings' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: false,
      originalError,
    }
  }

  // 瞬时网络错误（terminated / ECONNRESET / socket hang up 等）：
  // assistant.error 路径下，SDK 常常把这类错误标记为 errorType='unknown'，
  // 这里从 detailedMessage / originalError 兜底匹配，归类为可重试的 network_error。
  const looksLikeNetwork =
    (!errorMap[errorCode]) &&
    (TRANSIENT_NETWORK_PATTERN.test(detailedMessage ?? '') || TRANSIENT_NETWORK_PATTERN.test(originalError ?? ''))
  if (looksLikeNetwork) {
    return {
      code: 'network_error',
      title: '网络异常',
      message: detailedMessage || '上游 API 连接中断',
      actions: [
        { key: 's', label: '设置', action: 'settings' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: true,
      retryDelayMs: 1000,
      originalError,
    }
  }

  // 上游响应体解析失败（JSON Parse error: Unable to parse JSON string 等）：
  // 网关返回 HTML 错误页 / SSE 流截断 / 代理注入脏数据导致 SDK 解析非 JSON 体失败，
  // SDK 常标记为 errorType='unknown'。归类为可重试的 service_error（已在重试白名单内）。
  const looksLikeMalformedResponse =
    (!errorMap[errorCode]) &&
    isMalformedResponseError(detailedMessage, originalError)
  if (looksLikeMalformedResponse) {
    return {
      code: 'service_error',
      title: '响应解析失败',
      message: '上游返回了无法解析的响应，通常为网关瞬时异常，正在重试',
      actions: [
        { key: 's', label: '设置', action: 'settings' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: true,
      retryDelayMs: 1000,
      originalError,
    }
  }

  const httpStatus = extractHttpStatusFromErrorText(detailedMessage, originalError)
  const errorText = `${detailedMessage}\n${originalError}`

  // 供应商渠道自身余额耗尽不等于用户积分不足。服务端会标记为
  // upstream_channel_insufficient；保留原始上游错误时也在客户端兜底区分。
  if (/upstream_channel_insufficient|insufficient\s+account\s+balance/i.test(errorText)) {
    return {
      code: 'provider_error',
      title: '模型供应通道暂不可用',
      message: '当前模型供应通道额度不足，已通知维护方处理；请稍后重试或切换模型',
      actions: [
        { key: 's', label: '设置', action: 'settings' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: true,
      retryDelayMs: 3000,
      originalError,
    }
  }

  // 额度不足：解析规则由宿主按发行版注入（商业版识别 402/额度 403，开源版不识别）。
  // 必须在 errorMap['authentication_failed'] 之前拦截——New API 的额度 403 文本含
  // "Failed to authenticate" 会被误判成 invalid_api_key 认证失败。
  const creditInfo = detectCredits?.(errorText, httpStatus ?? undefined) ?? null
  if (creditInfo) {
    return {
      code: 'insufficient_credits',
      title: '额度不足',
      message: creditInfo.message || '平台额度不足，请联系管理员充值',
      actions: [
        { key: 'c', label: '查看额度', action: 'open_credits' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: false,
      originalError,
    }
  }

  if (httpStatus != null && (httpStatus === 429 || httpStatus >= 500)) {
    const isRateLimited = httpStatus === 429
    const isUnavailable = httpStatus === 503
    const isOverloaded = httpStatus === 529
    const isBadGateway = httpStatus === 502
    return {
      code: isRateLimited
        ? 'rate_limited'
        : (isOverloaded ? 'provider_error' : (isUnavailable ? 'service_unavailable' : 'service_error')),
      title: isRateLimited
        ? '请求频率限制'
        : (isOverloaded ? '服务繁忙' : (isUnavailable ? '服务暂时不可用' : (isBadGateway ? '网关异常' : '服务错误'))),
      message: detailedMessage || (
        isRateLimited
          ? '请求过于频繁，请稍后再试'
          : isOverloaded
            ? 'API 服务当前过载 (529)，通常很快恢复'
            : isBadGateway
              ? 'API 网关暂时异常 (502)，通常很快恢复'
              : `API 服务暂时异常 (${httpStatus})，请稍后再试`
      ),
      actions: [
        { key: 's', label: '设置', action: 'settings' },
        { key: 'r', label: '重试', action: 'retry' },
      ],
      canRetry: true,
      retryDelayMs: 1000,
      originalError,
    }
  }

  const mapped = errorMap[errorCode] || {
    code: 'unknown_error' as ErrorCode,
    title: detailedMessage ? '执行错误' : '未知错误',
    message: detailedMessage || `SDK 返回未识别错误 (errorType: ${errorCode})`,
    canRetry: false,
  }

  return {
    code: mapped.code,
    title: mapped.title,
    message: detailedMessage || mapped.message,
    actions: [
      { key: 's', label: '设置', action: 'settings' },
      ...(mapped.canRetry ? [{ key: 'r', label: '重试', action: 'retry' }] : []),
      ...(mapped.code === 'prompt_too_long' ? [{ key: 'c', label: '压缩上下文', action: 'compact' }] : []),
    ],
    canRetry: mapped.canRetry,
    retryDelayMs: mapped.canRetry ? 1000 : undefined,
    originalError,
  }
}

/** 从 assistant 错误消息中提取详细信息
 *  注意：SDK 返回的 msg.error 可能是字符串（如 "authentication_failed"）或对象 {message, errorType} */
export function extractErrorDetails(msg: { error?: string | { message?: string; errorType?: string }; message?: { content?: Array<Record<string, unknown>> } }): { detailedMessage: string; originalError: string } {
  // msg.error 可能是字符串（错误码）或对象
  const rawErrorStr = typeof msg.error === 'string' ? msg.error : (msg.error?.message ?? '')
  let detailedMessage = rawErrorStr || '未知错误'
  let originalError = rawErrorStr || '未知错误'
  console.error(`[extractErrorDetails] 输入: error=${typeof msg.error === 'string' ? `"${msg.error}"` : `object(message="${msg.error?.message ?? '(空)'}")`}, content blocks=${msg.message?.content?.length ?? 0}`)
  if (Array.isArray(msg.message?.content)) {
    for (const block of msg.message.content) {
      if (block && typeof block === 'object') {
        console.error(`[extractErrorDetails] content block type=${block.type}, keys=${Object.keys(block).join(',')}`)
        if (block.type === 'text' && 'text' in block) {
          console.error(`[extractErrorDetails] text block (前300字符): ${String((block as { text: string }).text).slice(0, 300)}`)
        }
      }
    }
  }

  try {
    const content = msg.message?.content
    if (Array.isArray(content) && content.length > 0) {
      const textBlock = content.find((block) => block.type === 'text')
      if (textBlock && 'text' in textBlock && typeof textBlock.text === 'string') {
        const fullText = textBlock.text
        originalError = fullText

        const apiErrorMatch = fullText.match(/API Error:\s*\d+\s*(\{.*\})/s)
        if (apiErrorMatch?.[1]) {
          try {
            const apiErrorObj = JSON.parse(apiErrorMatch[1])
            // API 返回的 error 可能是字符串（如 "预扣费额度失败..."）或对象 {message: "..."}
            if (typeof apiErrorObj.error === 'string') {
              detailedMessage = apiErrorObj.error
            } else if (apiErrorObj.error?.message) {
              detailedMessage = apiErrorObj.error.message
            } else {
              // 有其他字段如 code, type 等，直接用完整 JSON
              detailedMessage = JSON.stringify(apiErrorObj)
            }
          } catch {
            detailedMessage = fullText
          }
        } else {
          detailedMessage = fullText
        }
      }
    }
  } catch {
    // 提取失败，使用原始 error 字段
  }

  return { detailedMessage, originalError }
}

// ============================================================================
// ClaudeAgentAdapter
// ============================================================================

/** 活跃的 AbortController 映射（sessionId → controller） */
const activeControllers = new Map<string, AbortController>()

/** 活跃的 SDK Query 对象映射（sessionId → query），用于队列消息注入 */
const activeQueries = new Map<string, SDKQuery>()
const backgroundTaskManager = new BackgroundTaskManager()

/** 活跃的消息通道映射（sessionId → channel），供后续消息注入 */
const activeChannels = new Map<string, MessageChannel>()

/**
 * 会话就绪状态（Promise + resolve 对）。
 *
 * 与 queryReadyPromises/queryReadyResolvers 不同，此 Map 的条目可以由 sendQueuedMessage
 * 在 query() 启动前懒创建，从而消除"activeSessions 已设置但 query() 尚未就绪"窗口中的竞态。
 *
 * 谁先到达谁创建条目；query() 负责调用 resolve()，sendQueuedMessage 负责 await。
 */
interface SessionReadyState {
  promise: Promise<void>
  resolve: () => void
}
const sessionReadyStates = new Map<string, SessionReadyState>()

function ensureSessionReady(sessionId: string): SessionReadyState {
  let state = sessionReadyStates.get(sessionId)
  if (!state) {
    let resolve!: () => void
    const promise = new Promise<void>((r) => { resolve = r })
    state = { promise, resolve }
    sessionReadyStates.set(sessionId, state)
  }
  return state
}

/** SDK init 超时时间（毫秒） */
const QUERY_READY_TIMEOUT_MS = 60_000

/**
 * 活跃会话的 claude 子进程 PID 映射（sessionId → pid）
 *
 * 通过 spawnClaudeCodeProcess hook 在子进程启动时记录。
 * 异常场景下 SDK 自身的 2s SIGTERM + 5s SIGKILL 兜底可能失效（见 Issue #357 残留分析），
 * abort() / dispose() 在 close 后再做一轮平台差异化 force-kill 兜底。
 */
const pidMap = new Map<string, number>()

/** 延时 force-kill 的 timer 句柄，用于 dispose / 重复 abort 时取消 */
const forceKillTimers = new Map<string, NodeJS.Timeout>()

/** abort 后等待 SDK 自身兜底（2s+5s）再检测并强杀的延时 */
const FORCE_KILL_GRACE_MS = 10_000

/**
 * 后台任务挂起时，无任何活动则释放子进程的空闲上限（1 小时）。
 * 与 SDK 自动唤醒机制的时限上界对齐：ScheduleWakeup 最长 3600s、非持久 Monitor 最长 3600000ms。
 * 超过此窗口无任何 task_notification/活动，说明 persistent Monitor 已无事件，安全释放子进程。
 */
/**
 * SDK 只读取当前 Agent cwd 的项目级设置，不读取用户全局 ~/.claude/settings.json。
 * 用户级设置可能包含独立 Claude Code 的 Base URL、认证或模型覆盖，不能污染 Profer 渠道。
 */
export const SDK_SETTING_SOURCES: import('@anthropic-ai/claude-agent-sdk').SettingSource[] = ['project']

const BACKGROUND_IDLE_TIMEOUT_MS = 60 * 60 * 1000

/**
 * 平台差异化强制终止：macOS/Linux 用 SIGKILL，Windows 用 taskkill /F /T 级联杀子孙
 *
 * Windows 备注：Node 的 process.kill 对原生 binary 只发 TerminateProcess，且不级联子进程，
 * 必须用 taskkill /T 才能杀掉 claude.exe 下挂的 bash / MCP 等孙进程。
 */
export function forceKillClaudeProcess(pid: number): void {
  try {
    // 存活探测：dead 会抛 ESRCH
    process.kill(pid, 0)
  } catch {
    return
  }
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' })
    } else {
      process.kill(pid, 'SIGKILL')
    }
    console.warn(`[Claude 适配器] force-killed residual claude pid=${pid}`)
  } catch (error) {
    console.warn(`[Claude 适配器] force-kill pid=${pid} 失败:`, error)
  }
}

function scheduleForceKill(sessionId: string, pid: number): void {
  // 取消旧 timer 防止累积（快速重复 abort 同一 session 的场景）
  const old = forceKillTimers.get(sessionId)
  if (old) clearTimeout(old)

  const timer = setTimeout(() => {
    forceKillTimers.delete(sessionId)
    // 仍是同一个 pid 才杀（防止期间 SDK 自己已清理、又被其他会话复用 pid）
    if (pidMap.get(sessionId) === pid) {
      forceKillClaudeProcess(pid)
      pidMap.delete(sessionId)
    }
  }, FORCE_KILL_GRACE_MS)
  timer.unref?.()
  forceKillTimers.set(sessionId, timer)
}

const ANTHROPIC_PROXY_PROVIDERS = new Set<ProviderType>([
  'anthropic',
  'anthropic-compatible',
  'kimi-api',
  'kimi-coding',
  'minimax',
  'xiaomi',
  'xiaomi-token-plan',
  'zhipu-coding',
])

export class ClaudeAgentAdapter implements AgentProviderAdapter {
  private readonly taskOwners = new Map<string, { attemptId: string; stop: () => Promise<void> }>()
  private readonly sessionLifecycles = new Map<string, ProcessLifecyclePort>()

  constructor(private readonly ports: ClaudeProviderDependencies = {}) {}

  private lifecycleFor(sessionId: string): ProcessLifecyclePort | undefined {
    return this.sessionLifecycles.get(sessionId) ?? this.ports.processLifecycle
  }

  /** 宿主可注入替身；默认动态 import 真实 Claude Agent SDK。 */
  private loadSdk(): Promise<ClaudeSdkModule> {
    return this.ports.sdkLoader ? this.ports.sdkLoader() : import('@anthropic-ai/claude-agent-sdk')
  }

  /** 宿主可注入进程替身；默认真实 spawn。 */
  private spawnProcess(): ClaudeSpawnProcessLike {
    return this.ports.spawnProcess ?? (spawnChild as unknown as ClaudeSpawnProcessLike)
  }
  // Claude SDK 当前已接通后台任务生命周期、文件回退和持续 query 能力。
  getCapabilities() {
    return {
      supportsTaskOutput: true,
      supportsTaskStop: true,
      supportsRewind: true,
      supportsInterrupt: true,
      supportsQueuedMessage: true,
      supportsBackgroundWakeup: true,
      supportsNativeMcp: true,
      runtimeSupportsSubagents: true,
    }
  }

  // ---- Provider-agnostic interface requirements ----

  /** 错误处理辅助函数集（Provider 特化） */
  errorHelpers = {
    friendlyErrorMessage,
    isPromptTooLongError,
    isThinkingSignatureError,
    mapSDKErrorToTypedError,
    extractErrorDetails,
    shouldKeepChannelOpen,
  }

  /** 判断 provider 是否通过 Anthropic 兼容代理路由 */
  isAnthropicProxyProvider(provider: string): boolean {
    return ANTHROPIC_PROXY_PROVIDERS.has(provider as ProviderType)
  }

  // ---- Adapter lifecycle ----

  abort(sessionId: string): void {
    // 先调用 query.close() 强制终止 CLI 子进程及其所有子进程（包括正在运行的 bash 命令）
    const query = activeQueries.get(sessionId)
    if (query) {
      try {
        query.close()
      } catch {
        // query 可能已关闭或子进程已退出，忽略
      }
      activeQueries.delete(sessionId)
    }

    activeChannels.delete(sessionId)
    sessionReadyStates.delete(sessionId)
    // Keep completed records for the task output IPC until the next session run;
    // active task records remain owned by the SDK query and are not guessed from renderer state.

    const controller = activeControllers.get(sessionId)
    if (controller) {
      controller.abort()
      activeControllers.delete(sessionId)
    }

    // 兜底 force-kill：SDK 内部有 2s SIGTERM + 5s SIGKILL，但某些场景仍会残留（见 Issue #357）
    // 给 SDK 足够时间自行清理，超时后仍存活则按平台差异强杀
    const pid = pidMap.get(sessionId)
    if (pid) {
      scheduleForceKill(sessionId, pid)
    }
  }

  /**
   * 软中断当前 turn（用户流式追加并要求立即打断时使用）。
   *
   * 调用 SDK 的 query.interrupt()：停止当前 turn 但保留子进程与消息通道。
   * 调用后 SDK 会 yield 一条 result（subtype: 'interrupt'），随后从 channel
   * 继续读取下一条用户输入——此方法通常紧跟 sendQueuedMessage() 使用。
   *
   * 若查询已不存在（如已经 abort 过），静默返回。
   */
  async interruptQuery(sessionId: string): Promise<void> {
    const query = activeQueries.get(sessionId)
    if (!query) return
    try {
      await query.interrupt()
      console.log(`[Claude 适配器] 已软中断当前 turn: sessionId=${sessionId}`)
    } catch (error) {
      console.warn(`[Claude 适配器] 软中断失败: sessionId=${sessionId}`, error)
    }
  }

  async getTaskOutput(sessionId: string, taskId: string, options?: { block?: boolean; timeoutMs?: number }): Promise<import('@profer/shared').GetTaskOutputResult> {
    const lifecycle = this.lifecycleFor(sessionId)
    if (lifecycle) {
      if (!lifecycle.getTaskOutput) throw new Error('Claude task output host is not configured')
      return lifecycle.getTaskOutput(sessionId, taskId, options)
    }
    return backgroundTaskManager.getOutput(sessionId, taskId, options)
  }

  async stopTask(sessionId: string, taskId: string, expectedType?: 'agent' | 'shell'): Promise<void> {
    const lifecycle = this.lifecycleFor(sessionId)
    if (lifecycle) {
      if (!lifecycle.stopTask) throw new Error('Claude task stop host is not configured')
      await lifecycle.stopTask(sessionId, taskId, expectedType, async () => {
        const owner = this.taskOwners.get(JSON.stringify([sessionId, taskId]))
        if (!owner) throw new Error(`后台任务所属 Agent 已结束: ${taskId}`)
        await owner.stop()
      })
      return
    }
    const record = backgroundTaskManager.get(sessionId, taskId)

    if (!record) throw new Error(`后台任务不存在或不属于当前会话: ${taskId}`)
    if (expectedType && record.type && record.type !== expectedType) {
      throw new Error(`后台任务类型不匹配: 期望 ${expectedType}，实际 ${record.type}`)
    }
    if (record.status !== 'running') return
    const owner = this.taskOwners.get(JSON.stringify([sessionId, taskId]))
    if (!owner) throw new Error(`后台任务所属 Agent 已结束: ${taskId}`)
    await owner.stop()
    backgroundTaskManager.markStopped(sessionId, taskId)
  }

  dispose(): void {
    for (const timer of forceKillTimers.values()) {
      clearTimeout(timer)
    }
    forceKillTimers.clear()
    for (const [, query] of activeQueries) {
      try {
        query.close()
      } catch {
        // 忽略已关闭的 query
      }
    }
    for (const [, controller] of activeControllers) {
      controller.abort()
    }

    // 应用退出场景：对所有已知 PID 立即强杀（不等 10s grace）
    // dispose() 通常由 stopAll / before-quit 调用，用户已经决定清场
    for (const [sessionId, pid] of pidMap) {
      forceKillClaudeProcess(pid)
      pidMap.delete(sessionId)
    }

    activeControllers.clear()
    activeQueries.clear()
    activeChannels.clear()
    sessionReadyStates.clear()
    backgroundTaskManager.clear()
    // dispose 不是进程退出证据；真实 exit 回调按 attempt 结算。
    this.taskOwners.clear()
    this.sessionLifecycles.clear()
  }

  /**
   * 发起查询，返回 SDKMessage 异步迭代流
   *
   * 使用 includePartialMessages: false 获取完整 JSON 对象，直接透传。
   */
  async *query(input: AgentQueryInput): AsyncIterable<SDKMessage> {
    const preparedOptions = applyClaudePreparedQuery(input as ClaudeAgentQueryOptions, { appVersion: this.ports.appVersion })
    const processLifecycle = preparedOptions.processLifecycle ?? this.lifecycleFor(input.sessionId)
    const options = { ...preparedOptions, processLifecycle }
    if (processLifecycle) this.sessionLifecycles.set(options.sessionId, processLifecycle)

    // 创建 AbortController
    const controller = new AbortController()
    const attemptId = randomUUID()
    let exited = false
    const settleExit = (): void => {
      if (exited) return
      exited = true
      for (const [key, owner] of this.taskOwners) {
        if (owner.attemptId !== attemptId) continue
        this.taskOwners.delete(key)
        if (!processLifecycle) {
          const [sessionId, taskId] = JSON.parse(key) as [string, string]
          const task = backgroundTaskManager.get(sessionId, taskId)
          if (task?.status === 'running') backgroundTaskManager.upsert({ ...task, status: 'failed', summary: 'Claude 执行进程已退出，后台任务中断。' })
        }
      }
      processLifecycle?.onExit?.(options.sessionId, attemptId)
    }
    let registeredQuery: SDKQuery | undefined
    let registeredChannel: MessageChannel | undefined
    const registeredController = controller
    activeControllers.set(options.sessionId, registeredController)

    // 创建/复用 Query 就绪状态（可能在 sendQueuedMessage 已提前创建）
    ensureSessionReady(options.sessionId)
    options.onRuntimeRegistered?.()

    // 后台任务等待态：本轮结束时若仍有 background_tasks/session_crons 在飞行，
    // 保持消息通道开启（不 close），让 SDK 子进程存活、在任务完成时自动 yield
    // task_notification 驱动新一轮 turn。idleTimer 是兜底：超过空闲上限无任何活动则释放子进程。
    // 声明在 try 外，使 finally 也能 clearIdleTimer。
    let backgroundTasksPending = false
    const budget = this.ports.backgroundWaitMs
    let deadline: number | undefined
    let detached = false
    let idleTimer: NodeJS.Timeout | null = null
    let terminateAfterTerminalResult = false
    const clearIdleTimer = (): void => {
      deadline = undefined
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    }

    try {
      // 动态导入 SDK（宿主可注入替身）
      const sdk = await this.loadSdk()

      // SDK 没有将任务移出 Query 的接口。仅关闭 stdin 也不能保证阻止自动续轮。
      const detach = (text: string): void => {
        detached = true
        clearIdleTimer()
        channel.close()
        if (activeChannels.get(options.sessionId) === channel) activeChannels.delete(options.sessionId)
        queryIterator.close()
        try {
          this.ports.onDetachedResult?.(options.sessionId, text)
        } catch (error) {
          console.warn('[Claude 适配器] 后台通知写入失败', error)
        }
      }
      const expire = (): void => detach('Claude 后台等待超时，已关闭执行通道，未完成的任务可能中断。')
      const armIdleTimer = (): void => {
        if (deadline !== undefined) return
        clearIdleTimer()
        if (budget !== undefined) deadline = Date.now() + budget
        idleTimer = setTimeout(() => {
          if (budget !== undefined) {
            if (deadline !== undefined && activeControllers.get(options.sessionId) === controller) expire()
            return
          }
          channel.close()
        }, budget ?? BACKGROUND_IDLE_TIMEOUT_MS)
        idleTimer.unref?.()
      }
      const allowWake = (notice: string): boolean => {
        if (detached || controller.signal.aborted) return false
        if (deadline === undefined) return true
        if (Date.now() >= deadline || this.ports.beforeBackgroundWake?.(options.sessionId) === false) {
          detach(notice)
          return false
        }
        clearIdleTimer()
        return true
      }
      const wakeNotice = 'Claude 后台唤醒未获接管，已关闭执行通道，未完成的任务可能中断。'

      const rewindHooks = options.rewindEvidence
        ? createClaudeRewindEvidenceHooks(options.rewindEvidence, { sessionId: options.sessionId })
        : undefined

      // SDK options 构建
      const sdkOptions = {
        // 基础字段
        pathToClaudeCodeExecutable: options.sdkCliPath,
        model: options.model || 'claude-sonnet-4-6',
        ...(options.maxTurns != null && { maxTurns: options.maxTurns }),
        permissionMode: options.sdkPermissionMode,
        allowDangerouslySkipPermissions: options.allowDangerouslySkipPermissions,
        // 关键：false 获取完整消息，与 v2 stream() 返回格式一致
        includePartialMessages: false,
        // 关闭 SDK 自动 prompt_suggestion：它在每轮 result 之后才到达，是旧版「收到 result 后
        // 仍需等 2s 尾部消息」约束的根源。关闭后 result 即本轮最后一条消息，adapter 可在 result
        // 后立即主动终止 iterator（见下方终止分支）。Plan 模式的「请执行该计划」建议由
        // orchestrator 自行注入，不依赖此选项，故功能不受影响。
        promptSuggestions: false,
        cwd: options.cwd,
        abortController: controller,
        env: options.env,
        systemPrompt: options.systemPrompt,
        // 仅加载当前 Agent cwd 的项目级设置；禁止读取用户全局 ~/.claude/settings.json。
        settingSources: SDK_SETTING_SOURCES,
        // cwd 之外的项目设置（project 模式下 Profer 的 settings 落在中央 storageDir，
        // SDK 只读 cwd 下的 `.claude/settings.json`）：走 flag settings 内联下发。
        // 不传时行为与改造前逐字一致（managed 依赖 cwd 文件）；与 settingSources 共存时
        // flag 层优先级更高，同名键以内联值为准。
        ...(options.settings && { settings: options.settings }),

        // 条件字段
        ...(options.canUseTool && { canUseTool: options.canUseTool }),
        ...(options.tools !== undefined && { tools: [...options.tools] }),
        ...(options.allowedTools && { allowedTools: options.allowedTools }),
        ...(options.skills !== undefined && { skills: [...options.skills] }),
        ...(options.resumeSessionId ? { resume: options.resumeSessionId } : {}),
        ...(options.resumeSessionAt && { resumeSessionAt: options.resumeSessionAt }),
        ...(options.mcpServers && Object.keys(options.mcpServers).length > 0 && {
          mcpServers: options.mcpServers as Record<string, import('@anthropic-ai/claude-agent-sdk').McpServerConfig>,
        }),
        ...(options.plugins && { plugins: options.plugins }),
        ...(options.onStderr && { stderr: options.onStderr }),

        // SDK 0.2.52+ 新增选项透传
        ...(options.thinking && { thinking: options.thinking }),
        ...(options.effort && { effort: options.effort }),
        ...(options.agents && { agents: options.agents }),
        ...(options.agent && { agent: options.agent }),
        ...(options.enableFileCheckpointing != null && { enableFileCheckpointing: options.enableFileCheckpointing }),
        ...(options.disallowedTools && { disallowedTools: options.disallowedTools }),
        ...(options.fallbackModel && { fallbackModel: options.fallbackModel }),
        ...(options.maxBudgetUsd != null && { maxBudgetUsd: options.maxBudgetUsd }),
        ...(options.outputFormat && { outputFormat: options.outputFormat }),
        ...(options.betas && { betas: options.betas }),
        ...(options.persistSession != null && { persistSession: options.persistSession }),
        ...(options.forkSession != null && { forkSession: options.forkSession }),
        ...(options.sdkSessionId && { sessionId: options.sdkSessionId }),
        ...(options.additionalDirectories && options.additionalDirectories.length > 0 && {
          additionalDirectories: options.additionalDirectories,
        }),
        // 这里刻意不传 toolUseConcurrency：Claude Agent SDK 0.3.x 的 sdk.mjs / sdk.d.ts 里
        // 没有这个选项（搜 0 命中），SDK 忽略未知字段，传了也只是「以为串行、实际没限制」。
        // 工具并发由 CLI 内部的 isConcurrencySafe 判定，宿主无法用 SDK 选项直接配置；
        // 确实需要串行时只能在 PreToolUse hook / canUseTool 里拦截。

        // Stop hook 观察者：读取本轮结束时仍在飞行的后台任务/定时任务集合。
        // background_tasks（run_in_background bash / Monitor / subagent）与 session_crons
        // （ScheduleWakeup / CronCreate）是 SDK 权威信息，且 Stop hook 走控制协议、
        // 在 result 消息发到 host 之前完成，故 result 处理时 backgroundTasksPending 已是最新。
        // 仅观察、绝不返回 decision:'block'（那会强制模型继续输出）。
        hooks: {
          PreToolUse: [
            {
              hooks: [async (input: unknown) => {
                const hookInput = input as { tool_name?: unknown; tool_input?: unknown }
                if (hookInput.tool_name !== 'Write' || !hookInput.tool_input || typeof hookInput.tool_input !== 'object') {
                  return { continue: true }
                }
                const failure = validateWriteTargetParent(
                  hookInput.tool_input as Record<string, unknown>,
                  options.cwd,
                  'Write',
                )
                return failure
                  ? {
                      continue: false,
                      decision: 'block',
                      reason: failure.message,
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'deny',
                        permissionDecisionReason: failure.message,
                      },
                    }
                  : { continue: true }
              }],
            },
            ...(rewindHooks?.PreToolUse ?? []),
          ],
          ...((rewindHooks?.PostToolUse || options.onFileChangeObserved) && {
            PostToolUse: [
              ...(rewindHooks?.PostToolUse ?? []),
              ...(options.onFileChangeObserved ? [{
                hooks: [async (input: unknown) => {
                  const event = input as import('@anthropic-ai/claude-agent-sdk').PostToolUseHookInput
                  if ((event.tool_name === 'Write' || event.tool_name === 'Edit') && event.tool_use_id
                    && event.tool_input && typeof event.tool_input === 'object') {
                    const toolInput = event.tool_input as Record<string, unknown>
                    const rawPath = toolInput.file_path ?? toolInput.path
                    if (typeof rawPath === 'string' && rawPath.trim()) {
                      try {
                        options.onFileChangeObserved?.(event.tool_use_id, {
                          path: resolve(event.cwd ?? options.cwd ?? '.', rawPath),
                          source: event.tool_name === 'Write' ? 'write' : 'edit',
                        })
                      } catch { /* chip 观察失败不改变 SDK 工具结果 */ }
                    }
                  }
                  return { continue: true }
                }],
              }] : []),
            ],
          }),
          ...(rewindHooks?.PostToolUseFailure && { PostToolUseFailure: rewindHooks.PostToolUseFailure }),
          // 定时唤醒可能没有 task_notification；在 CLI 提交机器输入时先申请运行权。
          ...(budget !== undefined && { UserPromptSubmit: [{
            hooks: [async (input: unknown) => {
              const { source } = input as { source?: string }
              if (source === 'sdk' || source === 'user') return { continue: true }
              return { continue: allowWake(wakeNotice) }
            }],
          }] }),
          Stop: [{
            hooks: [async (input: unknown) => {
              const bt = (input as { background_tasks?: unknown[] }).background_tasks
              const crons = (input as { session_crons?: unknown[] }).session_crons
              backgroundTasksPending =
                (Array.isArray(bt) && bt.length > 0) ||
                (Array.isArray(crons) && crons.length > 0)
              return { continue: true }
            }],
          }],
          // 只在主任务工具批次结束时附加上下文，不用 Stop 钩子唤起下一轮。
          ...(options.takeTodoWrapUp && { PostToolBatch: [{
            hooks: [async (input: unknown) => {
              const event = input as import('@anthropic-ai/claude-agent-sdk').PostToolBatchHookInput
              if (event.agent_id) return { continue: true }
              try {
                const wrapUp = await options.takeTodoWrapUp?.()
                if (!wrapUp) return { continue: true }
                return {
                  continue: true,
                  hookSpecificOutput: { hookEventName: 'PostToolBatch' as const, additionalContext: wrapUp },
                }
              } catch (error) {
                console.warn('[Claude 适配器] 收尾建议获取失败（忽略）:', error)
                return { continue: true }
              }
            }],
          }] }),
        },

        // 自定义 spawn：记录 PID 以供 abort/dispose 做 force-kill 兜底（Issue #357）
        // 注意：一旦提供 spawnClaudeCodeProcess，SDK 会完全绕过 spawnLocalProcess，
        // 因此 options.stderr 回调需要在这里手动转发，否则 extractApiError / 重试判断全部失效
        spawnClaudeCodeProcess: (spawnOpts: import('@anthropic-ai/claude-agent-sdk').SpawnOptions) => {
          // 注入 NODE_OPTIONS 堆内存上限，防止 SDK 子进程在大型代码库中 OOM 无界增长。
          // 与 spawnOpts.env 中已有 NODE_OPTIONS 合并，避免覆盖。
          const existingNodeOptions = spawnOpts.env?.NODE_OPTIONS ?? ''
          const heapLimit = '--max-old-space-size=4096'
          const mergedNodeOptions = existingNodeOptions.includes('--max-old-space-size')
            ? existingNodeOptions
            : [existingNodeOptions, heapLimit].filter(Boolean).join(' ')
          const childEnv = { ...spawnOpts.env, NODE_OPTIONS: mergedNodeOptions || heapLimit }

          const child = this.spawnProcess()(spawnOpts.command, spawnOpts.args, {
            cwd: spawnOpts.cwd,
            env: childEnv,
            signal: spawnOpts.signal,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          // 手动转发 stderr（SDK 默认在 spawnLocalProcess 里做，自定义 spawn 需自己做）
          // 同时必须消费 stderr 流避免缓冲区满（默认 64KB）导致子进程挂起
          if (options.onStderr) {
            const onStderr = options.onStderr
            child.stderr?.on('data', (chunk: Buffer) => {
              try { onStderr(chunk.toString()) } catch { /* 用户回调异常不影响流 */ }
            })
          } else {
            // 即便上层不关心，也要 resume() 流否则缓冲会阻塞
            child.stderr?.resume()
          }
          if (child.pid) {
            pidMap.set(options.sessionId, child.pid)
            options.processLifecycle?.onSpawn?.(options.sessionId, child.pid, 'claude', attemptId)
          }
          child.once('exit', () => {
            // 先清理 PID，再通知宿主；宿主持久化失败不能阻止 PID 清理。
            if (child.pid && pidMap.get(options.sessionId) === child.pid) pidMap.delete(options.sessionId)
            settleExit()
          })
          return child as unknown as import('@anthropic-ai/claude-agent-sdk').SpawnedProcess
        },
      } as import('@anthropic-ai/claude-agent-sdk').Options

      // 使用持久化消息通道：在查询期间保持 generator 活跃以支持工具权限注入，
      // 收到 result 后调用 channel.close() 让 SDK 自然关闭 stdin 并退出子进程。
      const channel = createMessageChannel(controller.signal)

      if (budget !== undefined) channel.onQueued = clearIdleTimer

      // 将初始 prompt 入队
      channel.enqueue({
        type: 'user' as const,
        session_id: options.sessionId,
        message: {
          role: 'user' as const,
          content: options.prompt,
        },
        parent_tool_use_id: null,
      } as import('@anthropic-ai/claude-agent-sdk').SDKUserMessage)

      const queryIterator = sdk.query({
        prompt: channel.generator,
        options: sdkOptions,
      })

      // 保存 Query 和 Channel 引用，供后续消息注入使用
      registeredQuery = queryIterator
      registeredChannel = channel
      activeQueries.set(options.sessionId, registeredQuery)
      activeChannels.set(options.sessionId, registeredChannel)

      // 通知 Query 已就绪，解除 sendQueuedMessage 的等待
      const state = sessionReadyStates.get(options.sessionId)
      if (state) {
        state.resolve()
      }

      // 收到非 keep-open 的 terminal result 后，关闭输入通道并在 yield 该 result 后结束 SDK iterator。
      // SDK 0.3.185 的 cleanup 由 iterator.return() 驱动；result 已经 yield 给上层后，
      // adapter 自己结束 iterator，orchestrator 再等待 iterator done，不能用外层固定超时抢先收尾。
      // (terminateAfterTerminalResult 声明在 try 外，以便 finally 据此清理排队计数器)

      for await (const sdkMessage of queryIterator) {
        if (controller.signal.aborted || detached) break

        const msg = sdkMessage as Record<string, unknown>

        // 捕获 SDK session_id
        if ('session_id' in msg && typeof msg.session_id === 'string' && msg.session_id) {
          options.onSessionId?.(msg.session_id)
        }

        // 捕获 system init 中的模型确认
        if (msg.type === 'system' && msg.subtype === 'init') {
          if (typeof msg.model === 'string') {
            options.onModelResolved?.(msg.model)
          }
        }

        const taskEvent = normalizeClaudeTaskEvent(msg)
        if (taskEvent && !exited) {
          const key = JSON.stringify([options.sessionId, taskEvent.taskId])
          const previous = this.taskOwners.get(key)
          // 同名任务仍属于原 attempt 时，拒绝让新 query 接管停止权限。
          if (previous && previous.attemptId !== attemptId) throw new Error('后台任务 ID 已被其他 query attempt 占用')
          this.taskOwners.set(key, { attemptId, stop: async () => {
            if (exited) throw new Error(`后台任务所属 Agent 已结束: ${taskEvent.taskId}`)
            await queryIterator.stopTask(taskEvent.taskId)
          } })
          if (options.processLifecycle) {
            if (!options.processLifecycle.onTaskEvent) throw new Error('Claude task event host is not configured')
            options.processLifecycle.onTaskEvent(options.sessionId, taskEvent, attemptId)
          } else {
            backgroundTaskManager.upsert({ sessionId: options.sessionId, ...taskEvent })
          }
        }

        if (deadline !== undefined) {
          if (taskEvent && msg.subtype === 'task_notification') {
            if (!allowWake(`Claude 后台任务 ${taskEvent.taskId}：${taskEvent.summary || taskEvent.status}。未自动续轮，执行通道已关闭。`)) break
          } else if (msg.type === 'assistant' || msg.type === 'user' || msg.type === 'result') {
            if (!allowWake(wakeNotice)) break
          }
        }
        if (budget === undefined && msg.type === 'system' && idleTimer != null) {
          const sub = msg.subtype
          if (sub === 'task_started' || sub === 'task_progress' || sub === 'task_notification') {
            armIdleTimer()
          }
        }

        // 捕获 result 中的 contextWindow
        if (msg.type === 'result') {
          const resultMsg = msg as {
            modelUsage?: Record<string, { contextWindow?: number }>
            terminal_reason?: string
          }
          const contextWindow = resolveContextWindowFromModelUsage(resultMsg.modelUsage, options.model)
          if (contextWindow != null) {
            options.onContextWindow?.(contextWindow)
          }
          // 被软中断 / 延迟工具 / hook 暂停等场景产生的 result：不关闭通道，
          // 让 SDK 继续读取通道中已排队（或后续注入）的消息并开启新一轮 turn。
          // 完整白名单见 CONTINUABLE_TERMINAL_REASONS。
          //
          // 注意：keep-open 场景本身就是"等待用户决策"（权限审批、Exit Plan、AskUser 等），
          // 不在此处加闲置超时——用户离开再回来继续交互是合法的，强行超时会破坏体验。
          // 若用户关闭 Tab，TabBar/GlobalShortcuts 会主动调 stopAgent → abort() 终止子进程。
          const keepForReason = shouldKeepChannelOpen(resultMsg.terminal_reason)
          // terminal_reason 无法区分"真完成"与"完成但有后台任务挂起"，
          // 后者由 Stop hook 观察者刷新的 backgroundTasksPending 标识。
          const keepForTasks = backgroundTasksPending

          if (keepForTasks && !keepForReason) {
            // 本轮主体结束、但仍有后台任务/定时任务在飞行：保持通道开启，
            // 子进程存活并在任务完成时自动 yield task_notification 驱动新一轮。
            // 给消息打注解，让 orchestrator 走"轻量完成"（UI 空闲但保留会话）而非彻底释放。
            ;(msg as Record<string, unknown>)._keepChannelOpenForTasks = true
            armIdleTimer()
          } else if (keepForReason) {
            // 既有"可继续"路径（abort/defer/hook，对应权限/ExitPlan/AskUser 等待）：
            // 保持通道开启。本轮并非真正空闲——SDK 会继续驱动新一轮，故不打
            // _keepChannelOpenForTasks 注解（不让 UI 进软空闲态，否则会与"继续中"的真实状态冲突）。
            // 但若此时同时有后台任务在飞行（keepForTasks），仍 arm idle timer 作为安全网：
            // 任务活动会持续重置计时器，仅在长时间彻底静默时兜底释放子进程，避免叠加场景下子进程泄漏。
            if (budget === undefined && keepForTasks) armIdleTimer()
          } else {
            // result 表示本轮真正结束。先关闭消息通道（让 SDK 不再读取新输入），
            // 再标记 terminateAfterTerminalResult，在 yield 本条 result 后主动 break 出循环。
            // break 会对 SDK iterator 调 .return() → 触发 SDK cleanup（关闭 in-process MCP 传输 +
            // 有界等待子进程退出），输出流随即结束。SDK 0.3.185 已不再走「stdin EOF → 自然 done」
            // 链路（见 Transport.close 注释），由 adapter 自己结束 iterator；orchestrator 会等待
            // iterator done 后再发布 STREAM_COMPLETE。
            clearIdleTimer()
            channel.close()
            terminateAfterTerminalResult = true
          }
        }

        yield sdkMessage as SDKMessage

        // terminal result 已 yield；for-await 的 break 触发 adapter iterator.return()，
        // orchestrator 收到 done 后才进入 owner finally。
        if (terminateAfterTerminalResult) break
      }
    } catch (error) {
      // 主动关闭时，SDK 也可能以拒绝待处理的 next() 而非 done 结束。
      if (!detached) throw error
    } finally {
      // 注意：pidMap 的清理由 child.on('exit') 触发，不在这里清除
      // 原因：finally 可能先于子进程真正退出执行，此时仍需保留 PID 以便 abort/dispose 兜底
      clearIdleTimer()
      if (activeControllers.get(options.sessionId) === registeredController) activeControllers.delete(options.sessionId)
      if (activeQueries.get(options.sessionId) === registeredQuery) activeQueries.delete(options.sessionId)
      if (activeChannels.get(options.sessionId) === registeredChannel) activeChannels.delete(options.sessionId)
      if (activeControllers.get(options.sessionId) === undefined) sessionReadyStates.delete(options.sessionId)
    }
  }

  /**
   * 向活跃查询注入队列消息
   *
   * 通过持久化消息通道直接入队，由 SDK streamInput() 的长生命周期 generator 消费。
   * 不再单独调用 query.streamInput()，避免触发 endInput() 关闭 CLI stdin。
   */
  async sendQueuedMessage(sessionId: string, message: SDKUserMessageInput, options?: SendQueuedMessageOptions): Promise<void> {
    const controller = activeControllers.get(sessionId)
    const capturedChannel = activeChannels.get(sessionId)
    const assertCurrent = (): void => {
      if (!controller || controller.signal.aborted || activeControllers.get(sessionId) !== controller
        || options?.isCurrent?.() === false) {
        throw new Error('[Claude 适配器] 队列消息所属运行已失效')
      }
    }
    assertCurrent()
    // 获取或创建会话就绪状态（可能由 sendQueuedMessage 或 query() 率先创建）
    const state = ensureSessionReady(sessionId)
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(new Error('[Claude 适配器] 等待 SDK 初始化超时，请稍后重试')), QUERY_READY_TIMEOUT_MS)
    })
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('[Claude 适配器] 队列消息所属运行已中止'))
      controller!.signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      await Promise.race([state.promise, timeoutPromise, aborted])
    } finally {
      clearTimeout(timeoutHandle)
      if (onAbort) controller!.signal.removeEventListener('abort', onAbort)
    }

    assertCurrent()
    if (sessionReadyStates.get(sessionId) !== state) throw new Error('[Claude 适配器] 队列消息就绪代际已失效')
    const channel = capturedChannel ?? activeChannels.get(sessionId)
    if (!channel || activeChannels.get(sessionId) !== channel) {
      throw new Error(`[Claude 适配器] 无活跃消息通道可注入队列消息: ${sessionId}`)
    }
    // 通过消息通道入队，generator 会自动 yield 给 SDK
    channel.enqueue(message as import('@anthropic-ai/claude-agent-sdk').SDKUserMessage)
    channel.onQueued?.()
    options?.onAccepted?.()
    console.log(`[Claude 适配器] 队列消息已注入: sessionId=${sessionId}, uuid=${message.uuid}, priority=${message.priority}`)
  }

  /**
   * 取消队列中的待发送消息
   *
   * 通过构造 cancel_async_message 控制消息注入，
   * 由 SDK 内部匹配 uuid 并从命令队列中移除。
   */
  async cancelQueuedMessage(sessionId: string, messageUuid: string): Promise<void> {
    const query = activeQueries.get(sessionId)
    if (!query) return
    // cancel_async_message 需要通过 streamInput 传递一个特殊的控制消息
    // SDK Query 对象本身没有直接的 cancel 方法，但 streamInput 接受 SDKUserMessage
    // 此处我们通过重新注入一个 'now' 优先级的空消息来间接触发
    // 实际上 SDK 的 cancel_async_message 是 control_request，暂时在 orchestrator 层管理
    console.log(`[Claude 适配器] 队列消息取消请求: sessionId=${sessionId}, uuid=${messageUuid}`)
  }

  /**
   * 动态切换活跃查询的权限模式
   *
   * 通过 SDK Query.setPermissionMode() 方法在查询进行中切换权限模式。
   * 典型场景：Plan 模式审批通过后切换到 bypassPermissions 或 auto。
   */
  async setPermissionMode(sessionId: string, mode: string, requireActive = false): Promise<void> {
    const query = activeQueries.get(sessionId)
    if (!query) {
      if (requireActive) throw new Error(`Claude 查询尚未就绪或已结束：${sessionId}`)
      console.warn(`[Claude 适配器] 无活跃查询，跳过权限模式切换: ${sessionId}`)
      return
    }
    await (query as ReturnType<typeof import('@anthropic-ai/claude-agent-sdk').query>).setPermissionMode(
      mode as import('@anthropic-ai/claude-agent-sdk').PermissionMode,
    )
    if (requireActive && activeQueries.get(sessionId) !== query) throw new Error(`Claude 查询代际已变化：${sessionId}`)
    console.log(`[Claude 适配器] 权限模式已切换: sessionId=${sessionId}, mode=${mode}`)
  }
}

/** Windows 的 Windows PowerShell 是系统组件，但某些启动器没有把它加入 PATH。 */
export function getWindowsPowerShellPath(
  environment: NodeJS.ProcessEnv = process.env,
  pathExists: (path: string) => boolean = existsSync,
): string | null {
  const systemRoot = environment.SystemRoot || environment.WINDIR
  if (!systemRoot) return null
  const executable = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return pathExists(executable) ? executable : null
}

/**
 * 扫描并强杀所有孤儿 claude-agent-sdk 子进程（应用退出最后兜底）
 *
 * 使用场景：app.on('before-quit') 里 stopAllAgents() 之后调用。
 * 针对 pidMap 未覆盖、child 'exit' 事件未触发、dispose 漏杀等极端场景的最后一道防线。
 *
 * 匹配条件：父进程是当前进程 + 命令行含 "claude-agent-sdk"
 *
 * - macOS/Linux: `pgrep -P <pid>` 找所有子进程，再用 ps 过滤匹配的再 SIGKILL
 * - Windows: PowerShell 查 ParentProcessId + CommandLine 匹配后 Stop-Process
 *   （wmic 在 Win11 已被 deprecated，部分版本不再预装）
 *
 * 所有 execFileSync 都加 3s timeout，防止在异常进程表 / 权限不足等场景挂死 before-quit
 */
export function scanAndKillOrphanedClaudeSubprocesses(): void {
  const parentPid = process.pid
  const SCAN_TIMEOUT_MS = 3_000
  try {
    if (process.platform === 'win32') {
      const powerShellPath = getWindowsPowerShellPath()
      if (!powerShellPath) {
        console.warn('[Claude 适配器] 跳过退出扫描：未找到 Windows PowerShell 系统组件')
        return
      }
      execFileSync(
        powerShellPath,
        [
          '-NoProfile',
          '-Command',
          `Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${parentPid} -and $_.CommandLine -like '*claude-agent-sdk*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        ],
        { stdio: 'ignore', timeout: SCAN_TIMEOUT_MS },
      )
    } else {
      let childPids: string
      try {
        childPids = execFileSync('pgrep', ['-P', String(parentPid)], {
          encoding: 'utf8',
          timeout: SCAN_TIMEOUT_MS,
        })
      } catch {
        return // 无子进程 / pgrep 未安装 / 超时
      }
      for (const line of childPids.split('\n')) {
        const pid = parseInt(line.trim(), 10)
        if (!pid) continue
        try {
          const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
            encoding: 'utf8',
            timeout: SCAN_TIMEOUT_MS,
          })
          if (cmd.includes('claude-agent-sdk')) {
            process.kill(pid, 'SIGKILL')
            console.warn(`[Claude 适配器] 退出扫描: 强杀孤儿 claude 子进程 pid=${pid}`)
          }
        } catch {
          // ps 失败 / 进程已退出 / 超时，跳过
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[Claude 适配器] 退出扫描执行失败: ${message}`)
  }
}
