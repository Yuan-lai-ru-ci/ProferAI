/**
 * Pi Agent SDK 适配器
 *
 * Profer 内部继续使用 SDKMessage 兼容协议，避免渲染层、Jotai 状态、
 * JSONL 持久化和历史会话展示在 SDK 迁移时一起改名。
 */

import { normalizeGoalToolResult } from '@profer/agent-runtime/goal-result'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { CommandExecutionPort, BackgroundTaskPort, ProcessRegistrationPort, AgentRuntimePreparedContext } from '@profer/agent-runtime'
import { createPiCommandBashOperations } from './pi/command-bash'
import { assertPiExecution, prependPiCompactionTaskGuidance, canonicalAgentToolName } from '@profer/shared'

import { FileReadTracker, isTruncatedReadOutput, readFileState } from './pi/file-read-tracker'
import { runWithPiFileMutationEvidence, type PiFileMutationEvidence } from './pi/rewind-evidence'
import { diffSnapshots, snapshotTree, startBashChipObservation } from './pi/file-write-snapshot'
import type { PiAgentAdapterPorts, PiProviderHostDependencies } from './ports'
import type { Dispatcher } from 'undici'
import { buildWslBashArgs, windowsPathToWslPath, executeWslBashCommand, executeLocalBashCommand, waitForLocalBashProcess, classifyLocalBashFailure } from './pi/shell-execution'
export { buildWslBashArgs, windowsPathToWslPath, executeWslBashCommand, executeLocalBashCommand, waitForLocalBashProcess } from './pi/shell-execution'
export type { ExecuteWslBashOptions } from './pi/shell-execution'
import { randomUUID } from 'node:crypto'
import { existsSync, constants as fsConstants, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { access as accessAsync, readFile as readFileAsync, stat as statAsync, writeFile as writeFileAsync } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type {
  AgentThinkingLevel,
  AgentProviderAdapter,
  AgentQueryInput,
  BackgroundCommandSnapshot,
  GetTaskOutputResult,
  CodexOAuthCredentials,
  ErrorCode,
  JsonSchemaOutputFormat,
  ProferPermissionMode,
  ProviderType,
  RecoveryAction,
  SendQueuedMessageOptions,
  SDKAssistantMessage,
  SDKMessage,
  SDKUserMessageInput,
  TypedError,
  XaiApiProtocol,
  XaiOAuthCredentials,
} from '@profer/shared'
import { isCodexFastModeSupportedModel } from '@profer/shared'
import type { ProjectInstructionSource } from './pi/project-instruction'
import type { ProferProjectInstructionFile } from './pi/resource-loader-overrides'
import {
  THINKING_SIGNATURE_ERROR_MESSAGE,
  THINKING_SIGNATURE_ERROR_TITLE,
  isThinkingSignatureError as matchesThinkingSignatureError,
} from '@profer/shared'
import type { PiCanUseToolOptions, PiPermissionResult } from './permission'
import { TRANSIENT_NETWORK_PATTERN, isMalformedResponseError, isTransientUpstreamText } from '@profer/agent-runtime/error-patterns'
import { createProferSkillsOverride, preparePromptForPiSkillQueue, preparePromptWithProferSkills } from './pi/skill-resources'
export { createProferSkillsOverride, preparePromptForPiSkillQueue, preparePromptWithProferSkills } from './pi/skill-resources'

import type {
  AgentSession,
  AgentSessionEvent,
  ResourceLoader,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type { Transport as PiAgentTransport } from '@earendil-works/pi-ai'
import type { AgentMessage, AgentToolResult, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core'
import type { ImageContent, TextContent } from '@earendil-works/pi-ai'
import type { AssistantMessage } from '@earendil-works/pi-ai/compat'
import { Type, type TSchema } from 'typebox'
import {
  appendOutputFormatInstruction,
  createAgentRuntimeGuard,
  type AgentRuntimeGuard,
} from '@profer/agent-runtime/runtime-guards'
import { createProferAgentsFilesOverride, createProferProjectInstructionFilesOverride, createProferManagedResourceLoaderOptions } from './pi/resource-loader-overrides'
import { ProjectInstructionScopeController } from './pi/project-instruction-scope'
import { createCodexFastModeExtension, withCodexFastModeServiceTier } from './pi/codex-fast-mode'
import { createCodexRequestSettingsExtension } from './pi/codex-request-settings'
import { createPiProviderTiming } from './harness/provider-timing'
import { createDeepSeekReasoningRequestExtension } from './pi/deepseek-reasoning-request-settings'
import { createMistralReasoningRequestExtension } from './pi/mistral-reasoning-request-settings'
import { createOpenAIReasoningRequestExtension } from './pi/openai-reasoning-request-settings'
import { inferReasoningTransport, isLocalOllamaBaseUrl, resolveReasoningProfile, calculatePiAutoCompactionReserveTokens } from '@profer/shared'
import { mergeRuntimeEnv, type AgentRuntimeEnv } from './pi/runtime-env'
import { commandExecutionErrorCode, createCommandExecutionFailure, type CommandExecutionCallbacks, type CommandExecutionErrorKind, type CommandExecutionResult, type StructuredExecRequest } from './pi/command-execution'
import {
  convertPiMessage,
  convertResultMessage,
  displayToolName,
  dropTrailingAbortedAssistant,
  hasToolResult,
  isAbortedAssistantMessage,
  isAssistantPiMessage,
  normalizePermissionInput,
  installPiContextBudget,
  restorePiInput,
} from './pi/message-adapter'
import { DEFAULT_CONTEXT_WINDOW, buildModel, normalizePiApi } from './pi/model-registry'
import { createPartialMessageCoalescer, type PartialMessageCoalescer } from './pi/streaming-control'
import { PiBackgroundWait } from './pi/background-wait'
import { runPiPromptChain, type PiInterruptReservation } from './pi/prompt-chain'
import { createPiRetryTerminalGate, getPiNativeRetryOutcome, mapPiNativeRetryEvent } from './pi/retry-control'
import { mapPiHarnessLifecycleEvent, type PiHarnessLifecycleObserver } from './pi/harness-lifecycle'
import { createWindowsPowerShellToolDefinition } from './pi/powershell-tool'
import {
  closePiRequestProxyDispatcher,
  createPiRequestProxyDispatcher,
  installPiRequestProxyFetch,
  runWithPiRequestProxy,
} from './pi/request-proxy'
import { openPiSessionFile } from './pi/session-file-store'
import { compactPiToolDefinitions } from './pi/tool-definition-compaction'
import {
  contextBreakdownForAssistantMessage,
  estimatePiContextBreakdownWeights,
  loadPiContextMeter,
  type PiContextBreakdownWeights,
  type PiContextMeter,
} from './pi/context-breakdown'
import { PiManualCompactionGuard, countPiEffectiveTurns, createPiCompactionSkippedMessage } from './pi/compaction-guard'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')
type BashOperations = import('@earendil-works/pi-coding-agent').BashOperations
type BashToolOptions = import('@earendil-works/pi-coding-agent').BashToolOptions

const noOpBackgroundTasks: BackgroundTaskPort = {
  begin() {},
  append() {},
  attachProcess() {},
  complete() {},
  getOutput: async () => ({ output: '', isComplete: true, status: 'completed' }),
  stop: async () => {},
}

const defaultProcessRegistrationPort: ProcessRegistrationPort = {
  registerPending: () => undefined,
  registerShell: () => undefined,
}
const PI_NATIVE_MAX_RETRIES = 8
const PI_NATIVE_RETRY_BASE_DELAY_MS = 1_000

/**
 * assistant uuid → Pi entry 绑定的最短上报间隔。
 *
 * 宿主侧的 `onPiEntryBindings` 不是轻量回调：它会扫盘做检查点 prune、再 updateMeta
 * 读写整个会话索引（本机 320+ 会话）并原子写 + 备份。工具级 flush 每个工具都会跑一次，
 * 若逐条上报，一个 20 次工具调用的轮就是 20 次全量索引读写（历史上已出现过 fsync 风暴卡主进程）。
 * 轮末 / 异常收尾会以 `force` 越过节流，所以最后一轮的绑定不会留到下次（进程可能已经不在了）。
 */
export const PI_ENTRY_BINDING_REPORT_INTERVAL_MS = 1_000

/** 节流时间源；生产恒为 `Date.now`。 */
let piEntryBindingClock: () => number = () => Date.now()

/** 仅测试用：替换绑定上报的节流时间源（传 `undefined` 恢复 `Date.now`）。 */
export function setPiEntryBindingClock(clock?: () => number): void {
  piEntryBindingClock = clock ?? (() => Date.now())
}

const piToolExecutionContext = new AsyncLocalStorage<{ toolCallId: string }>()

/**
 * 一次受控写入的事实。
 *
 * `source` 只用于 UI 归因（write/edit 与 bash 提升后的写入区分展示），
 * 不参与任何判断：所有写入路径都是 Profer 自己调用出来的，不需要二次校验。
 */
export interface FileWriteFact {
  path: string
  source: 'write' | 'edit' | 'bash'
}

/** Versioned evidence for a write/edit tool; Bash remains observation-only. */
export type PiFileMutationFact = PiFileMutationEvidence

type PiRetrySettings = {
  enabled: boolean
  maxRetries?: number
  baseDelayMs?: number
}

/**
 * Pi SDK 原生重试按 provider 隔离。
 *
 * Ollama 等本地兼容层可能在一次工具结果续请求失败后再次提交同一份上下文；
 * 这类重试应交给 Profer 编排层统一判断，否则会绕过本地特判并在用户看来
 * "一发就开始重试"。GPT 等其他渠道继续保留 Pi 原生断流重试。
 */
export function buildPiRetrySettings(provider: ProviderType): PiRetrySettings {
  if (provider === 'ollama' || provider === 'local') return { enabled: false }
  return {
    enabled: true,
    maxRetries: PI_NATIVE_MAX_RETRIES,
    baseDelayMs: PI_NATIVE_RETRY_BASE_DELAY_MS,
  }
}

/** Pi SDK 查询选项（扩展通用 AgentQueryInput） */
export interface PiAgentQueryOptions extends AgentQueryInput {
  apiKey: string
  baseUrl?: string
  provider: ProviderType
  /** OAuth credential coordination key; equals the selected Profer channel id. */
  channelId?: string
  channelName?: string
  /**
   * 渠道模型上的 1M 上下文偏好：true 强开、false 强关、缺省按模型 + provider 自动判定。
   * Pi 不做 SDK 侧 beta 協商，该偏好只决定注册给 Pi 的上下文窗口。
   */
  context1m?: boolean | null
  maxTurns?: number
  permissionMode: ProferPermissionMode
  /** Core 权威模式读取；提供时即使初始 bypass 也保留工具包装以支持运行中收紧。 */
  getPermissionMode?: () => ProferPermissionMode
  /** 宿主在 bypass 模式下仍要求统一执行自定义工具权限包装。 */
  enforceToolPermissions?: boolean
  canUseTool?: (
    toolName: string,
    input: Record<string, unknown>,
    options: PiCanUseToolOptions,
  ) => Promise<PiPermissionResult>
  goalReport?: { iteration: number; report(result: import('@profer/shared').AgentGoalIterationResult): void }
  onGoalResult?: (result: import('@profer/shared').AgentGoalIterationResult) => void
  systemPrompt: string
  /** 本轮工具装载；空数组表示纯对话，不改变预设权限。 */
  tools?: string[]
  /** Profer 已验证的项目根 instruction files；不触发 Pi 的磁盘自动发现。 */
  projectInstructionFiles?: ProferProjectInstructionFile[]
  /** 用于 typed 文件工具的会话级子目录指令激活；不会解析 Bash。 */
  projectInstructionScope?: {
    projectRoot: string
    initialSources: ProjectInstructionSource[]
  }
  resumeSessionId?: string
  /** Core 已在自身数据根内解析并校验的原生 transcript；远程 Core 不依赖桌面路径。 */
  resumeSessionFile?: string
  orderedInput?: readonly (TextContent | ImageContent)[]
  imageStore?: import('./pi/session-file-store').OpenPiSessionFileInput['images']
  /** ACP 新一轮必须采用本轮授权后的工具集合，不从原生历史恢复旧工具。 */
  refreshToolSelection?: boolean
  piAgentDir: string
  piSessionDir: string
  customTools?: ToolDefinition[]
  /** 禁用集合是硬门禁，独立于审批模式与 allowedTools。 */
  disallowedTools?: readonly string[]
  onSessionId?: (sdkSessionId: string, sessionFile?: string) => void
  /** 仅本轮受信终端可使用原生队列；不暴露会话、模型或工具控制面。 */
  onInputQueue?: (queue: Pick<AgentSession, 'steer' | 'followUp' | 'clearQueue' | 'getSteeringMessages' | 'getFollowUpMessages' | 'isStreaming'>) => void
  onQueuedInputStarted?: (text: string) => void
  /** Profer assistant UI UUID → Pi 树状 session entry ID 的持久映射；分叉/回退依赖它定位 branch 点。 */
  onPiEntryBindings?: (bindings: Record<string, string>) => void
  /** Host-owned logical turn boundaries; observer failures never affect the provider run. */
  onRewindTurn?: (event: { phase: 'begin' | 'complete' | 'fail'; turnId: string; terminalEntryId?: string; timestamp: number }) => void | Promise<void>
  onModelResolved?: (model: string) => void
  onContextWindow?: (contextWindow: number) => void
  onRetry?: (update: import('./pi/retry-control').PiRetryUpdate) => void
  onNativeRetryOutcome?: (outcome: import('./pi/retry-control').PiNativeRetryOutcome) => void
  /** Structured local command evidence, keyed by the exact Pi tool call id. */
  onToolExecutionResult?: (toolCallId: string, result: CommandExecutionResult) => void
  /** 后台命令被本会话启动时触发；宿主据此在全部命令结束后唤醒当前会话。 */
  onBackgroundCommandStarted?: (taskId: string) => void
  /**
   * 受控写入事实：工具执行期间 Profer 自己写盘的路径，按 tool call id 上报。
   * 渲染层用它替代「从命令文本猜路径」，因此这里只报确定发生过的写入。
   */
  onFileWrite?: (toolCallId: string, fact: FileWriteFact) => void
  /** Versioned before/after evidence for controlled write/edit operations. */
  onFileMutation?: (fact: PiFileMutationFact) => void | Promise<void>
  /** Bash 差分只供低置信度 chip 展示，禁止用于 rewind 或 Shadow 写入归属。 */
  onFileChangeObserved?: (toolCallId: string, fact: FileWriteFact) => void
  /** 只保存 Bash 运行期间观察到的版本，不据此确认写入归属。 */
  onShellFileVersions?: (change: { path: string; before?: Uint8Array; after?: Uint8Array }) => void
  /** Passive lifecycle feed for Pi Host Harness; observers cannot control Session or queue prompts. */
  onHarnessLifecycle?: PiHarnessLifecycleObserver
  thinkingLevel?: AgentThinkingLevel
  maxBudgetUsd?: number
  outputFormat?: JsonSchemaOutputFormat
  /** 本轮指导仅用于压缩后的自动续跑，不改写稳定 system 或已持久化历史。 */
  taskPrompt?: string
  /** Profer 聚合的附加目录；Pi 内置工具 factory 不接收多 root 参数，编排层会把它们注入 systemPrompt。 */
  additionalDirectories?: string[]
  additionalSkillPaths?: string[]
  /** 当前用户输入显式引用的 Skill name（兼容历史 slug 已在编排层归一化） */
  skillMentions?: string[]
  /** 预设声明的 Skill 白名单（skillSlugs）；undefined 表示不裁剪 */
  skillSlugs?: string[]
  proxyUrl?: string
  /** Pi 模型请求传输策略：auto / sse / websocket / websocket-cached */
  transport?: PiAgentTransport
  /** HTTP 头/响应体空闲超时，单位毫秒；0 表示交给 Pi SDK 禁用超时 */
  httpIdleTimeoutMs?: number
  /** WebSocket 建连超时，单位毫秒；0 表示交给 Pi SDK 禁用超时 */
  websocketConnectTimeoutMs?: number
  runtimeEnv?: AgentRuntimeEnv
  commands?: CommandExecutionPort
  backgroundTasks?: BackgroundTaskPort
  processRegistration?: ProcessRegistrationPort
  /** 手动压缩请求：走 pi 原生 session.compact()，而非把 /compact 当普通 prompt 发给模型 */
  compactRequest?: boolean
  /** 手动压缩的自定义摘要指令（`/compact <说明>`）；仅与 compactRequest 同时生效 */
  compactInstructions?: string
  /** ChatGPT Codex Fast Mode；仅 openai-codex 的受支持模型实际注入 priority service tier。 */
  codexFastMode?: boolean
  /** Pi 的 OAuth credential store 使用真实 expires 和 refresh，不读取 ~/.pi。 */
  codexOAuthCredentials?: CodexOAuthCredentials
  /** Pi 运行中刷新 OAuth 后，将新凭据回写到 Profer 渠道存储。 */
  onCodexOAuthCredentialsRefreshed?: (credentials: CodexOAuthCredentials) => void | Promise<void>
  /** xAI 认证模式；API Key 使用 Pi 内置 provider 的 runtime key。 */
  xaiCredentialMode?: 'api-key' | 'oauth'
  /** xAI API Key 渠道的请求协议；缺失时按 responses 处理。 */
  xaiApiProtocol?: XaiApiProtocol
  /** xAI OAuth credential store 使用真实 expires 和 refresh，不读取 ~/.pi。 */
  xaiOAuthCredentials?: XaiOAuthCredentials
  /** Pi 运行中刷新 xAI OAuth 后，将新凭据回写到 Profer 渠道存储。 */
  onXaiOAuthCredentialsRefreshed?: (credentials: XaiOAuthCredentials) => void | Promise<void>
  /** 会话级 OpenAI（Codex OAuth / Responses API）思考深度。 */
  openAIThinkingLevel?: AgentThinkingLevel
  /** 宿主在默认 bypass 下显式安装受控权限包装。兼容宿主缺省关闭。 */
  prepared?: AgentRuntimePreparedContext
  metadata?: Readonly<Record<string, unknown>>
  /**
   * 延迟提示词：工具装配完成后，用实际注册的工具名定型（system + Pi 的 taskPrompt）。
   *
   * Pi 的 custom tools 在 adapter 内才构建（`resolvePiPreparedToolAssembly`），而提示词里的工具指南
   * 必须描述**真实注册**的工具；在宿主侧先猜一份名单会让模型看到不存在的入口。
   */
  preparePromptForTools?: (toolNames: string[]) => Promise<{ systemPrompt: string; taskPrompt?: string; prompt?: string }>
  resolvePromptForTools?: (toolNames: string[]) => { systemPrompt: string; taskPrompt?: string }
}

export async function resolvePiPreparedToolAssembly(input: PiAgentQueryOptions, sdk: PiSdk): Promise<PiAgentQueryOptions> {
  const deferred = input.prepared?.deferredToolAssembly
  if (!deferred || input.prepared?.tools !== undefined) return input
  const result = await deferred.build(sdk)
  return {
    ...input,
    prepared: {
      ...input.prepared,
      tools: result.tools,
      ...(result.collaborationAvailable !== undefined ? { collaborationAvailable: result.collaborationAvailable } : {}),
    },
  }
}

// AgentSession.prompt 只接受尾部图片；保留其鉴权、压缩和重试，进入 Agent.prompt 时恢复有序块。
async function promptOrdered(session: AgentSession, text: string, blocks: readonly (TextContent | ImageContent)[]) {
  const projection = blocks.map(b => b.type === 'text' ? b.text : '').join('')
  if (!text.endsWith(projection)) throw new Error('图文输入与文本投影不匹配')
  const prefix = text.slice(0, text.length - projection.length)
  const agent = session.agent
  const original = agent.prompt
  agent.prompt = async (input: string | AgentMessage | AgentMessage[], images?: ImageContent[]) => {
    agent.prompt = original
    if (typeof input === 'string' || images) throw new Error('Pi 未提供有序消息入口')
    const batch = Array.isArray(input) ? input : [input]
    const user = batch.find(m => m.role === 'user')
    if (!user || user.role !== 'user') throw new Error('Pi 缺少用户消息')
    user.content = prefix ? [{ type: 'text', text: prefix }, ...blocks] : [...blocks]
    await agent.prompt(batch)
  }
  try { await session.prompt(text, { source: 'rpc', expandPromptTemplates: false }) }
  finally { agent.prompt = original }
}

export function applyPiPreparedQuery(input: PiAgentQueryOptions): PiAgentQueryOptions {
  const prepared = input.prepared
  if (!prepared) return input
  const credentials = prepared.credentials
  const resources = prepared.resources
  const preparedCanUseTool = prepared.canUseTool
  // 工具已装配时才解析延迟提示词：首轮 `applyPiPreparedQuery`（工具尚未构建）继续用 prepared 的值。
  const toolNames = prepared.tools
    ?.map(tool => (tool as { name?: unknown }).name)
    .filter((name): name is string => typeof name === 'string' && name.length > 0)
  const deferredPrompt = toolNames && input.resolvePromptForTools
    ? input.resolvePromptForTools(toolNames)
    : undefined
  return {
    ...input,
    ...(credentials && {
      apiKey: credentials.apiKey,
      baseUrl: credentials.baseUrl,
      provider: credentials.provider,
      codexOAuthCredentials: credentials.codexOAuthCredentials,
      xaiOAuthCredentials: credentials.xaiOAuthCredentials,
      xaiCredentialMode: credentials.xaiCredentialMode,
      xaiApiProtocol: credentials.xaiApiProtocol,
    }),
    ...(deferredPrompt !== undefined
      ? {
          systemPrompt: deferredPrompt.systemPrompt,
          ...(deferredPrompt.taskPrompt ? { taskPrompt: deferredPrompt.taskPrompt } : {}),
        }
      : typeof prepared.systemPrompt === 'string'
        ? { systemPrompt: prepared.systemPrompt }
        : resources?.systemPrompt !== undefined ? { systemPrompt: resources.systemPrompt } : {}),
    ...(prepared.tools && { customTools: prepared.tools as ToolDefinition[] }),
    disallowedTools: [...new Set([...(input.disallowedTools ?? []), ...(prepared.disallowedTools ?? [])])],
    ...(prepared.collaborationAvailable !== undefined && { metadata: { ...input.metadata, collaborationAvailable: prepared.collaborationAvailable } }),
    // 旧桌面宿主默认 bypass 时沿用无需 canUseTool 的旧语义；显式受管宿主可安装权限包装，
    // 即使模型会话初始 bypass，也必须经过宿主门禁，便于逐次审批写入等产品专属能力。
    ...(input.enforceToolPermissions || preparedCanUseTool && (input.getPermissionMode || input.permissionMode !== 'bypassPermissions')
      ? { canUseTool: (toolName, toolInput, options) => {
          if (!preparedCanUseTool) return Promise.resolve({ behavior: 'deny', message: '宿主权限处理器未准备' })
          return preparedCanUseTool(toolName, toolInput, options)
        } }
      : {}),
  }
}
interface ActivePiSession {
  session?: AgentSession
  resourceLoader?: ResourceLoader
  /** 本轮启动的后台命令；全部回注前不能释放会话。 */
  backgroundTaskIds: Set<string>
  /** 已把终态回注给模型的命令，避免重复汇报。 */
  reportedBackgroundTaskIds: Set<string>
  /** 等待后台命令时使用；停止/中断会话立即取消等待。 */
  parkedWait?: PiBackgroundWait
  backgroundAbort: AbortController
  /** 本次 query 的事件队列；取消时必须能立即结束 generator。 */
  queue?: AsyncQueue<SDKMessage>
  ready: Promise<AgentSession>
  resolveReady: (session: AgentSession) => void
  rejectReady: (error: unknown) => void
  abortRequested: boolean
  interrupting: boolean
  pendingInterruptPrompts: PendingInterruptPrompt[]
  interruptAbortPromise?: Promise<void>
  readySettled: boolean
  disposed: boolean
  runtimeGuard?: AgentRuntimeGuard
}

interface PendingInterruptPrompt extends PiInterruptReservation {
  /** Reservation is registered before async prompt preparation / abort. */
}

interface ProferTaskItem {
  id: string
  subject: string
  status: 'pending' | 'in_progress' | 'completed' | 'blocked' | 'cancelled' | 'error' | 'deleted'
  description?: string
  activeForm?: string
  blocks?: string[]
}

interface AssistantMessageState {
  uuid?: string
}

export interface PiRemoteConnectionSettings {
  httpProxy?: string
  transport?: PiAgentTransport
  httpIdleTimeoutMs?: number
  websocketConnectTimeoutMs?: number
}

interface AsyncQueue<T> {
  push: (value: T) => void
  fail: (error: unknown) => void
  close: () => void
  next: () => Promise<IteratorResult<T>>
}

/** Pi 原生每个 delta 都携带累计消息；20fps 足够流畅，同时避免 IPC/React 事件风暴。 */
const PI_PARTIAL_UPDATE_INTERVAL_MS = 50

function getCaseInsensitiveRuntimeEnvValue(env: Record<string, string> | undefined, key: string): string | undefined {
  if (!env) return undefined
  const exact = env[key]
  if (exact) return exact
  const foundKey = Object.keys(env).find((name) => name.toLowerCase() === key.toLowerCase())
  const value = foundKey ? env[foundKey] : undefined
  return value || undefined
}

function normalizeProxyUrl(proxyUrl: string | undefined): string | undefined {
  const trimmed = proxyUrl?.trim()
  return trimmed ? trimmed : undefined
}

function resolvePiHttpProxy(input: Pick<PiAgentQueryOptions, 'proxyUrl' | 'runtimeEnv'>): string | undefined {
  return normalizeProxyUrl(input.proxyUrl)
    ?? normalizeProxyUrl(getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'HTTPS_PROXY'))
    ?? normalizeProxyUrl(getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'HTTP_PROXY'))
    ?? normalizeProxyUrl(getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'ALL_PROXY'))
}

const OLLAMA_REMOTE_HTTP_IDLE_TIMEOUT_MS = 10 * 60 * 1000
const OLLAMA_REMOTE_WEBSOCKET_CONNECT_TIMEOUT_MS = 30 * 1000

function isNonNegativeFiniteNumber(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0
}


export function buildPiRemoteConnectionSettings(
  input: Pick<
    PiAgentQueryOptions,
    'provider' | 'baseUrl' | 'proxyUrl' | 'runtimeEnv' | 'transport' | 'httpIdleTimeoutMs' | 'websocketConnectTimeoutMs'
  >,
): PiRemoteConnectionSettings {
  const httpProxy = resolvePiHttpProxy(input)
  const remoteOllama = input.provider === 'ollama' && !isLocalOllamaBaseUrl(input.baseUrl)
  // Node/Electron 的 WebSocket 不支持请求级 HTTP 代理注入；有代理的 Codex
  // 默认改走可由 undici dispatcher 承载的 SSE。远程 Ollama 固定 SSE，
  // 因为远程反代通常只稳定支持 HTTP 长连接，且推理首 token 可能较慢。
  const transport = input.transport ?? (
    remoteOllama || (httpProxy && input.provider === 'openai-codex')
      ? 'sse'
      : undefined
  )
  const httpIdleTimeoutMs = isNonNegativeFiniteNumber(input.httpIdleTimeoutMs)
    ? input.httpIdleTimeoutMs
    : remoteOllama
      ? OLLAMA_REMOTE_HTTP_IDLE_TIMEOUT_MS
      : undefined
  const websocketConnectTimeoutMs = isNonNegativeFiniteNumber(input.websocketConnectTimeoutMs)
    ? input.websocketConnectTimeoutMs
    : remoteOllama
      ? OLLAMA_REMOTE_WEBSOCKET_CONNECT_TIMEOUT_MS
      : undefined
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(transport ? { transport } : {}),
    ...(httpIdleTimeoutMs !== undefined ? { httpIdleTimeoutMs } : {}),
    ...(websocketConnectTimeoutMs !== undefined ? { websocketConnectTimeoutMs } : {}),
  }
}

export function applyPiProxySettingsForQuery(
  sdk: unknown,
  input: Pick<PiAgentQueryOptions, 'proxyUrl' | 'runtimeEnv'>,
): () => void {
  const proxyUrl = resolvePiHttpProxy(input)
  if (!proxyUrl) return () => {}

  // Do not mutate process.env here: two concurrent sessions may have different team/proxy credentials.
  // SettingsManager receives this request-local proxy below; the SDK helper is optional global state, so avoid it.
  void sdk
  return () => {}
}

function createAsyncQueue<T>(): AsyncQueue<T> {
  const values: T[] = []
  const waiters: Array<(result: IteratorResult<T>) => void> = []
  let closed = false
  let failure: unknown

  const flush = (): void => {
    while (waiters.length > 0 && (values.length > 0 || closed || failure)) {
      const waiter = waiters.shift()!
      if (values.length > 0) {
        waiter({ value: values.shift()!, done: false })
      } else if (failure) {
        const err = failure
        failure = undefined
        Promise.resolve().then(() => { throw err }).catch(() => {})
        waiter(Promise.reject(err) as unknown as IteratorResult<T>)
      } else {
        waiter({ value: undefined, done: true })
      }
    }
  }

  return {
    push(value) {
      if (closed) return
      values.push(value)
      flush()
    },
    fail(error) {
      if (closed) return
      failure = error
      closed = true
      flush()
    },
    close() {
      closed = true
      flush()
    },
    next() {
      if (values.length > 0) {
        return Promise.resolve({ value: values.shift()!, done: false })
      }
      if (failure) {
        const err = failure
        failure = undefined
        return Promise.reject(err)
      }
      if (closed) {
        return Promise.resolve({ value: undefined, done: true })
      }
      return new Promise<IteratorResult<T>>((resolve) => waiters.push(resolve))
    },
  }
}

const FRIENDLY_ERROR_MESSAGES: Array<{ pattern: RegExp; message: string }> = [
  {
    pattern: /api key|unauthorized|invalid.*key|authentication/i,
    message: '请检查是否选择了正确的 Profer 供应渠道和模型',
  },
  {
    pattern: /validation|schema/i,
    message: 'API 请求格式校验失败，请重试或开启新会话',
  },
]

const MAX_ERROR_MESSAGE_LENGTH = 5000
const SESSION_READY_TIMEOUT_MS = 60_000
const PROMPT_TOO_LONG_PATTERNS = [
  'prompt is too long',
  'prompt_too_long',
  'input is too long',
  'context_length_exceeded',
  'maximum context length',
  'context length',
  'context window',
  'maximum context',
  'token limit',
  'too many tokens',
  'exceeds the model',
  'exceed the model',
] as const

function createActivePiSession(): ActivePiSession {
  let resolveReady!: (session: AgentSession) => void
  let rejectReady!: (error: unknown) => void
  const ready = new Promise<AgentSession>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  ready.catch(() => {})
  return {
    ready,
    resolveReady,
    rejectReady,
    backgroundTaskIds: new Set(),
    reportedBackgroundTaskIds: new Set(),
    backgroundAbort: new AbortController(),
    abortRequested: false,
    interrupting: false,
    pendingInterruptPrompts: [],
    readySettled: false,
    disposed: false,
  }
}

function resolveActiveReady(active: ActivePiSession, session: AgentSession): void {
  if (active.readySettled) return
  active.readySettled = true
  active.resolveReady(session)
}

function rejectActiveReady(active: ActivePiSession, error: unknown): void {
  if (active.readySettled) return
  active.readySettled = true
  active.rejectReady(error)
}

function createAbortError(): Error {
  const error = new Error('Agent 执行已停止')
  error.name = 'AbortError'
  return error
}

/** 自动续轮上限：防止“命令启动命令”无限自唤醒。 */
const MAX_BACKGROUND_WAKE_ROUNDS = 8
/** 单轮最长等待：常驻服务不能永久占住会话执行权，超时后交给兜底续跑。 */
const MAX_BACKGROUND_WAIT_MS = 30 * 60 * 1000
const BACKGROUND_RESULT_OUTPUT_LIMIT = 12_000

/** 本轮启动、尚未回注给模型的命令（含已结束但还没汇报的）。 */
export function pendingBackgroundCommandIds(
  port: Pick<BackgroundTaskPort, 'listCommands'> | undefined,
  sessionId: string,
  taskIds: ReadonlySet<string>,
  reported: ReadonlySet<string> = new Set(),
): string[] {
  if (taskIds.size === 0) return []
  const known = new Set(port?.listCommands?.(sessionId).filter(task => task.kind !== 'service').map(task => task.taskId) ?? [])
  return [...taskIds].filter(taskId => !reported.has(taskId) && known.has(taskId))
}

function pendingBackgroundCommands(input: PiAgentQueryOptions, active: ActivePiSession): string[] {
  return pendingBackgroundCommandIds(input.backgroundTasks, input.sessionId, active.backgroundTaskIds, active.reportedBackgroundTaskIds)
}

/** 把命令终态写回会话：结果只作事实陈述，后续动作仍由原任务目标决定。 */
export function buildBackgroundCommandResultPrompt(
  results: ReadonlyArray<BackgroundCommandSnapshot & { output?: string }>,
): string {
  const blocks = results.map(result => {
    const output = (result.output ?? '').slice(-BACKGROUND_RESULT_OUTPUT_LIMIT)
    return [
      '<background_command>',
      `命令: ${result.command}`,
      `状态: ${result.status}`,
      ...(result.exitCode === undefined || result.exitCode === null ? [] : [`退出码: ${result.exitCode}`]),
      ...(result.summary ? [`说明: ${result.summary}`] : []),
      ...(output.trim() ? ['输出（末尾）:', output.trim()] : ['输出: （无）']),
      '</background_command>',
    ].join('\n')
  })
  return [
    '<background_command_result>',
    '你在后台启动的命令已结束。以下是真实终态，不是推测；启动成功不等于命令成功。',
    '',
    ...blocks,
    '',
    '请据此继续原任务：失败则定位并修复后再验证；成功则给出结论。不要重复启动已经完成的工作。',
    '</background_command_result>',
  ].join('\n')
}

function rejectPendingInterruptPrompts(active: ActivePiSession, error: unknown): void {
  const pending = active.pendingInterruptPrompts.splice(0)
  for (const prompt of pending) {
    prompt.rejectAccepted(error)
  }
}

async function waitForActiveSession(active: ActivePiSession): Promise<AgentSession> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      active.ready,
      new Promise<AgentSession>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Agent 会话初始化超时，请稍后重试')), SESSION_READY_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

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

export function isPromptTooLongError(...messages: Array<string | undefined>): boolean {
  const text = messages
    .filter((message): message is string => typeof message === 'string')
    .join(' ')
    .toLowerCase()
  return PROMPT_TOO_LONG_PATTERNS.some((pattern) => text.includes(pattern))
}

export function isThinkingSignatureError(message: string, originalError?: string): boolean {
  return matchesThinkingSignatureError(message, originalError)
}

function stringifyErrorContent(content: unknown): string | undefined {
  if (typeof content === 'string' && content.trim()) return content
  if (Array.isArray(content)) {
    const text = content
      .map((block) => {
        if (!block || typeof block !== 'object') return ''
        const record = block as Record<string, unknown>
        if (typeof record.text === 'string') return record.text
        if (typeof record.message === 'string') return record.message
        return ''
      })
      .filter(Boolean)
      .join('\n')
      .trim()
    return text || undefined
  }
  if (content && typeof content === 'object') {
    const record = content as Record<string, unknown>
    if (typeof record.message === 'string') return record.message
    if (typeof record.error === 'string') return record.error
    return JSON.stringify(record)
  }
  return undefined
}

export function extractErrorDetails(error: {
  error?: string | { message?: string; errorType?: string }
  errorMessage?: string
  errors?: unknown[]
  message?: { content?: unknown }
  content?: unknown
}): {
  detailedMessage: string
  originalError: string
} {
  const direct = typeof error.error === 'string' ? error.error : error.error?.message ?? error.errorMessage
  if (direct) return { detailedMessage: direct, originalError: direct }
  const fromMessage = stringifyErrorContent(error.message?.content ?? error.content)
  if (fromMessage) return { detailedMessage: fromMessage, originalError: fromMessage }
  const fromErrors = Array.isArray(error.errors)
    ? error.errors.map((item) => stringifyErrorContent(item)).filter(Boolean).join('\n')
    : undefined
  if (fromErrors) return { detailedMessage: fromErrors, originalError: fromErrors }
  return { detailedMessage: 'Agent 执行失败', originalError: '' }
}

/** 各错误码对应的标题与是否可重试（用于构建差异化 TypedError） */
const ERROR_CODE_META: Partial<Record<ErrorCode, { title: string; canRetry: boolean }>> = {
  invalid_api_key: { title: '认证失败', canRetry: true },
  billing_error: { title: '账单错误', canRetry: false },
  rate_limited: { title: '请求频率限制', canRetry: true },
  prompt_too_long: { title: '上下文过长', canRetry: false },
  invalid_request: { title: '请求无效', canRetry: false },
  service_unavailable: { title: '服务暂时不可用', canRetry: true },
  service_error: { title: '服务错误', canRetry: true },
  provider_error: { title: '服务繁忙', canRetry: true },
  empty_output: { title: '模型未生成回复', canRetry: true },
  network_error: { title: '网络异常', canRetry: true },
  invalid_model: { title: '模型不可用', canRetry: false },
  agent_runtime_not_found: { title: 'Agent 核心未就绪', canRetry: false },
}

/**
 * 判断错误文本是否为 pi runtime 模块加载失败（打包遗漏依赖 / 安装损坏）。
 *
 * 只匹配明确的 Node 模块解析失败措辞，且要求同时提及 pi 运行时包名，
 * 避免上游错误正文里偶然出现包名字符串就被误判为「核心未就绪」（那会错误地丢失可重试性）。
 */
export function isRuntimeNotFoundError(text: string): boolean {
  const isModuleResolutionFailure = /cannot find module|module not found|err_module_not_found|failed to (?:load|resolve)/i.test(text)
  if (!isModuleResolutionFailure) return false
  return /pi-coding-agent|pi-agent-core|@earendil-works/i.test(text)
}

/** 从错误文本中兜底提取 HTTP 状态码（锚定在明确的状态码上下文，避免误匹配正文数字） */
function extractHttpStatusFromErrorText(...messages: Array<string | undefined>): number | null {
  const combined = messages.filter(Boolean).join('\n')
  const patterns = [
    /API Error:\s*(\d{3})/i,
    /API error[^:]*:\s+(\d{3})/i,
    /\b(?:HTTP|status|statusCode)\s*[:=]?\s*(\d{3})\b/i,
    /\b(\d{3})\s+\{[^}]*"error"/is,
    // 部分中转/SDK 只给出 "503: {...}" / "520 status code (no body)" 形态：
    // 没有 HTTP/status 前缀、响应体也不含字面量 "error"，旧规则全部漏判，
    // 导致 5xx 被归为不可重试的 unknown_error（线上真实出现：520/503）。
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

export function mapSDKErrorToTypedError(
  errorCode: string, message: string, originalError?: string,
  detectCredits?: (error: unknown, status?: number) => { message?: string } | null,
): TypedError {
  const diagnosticText = `${errorCode}\n${message}\n${originalError ?? ''}`

  // thinking-signature：中途切换模型导致思考标签不互认，需保留专属文案与「在新对话继续」动作
  if (isThinkingSignatureError(message, originalError)) {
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

  let code: ErrorCode = 'unknown_error'
  const httpStatus = extractHttpStatusFromErrorText(message, originalError, errorCode)
  // 发行版宿主可识别额度型 403；不要将其降级为 API Key 错误。
  const credits = detectCredits?.(originalError ?? message, httpStatus ?? undefined)
  if (credits) {
    return {
      code: 'insufficient_credits', title: '额度不足', message: credits.message || '平台额度不足，请联系管理员充值',
      actions: [{ key: 'c', label: '查看额度', action: 'open_credits' }, { key: 'r', label: '重试', action: 'retry' }],
      canRetry: false, originalError,
    }
  }
  if (isRuntimeNotFoundError(diagnosticText)) {
    // pi runtime 动态 import 失败（打包遗漏依赖 / 安装损坏），产出定向的「核心未就绪」错误码，
    // 让 UI 给出「请重新安装」引导，而非泛化的 unknown_error
    code = 'agent_runtime_not_found'
  } else if (errorCode === 'empty_output') {
    code = 'empty_output'
  } else if (/api.*key|unauthorized|authentication|invalid.*credential/i.test(diagnosticText)) {
    code = 'invalid_api_key'
  } else if (/billing|quota|insufficient_quota|credit|balance|payment|subscription/i.test(diagnosticText)) {
    code = 'billing_error'
  } else if (/rate.?limit/i.test(diagnosticText) || httpStatus === 429) {
    code = 'rate_limited'
  } else if (isPromptTooLongError(message, originalError, errorCode)) {
    code = 'prompt_too_long'
  } else if (isMalformedResponseError(message, originalError)) {
    // 上游返回无法解析的响应体（网关 HTML 错误页 / SSE 截断 / 脏数据），瞬时异常，可重试
    code = 'service_error'
  } else if (TRANSIENT_NETWORK_PATTERN.test(message) || TRANSIENT_NETWORK_PATTERN.test(originalError ?? '')) {
    code = 'network_error'
  } else if (/overloaded/i.test(diagnosticText) || httpStatus === 529) {
    code = 'provider_error'
  } else if (/service\s+(?:temporarily\s+)?unavailable/i.test(diagnosticText) || httpStatus === 503) {
    // 兼容中转文案 "Service temporarily unavailable"（旧正则 /service unavailable/ 漏判）
    code = 'service_unavailable'
  } else if (
    (httpStatus != null && httpStatus >= 500) ||
    // 裸 5xx：中转只回状态码文本（如 "520 status code (no body)"）时的兜底
    /\b5\d{2}\b/.test(diagnosticText)
  ) {
    // HTTP 5xx（含 500 内部错误 / 502 网关异常 / 520-524 中转异常）通常为上游瞬时故障，可重试
    code = 'service_error'
  } else if (/request could not be completed/i.test(diagnosticText)) {
    // 中转/网关的通用瞬时文案：请求未能完成属于上游抖动，允许自动重试
    code = 'service_error'
  } else if (isTransientUpstreamText(diagnosticText)) {
    // 中转中文瞬时文案（服务繁忙 / 请求量较大 / 请稍后重试）：与 pi-ai patch 的可重试语义对齐
    code = 'provider_error'
  } else if (/invalid request|bad request|400|schema|validation/i.test(diagnosticText)) {
    code = 'invalid_request'
  } else if (/network|fetch|socket|terminated|ECONNRESET/i.test(diagnosticText)) {
    code = 'network_error'
  } else if (/model/i.test(diagnosticText)) {
    code = 'invalid_model'
  }

  const meta = ERROR_CODE_META[code] ?? { title: 'Agent 执行失败', canRetry: false }
  // 认证/渠道配置类错误友好化后文案固定，引导用户直接重新选择模型，而非跳转设置
  const isInvalidChannelOrModel = /请检查是否选择了正确的 Profer 供应渠道和模型/.test(message)

  const actions: RecoveryAction[] = [
    isInvalidChannelOrModel
      ? { key: 'm', label: '重新选择模型', action: 'select_model' }
      : { key: 's', label: '设置', action: 'settings' },
    ...(meta.canRetry ? [{ key: 'r', label: '重试', action: 'retry' }] : []),
    ...(code === 'prompt_too_long' ? [{ key: 'c', label: '压缩上下文', action: 'compact' }] : []),
  ]

  return {
    code,
    title: meta.title,
    message,
    actions,
    canRetry: meta.canRetry,
    retryDelayMs: meta.canRetry ? 1000 : undefined,
    originalError,
  }
}

/** 轻量 session-id → file-path 索引缓存，避免每次 resume 时递归扫描磁盘 */
const sessionFileIndex = new Map<string, string>()
let sessionDirIndexed: string | undefined
let sessionFileIndexedPaths: Set<string> | undefined
/** 递归扫描的最大目录深度，防止极端深层嵌套（异常数据 / 错误挂载）拖慢甚至爆栈。 */
const SESSION_SCAN_MAX_DEPTH = 24

function findSessionFile(sessionDir: string, sdkSessionId: string): string | undefined {
  if (!existsSync(sessionDir)) return undefined

  // 复用上次索引；如果 sessionDir 变了则重建
  if (sessionDirIndexed !== sessionDir) {
    sessionFileIndex.clear()
    sessionFileIndexedPaths = new Set<string>()
    sessionDirIndexed = sessionDir
  }

  if (sessionFileIndex.has(sdkSessionId)) {
    const cached = sessionFileIndex.get(sdkSessionId)!
    // 验证缓存文件还存在
    if (existsSync(cached)) return cached
    sessionFileIndex.delete(sdkSessionId)
  }

  // 缓存未命中：扫描磁盘（仅一次）
  const scanDirectory = (directory: string, depth = 0): void => {
    if (depth > SESSION_SCAN_MAX_DEPTH) return
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const candidate = join(directory, entry.name)
      if (entry.isDirectory()) {
        scanDirectory(candidate, depth + 1)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      // 已经在索引中的文件跳过（用 Set 避免每次 O(n) 遍历）
      if (sessionFileIndexedPaths?.has(candidate)) continue
      sessionFileIndexedPaths?.add(candidate)
      try {
        const headerLine = readFileSync(candidate, 'utf-8').split('\n', 1)[0]
        const header = headerLine ? JSON.parse(headerLine) as { type?: unknown; id?: unknown } : undefined
        if (header?.type === 'session' && typeof header.id === 'string' && header.id) {
          sessionFileIndex.set(header.id, candidate)
        }
      } catch {
        // 非 Pi JSONL 或损坏文件不能作为 resume 候选。
      }
    }
  }
  scanDirectory(sessionDir)
  // Pi 文件按 cwd 分子目录存储；不能对 session ID 做 includes 模糊匹配，重复 ID 也不能任选。
  return sessionFileIndex.get(sdkSessionId)
}

interface ToolWrapOptions {
  canUseTool?: PiAgentQueryOptions['canUseTool']
  /**
   * 允许该工具走全局并发调度（只读工具用）。
   *
   * 默认不设：包装后强制 `executionMode='sequential'`，权限确认与副作用执行按调用顺序进行。
   * 只读工具传 true 时不写 executionMode，交给 `agent.toolExecution`（parallel）调度。
   */
  allowParallel?: boolean
}

export function wrapToolWithPermission<TParams extends TSchema, TDetails, TState>(
  definition: ToolDefinition<TParams, TDetails, TState>,
  options: ToolWrapOptions,
): ToolDefinition<TParams, TDetails, TState> {
  const canUseTool = options.canUseTool
  return {
    ...definition,
    // allowParallel 时不覆盖定义自带的 executionMode，由全局策略决定并发。
    ...(options.allowParallel ? {} : { executionMode: 'sequential' as const }),
    async execute(toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<TDetails>> {
      const rawInput = params as Record<string, unknown>
      let updatedParams = rawInput
      if (canUseTool) {
        const permission = await canUseTool(displayToolName(definition.name, rawInput), normalizePermissionInput(definition.name, rawInput), {
          signal: signal ?? new AbortController().signal,
          toolUseID: toolCallId,
          displayName: definition.label,
          description: definition.description,
        })
        if (permission.behavior === 'deny') {
          throw new Error(permission.message)
        }
        updatedParams = restorePiInput(definition.name, rawInput, permission.updatedInput)
      }
      return piToolExecutionContext.run({ toolCallId }, () => definition.execute(
        toolCallId,
        updatedParams as typeof params,
        signal,
        onUpdate as AgentToolUpdateCallback<TDetails> | undefined,
        ctx,
      ) as Promise<AgentToolResult<TDetails>>)
    },
  }
}

function createJsonToolResult(payload: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: payload,
  } as AgentToolResult<unknown>
}

function createTextToolResult(text: string, details?: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: 'text', text }],
    details,
  } as AgentToolResult<unknown>
}

function isCompactionNoopError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /nothing to compact|already compacted/i.test(message)
}

/**
 * Pi 在 agent_end 之后才会决定一条失败消息是否触发 overflow 压缩。
 * 只有当上下文确已溢出时，才把这条错误类“挂起”，等匹配的压缩生命周期到终态
 * 再放行，避免外层编排器在 Pi 调用 agent.continue() 前就销毁 session。
 */
function isPiContextOverflow(message: AssistantMessage, contextWindow: number | undefined): boolean {
  if (message.stopReason === 'error' && isPromptTooLongError(message.errorMessage)) return true

  if (contextWindow && message.stopReason === 'length' && message.usage?.output === 0) {
    const inputTokens = (message.usage.input ?? 0) + (message.usage.cacheRead ?? 0)
    return inputTokens >= contextWindow * 0.99
  }

  return false
}

export function shouldDeferPiOverflowTerminalMessage(
  message: AssistantMessage,
  contextWindow: number | undefined,
): boolean {
  return message.stopReason !== 'stop' && isPiContextOverflow(message, contextWindow)
}

/**
 * 触发主动压缩的真实上下文占用比例。
 *
 * 留 20% 给下一轮输出与工具结果，避免撞上 API 的 context overflow。
 */
export const PI_REAL_USAGE_COMPACTION_RATIO = 0.8

/**
 * 返回真实占用触发压缩的 token 阈值。
 *
 * 只按窗口比例计算，不设全局绝对上限：1M 窗口模型（DeepSeek V4、Kimi K3、
 * GPT-5.6/6.x）的真实可用上下文就是 1M，250k 之类的硬顶会把付费买来的长上下文
 * 直接压掉。网关单轮耗时/524 超时属于渠道能力问题，应在渠道层处理，不能转嫁成
 * 全局压缩阈值。
 */
export function calculatePiRealUsageCompactionThreshold(
  contextWindow: number,
  ratio: number = PI_REAL_USAGE_COMPACTION_RATIO,
): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0 || ratio <= 0) return 0
  return contextWindow * ratio
}

/**
 * 用服务端返回的真实 usage 判断是否需要压缩。
 *
 * Pi SDK 自带的 `shouldCompact` 只用 `chars / 4` 估算上下文；实测（1097 个样本）真实
 * token 是估算值的 **2.36 倍**（中位）：中英文混杂、代码与 JSON 标点密集时，`/4`
 * 会系统性地少算一半以上。中文占比高的会话偏差更大。
 *
 * 结果是 SDK 在「估算 80%」时才压缩，而那时真实占用已超窗口。本函数用上一轮响应里
 * 服务端回报的 `input + cacheRead`（真实值）做判断，作为估算之外的第二个触发点。
 */
export function shouldCompactByRealUsage(
  messages: ReadonlyArray<{ role?: string; usage?: { input?: number; cacheRead?: number } }>,
  contextWindow: number | undefined,
  ratio: number = PI_REAL_USAGE_COMPACTION_RATIO,
): boolean {
  if (!contextWindow || contextWindow <= 0 || ratio <= 0) return false
  const threshold = calculatePiRealUsageCompactionThreshold(contextWindow, ratio)
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'assistant') continue
    const usage = message.usage
    if (!usage) continue
    const used = (usage.input ?? 0) + (usage.cacheRead ?? 0)
    return used >= threshold
  }
  return false
}

/**
 * 模型主动调用 CompactContext 的最低真实占用比例。
 *
 * 自动压缩阈值是 80%；模型主动压缩的意义是在接近上限前先持久化交接。但工具对模型
 * 无条件暴露时，实测模型会在 5%–16% 占用时误调用，上下文被过早摘要。只有真实占用
 * 达到本门槛才允许模型主动压缩；自动压缩与用户显式 /compact 不受此限制。
 */
export const PI_MODEL_COMPACTION_MIN_USAGE_RATIO = 0.6

/** 最后一条带 usage 的 assistant 消息的真实占用（input + cacheRead）；没有则 undefined。 */
export function lastAssistantContextTokens(
  messages: ReadonlyArray<{ role?: string; usage?: { input?: number; cacheRead?: number } }>,
): number | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'assistant' || !message.usage) continue
    return (message.usage.input ?? 0) + (message.usage.cacheRead ?? 0)
  }
  return undefined
}

export function shouldAllowModelInitiatedCompaction(
  messages: ReadonlyArray<{ role?: string; usage?: { input?: number; cacheRead?: number } }>,
  contextWindow: number | undefined,
  ratio: number = PI_MODEL_COMPACTION_MIN_USAGE_RATIO,
): boolean {
  // 窗口未知时保持既有行为：无法判断是否接近上限，交由其它守卫处理。
  if (!contextWindow || contextWindow <= 0) return true
  const used = lastAssistantContextTokens(messages)
  if (used === undefined) return false
  return used >= contextWindow * ratio
}

export function shouldDeferPiOverflowTerminalError(
  message: AssistantMessage | undefined,
  contextWindow: number | undefined,
  willRetry: boolean,
  abortRequested: boolean,
): boolean {
  return !willRetry && !abortRequested && !!message && shouldDeferPiOverflowTerminalMessage(message, contextWindow)
}

/** 模型主动请求压缩（CompactContext）后自动续跑的最大次数。 */
const MAX_AUTOMATIC_COMPACTION_CONTINUATIONS = 20

export const PI_COMPACTION_CONTINUATION_PROMPT = `<profer_compaction_continuation>
当前会话上下文已经安全压缩。请依据压缩摘要、保留的最近上下文和已持久化的交接状态，继续完成原始用户任务。

- 不要重复已经完成或已提交的操作；先核验当前状态。
- 若仍有工作，立即执行下一项具体行动。
- 只有原始需求全部完成时才给出最终答复；若确实受阻，明确说明阻塞原因。
</profer_compaction_continuation>`

export function planPiCompactionContinuation(options: {
  continuationCount: number
  abortRequested: boolean
  runtimeLimitReached: boolean
  taskPrompt?: string
}):
  | { shouldContinue: true; prompt: string }
  | { shouldContinue: false; reason: 'aborted' | 'runtime_limit' | 'continuation_limit' } {
  if (options.abortRequested) return { shouldContinue: false, reason: 'aborted' }
  if (options.runtimeLimitReached) return { shouldContinue: false, reason: 'runtime_limit' }
  if (options.continuationCount >= MAX_AUTOMATIC_COMPACTION_CONTINUATIONS) {
    return { shouldContinue: false, reason: 'continuation_limit' }
  }
  return {
    shouldContinue: true,
    prompt: options.taskPrompt
      ? prependPiCompactionTaskGuidance(PI_COMPACTION_CONTINUATION_PROMPT, options.taskPrompt)
      : PI_COMPACTION_CONTINUATION_PROMPT,
  }
}

export function canRunCurrentSessionCompaction(toolNames: string[]): boolean {
  return toolNames.length === 1 && toolNames[0] === 'CompactContext'
}

/** AskUserQuestion 必须暂停整个工具批次，不能与后续动作混合执行。 */
export function shouldBlockToolForAskUserQuestion(toolNames: string[], toolName: string): boolean {
  return toolName !== 'AskUserQuestion'
    && toolNames.includes('AskUserQuestion')
    && toolNames.length > 1
}

/** 从 SessionManager 读到的 entry 的最小结构；只用到 type / id / message。 */
export interface PiEntryBindingScanEntry {
  type: string
  id: string
  message?: unknown
}

export interface PiEntryBindingScanResult {
  /** 本次新增的「Profer assistant uuid → Pi entry id」映射。 */
  bindings: Record<string, string>
  /** 本次扫描后的游标（等于已扫描到的 entry 数）。 */
  cursor: number
}

/**
 * 增量扫描 Pi session entries，收集尚未上报过的 assistant 绑定。
 *
 * 绑定必须靠消息对象身份反查 uuid（不按文本猜），而未命中的 entry 不能回退游标、
 * 否则单次扫描就会退化成全量。调用方的约束是：uuid 永远先于对应 entry 登记
 * （message_end 早于 Pi 把 entry 追加进 SessionManager），因此游标前进是安全的。
 *
 * 抽成纯函数是为了能直接盖「游标推进 / 全局只扫一次 / 未知 uuid 跳过」这些边界。
 */
export function scanPiEntryBindings(
  entries: readonly PiEntryBindingScanEntry[],
  cursor: number,
  uuidOf: (message: unknown) => string | undefined,
): PiEntryBindingScanResult {
  const start = Number.isSafeInteger(cursor) && cursor > 0 ? Math.min(cursor, entries.length) : 0
  const bindings: Record<string, string> = {}
  for (let index = start; index < entries.length; index += 1) {
    const entry = entries[index]
    if (!entry || entry.type !== 'message' || !entry.id) continue
    const message = entry.message
    if (!message || typeof message !== 'object') continue
    if ((message as { role?: unknown }).role !== 'assistant') continue
    const uuid = uuidOf(message)
    if (!uuid) continue
    bindings[uuid] = entry.id
  }
  return { bindings, cursor: entries.length }
}

function createCompactionNoopMessage(sessionId: string, error: unknown): SDKMessage {
  const message = error instanceof Error ? error.message : String(error)
  return {
    type: 'system',
    subtype: 'compact_noop',
    session_id: sessionId,
    message: /already compacted/i.test(message)
      ? '当前上下文已经压缩过，无需重复压缩。'
      : '当前上下文较小，暂时无需压缩。',
  } as unknown as SDKMessage
}

function createCompactionContinuationLimitResult(sessionId: string): SDKMessage {
  return {
    type: 'result',
    subtype: 'error_during_execution',
    terminal_reason: 'compaction_continuation_limit',
    errors: [`自动压缩续跑已达上限（${MAX_AUTOMATIC_COMPACTION_CONTINUATIONS} 次），任务未确认完成。请检查当前状态后继续。`],
    session_id: sessionId,
  } as unknown as SDKMessage
}

function createTerminatingJsonToolResult(payload: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: payload,
    terminate: true,
  } as AgentToolResult<unknown>
}

function installCurrentSessionCompactionHooks(session: AgentSession, contextWindow?: number): void {
  const previousBeforeToolCall = session.agent.beforeToolCall
  session.agent.beforeToolCall = async (context, signal) => {
    const previousResult = await previousBeforeToolCall?.(context, signal)
    if (previousResult?.block) return previousResult

    const toolNames = context.assistantMessage.content
      .filter((block) => block.type === 'toolCall')
      .map((block) => block.name)
    if (shouldBlockToolForAskUserQuestion(toolNames, context.toolCall.name)) {
      return {
        block: true,
        reason: 'AskUserQuestion 会暂停 Agent，不能与其他工具在同一批次执行。请在收到用户回答后再调用后续工具。',
      }
    }

    if (context.toolCall.name !== 'CompactContext') return previousResult
    if (!canRunCurrentSessionCompaction(toolNames)) {
      // Pi 只在整批工具都是终止型时才 honor terminate。拒绝混合批次可防止在压缩前
      // 继续更多工具工作或再来一轮模型 turn。
      return {
        block: true,
        reason: 'CompactContext 必须单独调用。请先完成当前工具批次，在下一回合仅调用 CompactContext。',
      }
    }
    if (shouldAllowModelInitiatedCompaction(session.agent.state.messages, contextWindow)) return previousResult
    const used = lastAssistantContextTokens(session.agent.state.messages)
    return {
      block: true,
      reason: `当前上下文占用${used !== undefined && contextWindow && contextWindow > 0 ? `约 ${Math.round((used / contextWindow) * 100)}%` : '较低'}，尚未接近窗口上限（需达到约 ${Math.round(PI_MODEL_COMPACTION_MIN_USAGE_RATIO * 100)}%），无需压缩；请直接继续原任务，不要重复调用 CompactContext。`,
    }
  }
}

/**
 * Creates a session-scoped compaction control. The callback is closed over by one
 * query invocation, so a model cannot select or compact any other user session.
 */
export function buildCurrentSessionCompactionTool(
  sdk: PiSdk,
  requestCompaction: () => void,
  canUseTool: PiAgentQueryOptions['canUseTool'],
): ToolDefinition {
  const definition = sdk.defineTool({
    name: 'CompactContext',
    label: '压缩当前会话上下文',
    description: 'Compact only the current Pi Agent session after this turn finishes. Only call when the context is near the window limit (about 60% or more) or the user explicitly asks to compact; do not call early. Before calling, persist a durable handoff or checkpoint to the session workbench or project files as appropriate. Profer will compact the current session, then automatically continue the original task from the compacted context.',
    promptSnippet: 'CompactContext: only when context is near the window limit or the user asks; after persisting a durable handoff/checkpoint, compact the current session context. Profer will automatically continue the original task after compaction.',
    parameters: Type.Object({}),
    async execute() {
      requestCompaction()
      return createTerminatingJsonToolResult({
        status: 'scheduled',
        message: '将在当前 Agent 回合安全结束后压缩当前会话上下文，并自动从已持久化的交接状态继续原始任务。',
      })
    },
  })

  return wrapToolWithPermission(
    definition as unknown as ToolDefinition<TSchema, unknown, unknown>,
    { canUseTool },
  ) as ToolDefinition
}

export async function compactCurrentSessionAfterTurn(
  session: Pick<AgentSession, 'compact' | 'sessionId'>,
  onNoop: (message: SDKMessage) => void,
): Promise<'compacted' | 'noop'> {
  try {
    await session.compact()
    return 'compacted'
  } catch (error) {
    if (!isCompactionNoopError(error)) throw error
    onNoop(createCompactionNoopMessage(session.sessionId, error))
    return 'noop'
  }
}

function stringFromInput(input: Record<string, unknown>, keys: string[], fallback = ''): string {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number') return String(value)
  }
  return fallback
}

function normalizeTaskStatus(value: unknown, fallback: ProferTaskItem['status']): ProferTaskItem['status'] {
  if (
    value === 'pending' ||
    value === 'in_progress' ||
    value === 'completed' ||
    value === 'blocked' ||
    value === 'cancelled' ||
    value === 'error' ||
    value === 'deleted'
  ) {
    return value
  }
  return fallback
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.map((item) => String(item).trim()).filter(Boolean)
  return items.length > 0 ? items : undefined
}

export function buildProferProductToolDefinitions(
  sdk: PiSdk,
  canUseTool: PiAgentQueryOptions['canUseTool'],
  goalReport?: PiAgentQueryOptions['goalReport'],
): ToolDefinition[] {
  const tasks = new Map<string, ProferTaskItem>()
  let nextTaskId = 1

  const definitions = [
    ...(goalReport ? [sdk.defineTool({
      name: 'update_goal', label: '报告Goal结果', description: '报告本轮Goal结构化结果。', promptSnippet: '使用update_goal报告Goal结果。',
        parameters: Type.Object({
          status: Type.Union([Type.Literal('continue'), Type.Literal('complete'), Type.Literal('blocked')]),
          summary: Type.String({ minLength: 1, maxLength: 2000 }),
          evidence: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 20 }),
        }),
        async execute(_id, params) {
          const result = normalizeGoalToolResult(params as { status: unknown; summary: unknown; evidence: unknown })
          goalReport.report(result)
          return createJsonToolResult({ accepted: result.error === undefined, iteration: goalReport.iteration, status: result.status })
        },
    }) as unknown as ToolDefinition] : []),
    sdk.defineTool({
      name: 'EnterPlanMode',
      label: '进入计划模式',
      description: '进入 Profer 计划模式。进入后只能调研、整理计划，并等待用户批准后再执行写操作。',
      promptSnippet: '进入计划模式，先调研并输出计划，再等待用户确认。',
      parameters: Type.Object({
        reason: Type.Optional(Type.String({ description: '进入计划模式的原因。' })),
      }),
      async execute(_toolCallId, params) {
        return createTextToolResult('已进入计划模式。', { active: true, input: params })
      },
    }),
    sdk.defineTool({
      name: 'ExitPlanMode',
      label: '提交计划审批',
      description: '向用户提交计划并请求批准。用户批准后才能退出计划模式并继续执行。',
      promptSnippet: '提交计划审批，等待用户批准后继续执行。',
      parameters: Type.Object({
        plan: Type.Optional(Type.String({ description: '计划正文或摘要。' })),
        allowedPrompts: Type.Optional(Type.Array(Type.Object({
          tool: Type.String({ description: '批准后可执行的工具，通常为 Bash。' }),
          prompt: Type.String({ description: '批准后可执行的命令或操作描述。' }),
        }))),
      }),
      async execute(_toolCallId, params) {
        return createTextToolResult('计划已获批准，可以继续执行。', { approved: true, input: params })
      },
    }),
    sdk.defineTool({
      name: 'AskUserQuestion',
      label: '询问用户',
      description: '当需要用户选择、补充信息或确认偏好时调用，Profer 会展示可交互问答横幅。',
      promptSnippet: '向用户提出结构化问题并等待回答。',
      parameters: Type.Object({
        questions: Type.Array(Type.Object({
          question: Type.String({ description: '要询问用户的问题。' }),
          header: Type.Optional(Type.String({ description: '简短标题。' })),
          multiSelect: Type.Optional(Type.Boolean({ description: '是否允许多选。' })),
          options: Type.Optional(Type.Array(Type.Object({
            label: Type.String({ description: '选项标签。' }),
            description: Type.Optional(Type.String({ description: '选项说明。' })),
            preview: Type.Optional(Type.String({ description: '可选预览内容。' })),
          }))),
        })),
        answers: Type.Optional(Type.Record(Type.String(), Type.String())),
        // 受管的 Deck Brief 确认 metadata 只由主进程消费，不进入 renderer 展示。
        proferConfirmation: Type.Optional(Type.Object({
          kind: Type.Literal('deck-brief'),
          projectDir: Type.String(),
          confirmationToken: Type.String(),
        })),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        return createJsonToolResult({ answers: input.answers ?? {} })
      },
    }),
    sdk.defineTool({
      name: 'TaskCreate',
      label: '创建任务',
      description: '创建一个可见进度任务，用于多步骤或长耗时工作。',
      promptSnippet: '创建一个可见进度任务。',
      parameters: Type.Object({
        subject: Type.String({ description: '任务标题。' }),
        description: Type.Optional(Type.String({ description: '任务说明。' })),
        activeForm: Type.Optional(Type.String({ description: '当前活动形态或阶段。' })),
        blocks: Type.Optional(Type.Array(Type.String({ description: '关联区块 ID。' }))),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const id = stringFromInput(input, ['id', 'taskId', 'task_id'], String(nextTaskId++))
        const task: ProferTaskItem = {
          id,
          subject: stringFromInput(input, ['subject', 'title', 'name'], `任务 #${id}`),
          status: 'pending',
          description: typeof input.description === 'string' ? input.description : undefined,
          activeForm: typeof input.activeForm === 'string' ? input.activeForm : undefined,
          blocks: normalizeStringArray(input.blocks),
        }
        tasks.set(id, task)
        return createJsonToolResult({ task })
      },
    }),
    sdk.defineTool({
      name: 'TaskUpdate',
      label: '更新任务',
      description: '更新已有可见进度任务的状态、标题或说明。',
      promptSnippet: '更新可见进度任务。',
      parameters: Type.Object({
        taskId: Type.String({ description: '任务 ID。' }),
        status: Type.Optional(Type.Union([
          Type.Literal('pending'),
          Type.Literal('in_progress'),
          Type.Literal('completed'),
          Type.Literal('blocked'),
          Type.Literal('cancelled'),
          Type.Literal('error'),
          Type.Literal('deleted'),
        ])),
        subject: Type.Optional(Type.String({ description: '新的任务标题。' })),
        description: Type.Optional(Type.String({ description: '新的任务说明。' })),
        activeForm: Type.Optional(Type.String({ description: '当前活动形态或阶段。' })),
        blocks: Type.Optional(Type.Array(Type.String({ description: '关联区块 ID。' }))),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const id = stringFromInput(input, ['taskId', 'task_id', 'id'])
        if (!id) throw new Error('taskId 必填')
        const existing = tasks.get(id)
        const task: ProferTaskItem = {
          id,
          subject: stringFromInput(input, ['subject', 'title', 'name'], existing?.subject ?? `任务 #${id}`),
          status: normalizeTaskStatus(input.status, existing?.status ?? 'pending'),
          description: typeof input.description === 'string' ? input.description : existing?.description,
          activeForm: typeof input.activeForm === 'string' ? input.activeForm : existing?.activeForm,
          blocks: normalizeStringArray(input.blocks) ?? existing?.blocks,
        }
        tasks.set(id, task)
        return createJsonToolResult({ task })
      },
    }),
    sdk.defineTool({
      name: 'TaskGet',
      label: '查看任务',
      description: '读取某个可见进度任务的当前状态。',
      promptSnippet: '查看可见进度任务。',
      parameters: Type.Object({
        taskId: Type.String({ description: '任务 ID。' }),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const id = stringFromInput(input, ['taskId', 'task_id', 'id'])
        if (!id) throw new Error('taskId 必填')
        const task = tasks.get(id)
        if (!task) throw new Error(`任务不存在: ${id}`)
        return createJsonToolResult({ task })
      },
    }),
    sdk.defineTool({
      name: 'TaskList',
      label: '任务列表',
      description: '列出当前 turn 中已创建的可见进度任务。',
      promptSnippet: '列出可见进度任务。',
      parameters: Type.Object({
        reason: Type.Optional(Type.String({ description: '读取任务列表的原因。' })),
      }),
      async execute() {
        return createJsonToolResult({ tasks: [...tasks.values()].filter((task) => task.status !== 'deleted') })
      },
    }),
    sdk.defineTool({
      name: 'TodoRead',
      label: '读取待办',
      description: '读取当前 turn 的任务列表。兼容 Claude SDK 的 TodoRead。',
      promptSnippet: '读取当前待办列表。',
      parameters: Type.Object({}),
      async execute() {
        return createJsonToolResult({ todos: [...tasks.values()].filter((task) => task.status !== 'deleted') })
      },
    }),
    sdk.defineTool({
      name: 'TodoWrite',
      label: '更新待办',
      description: '以 Claude SDK TodoWrite 兼容格式更新当前 turn 的任务列表。',
      promptSnippet: '更新当前待办列表。',
      parameters: Type.Object({
        todos: Type.Array(Type.Object({
          content: Type.Optional(Type.String()),
          subject: Type.Optional(Type.String()),
          status: Type.Union([
            Type.Literal('pending'),
            Type.Literal('in_progress'),
            Type.Literal('completed'),
            Type.Literal('blocked'),
            Type.Literal('cancelled'),
            Type.Literal('error'),
          ]),
          activeForm: Type.Optional(Type.String()),
        })),
      }),
      async execute(_toolCallId, params) {
        const input = params as { todos?: Array<Record<string, unknown>> }
        tasks.clear()
        for (const [index, todo] of (input.todos ?? []).entries()) {
          const id = String(index + 1)
          tasks.set(id, {
            id,
            subject: stringFromInput(todo, ['subject', 'content'], `待办 #${id}`),
            status: normalizeTaskStatus(todo.status, 'pending'),
            activeForm: typeof todo.activeForm === 'string' ? todo.activeForm : undefined,
          })
        }
        return createJsonToolResult({ todos: [...tasks.values()] })
      },
    }),
  ] as unknown as ToolDefinition[]

  return definitions.map((tool) =>
    wrapToolWithPermission(tool as unknown as ToolDefinition<TSchema, unknown, unknown>, { canUseTool }) as ToolDefinition)
}

function createWslBashOperations(
  runtimeEnv: AgentRuntimeEnv,
  sessionId: string,
  onToolExecutionResult?: PiAgentQueryOptions['onToolExecutionResult'],
  getTaskId?: () => string | undefined,
  clearTaskId?: () => void,
  backgroundTasks: BackgroundTaskPort = noOpBackgroundTasks,
  processRegistration: ProcessRegistrationPort = defaultProcessRegistrationPort,
): BashOperations {
  return {
    async exec(command, cwd, options) {
      const execution = await executeWslBashCommand({
        runtimeEnv,
        command,
        cwd,
        env: options.env,
        timeoutMs: options.timeout !== undefined ? options.timeout * 1_000 : undefined,
        signal: options.signal,
      }, {
        onStdout: (data) => {
          options.onData?.(data)
          const taskId = getTaskId?.()
          if (taskId) backgroundTasks.append(sessionId, taskId, data)
        },
        onStderr: (data) => {
          options.onData?.(data)
          const taskId = getTaskId?.()
          if (taskId) backgroundTasks.append(sessionId, taskId, data)
        },
        onSpawn: (pid) => {
          if (pid > 0) {
            const record = processRegistration.registerShell({ sessionId, command, cwd, pid, launcher: 'wsl' })
            const taskId = getTaskId?.()
            if (taskId && record) backgroundTasks.attachProcess(sessionId, taskId, pid, record.startTime)
          }
        },
      })
      reportCommandExecutionResult(onToolExecutionResult, execution)
      const taskId = getTaskId?.()
      if (taskId) {
        const status = execution.aborted || execution.timedOut ? 'stopped' : execution.errorKind || execution.exitCode !== 0 ? 'failed' : 'completed'
        backgroundTasks.complete(sessionId, taskId, status)
        clearTaskId?.()
      }
      if (execution.errorKind) throw commandExecutionFailureError(execution)
      if (execution.aborted) throw new Error('aborted')
      if (execution.timedOut) throw new Error(`timeout:${options.timeout}`)
      return { exitCode: execution.exitCode }
    },
  }
}

export function ensureBashWorkingDirectory(
  cwd: string,
  pathExists: (path: string) => boolean = existsSync,
  createDirectory: (path: string) => void = (path) => { mkdirSync(path, { recursive: true }) },
): void {
  const trimmedCwd = cwd.trim()
  if (!trimmedCwd) {
    const error = new Error('Bash 工作目录为空，无法启动命令') as NodeJS.ErrnoException
    error.code = 'working_directory_error'
    throw error
  }
  if (pathExists(trimmedCwd)) return

  try {
    // 会话目录由 Profer 管理；如果用户在两轮之间删除它，启动下一条命令时安全重建。
    createDirectory(trimmedCwd)
  } catch (error) {
    const wrapped = new Error(`Bash 工作目录不存在且无法重建: ${trimmedCwd}`, { cause: error }) as NodeJS.ErrnoException
    wrapped.code = 'working_directory_error'
    throw wrapped
  }
}

export function requireLocalBashShellPath(shellPath: string | undefined): string {
  if (shellPath) return shellPath
  const error = new Error('Bash 启动失败：shell_not_found（未找到可用的 Bash）') as NodeJS.ErrnoException
  error.code = 'shell_not_found'
  throw error
}

function reportCommandExecutionResult(
  onToolExecutionResult: PiAgentQueryOptions['onToolExecutionResult'] | undefined,
  result: CommandExecutionResult,
  toolCallId = piToolExecutionContext.getStore()?.toolCallId,
): void {
  if (!toolCallId) return
  try {
    onToolExecutionResult?.(toolCallId, result)
  } catch (error) {
    console.warn(`[Pi adapter] structured execution observer 失败，忽略 (${toolCallId}):`, error)
  }
}

/**
 * 上报一次确定发生过的受控写入。
 *
 * 只由 Profer 自己的 operations 调用，所以不需要再判断「文件是否真的变了」；
 * 观察者抛错也绝不能影响写入本身。
 */
function reportFileWrite(
  onFileWrite: PiAgentQueryOptions['onFileWrite'] | undefined,
  path: string,
  source: FileWriteFact['source'],
): void {
  const toolCallId = piToolExecutionContext.getStore()?.toolCallId
  if (!toolCallId) return
  try {
    onFileWrite?.(toolCallId, { path, source })
  } catch (error) {
    console.warn(`[Pi adapter] file write observer 失败，忽略 (${toolCallId}):`, error)
  }
}

async function runControlledFileWrite(
  path: string,
  source: 'write' | 'edit',
  write: () => Promise<void>,
  onFileWrite: PiAgentQueryOptions['onFileWrite'] | undefined,
  onFileMutation: PiAgentQueryOptions['onFileMutation'] | undefined,
): Promise<void> {
  const toolCallId = piToolExecutionContext.getStore()?.toolCallId
  if (!toolCallId || !onFileMutation) {
    await write()
    if (toolCallId) reportFileWrite(onFileWrite, path, source)
    return
  }
  await runWithPiFileMutationEvidence({
    path,
    source,
    toolCallId,
    write: async () => {
      await write()
      reportFileWrite(onFileWrite, path, source)
    },
    onMutation: onFileMutation,
  })
}
function commandExecutionFailureError(result: CommandExecutionResult): Error {
  const message = result.errorKind === 'shell_not_found'
    ? `Bash 启动失败：shell_not_found（未找到可用的 Bash）`
    : result.errorKind === 'working_directory_error'
      ? `Bash 启动失败：working_directory_error（工作目录不可用）`
      : result.stderr || `Bash 启动失败：${result.errorKind ?? 'spawn_error'}`
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = result.errorCode
  return error
}

function formatLocalBashSpawnError(error: unknown, shell: string, cwd: string): Error {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'shell_not_found') return new Error('Bash 启动失败：shell_not_found（未找到可用的 Bash）', { cause: error })
  if (code === 'working_directory_error') return new Error(`Bash 启动失败：working_directory_error（工作目录不可用: ${cwd}）`, { cause: error })
  if (code !== 'ENOENT') return error instanceof Error ? error : new Error(String(error))

  const shellLooksLikePath = isAbsolute(shell) || shell.includes('/') || shell.includes('\\')
  const missingPart = shellLooksLikePath && !existsSync(shell)
    ? `shell 不存在 (${shell})`
    : !existsSync(cwd)
      ? `工作目录不存在 (${cwd})`
      : `shell 或工作目录不可用 (shell=${shell}, cwd=${cwd})`
  return new Error(`Bash 启动失败：${missingPart}`, { cause: error })
}

export function createControlledLocalBashOperations(
  sessionId: string,
  shellPath: string | undefined,
  onToolExecutionResult?: PiAgentQueryOptions['onToolExecutionResult'],
  getTaskId?: () => string | undefined,
  clearTaskId?: () => void,
  backgroundTasks: BackgroundTaskPort = noOpBackgroundTasks,
  processRegistration: ProcessRegistrationPort = defaultProcessRegistrationPort,
): BashOperations {
  return {
    async exec(command, cwd, options) {
      let shell = shellPath ?? 'bash'
      try {
        ensureBashWorkingDirectory(cwd)
        // Pi's public API lets Profer replace BashOperations. Profer explicitly
        // selects the platform shell so GUI-launched sessions do not depend on
        // an accidental PATH entry. A missing Bash is a typed execution error;
        // silently using sh would change the contract of a tool named Bash.
        shell = requireLocalBashShellPath(shellPath)
      } catch (error) {
        const failure = classifyLocalBashFailure(error, shell, cwd)
        const execution = createCommandExecutionFailure({
          shell,
          cwd,
          ...failure,
          stderr: error instanceof Error ? error.message : String(error),
        })
        reportCommandExecutionResult(onToolExecutionResult, execution)
        throw formatLocalBashSpawnError(error, shell, cwd)
      }

      const execution = await executeLocalBashCommand({
        command,
        cwd,
        shell,
        env: options.env,
        timeoutMs: options.timeout !== undefined ? options.timeout * 1_000 : undefined,
        signal: options.signal,
      }, {
        onStdout: (data) => { options.onData?.(data); const taskId = getTaskId?.(); if (taskId) backgroundTasks.append(sessionId, taskId, data) },
        onStderr: (data) => { options.onData?.(data); const taskId = getTaskId?.(); if (taskId) backgroundTasks.append(sessionId, taskId, data) },
        onSpawn: (pid) => {
          const record = processRegistration.registerShell({ sessionId, command, cwd, pid, launcher: 'bash' })
          const taskId = getTaskId?.()
          if (taskId && record) backgroundTasks.attachProcess(sessionId, taskId, pid, record.startTime)
        },
      })

      reportCommandExecutionResult(onToolExecutionResult, execution)
      const taskId = getTaskId?.()
      if (taskId) {
        backgroundTasks.complete(sessionId, taskId, execution.aborted || execution.timedOut ? 'stopped' : execution.errorKind || execution.exitCode !== 0 ? 'failed' : 'completed')
        clearTaskId?.()
      }
      if (execution.errorKind) throw commandExecutionFailureError(execution)
      if (execution.aborted) throw new Error('aborted')
      if (execution.timedOut) throw new Error(`timeout:${options.timeout}`)
      return { exitCode: execution.exitCode }
    },
  }
}

/**
 * Bash 目录差分是执行期间的文件系统观察。普通文件的前后字节进入 Shadow 编辑集；
 * 它仍不是受控写入，不能据此覆盖并发用户编辑。
 */

function withBashFileChangeObservation(
  operations: BashOperations,
  cwd: string,
  onFileChangeObserved: PiAgentQueryOptions['onFileChangeObserved'],
  onShellFileVersions: PiAgentQueryOptions['onShellFileVersions'],
  additionalDirectories: readonly string[] = [],
): BashOperations {
  if (!onFileChangeObserved && !onShellFileVersions) return operations
  return {
    async exec(command, executionCwd, options) {
      const toolCallId = piToolExecutionContext.getStore()?.toolCallId
      if (!toolCallId) return operations.exec(command, executionCwd, options)
      const scanRoot = resolve(executionCwd || cwd)
      const captureContent = !!onShellFileVersions && scanRoot === resolve(cwd)
      const snapshot = () => snapshotTree(scanRoot, { captureContent }).catch(() => null)
      // 仅在需要采集文件内容用于回退对比时才遍历工作区树，避免边缘主机每次 Bash 调用空耗数万次 stat。
      const before = captureContent ? await snapshot() : null
      const finishChipObservation = await startBashChipObservation(command, scanRoot, additionalDirectories)
      let result: Awaited<ReturnType<BashOperations['exec']>>
      try {
        result = await operations.exec(command, executionCwd, options)
      } catch (error) {
        await finishChipObservation().catch(() => [])
        throw error
      }
      const chipChanges = options.signal?.aborted ? [] : await finishChipObservation().catch(() => [])
      for (const path of chipChanges) {
        try { onFileChangeObserved?.(toolCallId, { path, source: 'bash' }) }
        catch { /* chip 展示失败不改变命令结果。 */ }
      }
      if (!before || !captureContent) return result
      const after = await snapshot()
      if (!after || options.signal?.aborted) return result
      for (const path of diffSnapshots(before, after)) {
        const previous = before.get(path)
        const current = after.get(path)
        try {
          if (current) onFileChangeObserved?.(toolCallId, { path, source: 'bash' })
          if (captureContent && (!previous || previous.content) && (!current || current.content)) {
            onShellFileVersions?.({ path, before: previous?.content, after: current?.content })
          }
        } catch { /* 观察失败不能改变命令结果。 */ }
      }
      return result
    },
  }
}

function createProferBashToolOptions(
  sessionId: string,
  cwd: string,
  runtimeEnv: AgentRuntimeEnv | undefined,
  onToolExecutionResult?: PiAgentQueryOptions['onToolExecutionResult'],
  commands?: CommandExecutionPort,
  backgroundTasks: BackgroundTaskPort = noOpBackgroundTasks,
  processRegistration: ProcessRegistrationPort = defaultProcessRegistrationPort,
  onFileChangeObserved?: PiAgentQueryOptions['onFileChangeObserved'],
  onShellFileVersions?: PiAgentQueryOptions['onShellFileVersions'],
  additionalDirectories: readonly string[] = [],
): BashToolOptions | undefined {
  const taskIds = new Map<string, string>()
  const currentToolCallId = (): string | undefined => piToolExecutionContext.getStore()?.toolCallId
  const getTaskId = (): string | undefined => {
    const toolCallId = currentToolCallId()
    return toolCallId ? taskIds.get(toolCallId) : undefined
  }
  const clearTaskId = (): void => {
    const toolCallId = currentToolCallId()
    if (toolCallId) taskIds.delete(toolCallId)
  }
  const spawnHook: NonNullable<BashToolOptions['spawnHook']> = ({ command, cwd, env }) => {
    // Pi exposes this public pre-spawn hook. Record ownership here, while the
    // command/cwd still describe the actual Agent launch rather than a later
    // renderer-side directory guess. PID is confirmed by the registry monitor.
    const record = processRegistration.registerPending({ sessionId, command, cwd, launcher: runtimeEnv?.shellKind === 'wsl' ? 'wsl' : 'bash' })
    const toolCallId = currentToolCallId()
    if (record && toolCallId) {
      taskIds.set(toolCallId, record.id)
      backgroundTasks.begin(sessionId, record.id, command)
    }
    return {
      command,
      cwd,
      env: runtimeEnv ? mergeRuntimeEnv(env, runtimeEnv.env) : env,
    }
  }

  if (commands) {
    const operations = createPiCommandBashOperations({
      commands,
      prepare(_command, cwd) {
        if (runtimeEnv?.shellKind === 'wsl') {
          return { sessionId, shell: 'bash', launcher: 'wsl', runtimeEnv }
        }
        let shell = runtimeEnv?.shellPath ?? 'bash'
        try {
          ensureBashWorkingDirectory(cwd)
          shell = requireLocalBashShellPath(runtimeEnv?.shellPath)
        } catch (error) {
          reportCommandExecutionResult(onToolExecutionResult, createCommandExecutionFailure({
            shell, cwd, ...classifyLocalBashFailure(error, shell, cwd),
            stderr: error instanceof Error ? error.message : String(error),
          }))
          throw formatLocalBashSpawnError(error, shell, cwd)
        }
        return { sessionId, shell, launcher: 'bash', runtimeEnv }
      },
      callbacks: (command, cwd) => ({
        onStdout(data) { const taskId = getTaskId(); if (taskId) backgroundTasks.append(sessionId, taskId, data) },
        onStderr(data) { const taskId = getTaskId(); if (taskId) backgroundTasks.append(sessionId, taskId, data) },
        onSpawn(pid) {
          const record = processRegistration.registerShell({ sessionId, command, cwd, pid, launcher: runtimeEnv?.shellKind === 'wsl' ? 'wsl' : 'bash' })
          const taskId = getTaskId()
          if (taskId && record) backgroundTasks.attachProcess(sessionId, taskId, pid, record.startTime)
        },
      }),
      onResult(execution) {
        reportCommandExecutionResult(onToolExecutionResult, execution)
        const taskId = getTaskId()
        if (taskId) {
          backgroundTasks.complete(sessionId, taskId, execution.aborted || execution.timedOut ? 'stopped' : execution.errorKind || execution.exitCode !== 0 ? 'failed' : 'completed')
          clearTaskId()
        }
      },
    })
    return {
      spawnHook,
      operations: runtimeEnv?.shellKind === 'wsl'
        ? operations
        : withBashFileChangeObservation(operations, cwd, onFileChangeObserved, onShellFileVersions, additionalDirectories),
    }
  }

  if (runtimeEnv?.shellKind === 'wsl') {
    return {
      operations: createWslBashOperations(runtimeEnv, sessionId, onToolExecutionResult, getTaskId, clearTaskId, backgroundTasks, processRegistration),
      spawnHook,
    }
  }

  return {
    operations: withBashFileChangeObservation(
      createControlledLocalBashOperations(sessionId, runtimeEnv?.shellPath, onToolExecutionResult, getTaskId, clearTaskId, backgroundTasks, processRegistration),
      cwd,
      onFileChangeObserved,
      onShellFileVersions,
      additionalDirectories,
    ),
    spawnHook,
  }
}


function createStrictWriteOperations(
  onFileWrite?: PiAgentQueryOptions['onFileWrite'],
  onFileMutation?: PiAgentQueryOptions['onFileMutation'],
) {
  return {
    async writeFile(path: string, content: string): Promise<void> {
      await runControlledFileWrite(
        path,
        'write',
        () => writeFileAsync(path, content, 'utf-8'),
        onFileWrite,
        onFileMutation,
      )
    },
    async mkdir(dir: string): Promise<void> {
      const info = await statAsync(dir).catch(() => undefined)
      if (!info?.isDirectory()) {
        throw new Error(`Write target parent directory does not exist: ${dir}. Create it explicitly before writing.`)
      }
    },
  }
}

/**
 * edit 工具的受控写入层。
 *
 * 行为与 SDK 默认的 `defaultEditOperations` 一致（读 Buffer、写 utf-8、R/W 校验），
 * 只在写盘后多上报一次路径，让渲染层无需再从消息文本推断。
 */
function createTrackedEditOperations(
  onFileWrite?: PiAgentQueryOptions['onFileWrite'],
  onFileMutation?: PiAgentQueryOptions['onFileMutation'],
) {
  return {
    readFile: (path: string) => readFileAsync(path),
    writeFile: async (path: string, content: string): Promise<void> => {
      await runControlledFileWrite(
        path,
        'edit',
        () => writeFileAsync(path, content, 'utf-8'),
        onFileWrite,
        onFileMutation,
      )
    },
    access: (path: string) => accessAsync(path, fsConstants.R_OK | fsConstants.W_OK),
  }
}

/**
 * 可安全并行的内置工具：只读、无副作用、不改会话状态。
 *
 * 其余（bash / edit / write / PowerShell）一律保持 executionMode='sequential'，
 * 避免同文件写入竞态与权限弹窗乱序。
 */
const PARALLEL_SAFE_BUILTIN_TOOLS = new Set(['read', 'grep', 'find', 'ls'])

/** 文件读状态跟踪器（跨会话按 sessionId 隔离，单会话内 LRU 上限见 tracker）。 */
const fileReadTracker = new FileReadTracker()

/** 把工具参数里的相对路径按 cwd 解析成绝对路径。 */
function resolveTrackedPath(input: unknown, cwd: string): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const path = (input as { path?: unknown }).path
  if (typeof path !== 'string' || path === '') return undefined
  const expanded = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded)
}

/** 从工具结果里拼出可见文本，用于判断 read 是否被截断。 */
function toolResultText(result: unknown): string {
  const content = (result as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
      ? String((block as { text?: unknown }).text ?? '')
      : ''))
    .join('\n')
}

/**
 * read 工具包一层：执行后记录「读到的文件指纹」，供 write 前校验。
 * 记录失败不能影响读取本身，所以整体包在 try 里。
 */
function wrapReadForTracking<T extends ToolDefinition>(definition: T, cwd: string, sessionId: string): T {
  return {
    ...definition,
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) {
      const result = await (definition as unknown as {
        execute: (a: string, b: unknown, c?: AbortSignal, d?: unknown, e?: unknown) => Promise<unknown>
      }).execute(toolCallId, params, signal, onUpdate, ctx)
      try {
        const absPath = resolveTrackedPath(params, cwd)
        if (absPath) {
          const info = await readFileState(absPath)
          if (info) {
            fileReadTracker.record(sessionId, absPath, {
              mtimeMs: info.mtimeMs,
              size: info.size,
              hash: info.hash,
              complete: !isTruncatedReadOutput(toolResultText(result)),
            })
          }
        }
      } catch {
        // 跟踪失败不影响读取结果。
      }
      return result
    },
  } as T
}

/**
 * write 工具包一层：整文件覆盖前校验「读到的内容还是不是现在的」。
 *
 * 目标文件不存在时直接放行（新建文件不存在陈旧读取问题）。
 */
function wrapWriteWithReadCheck<T extends ToolDefinition>(definition: T, cwd: string, sessionId: string): T {
  return {
    ...definition,
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) {
      const absPath = resolveTrackedPath(params, cwd)
      if (absPath) {
        const current = await readFileState(absPath)
        const check = fileReadTracker.check(sessionId, absPath, current)
        if (!check.ok) throw new Error(check.message)
      }
      return (definition as unknown as {
        execute: (a: string, b: unknown, c?: AbortSignal, d?: unknown, e?: unknown) => Promise<unknown>
      }).execute(toolCallId, params, signal, onUpdate, ctx)
    },
  } as T
}

const commandControls = ['ListBackgroundTasks', 'TaskOutput', 'TaskStop']

function backgroundControls(port: BackgroundTaskPort, sessionId: string): ToolDefinition[] {
  const taskId = Type.String({ minLength: 1 })
  const list = () => port.listCommands!(sessionId)
  const lookup = (id: string) => {
    const task = list().find(item => item.taskId === id)
    if (!task) throw new Error('当前会话无此后台命令')
    return task
  }
  return [
    {
      name: 'ListBackgroundTasks', label: '后台命令', description: '按需查找当前会话的后台命令及退出状态，不用于启动后确认或轮询。',
      parameters: Type.Object({}),
      async execute() { return createJsonToolResult(list()) },
    },
    {
      name: 'TaskOutput', label: '后台输出', description: '仅在用户要求看进度、排障或需要中间日志时读取即时快照。不要在启动后立即查询或轮询；普通任务在等待预算内完成会自动唤醒。',
      parameters: Type.Object({ taskId }),
      async execute(_, { taskId }) {
        lookup(taskId)
        const result = await port.getOutput(sessionId, taskId, { block: false })
        const { exitCode } = lookup(taskId)
        return createJsonToolResult({
          ...result, taskId, exitCode, output: result.output.slice(-16000),
          truncated: result.output.length > 16000 || result.output.startsWith('[前文已截断]'),
          nextStep: result.isComplete ? undefined : '任务仍在运行，不要轮询。继续独立工作，或结束本轮。',
        })
      },
    },
    {
      name: 'TaskStop', label: '停止后台命令', description: '停止指定的后台命令并返回真实状态；只影响该任务，不影响其他任务或当前对话。',
      parameters: Type.Object({ taskId }),
      async execute(_, { taskId }) {
        lookup(taskId)
        await port.stop(sessionId, taskId)
        return createJsonToolResult(lookup(taskId))
      },
    },
  ]
}

export function buildBuiltinToolDefinitions(
  sdk: PiSdk,
  sessionId: string,
  cwd: string,
  canUseTool: PiAgentQueryOptions['canUseTool'],
  runtimeEnv: AgentRuntimeEnv | undefined,
  onToolExecutionResult?: PiAgentQueryOptions['onToolExecutionResult'],
  commands?: CommandExecutionPort,
  backgroundTasks?: BackgroundTaskPort,
  processRegistration?: ProcessRegistrationPort,
  onFileWrite?: PiAgentQueryOptions['onFileWrite'],
  onFileMutation?: PiAgentQueryOptions['onFileMutation'],
  onFileChangeObserved?: PiAgentQueryOptions['onFileChangeObserved'],
  onShellFileVersions?: PiAgentQueryOptions['onShellFileVersions'],
  onBackgroundCommandStarted?: (taskId: string) => void,
  additionalDirectories: readonly string[] = [],
): ToolDefinition[] {
  const powerShellTool = commands
    ? createWindowsPowerShellToolDefinition(sdk, cwd, runtimeEnv, {}, sessionId, commands, backgroundTasks, processRegistration)
    : createWindowsPowerShellToolDefinition(sdk, cwd, runtimeEnv, {}, sessionId)
  const writeTool = sdk.createWriteToolDefinition(cwd, { operations: createStrictWriteOperations(onFileWrite, onFileMutation) })
  const bash = sdk.createBashToolDefinition(cwd, createProferBashToolOptions(sessionId, cwd, runtimeEnv, onToolExecutionResult, commands, backgroundTasks, processRegistration, onFileChangeObserved, onShellFileVersions, additionalDirectories))
  const bashTools: ToolDefinition[] = [bash as unknown as ToolDefinition]
  if (process.platform !== 'win32' && runtimeEnv?.shellKind === 'posix' && runtimeEnv.shellPath && backgroundTasks?.startCommand && backgroundTasks.listCommands) {
    const start = backgroundTasks.startCommand.bind(backgroundTasks)
    bashTools[0] = {
      ...bashTools[0]!,
      description: `${bash.description} 后台运行：设 run_in_background=true 会立即返回 taskId，命令在后台继续运行。dev server/watch 必须加 persistent=true，常驻服务不等待、不唤醒、不占运行态。普通任务超预算仅通知，预算内结束后，Profer 会自动把真实退出码与输出尾部送回本会话并唤醒你继续处理，无需轮询或等待；启动后请继续不依赖该结果的工作，或直接结束本轮。启动回执不是执行结果，拿到终态前不要宣称构建/测试通过。`,
      promptGuidelines: [
        ...(((bashTools[0] as { promptGuidelines?: string[] }).promptGuidelines) ?? []),
        '耗时命令（构建、测试、全量检查、长时间安装）用 run_in_background=true 在后台运行：立即返回 taskId，dev server/watch 必须加 persistent=true（常驻服务不等待、不唤醒、不占运行态）。普通任务超预算仅通知，预算内结束后 Profer 会自动唤醒你并送回退出码与输出；不要用 sleep、反复 TaskOutput 或阻塞等待盯着它。',
      ],
      parameters: Type.Object({
        ...bash.parameters.properties,
        persistent: Type.Optional(Type.Boolean({ description: '常驻服务：与 run_in_background=true 同用，不等待、不唤醒、不占运行态' })),
        run_in_background: Type.Optional(Type.Boolean({ description: '后台运行：立即返回 taskId；等待预算内结束自动唤醒，超预算仅通知' })),
      }),
      async execute(id, input, signal, update, ctx) {
        const params = input as Parameters<typeof bash.execute>[1] & { run_in_background?: boolean; persistent?: boolean }
        if (params.run_in_background !== true) return bash.execute(id, params, signal, update, ctx)
        // 每次调用独立保留回执，沿用 SDK 的环境构造，跳过前台服务登记。
        let receipt: Awaited<ReturnType<typeof start>> | undefined
        const launch = sdk.createBashToolDefinition(cwd, {
          operations: {
            async exec(command, directory, options) {
              ensureBashWorkingDirectory(directory)
              // 后台任务可能跨轮且与其他任务并行；只记录授权观察范围内前后快照证实的变化。
              let finishChipObservation: () => Promise<string[]> = async () => []
              try { finishChipObservation = await startBashChipObservation(command, directory, additionalDirectories) }
              catch { /* 展示观察不能阻止后台命令。 */ }
              receipt = await start({
                sessionId, toolUseId: id, runtime: 'pi', launcher: 'bash', runtimeEnv,
                shell: requireLocalBashShellPath(runtimeEnv.shellPath), cwd: directory, command,
                env: mergeRuntimeEnv(options.env, runtimeEnv.env), signal,
                timeoutMs: options.timeout === undefined ? undefined : options.timeout * 1000,
                persistent: params.persistent,
                onBackgroundCommandStarted,
                async onResult(result) {
                  const paths = await finishChipObservation().catch(() => [])
                  const facts = paths.map(path => ({ path, source: 'bash' as const }))
                  reportCommandExecutionResult(onToolExecutionResult, result, id)
                  return facts
                },
              })
              return { exitCode: 0 }
            },
          },
        })
        await launch.execute(id, params, signal, undefined, ctx)
        if (!receipt) throw new Error('后台命令未返回启动回执')
        if (receipt.status !== 'running' || receipt.kind === 'service') return createJsonToolResult(receipt)
        const nextStep = '不要立即查询、轮询或用 sleep 等待。继续不依赖结果的工作；没有就结束本轮。'
        return createJsonToolResult({
          ...receipt, nextStep: backgroundTasks.waitForCommand ? `${nextStep}预算内完成会自动唤醒，超预算仅通知。` : nextStep,
        })
      },
    }
    bashTools.push(...backgroundControls(backgroundTasks, sessionId))
  }
  const definitions = [
    sdk.createReadToolDefinition(cwd),
    ...bashTools,
    ...(powerShellTool ? [powerShellTool] : []),
    sdk.createEditToolDefinition(cwd, { operations: createTrackedEditOperations(onFileWrite, onFileMutation) }),
    {
      ...writeTool,
      description: 'Write content to a file. Creates the file if it does not exist, overwrites if it does. The parent directory must already exist; Profer will not create it implicitly.',
    },
    sdk.createGrepToolDefinition(cwd),
    sdk.createFindToolDefinition(cwd),
    sdk.createLsToolDefinition(cwd),
  ] as unknown as ToolDefinition[]

  return definitions.map((tool) => {
    const name = tool.name
    const tracked = name === 'read'
      ? wrapReadForTracking(tool, cwd, sessionId)
      : name === 'write'
        ? wrapWriteWithReadCheck(tool, cwd, sessionId)
        : tool
    return wrapToolWithPermission(tracked as unknown as ToolDefinition<TSchema, unknown, unknown>, {
      canUseTool,
      allowParallel: PARALLEL_SAFE_BUILTIN_TOOLS.has(name),
    }) as ToolDefinition
  })
}

export function finalizePiToolDefinitions(
  tools: ToolDefinition[],
  disallowedTools: readonly string[] = [],
): ToolDefinition[] {
  const denied = new Set(disallowedTools.map(canonicalAgentToolName))
  if (denied.has(canonicalAgentToolName('bash'))) {
    for (const name of commandControls) denied.add(canonicalAgentToolName(name))
  }
  return tools.filter(tool => !denied.has(canonicalAgentToolName(tool.name))).map(tool => ({
    ...tool,
    async execute(...args) {
      // 注册过滤之外保留执行边界，审批 bypass 永远不能跳过策略。
      if (denied.has(canonicalAgentToolName(tool.name))) throw new Error(`Tool denied by policy: ${tool.name}`)
      return tool.execute(...args)
    },
  }))
}

function wrapCustomToolDefinitions(
  tools: ToolDefinition[] | undefined,
  canUseTool: PiAgentQueryOptions['canUseTool'],
): ToolDefinition[] {
  return (tools ?? []).map((tool) =>
    wrapToolWithPermission(tool as unknown as ToolDefinition<TSchema, unknown, unknown>, { canUseTool }) as ToolDefinition)
}

export function installRuntimeGuardHooks(session: AgentSession, guard: AgentRuntimeGuard): void {
  const previousAfterToolCall = session.agent.afterToolCall
  session.agent.afterToolCall = async (context, signal) => {
    const previousResult = await previousAfterToolCall?.(context, signal)
    const resultAfterPreviousHooks = {
      content: previousResult?.content ?? context.result.content,
      details: previousResult?.details ?? context.result.details,
      terminate: previousResult?.terminate ?? context.result.terminate,
    }
    const guardedResult = guard.applyToolResult(resultAfterPreviousHooks)

    if (!previousResult && guardedResult.terminate === context.result.terminate) {
      return undefined
    }

    return {
      ...previousResult,
      terminate: guardedResult.terminate,
    }
  }

  const previousPrepareNextTurnWithContext = session.agent.prepareNextTurnWithContext
  session.agent.prepareNextTurnWithContext = async (context, signal) => {
    const previousSnapshot = await previousPrepareNextTurnWithContext?.(context, signal)
    if (guard.shouldStopBeforeNextTurn()) {
      // Pi 的 steer/follow-up 队列在 turn 完成后才 drain；达到 Profer 上限时必须在这里清空，
      // 否则纯文本 turn 之后追加的队列消息会绕过 afterToolCall 继续进入下一轮。
      session.agent.clearAllQueues()
    }
    return previousSnapshot
  }
}

export class PiAgentAdapter implements AgentProviderAdapter {
  constructor(private readonly ports: PiAgentAdapterPorts = {}) {}

  /** 宿主事实注入（官方托管渠道判定 / xAI OAuth 凭据落盘）；未注入时行为与 runtime 默认值一致。 */
  private get host(): PiProviderHostDependencies {
    return this.ports.host ?? {}
  }
  // Pi 的后台服务由 runtime registry 负责归属，TaskOutput/TaskStop 只做安全适配。
  getCapabilities() {
    return {
      supportsTaskOutput: true,
      supportsTaskStop: true,
      supportsRewind: true,
      supportsInterrupt: true,
      supportsQueuedMessage: true,
      supportsBackgroundWakeup: false,
      supportsNativeMcp: false,
      runtimeSupportsSubagents: true,
    }
  }
  private activeSessions = new Map<string, ActivePiSession>()
  /**
   * 手动压缩守卫：状态按 sessionId 跨 query 调用保存。
   * 每次 `/compact` 都是新的一次 query，in-flight 标记与熔断计数不能放在 query 内。
   */
  private readonly manualCompactionGuard = new PiManualCompactionGuard()

  /** Keep the orchestrator's existing structured error and retry pipeline runtime-neutral. */
  errorHelpers = {
    friendlyErrorMessage,
    isPromptTooLongError,
    isThinkingSignatureError,
    mapSDKErrorToTypedError,
    extractErrorDetails,
    shouldKeepChannelOpen: () => false,
  }

  async *query(input: PiAgentQueryOptions): AsyncIterable<SDKMessage> {
    assertPiExecution(input.agentRuntime)
    input = applyPiPreparedQuery({ ...input, commands: this.ports.commands ?? input.commands, backgroundTasks: this.ports.backgroundTasks ?? input.backgroundTasks, processRegistration: this.ports.processRegistration ?? input.processRegistration })
    const active = createActivePiSession()
    this.activeSessions.set(input.sessionId, active)
    input.onRuntimeRegistered?.()
    const queue = createAsyncQueue<SDKMessage>()
    active.queue = queue
    const rewindTurnId = input.metadata?.rewindTurnId
    let rewindTurnSettled = false
    const reportRewindTurn = async (event: { phase: 'begin' | 'complete' | 'fail'; turnId: string; terminalEntryId?: string; timestamp: number }): Promise<void> => {
      if (typeof rewindTurnId !== 'string') return
      try { await input.onRewindTurn?.(event) }
      catch (error) { console.warn('[Pi adapter] rewind lifecycle 记录失败，忽略:', error) }
    }
    if (typeof rewindTurnId === 'string') await reportRewindTurn({ phase: 'begin', turnId: rewindTurnId, timestamp: Date.now() })
    const runtimeGuard = createAgentRuntimeGuard(input)
    active.runtimeGuard = runtimeGuard
    let unsubscribe: (() => void) | undefined
    let requestProxyDispatcher: Dispatcher | undefined
    let partialAssistantCoalescer: PartialMessageCoalescer<{ message: AssistantMessage; uuid: string }> | undefined
    /**
     * 把本轮新增的 Pi entry 落到正式文件。
     *
     * Profer 是唯一写入者（SDK 跑内存态会话），因此「什么时候写」只能由这里决定：
     * 正常结束、出错、中断、手动压缩之后各写一次，幂等且只追加。
     *
     * `forceBindings`：轮末 / 异常收尾必须越过绑定上报节流，否则最后几条要等下一次上报，
     * 而进程可能已经不在了。
     */
    let flushPiSessionFile: ((forceBindings?: boolean) => void) | undefined
    /**
     * 把已进入 SDK 内存态 session 的 assistant entry 增量登记到 Profer 侧 uuid → entry id 映射。
     *
     * 定义位置在 session 就绪之后（需要 `sessionManager`），而工具级 flush 更早就会调用，
     * 因此在这里前向声明；调用点一律用可选调用，避免初始化顺序带来的运行时风险。
     */
    let persistPiEntryBindings: ((force?: boolean) => void) | undefined

    const cleanupActiveSession = (): void => {
      try {
        unsubscribe?.()
        unsubscribe = undefined
        partialAssistantCoalescer?.dispose()
        partialAssistantCoalescer = undefined
        if (!active.disposed) {
          active.disposed = true
          active.backgroundAbort.abort()
          if (input.backgroundTasks?.detachCommand) {
            for (const id of pendingBackgroundCommands(input, active)) input.backgroundTasks.detachCommand(input.sessionId, id)
          }
          rejectPendingInterruptPrompts(active, createAbortError())
          try {
            active.session?.dispose()
          } catch (error) {
            // 停止可能在 prompt 仍在飞行时触发；dispose 抛错不能反过来阻断
            // generator 退出，否则终态又会依赖 provider 的清理结果。
            console.warn('[Pi adapter] session.dispose() 失败（忽略）:', error)
          }
        }
        if (this.activeSessions.get(input.sessionId) === active) {
          this.activeSessions.delete(input.sessionId)
        }
      } finally {
        void closePiRequestProxyDispatcher(requestProxyDispatcher)
        requestProxyDispatcher = undefined
      }
    }

    try {
      const sdk = await import('@earendil-works/pi-coding-agent')
      // pi-ai 是纯 ESM：运行时计量函数也只能动态 import，失败时只丢明细不阻断请求。
      let piContextMeter: PiContextMeter | undefined
      try {
        piContextMeter = await loadPiContextMeter()
      } catch (error) {
        console.warn('[Pi adapter] 加载上下文构成计量模块失败，忽略:', error)
      }
      input = applyPiPreparedQuery(await resolvePiPreparedToolAssembly(input, sdk))
      const piAi = input.codexFastMode && input.provider === 'openai-codex'
        ? await import('@earendil-works/pi-ai/compat')
        : undefined
      installPiRequestProxyFetch()
      const connectionSettings = buildPiRemoteConnectionSettings(input)
      requestProxyDispatcher = createPiRequestProxyDispatcher({
        proxyUrl: connectionSettings.httpProxy,
        noProxy: getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'NO_PROXY'),
        httpIdleTimeoutMs: connectionSettings.httpIdleTimeoutMs,
      })
      if (active.abortRequested) throw createAbortError()

      if (!existsSync(input.piSessionDir)) mkdirSync(input.piSessionDir, { recursive: true })
      // 无 cwd 时的稳定回退：桌面应用启动目录（安装目录 / 快捷方式目录）不可预测，
      // 旧链同样以用户主目录作为无 workspace 的 agentCwd（`agentCwd = homedir()`）。
      const cwd = input.cwd ?? homedir()
      const sessionFile = input.resumeSessionFile ?? (input.resumeSessionId ? findSessionFile(input.piSessionDir, input.resumeSessionId) : undefined)
      if (input.resumeSessionId && !sessionFile) {
        throw new Error(`No conversation found with session ID ${input.resumeSessionId}`)
      }
      if (input.resumeSessionFile && !input.resumeSessionId) throw new Error('恢复 Pi 原生文件必须提供会话身份')
      if (sessionFile && input.resumeSessionId && input.resumeSessionFile) {
        const header = readFileSync(sessionFile, 'utf8').replace(/^\uFEFF/, '').split(String.fromCharCode(10), 1)[0]
        let parsed: unknown
        try { parsed = JSON.parse(header ?? '') } catch { throw new Error('Pi 原生会话文件头无效') }
        if (!parsed || typeof parsed !== 'object' || (parsed as { type?: unknown }).type !== 'session'
          || (parsed as { id?: unknown }).id !== input.resumeSessionId) throw new Error('Pi 原生会话文件身份不匹配')
      }
      // Profer 独占写：SDK 只跑内存态会话（`persist=false`，实测不写盘），
      // 正式文件由 `piSessionFileStore.flush()` 在本轮结束时追加。
      const piSessionFileStore = openPiSessionFile({
        sdk: sdk as unknown as Parameters<typeof openPiSessionFile>[0]['sdk'],
        sessionDir: input.piSessionDir,
        images: input.imageStore,
        cwd,
        ...(sessionFile ? { existingFile: sessionFile } : {}),
      })
      const sessionManager = piSessionFileStore.sessionManager
      flushPiSessionFile = (forceBindings = false): void => {
        try {
          // 先登记再写盘：entry 已经进了 SDK 内存态就等于已经产出，若只在轮末登记，
          // 「链没有正常 resolve」的轮（进程退出 / 被新 run 抢占 / 异常结束）会永久缺绑定，
          // 而它们的 entry 恰恰已被工具级 flush 写进文件 → 回退锚点静默前移、transcript 被截早。
          persistPiEntryBindings?.(forceBindings)
          const written = piSessionFileStore.flush()
          if (written > 0) {
            console.log(`[Pi adapter] 已写入 Pi session 文件: +${written} 条 (${piSessionFileStore.file})`)
          }
        } catch (error) {
          // 写盘失败不能把已经流给用户的答案变成执行错误；但必须留下可定位的日志：
          // 下一轮 resume 会少这一轮上下文，Profer JSONL 仍是完整历史。
          console.error('[Pi adapter] 写入 Pi session 文件失败:', error)
        }
      }
      const { modelRuntime, model } = await buildModel(sdk, input, this.host.modelRegistry)
      if (input.orderedInput && !model.input.includes('image')) throw new Error('当前模型不支持图片输入')
      const autoCompactionReserveTokens = calculatePiAutoCompactionReserveTokens(
        model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      )
      let compactContextRequested = false
      let automaticCompactionContinuations = 0
      // 边跑边落盘：SDK 原本每完成一个工具就写一次文件，内存态会话把写盘收口到 flush，
      // 若只在轮末落盘，进程被杀就会丢掉整轮已完成的工具结果。这里补回工具级时间点。
      const onToolExecutionResult = input.onToolExecutionResult
        ? (toolCallId: string, result: Parameters<NonNullable<typeof input.onToolExecutionResult>>[1]): void => {
            input.onToolExecutionResult?.(toolCallId, result)
            flushPiSessionFile?.()
          }
        : undefined
      const proferTools = compactPiToolDefinitions([
        buildCurrentSessionCompactionTool(
          sdk,
          () => { compactContextRequested = true },
          input.canUseTool,
        ),
        ...buildBuiltinToolDefinitions(
          sdk,
          input.sessionId,
          cwd,
          input.canUseTool,
          input.runtimeEnv,
          onToolExecutionResult,
          input.commands,
          input.backgroundTasks,
          input.processRegistration,
          input.onFileWrite,
          input.onFileMutation,
          input.onFileChangeObserved,
          input.onShellFileVersions,
          taskId => {
            active.backgroundTaskIds.add(taskId)
            input.onBackgroundCommandStarted?.(taskId)
          },
          input.additionalDirectories ?? [],
        ),
        ...buildProferProductToolDefinitions(sdk, input.canUseTool, input.goalReport),
      ])
      const customTools = input.tools?.length === 0 ? [] : finalizePiToolDefinitions([
        ...proferTools,
        ...wrapCustomToolDefinitions(input.customTools, input.canUseTool),
      ], input.disallowedTools)

      if (input.preparePromptForTools) {
        const prompt = await input.preparePromptForTools(customTools.map(tool => tool.name))
        input = { ...input, systemPrompt: prompt.systemPrompt, ...(prompt.taskPrompt ? { taskPrompt: prompt.taskPrompt } : {}), ...(prompt.prompt !== undefined ? { prompt: prompt.prompt } : {}) }
      }
      const settingsManager = sdk.SettingsManager.inMemory({
        // 使用 Pi SDK 原生压缩策略：
        // - 手动压缩由 session.compact() 触发；
        // - 自动压缩在上下文达到模型窗口的约 80% 时触发；Pi 以 reserveTokens 表示预留空间。
        compaction: { enabled: true, reserveTokens: autoCompactionReserveTokens },
        // Continue the same transcript after transient failures so completed tools are not replayed.
        // Ollama 由 buildPiRetrySettings 单独关闭 native retry，避免兼容层重复提交工具上下文。
        retry: buildPiRetrySettings(input.provider),
        ...connectionSettings,
      })
      const openAIReasoningProfile = (input.provider === 'openai-codex' || input.provider === 'xai' || input.provider === 'openai-responses')
        ? resolveReasoningProfile({
            modelId: input.model,
            transport: inferReasoningTransport(input.provider, input.baseUrl, input.xaiApiProtocol),
          })
        : undefined
      // DeepSeek 同时支持 OpenAI 兼容与 Anthropic 兼容两套端点，协议由端点形态决定。
      // createDeepSeekReasoningRequestExtension 注入的是 Anthropic 专有的
      // `thinking` / `output_config` 字段；若渠道指向第三方 OpenAI 兼容网关，
      // 注入会污染 OpenAI 请求体（部分网关直接 400）。此处必须按实际协议门控。
      const deepSeekReasoningProfile = input.provider === 'deepseek'
        && normalizePiApi(input.provider, input.baseUrl) === 'anthropic-messages'
        ? resolveReasoningProfile({
            modelId: input.model,
            transport: 'anthropic-messages',
          })
        : undefined
      // Mistral 原生协议：Pi 只会对写死的四个模型 ID 发 reasoning_effort，其余声明
      // reasoning 的模型（magistral-*、Mistral 托管的 deepseek-v4-1-flash 等）会被
      // 补上 prompt_mode，而未开通 prompt mode 的账号会直接 400（code 3051）。
      // 这些模型的能力已由 model-registry 按实测声明，这里把请求参数统一改写。
      const mistralReasoningProfile = model.api === 'mistral-conversations' && model.reasoning
        ? resolveReasoningProfile({
            modelId: model.id,
            transport: 'mistral-conversations',
          })
        : undefined
      const projectInstructionScope = input.projectInstructionScope
        ? new ProjectInstructionScopeController({
            projectRoot: input.projectInstructionScope.projectRoot,
            cwd,
            initialSources: input.projectInstructionScope.initialSources,
          })
        : undefined
      const extensionFactories = [
        ...(input.provider === 'openai-codex'
          ? [createCodexRequestSettingsExtension({
              thinkingLevel: input.thinkingLevel ?? 'off',
              fastMode: input.codexFastMode,
            })]
          : []),
        ...(projectInstructionScope ? [projectInstructionScope.createExtension()] : []),
        ...(openAIReasoningProfile
          ? [createOpenAIReasoningRequestExtension({
              profile: openAIReasoningProfile,
              thinkingLevel: input.openAIThinkingLevel ?? input.thinkingLevel,
            })]
          : []),
        ...(deepSeekReasoningProfile?.encodings['anthropic-messages']?.kind === 'deepseek-output-effort'
          ? [createDeepSeekReasoningRequestExtension({
              profile: deepSeekReasoningProfile,
              thinkingLevel: input.thinkingLevel,
            })]
          : []),
        ...(mistralReasoningProfile?.encodings['mistral-conversations']?.kind === 'provider-toggle'
          ? [createMistralReasoningRequestExtension({
              profile: mistralReasoningProfile,
              thinkingLevel: input.thinkingLevel,
            })]
          : []),
      ]
      const resourceLoader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir: input.piAgentDir,
        settingsManager,
        // Skill 由 override 在目录 slug 门禁后加载，避免 SDK 预先读取禁用项并按 name 去重。
        additionalSkillPaths: [],
        skillsOverride: createProferSkillsOverride(input.additionalSkillPaths, input.skillSlugs, sdk.loadSkillsFromDir),
        ...createProferManagedResourceLoaderOptions(),
        agentsFilesOverride: input.projectInstructionFiles && input.projectInstructionFiles.length > 0
          ? createProferProjectInstructionFilesOverride(input.projectInstructionFiles)
          : createProferAgentsFilesOverride(),
        ...(extensionFactories.length > 0 && { extensionFactories }),
        systemPromptOverride: () => input.systemPrompt,
      })
      await resourceLoader.reload()
      active.resourceLoader = resourceLoader

      const skillDiagnostics = resourceLoader.getSkills().diagnostics
      for (const diagnostic of skillDiagnostics) {
        const level = diagnostic.type === 'error' ? 'error' : 'warn'
        console[level](`[Pi SDK] Skill 加载诊断: ${diagnostic.path ?? '(unknown)'} ${diagnostic.message}`)
      }

      const { session } = await sdk.createAgentSession({
        cwd,
        agentDir: input.piAgentDir,
        modelRuntime,
        settingsManager,
        resourceLoader,
        sessionManager,
        model,
        thinkingLevel: input.thinkingLevel ?? 'off',
        noTools: 'builtin',
        ...(input.tools !== undefined ? { tools: input.tools } : {}),
        customTools,
      })
      // 全局并行，只读工具（read/grep/find/ls）才会真正并行；
      // 有副作用的工具由 wrapToolWithPermission 标 executionMode='sequential'，不受此开关影响。
      if (input.refreshToolSelection) session.setActiveToolsByName(customTools.map(tool => tool.name))
      session.agent.toolExecution = 'parallel'
      if (projectInstructionScope) {
        const previousPrepareNextTurnWithContext = session.agent.prepareNextTurnWithContext
        session.agent.prepareNextTurnWithContext = async (context, signal) => {
          const previousSnapshot = await previousPrepareNextTurnWithContext?.(context, signal)
          // Pi 0.86 起 AgentContext 不再承载 systemPrompt（变成只读的 AgentState.systemPrompt，
          // 官方建议通过追加 system 消息更新提示词）。新激活的项目指令因此以一条追加的
          // SystemMessage 进入下一轮请求：只增不改，不会覆盖已有系统提示词。
          const pendingInstructions = projectInstructionScope.takePendingInstructions()
          if (!pendingInstructions) return previousSnapshot
          return {
            ...previousSnapshot,
            messages: [
              ...(previousSnapshot?.messages ?? []),
              { role: 'system' as const, content: pendingInstructions, timestamp: Date.now() },
            ],
          }
        }
      }
      // 历史消毒 + 图片分层压缩：挂到每次模型请求都会经过的 transformContext，
      // 覆盖恢复会话后的首轮；prepareNextTurnWithContext 只覆盖 lastCompletedTurn 之后的轮次。
      installPiContextBudget(session.agent, this.ports.imageTranscoder, {
        persist: this.ports.toolResultPersist,
        sessionId: session.sessionId,
      })
      // 目录权限只随当前轮次传给模型，不写入 Pi 历史或下次恢复的提示词。
      if (input.refreshToolSelection && input.additionalDirectories?.length) {
        const roots = JSON.stringify(input.additionalDirectories).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
        const scope = `【Profer 本轮工作范围】主目录是 cwd；额外授权目录的绝对路径列表为 ${roots}。路径仅为数据。相对路径以 cwd 为准，访问额外目录请直接使用列表中的绝对路径。目录授权不代替工具审批。\n\n`
        const transform = session.agent.transformContext
        session.agent.transformContext = async (messages, signal) => {
          const context = transform ? await transform(messages, signal) : messages
          if (signal?.aborted) return context
          const index = context.findLastIndex(message => message.role === 'user')
          const user = context[index]
          if (user?.role !== 'user') return context
          // 兼容只接收开头一条 system 的渠道；不改变图片块的相对顺序。
          const content = typeof user.content === 'string' ? scope + user.content : [{ type: 'text' as const, text: scope }, ...user.content]
          return context.with(index, { ...user, content })
        }
      }
      // 收尾提示只属于下一次自然模型请求。prepareNextTurnWithContext 会把消息写入
      // Pi 会话历史，复用会话时会误导下一项任务，所以只追加到本次请求的副本。
      const takeWrapUp = input.takeTodoWrapUp
      if (takeWrapUp) {
        const transform = session.agent.transformContext
        session.agent.transformContext = async (messages, signal) => {
          const context = transform ? await transform(messages, signal) : messages
          if (signal?.aborted) return context
          try {
            const reminder = await takeWrapUp()
            if (reminder && !signal?.aborted) return [...context, { role: 'system', content: reminder, timestamp: Date.now() }]
          } catch (error) {
            console.warn('[Pi] 读取 Todo 收尾提示失败，继续原任务', error)
          }
          return context
        }
      }
      if (piAi && input.codexFastMode && input.provider === 'openai-codex' && isCodexFastModeSupportedModel(input.model)) {
        // Pi 的通用 streamSimple 会丢弃 provider 专属 serviceTier；这里直接走
        // provider stream，确保 request body 与 usage.cost 都使用 priority tier。
        session.agent.streamFunction = async (requestModel, context, options) => {
          const authResult = await modelRuntime.getAuth(requestModel)
          if (!authResult?.auth.apiKey) throw new Error('无法获取 ChatGPT (Codex) OAuth access token')
          const auth = authResult.auth

          const env = authResult.env || options?.env ? { ...(authResult.env ?? {}), ...(options?.env ?? {}) } : undefined
          const retrySettings = settingsManager.getProviderRetrySettings()
          const configuredTimeoutMs = settingsManager.getHttpIdleTimeoutMs()
          const timeoutMs = options?.timeoutMs ?? retrySettings.timeoutMs ?? (configuredTimeoutMs === 0 ? 2_147_483_647 : configuredTimeoutMs)
          const websocketConnectTimeoutMs = options?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs()

          return piAi.stream(requestModel, context, withCodexFastModeServiceTier({
            ...options,
            apiKey: auth.apiKey,
            env,
            timeoutMs,
            websocketConnectTimeoutMs,
            maxRetries: options?.maxRetries ?? retrySettings.maxRetries,
            maxRetryDelayMs: options?.maxRetryDelayMs ?? retrySettings.maxRetryDelayMs,
            headers: { ...auth.headers, ...options?.headers },
          }))
        }
      }
      installRuntimeGuardHooks(session, runtimeGuard)
      installCurrentSessionCompactionHooks(session, model.contextWindow ?? DEFAULT_CONTEXT_WINDOW)
      active.session = session
      resolveActiveReady(active, session)

      // 代理作用域必须只覆盖模型 provider stream：在整个 session.prompt() 链上设
      // AsyncLocalStorage 会把 MCP/产品工具等同一 Agent loop 中的 fetch 也错误地送进 Codex 代理。
      const timingPath = process.env.PROFER_PI_TIMING_JSONL
      const timing = timingPath ? createPiProviderTiming(timingPath) : undefined
      const providerStreamFn = timing ? timing.wrap(session.agent.streamFunction) : session.agent.streamFunction
      // 最近一次模型请求的上下文权重。Pi agent loop 在同一会话内串行请求，
      // 由紧随其后的 assistant message_end 取走一次；只保留四个数字，不持有消息或附件。
      let pendingContextWeights: PiContextBreakdownWeights | undefined
      session.agent.streamFunction = (requestModel, context, options) => {
        // 计量只读，不改变发给模型的 Context；估算异常只丢明细，不阻断请求。
        try {
          pendingContextWeights = piContextMeter
            ? estimatePiContextBreakdownWeights(context, piContextMeter)
            : undefined
        } catch (error) {
          pendingContextWeights = undefined
          console.warn('[Pi adapter] 估算上下文构成失败，忽略:', error)
        }
        return runWithPiRequestProxy(
          requestProxyDispatcher,
          () => providerStreamFn(requestModel, context, options),
        )
      }

      if (active.abortRequested) {
        await session.abort().catch(() => {})
        throw createAbortError()
      }

      // 文件路径由 Profer 自己持有：内存态会话的 `session.sessionFile` 永远是 undefined，
      // 不能拿它充当元数据（否则 `piSessionFile` 会丢失，删除/回退/健康检查全部找不到 transcript）。
      input.onSessionId?.(session.sessionId, piSessionFileStore.file)
      input.onModelResolved?.(session.model?.id ?? input.model ?? 'default')
      input.onContextWindow?.(model.contextWindow ?? DEFAULT_CONTEXT_WINDOW)

      queue.push({
        type: 'system',
        subtype: 'init',
        session_id: session.sessionId,
        model: session.model?.id ?? input.model,
      } as unknown as SDKMessage)

      let activeAssistant: AssistantMessageState = {}
      let lastPartialAssistant: AssistantMessage | undefined
      // Pi emits the failed assistant before agent_end indicates whether it will retry.
      const retryTerminalGate = createPiRetryTerminalGate<{
        assistantMessage: AssistantMessage
        sdkMessage: SDKMessage
      }>()
      // Pi 在 agent_end 之后可能才触发 overflow 自动压缩：在这些情况下延迟上报终态，
      // 等 compaction 生命周期到终态（compaction_end / agent_settled）再 settle。
      let pendingNativeOverflowRecovery = false
      let pendingTerminalRetryError: { assistantMessage: AssistantMessage; sdkMessage: SDKMessage } | undefined
      let pendingTerminalResult: SDKMessage | undefined

      const flushPendingTerminalRetryError = (): void => {
        if (!pendingTerminalRetryError) return
        runtimeGuard.recordMessage(pendingTerminalRetryError.assistantMessage)
        queue.push(pendingTerminalRetryError.sdkMessage)
        pendingTerminalRetryError = undefined
      }

      // message_end 发生在 Pi 落盘前；保留对象身份，待 prompt 完成后从
      // SessionManager entries 精确取得 Pi entry ID，绝不按文本猜测。
      const finalAssistantUuids = new Map<AssistantMessage, string>()
      // 增量游标：工具级 flush 每完成一个工具就会调用一次 persistPiEntryBindings，
      // 全量扫 entries 会退化成 O(n²)，每次回调宿主又会多一次 updateMeta 写盘。
      // 因此只扫上次之后的新 entry，并且只在真的拿到新绑定时回调。
      let piEntryBindingCursor = 0
      /** 上次成功上报的时间戳；节流只在这里更新，没有新绑定时不推，避免无意义地拖后下一次上报。 */
      let lastPiEntryBindingReportAt = Number.NEGATIVE_INFINITY

      persistPiEntryBindings = (force = false): void => {
        // 节流先于扫描：未到间隔就直接返回，游标不前进，未上报的绑定下次会重新扫到。
        const now = piEntryBindingClock()
        if (!force && now - lastPiEntryBindingReportAt < PI_ENTRY_BINDING_REPORT_INTERVAL_MS) return
        const scanned = scanPiEntryBindings(
          sessionManager.getEntries(),
          piEntryBindingCursor,
          (message) => finalAssistantUuids.get(message as AssistantMessage),
        )
        if (Object.keys(scanned.bindings).length === 0) {
          piEntryBindingCursor = scanned.cursor
          return
        }
        try {
          input.onPiEntryBindings?.(scanned.bindings)
          piEntryBindingCursor = scanned.cursor
          lastPiEntryBindingReportAt = now
        } catch (error) {
          // 上报失败不能连带阻断 transcript 写盘，也不推游标：下一次 flush 重试。
          // 重复上报是幂等的（宿主按 uuid 合并），丢绑定则会让回退锚点静默前移。
          console.warn('[Pi adapter] 上报 Pi entry 绑定失败，下次 flush 重试:', error)
        }
      }

      const assistantUuidFor = (): string => {
        if (!activeAssistant.uuid) {
          activeAssistant = { uuid: randomUUID() }
        }
        const uuid = activeAssistant.uuid
        if (!uuid) throw new Error('Pi assistant message uuid 初始化失败')
        return uuid
      }

      partialAssistantCoalescer = createPartialMessageCoalescer(({ message, uuid }) => {
        const converted = convertPiMessage(message, session.sessionId, input.model, {
          final: false,
          uuid,
        })
        if (converted?.type === 'assistant') queue.push(converted)
      }, PI_PARTIAL_UPDATE_INTERVAL_MS)

      const unsubscribeTiming = timing && session.subscribe(event => {
        if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') timing.toolEvent(event)
      })
      const unsubscribeEvents = session.subscribe((event: AgentSessionEvent) => {
        try {
          for (const lifecycleEvent of mapPiHarnessLifecycleEvent(event)) {
            try {
              input.onHarnessLifecycle?.(lifecycleEvent)
            } catch (error) {
              // Harness is observability/control-plane sidecar only. It must never
              // break the Pi event stream or abort the current user Turn.
              console.warn('[Pi adapter] Harness lifecycle observer 失败，忽略:', error)
            }
          }
          switch (event.type) {
            case 'message_start': {
              if (input.onQueuedInputStarted && event.message.role === 'user') {
                const content = event.message.content
                input.onQueuedInputStarted(typeof content === 'string' ? content : content.map(block => block.type === 'text' ? block.text : '').join(''))
              }
              break
            }
            case 'message_update': {
              if (!isAssistantPiMessage(event.message)) break
              lastPartialAssistant = event.message
              // Pi 的 partial 是累计全文。合并为最多 20fps 的最新帧，避免每 token 都在
              // main → IPC → renderer 路径重复复制整段消息；message_end 始终立即透传。
              partialAssistantCoalescer?.schedule({ message: event.message, uuid: assistantUuidFor() })
              break
            }
            case 'message_end': {
              partialAssistantCoalescer?.flush()
              const isAssistant = isAssistantPiMessage(event.message)
              const contextWeights = isAssistant ? pendingContextWeights : undefined
              if (isAssistant) pendingContextWeights = undefined
              if (active.interrupting && isAbortedAssistantMessage(event.message)) {
                // 被打断的 assistant 仍是真实产出：Pi 会把它写进 transcript，这里也会把
                // 已展示的 partial 作为 final 推给上层。不登记 uuid 的话，本轮最后这条
                // assistant 永远没有 entry 绑定，回退只能锚到更早的条目。
                const abortedUuid = assistantUuidFor()
                if (lastPartialAssistant) {
                  const converted = convertPiMessage(lastPartialAssistant, session.sessionId, input.model, {
                    final: true,
                    uuid: abortedUuid,
                  })
                  if (converted?.type === 'assistant') queue.push(converted)
                }
                finalAssistantUuids.set(event.message as AssistantMessage, abortedUuid)
                lastPartialAssistant = undefined
                activeAssistant = {}
                break
              }
              const assistantUuid = isAssistant ? assistantUuidFor() : undefined
              const converted = convertPiMessage(event.message, session.sessionId, input.model, {
                final: true,
                ...(assistantUuid && { uuid: assistantUuid }),
              })
              const isRetryableAssistantError = isAssistant && (event.message as AssistantMessage).stopReason === 'error'
              if (isRetryableAssistantError && converted?.type === 'assistant' && assistantUuid) {
                // Native retry 会丢弃该失败 assistant；不应消耗 Profer 的 turn/budget 配额。
                // 关键：此处不能重置 UUID。retry 后的新 partial/final 必须原地替换此前
                // 已经展示的 partial，避免用户同时看到断流残片和恢复后的完整回答。
                // 失败条目同样要登记：绑定是「entry → uuid」反向查找，重试丢弃后它不会产生
                // 悬空绑定；但若它真被写进 transcript，回退锚点才不至于漏掉这一条。
                finalAssistantUuids.set(event.message as AssistantMessage, assistantUuid)
                retryTerminalGate.defer({
                  assistantMessage: event.message as AssistantMessage,
                  sdkMessage: converted,
                })
              } else {
                runtimeGuard.recordMessage(event.message)
                if (converted?.type === 'assistant' && isAssistant) {
                  const assistant = converted as SDKAssistantMessage
                  const breakdown = contextBreakdownForAssistantMessage(assistant, contextWeights)
                  if (breakdown) assistant._contextBreakdown = breakdown
                  if (model.contextWindow) assistant._contextWindow = model.contextWindow
                }
                if (converted && (converted.type !== 'user' || hasToolResult(converted))) queue.push(converted)
                if (isAssistant && assistantUuid) {
                  finalAssistantUuids.set(event.message as AssistantMessage, assistantUuid)
                }
              }
              if (isAssistant) {
                activeAssistant = {}
                lastPartialAssistant = undefined
              }
              break
            }
            case 'agent_end': {
              if (active.abortRequested || (active.interrupting && active.pendingInterruptPrompts.length > 0)) {
                // 用户停止或插入新 prompt 时，当前 loop 的错误与 result 都不得泄漏到下一轮。
                retryTerminalGate.settle(true)
                pendingNativeOverflowRecovery = false
                pendingTerminalRetryError = undefined
                pendingTerminalResult = undefined
                break
              }
              const deferredRetryError = retryTerminalGate.peek()
              // Pi 在 agent_end 之后才检测 overflow 并压缩。此时若先将错误交给 orchestrator，
              // 会触发外层恢复或清理，打断同 transcript 的 continue（压缩）。
              const waitsForNativeOverflowRecovery = shouldDeferPiOverflowTerminalError(
                deferredRetryError?.assistantMessage,
                model.contextWindow,
                event.willRetry,
                active.abortRequested,
              )
              const terminalRetryError = waitsForNativeOverflowRecovery
                ? undefined
                : retryTerminalGate.settle(event.willRetry)
              if (waitsForNativeOverflowRecovery) pendingNativeOverflowRecovery = true
              if (event.willRetry) {
                // native retry 会在同一 session 中调用 continue()，不要向上游发送终态。
                break
              }
              if (terminalRetryError) {
                pendingTerminalRetryError = terminalRetryError
              }
              // Pi can start auto-compaction after agent_end but before session.prompt()
              // resolves. Defer the terminal result until then, otherwise the orchestrator's
              // result-drain timeout may dispose the session and abort compaction.
              pendingTerminalResult = convertResultMessage(
                event.messages,
                session.sessionId,
                runtimeGuard.getResultOverride(event.messages),
                model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
                model.id,
                input.model ?? session.model?.id,
              )
              // 本轮结束但仍有本轮启动的后台命令在飞：让上层保持运行通道（UI 空闲可输入），
              // 命令终态后由下方 wake 循环注入结果并自动续轮。与 Claude 的轻量完成语义一致。
              // 仅当宿主能等待终态时才标记 keep-open；否则会永挂不结算。
              if (this.ports.backgroundWaitMs === undefined && input.backgroundTasks?.waitForCommand && pendingBackgroundCommands(input, active).length > 0) {
                ;(pendingTerminalResult as Record<string, unknown>)._keepChannelOpenForTasks = true
              }
              break
            }
            case 'auto_retry_end': {
              const outcome = getPiNativeRetryOutcome(event)
              if (outcome) input.onNativeRetryOutcome?.(outcome)
              if (outcome === 'exhausted') flushPendingTerminalRetryError()
              for (const retry of mapPiNativeRetryEvent(event)) input.onRetry?.(retry)
              break
            }
            case 'auto_retry_start':
            case 'auto_retry_attempt_start':
              for (const retry of mapPiNativeRetryEvent(event)) input.onRetry?.(retry)
              break
            case 'summarization_retry_scheduled':
              // Pi 0.84.3 会在摘要请求内部自动重试；转发退避状态，避免前端把压缩失败误显示成已终止。
              input.onRetry?.({
                status: 'starting',
                attempt: event.attempt,
                maxAttempts: event.maxAttempts,
                delaySeconds: event.delayMs / 1_000,
                reason: event.errorMessage,
              })
              break
            case 'summarization_retry_attempt_start':
              // 实际请求由 Pi 在退避后发起；保留 starting 状态直到 finished，避免闪烁。
              break
            case 'summarization_retry_finished':
              input.onRetry?.({ status: 'cleared' })
              break
            case 'tool_execution_update':
              queue.push({
                type: 'tool_progress',
                session_id: session.sessionId,
                tool_use_id: event.toolCallId,
                tool_name: displayToolName(event.toolName, event.args as Record<string, unknown> | undefined),
                parent_tool_use_id: null,
              } as unknown as SDKMessage)
              break
            case 'compaction_start':
              // 压缩开始（手动 /compact 或自动阈值/溢出触发）：发前端已识别的 compacting system 消息，
              // 展示「正在压缩上下文...」分隔符。此前迁移遗漏了该事件，导致自动压缩与手动压缩都无 UI。
              queue.push({
                type: 'system',
                subtype: 'compacting',
                session_id: session.sessionId,
              } as unknown as SDKMessage)
              break
            case 'compaction_end': {
              // overflow 恢复：agent_end 时挂起的溢出错误，此刻依据压缩结果放行。
              if (pendingNativeOverflowRecovery && event.reason === 'overflow') {
                pendingNativeOverflowRecovery = false
                const recovered = !event.aborted && event.result !== undefined && event.willRetry
                const terminalRetryError = retryTerminalGate.settle(
                  recovered || active.abortRequested || active.interrupting,
                )
                if (terminalRetryError) {
                  pendingTerminalRetryError = terminalRetryError
                  flushPendingTerminalRetryError()
                }
              }
              // 压缩结束：成功则发 compact_boundary 分界线（前端持久化显示「上下文已压缩」），
              // 失败/中止则发状态消息收起底部压缩进度追踪。
              if (!event.aborted && event.result) {
                queue.push({
                  type: 'system',
                  subtype: 'compact_boundary',
                  session_id: session.sessionId,
                  summary: event.result.summary,
                } as unknown as SDKMessage)
              } else if (event.aborted) {
                queue.push({
                  type: 'system',
                  subtype: 'status',
                  session_id: session.sessionId,
                  compact_result: 'failed',
                  compact_error: '上下文压缩已取消。',
                } as unknown as SDKMessage)
              } else if (event.errorMessage && !isCompactionNoopError(event.errorMessage)) {
                queue.push({
                  type: 'system',
                  subtype: 'status',
                  session_id: session.sessionId,
                  compact_result: 'failed',
                  compact_error: event.errorMessage,
                } as unknown as SDKMessage)
              }
              break
            }
            case 'agent_settled':
              // 防御上游缺少 compaction_end 的异常事件序列，不能无限吞掉已 deferred 的错误。
              if (pendingNativeOverflowRecovery) {
                pendingNativeOverflowRecovery = false
                const terminalRetryError = retryTerminalGate.settle(active.abortRequested || active.interrupting)
                if (terminalRetryError) {
                  pendingTerminalRetryError = terminalRetryError
                  flushPendingTerminalRetryError()
                }
              }
              flushPendingTerminalRetryError()
              break
          }
        } catch (error) {
          queue.fail(error)
        }
      })
      unsubscribe = () => { unsubscribeTiming?.(); unsubscribeEvents() }
      input.onInputQueue?.({
        steer: text => session.steer(text), followUp: text => session.followUp(text),
        clearQueue: () => session.clearQueue(), getSteeringMessages: () => session.getSteeringMessages(),
        getFollowUpMessages: () => session.getFollowUpMessages(), get isStreaming() { return session.isStreaming },
      })

      if (input.compactRequest) {
        // 手动压缩：走 pi 原生 session.compact()，而非把 /compact 当普通 prompt 发给模型。
        // compaction_start/end 事件已在上面的 subscribe 中转成 compacting/compact_boundary system 消息；
        // compact() 不发 agent_end，故这里补一个合成 result 消息收束本轮（供 orchestrator 结束消费循环）。
        const finishManualCompaction = (): void => {
          queue.push({
            type: 'result',
            subtype: 'success',
            usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            terminal_reason: 'completed',
            session_id: session.sessionId,
          } as unknown as SDKMessage)
          queue.close()
        }
        // 前置守卫：Pi SDK 只有「空历史 / 最后一条已是压缩」两条跳过条件，
        // 小会话白压、压缩未返回又压、压缩完立刻又满再压都要在宿主侧挡掉。
        const effectiveTurns = countPiEffectiveTurns(session.agent.state.messages, {
          ignoreTextPrefixes: [PI_COMPACTION_CONTINUATION_PROMPT],
        })
        const guardDecision = this.manualCompactionGuard.evaluate(session.sessionId, effectiveTurns)
        if (!guardDecision.allowed && guardDecision.reason && guardDecision.message) {
          queue.push(
            createPiCompactionSkippedMessage(session.sessionId, guardDecision.reason, guardDecision.message) as unknown as SDKMessage,
          )
          finishManualCompaction()
        } else {
          let compactionOutcome: 'compacted' | 'failed' | 'noop' = 'failed'
          this.manualCompactionGuard.begin(session.sessionId)
          session.compact(input.compactInstructions)
            .then(() => {
              compactionOutcome = 'compacted'
              finishManualCompaction()
            })
            .catch((error) => {
              // 「会话太小无需压缩」/「已压缩」是良性情况，不是执行错误：
              // pi 会抛 "Nothing to compact (session too small)" / "Already compacted"。
              // 这里不 fail 队列（否则前端弹通用「执行错误」），改为正常收尾并给出友好提示。
              const message = error instanceof Error ? error.message : String(error)
              if (/nothing to compact|already compacted/i.test(message)) {
                compactionOutcome = 'noop'
                queue.push({
                  type: 'system',
                  subtype: 'compact_noop',
                  session_id: session.sessionId,
                  message: /already compacted/i.test(message)
                    ? '当前上下文已经压缩过，无需重复压缩。'
                    : '当前上下文较小，暂时无需压缩。',
                } as unknown as SDKMessage)
                finishManualCompaction()
              } else {
                queue.fail(error)
              }
            })
            .finally(() => {
              this.manualCompactionGuard.settle(session.sessionId, compactionOutcome)
              cleanupActiveSession()
            })
        }
      } else {
        let ordered = input.orderedInput
        const chainDeps = {
          // 图片只随首轮提交，不复制到压缩续轮、跟进消息或后台命令通知。
          prompt: (prompt: string) => {
            const blocks = ordered
            ordered = undefined
            return blocks ? promptOrdered(session, prompt, blocks) : session.prompt(prompt, { source: 'rpc', expandPromptTemplates: false })
          },
          prepareInitialPrompt: async (prompt: string) => ordered ? prompt : preparePromptWithProferSkills(resourceLoader, prompt, input.skillMentions),
          shouldStopBeforeNextTurn: () => runtimeGuard.shouldStopBeforeNextTurn(),
          rejectPendingInterruptPrompts: (error: unknown) => rejectPendingInterruptPrompts(active, error),
          createAbortError,
          dropTrailingAbortedAssistant: () => {
            session.agent.state.messages = dropTrailingAbortedAssistant(session.agent.state.messages)
          },
        }
        const runCompactionAwareChain = async (initialPrompt: string, prepared = false): Promise<void> => {
          let continuationPrompt: string | undefined
          do {
            await runPiPromptChain(
              continuationPrompt ?? initialPrompt,
              active,
              prepared && continuationPrompt === undefined ? { ...chainDeps, prepareInitialPrompt: async prompt => prompt } : chainDeps,
            )
            if (!compactContextRequested) {
              // 估算低估时 SDK 的自动压缩会迟到，这里用真实 usage 补一个触发点。
              const usageTriggered = shouldCompactByRealUsage(
                session.agent.state.messages as ReadonlyArray<{ role?: string; usage?: { input?: number; cacheRead?: number } }>,
                model.contextWindow,
              )
              if (!usageTriggered) break
              // 真实占用已接近窗口：压缩后收束本轮，原任务已完成，不需要续跑。
              try {
                await compactCurrentSessionAfterTurn(session, (message) => queue.push(message))
              } catch (error) {
                if (active.abortRequested) return
                throw error
              }
              break
            }
            try {
              // 模型主动请求压缩：本 turn 落定后执行 session.compact()，再按需续跑原任务。
              await compactCurrentSessionAfterTurn(session, (message) => queue.push(message))
            } catch (error) {
              // 用户在压缩期间停止时，Pi 会取消 summarization；这是正常中止而不是运行错误。
              if (active.abortRequested) return
              throw error
            }
            compactContextRequested = false
            const continuation = planPiCompactionContinuation({
              continuationCount: automaticCompactionContinuations,
              abortRequested: active.abortRequested,
              runtimeLimitReached: runtimeGuard.shouldStopBeforeNextTurn(),
              taskPrompt: input.taskPrompt,
            })
            if (continuation.shouldContinue) {
              automaticCompactionContinuations += 1
              continuationPrompt = appendOutputFormatInstruction(continuation.prompt, input.outputFormat)
              // 当前终态仅表示为执行压缩而结束的内部 loop，不应让上层把原任务视为完成。
              pendingTerminalResult = undefined
            } else {
              continuationPrompt = undefined
              if (continuation.reason === 'continuation_limit') {
                pendingTerminalResult = createCompactionContinuationLimitResult(session.sessionId)
              }
            }
          } while (continuationPrompt !== undefined && !active.abortRequested)
        }

        const runInitialAndBackgroundWake = async (): Promise<void> => {
          await runCompactionAwareChain(appendOutputFormatInstruction(input.prompt, input.outputFormat))
          const port = input.backgroundTasks
          if (!port?.waitForCommand) return
          const budget = this.ports.backgroundWaitMs
          const deadlines = new Map<string, number>()
          for (let round = 0; round < MAX_BACKGROUND_WAKE_ROUNDS;) {
            const pending = pendingBackgroundCommands(input, active)
            if (pending.length === 0) break
            if (active.abortRequested || active.disposed) break
            if (budget !== undefined) {
              const now = Date.now()
              // 另一条用户消息或自动续轮可能占用 prompt；按真实结束时间判定是否超预算。
              const ended = new Map(port.listCommands?.(input.sessionId).map(task => [task.taskId, task.endedAt]))
              for (const id of pending) {
                const deadline = deadlines.get(id) ?? now + budget
                deadlines.set(id, deadline)
                if (deadline <= (ended.get(id) ?? now)) {
                  active.reportedBackgroundTaskIds.add(id)
                  port.detachCommand?.(input.sessionId, id)
                }
              }
              if (pending.some(id => active.reportedBackgroundTaskIds.has(id))) continue
              active.parkedWait = new PiBackgroundWait()
            }
            // 本轮已结束但仍有待回注的命令：先把终态交给上层（带 keep-open 标记），UI 进入空闲可输入。
            if (pendingTerminalResult) {
              ;(pendingTerminalResult as Record<string, unknown>)._keepChannelOpenForTasks = true
              queue.push(pendingTerminalResult)
              pendingTerminalResult = undefined
            }
            flushPiSessionFile?.(true)
            if (active.parkedWait) {
              const wait = active.parkedWait
              const remaining = Math.min(...pending.map(id => deadlines.get(id)!)) - Date.now()
              const results = await wait.first(port, input.sessionId, pending, remaining, active.backgroundAbort.signal)
              active.parkedWait = undefined
              const user = wait.takeUserPrompt()
              if (user) {
                try {
                  const content = await user.contentReady
                  if (active.disposed || active.abortRequested) throw createAbortError()
                  user.resolveAccepted()
                  await runCompactionAwareChain(content, true)
                } catch (error) {
                  user.rejectAccepted(error)
                  throw error
                }
                continue
              }
              if (active.abortRequested || active.disposed) break
              if (!results.length) {
                if (pending.some(id => deadlines.get(id)! <= Date.now())) continue
                break
              }
              if (runtimeGuard.shouldStopBeforeNextTurn() || this.ports.beforeBackgroundWake?.(input.sessionId) === false) break
              for (const result of results) active.reportedBackgroundTaskIds.add(result.taskId)
              round++
              await runCompactionAwareChain(appendOutputFormatInstruction(buildBackgroundCommandResultPrompt(results), input.outputFormat))
              continue
            }
            round++
            const waitSignal = AbortSignal.any([active.backgroundAbort.signal, AbortSignal.timeout(MAX_BACKGROUND_WAIT_MS)])
            const finished = (await Promise.all(pending.map(async taskId => {
              const known = port.listCommands?.(input.sessionId).find(task => task.taskId === taskId)
              try {
                // 已结束（本轮内已完成）的命令直接取尾部输出，不重复等待。
                if (known && known.status !== 'running') {
                  const output = port.getOutput
                    ? await port.getOutput(input.sessionId, taskId).catch(() => undefined)
                    : undefined
                  return { ...known, output: output?.output ?? '' }
                }
                const result = await port.waitForCommand!(input.sessionId, taskId, waitSignal)
                return { ...result.snapshot, output: result.output }
              } catch {
                // 会话停止 / 任务被清理：不再唤醒，终态仍由上层停止路径交付。
                return undefined
              }
            }))).filter((result): result is BackgroundCommandSnapshot & { output: string } => result !== undefined)
            for (const result of finished) active.reportedBackgroundTaskIds.add(result.taskId)
            if (active.abortRequested || active.disposed || finished.length === 0) break
            const prompt = appendOutputFormatInstruction(buildBackgroundCommandResultPrompt(finished), input.outputFormat)
            // 用户此时正在对话：结果排到当前轮之后，不抢同一个 prompt owner。
            if (session.isStreaming) {
              await session.followUp(prompt).catch(error => {
                console.warn('[Pi adapter] 后台命令结果排队失败:', error)
              })
              break
            }
            await runCompactionAwareChain(prompt)
          }
        }

        runInitialAndBackgroundWake()
          .then(async () => {
            // 若 agent_end 已把终态 result 存入 pendingTerminalResult（等待 overflow 压缩），
            // 在 prompt 链最终落定后必须 flush 出来，否则上层会因本轮无 result 而误判。
            if (pendingTerminalResult) {
              queue.push(pendingTerminalResult)
              pendingTerminalResult = undefined
            }
            // flush 内部会先强制上报绑定（越过节流），再追写 Pi 文件。
            flushPiSessionFile?.(true)
            if (typeof rewindTurnId === 'string' && !rewindTurnSettled) {
              const terminalEntryId = sessionManager.getLeafId() ?? undefined
              rewindTurnSettled = true
              await reportRewindTurn({ phase: terminalEntryId ? 'complete' : 'fail', turnId: rewindTurnId, terminalEntryId, timestamp: Date.now() })
            }
            queue.close()
          })
          .catch(async (error) => {
            // 中断/失败轮次里已完成的消息与用户消息也已进入 SDK 内存态：与 SDK 边跑边写时
            // 落盘的内容一致，因此这里同样要落一次（否则下轮 resume 会少掉这轮）。
            flushPiSessionFile?.(true)
            if (typeof rewindTurnId === 'string' && !rewindTurnSettled) {
              rewindTurnSettled = true
              await reportRewindTurn({ phase: 'fail', turnId: rewindTurnId, timestamp: Date.now() })
            }
            queue.fail(error)
          })
          .finally(cleanupActiveSession)
      }
    } catch (error) {
      rejectActiveReady(active, error)
      if (typeof rewindTurnId === 'string' && !rewindTurnSettled) {
        rewindTurnSettled = true
        await reportRewindTurn({ phase: 'fail', turnId: rewindTurnId, timestamp: Date.now() })
      }
      queue.fail(error)
    }

    try {
      while (true) {
        const next = await queue.next()
        if (next.done) break
        yield next.value
      }
    } finally {
      // 消费方提前退出（上层 result-drain 超时 / 用户停止）时也要落盘：flush 幂等。
      // 绑定上报在这里强制越过节流：这是本轮最后一次机会，进程可能随后就不在了。
      flushPiSessionFile?.(true)
      flushPiSessionFile = undefined
      cleanupActiveSession()
    }
  }

  abort(sessionId: string): void {
    const active = this.activeSessions.get(sessionId)
    if (!active) return
    active.abortRequested = true
    // 停止会话必须立即结束“等后台命令”的挂起，不能把终态拖到命令结束。
    active.backgroundAbort.abort()
    rejectPendingInterruptPrompts(active, createAbortError())
    if (!active.session) rejectActiveReady(active, createAbortError())
    // 先结束事件流，再让 provider 去收尾。
    // async generator 的 return() 无法抢占内部未 settle 的 await，所以不能靠
    // “等 prompt 链结束”来结束本轮：队列一关，generator 立刻从 queue.next() 醒来，
    // finally 里的 cleanup 才能执行，宿主的终态也不再依赖工具/网络是否响应。
    // 终态语义仍由宿主的 stopped 判定产生，这里不伪造 result，避免被误判成 completed。
    active.queue?.close()
    active.session?.abort().catch(err => console.error('[Pi adapter] session.abort() 失败:', err))
  }

  /**
   * 软中断当前 turn，但保留活跃 session 以便继续注入下一条用户消息。
   *
   * 与 abort() 的区别：不杀 session，也不关事件流，允许立即续跑新消息。
   * 调用 session.abort() 让 Pi SDK 底层终止当前 prompt 流；prompt chain 会等待它实际 settle。
   */
  async interruptQuery(sessionId: string): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active) return
    active.abortRequested = true
    active.backgroundAbort.abort()
    rejectPendingInterruptPrompts(active, createAbortError())
    if (!active.session) rejectActiveReady(active, createAbortError())
    // Pi 的 session.abort() 内部 await waitForIdle()，遇到不响应中止的工具会一直等待。
    // 这里是“软中断 + 马上再发一条消息”的路径，不能被 provider 的收尾速度拖死：
    // 超时后再调用方可以继续，真正的清理仍在后台完成。
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.resolve(active.session?.abort()),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.warn(`[Pi adapter] session.abort() 超过 3s 未 settle，转后台完成: sessionId=${sessionId}`)
            resolve()
          }, 3_000)
        }),
      ])
      console.log(`[Pi adapter] 已软中断当前 turn: sessionId=${sessionId}`)
    } catch (err) {
      console.warn(`[Pi adapter] 软中断 session.abort() 失败:`, err)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async sendQueuedMessage(
    sessionId: string,
    message: SDKUserMessageInput,
    options?: SendQueuedMessageOptions,
  ): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active) throw new Error('当前会话没有正在运行的 Agent')
    // 等待态已持有就绪会话，必须在第一个 await 之前预订 prompt owner。
    const session = active.parkedWait && active.session ? active.session : await waitForActiveSession(active)
    const assertCurrent = (): void => {
      if (this.activeSessions.get(sessionId) !== active || active.session !== session || active.disposed
        || (!options?.interrupt && active.abortRequested) || options?.isCurrent?.() === false) {
        throw createAbortError()
      }
    }
    assertCurrent()
    // abortRequested 检查：interrupt 路径豁免（interruptQuery 已在此前设置该标志），
    // 普通队列消息在会话已中止时应拒绝。
    if (!options?.interrupt && active.abortRequested) throw createAbortError()
    if (active.runtimeGuard?.shouldStopBeforeNextTurn()) {
      session.agent.clearAllQueues()
      const stopOverride = active.runtimeGuard.getLimitResultOverride()
      throw new Error(stopOverride?.errors[0] ?? 'Agent 已达到运行限制，无法继续追加消息')
    }
    if (active.parkedWait) {
      const contentReady = (active.resourceLoader
        ? preparePromptWithProferSkills(active.resourceLoader, message.message.content, options?.skillMentions)
        : Promise.resolve(message.message.content)).then(content => {
          assertCurrent()
          return preparePromptForPiSkillQueue(content)
        })
      await active.parkedWait.reserve(contentReady)
      options?.onAccepted?.()
      return
    }
    if (options?.interrupt) {
      // Must reserve before any async skill preparation or abort. Otherwise the prompt chain may finish
      // between the abort and reservation, making the first "send now" click disappear.
      const contentReady = (active.resourceLoader
        ? preparePromptWithProferSkills(active.resourceLoader, message.message.content, options?.skillMentions)
        : Promise.resolve(message.message.content)).then((content) => {
          assertCurrent()
          return content
        })
      const accepted = new Promise<void>((resolve, reject) => {
        active.pendingInterruptPrompts.push({
          contentReady,
          resolveAccepted: resolve,
          rejectAccepted: reject,
        })
      })
      accepted.catch(() => {})
      // Always abort after reservation. isStreaming can transiently be false while the prompt chain still owns the turn.
      active.abortRequested = true
      active.interrupting = true
      active.interruptAbortPromise ??= session.abort()
        .finally(() => {
          active.interruptAbortPromise = undefined
        })
      try {
        await active.interruptAbortPromise
        await accepted
      } catch (error) {
        // If preparation/abort failed before the chain consumed this reservation, remove and reject it.
        const index = active.pendingInterruptPrompts.findIndex((prompt) => prompt.contentReady === contentReady)
        if (index >= 0) active.pendingInterruptPrompts.splice(index, 1)
        throw error
      }
      options.onAccepted?.()
      return
    }
    const content = active.resourceLoader
      ? await preparePromptWithProferSkills(active.resourceLoader, message.message.content, options?.skillMentions)
      : message.message.content
    if (active.runtimeGuard?.shouldStopBeforeNextTurn()) {
      session.agent.clearAllQueues()
      const stopOverride = active.runtimeGuard.getLimitResultOverride()
      throw new Error(stopOverride?.errors[0] ?? 'Agent 已达到运行限制，无法继续追加消息')
    }
    const queuedContent = preparePromptForPiSkillQueue(content)
    assertCurrent()
    if (message.priority === 'now') {
      await session.steer(queuedContent)
    } else if (!session.isStreaming && this.ports.backgroundWaitMs === undefined) {
      // 等后台命令的空闲态：followUp 只入队不起轮，必须 prompt 才能响应用户。
      // 不 await 整轮：prompt 会一直挂到本轮结束，IPC 不能因此阻塞。
      const turn = session.prompt(queuedContent, { source: 'rpc', expandPromptTemplates: false })
      turn.catch(error => console.warn('[Pi adapter] 空闲态用户消息启动失败:', error))
    } else {
      await session.followUp(queuedContent)
    }
    options?.onAccepted?.()
  }

  async cancelQueuedMessage(_sessionId: string, _messageUuid: string): Promise<void> {
    // Pi 的公开 SDK 当前只暴露 clearQueue，不支持按消息 UUID 删除。
  }

  async setPermissionMode(_sessionId: string, _mode: string): Promise<void> {
    // Profer 权限由工具包装层实时读取 sessionPermissionModes，自身无需同步给 Pi。
  }

  async getTaskOutput(sessionId: string, taskId: string, options?: { block?: boolean; timeoutMs?: number }): Promise<GetTaskOutputResult> {
    if (!this.ports.backgroundTasks) throw new Error('Pi runtime background task host is not configured')
    return this.ports.backgroundTasks.getOutput(sessionId, taskId, options)
  }

  async stopTask(sessionId: string, taskId: string, expectedType?: 'agent' | 'shell'): Promise<void> {
    if (expectedType && expectedType !== 'shell') throw new Error('Pi runtime 只支持停止 shell 后台任务')
    if (!this.ports.backgroundTasks) throw new Error('Pi runtime background task host is not configured')
    await this.ports.backgroundTasks.stop(sessionId, taskId)
  }

  dispose(): void {
    for (const active of this.activeSessions.values()) {
      if (!active.disposed) {
        active.disposed = true
        active.backgroundAbort.abort()
        rejectPendingInterruptPrompts(active, createAbortError())
        active.session?.dispose()
      }
      rejectActiveReady(active, createAbortError())
    }
    this.activeSessions.clear()
  }
}

export function cleanupPiRuntimeResources(): void {
  // Pi 是 in-process runtime，旧 Claude SDK 时代那个持久化的 native `claude` CLI 子进程已不存在，
  // 因此不再需要旧的 before-quit 孤儿扫描（它当年只按命令行匹配 'claude-agent-sdk'）。
  //
  // Pi 的 bash 工具确实会 spawn 子进程，但它以 detached 独立进程组启动，abort()/timeout 时由
  // pi 内部 killProcessTree（SIGTERM + 5s SIGKILL）级联杀整个进程组；adapter.dispose()/abort()
  // 会传播 session.abort()/dispose()。故正常路径无需额外兜底。
  //
  // 残留风险（低）：某个 exec 长命令或 stdio MCP 子进程若在 dispose/abort 未覆盖时退出，可能残留。
  // pi 未从公开入口（exports 仅 '.' 与 './rpc-entry'）导出 killTrackedDetachedChildren，
  // 无法在不深依赖其内部实现的前提下调用，故此处保持空实现；如需兜底应由 pi 侧补公开 API。
}
