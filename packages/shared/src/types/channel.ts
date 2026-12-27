/**
 * 渠道（Channel）相关类型定义
 *
 * 渠道是用户配置的 AI 供应商连接，包含 API Key、模型列表等信息。
 * API Key 使用 Electron safeStorage 加密后存储在本地配置文件中。
 */

/**
 * 支持的 AI 供应商类型
 */
export type XaiCredentialMode = 'api-key' | 'oauth'

/**
 * xAI API Key 渠道的请求协议。
 *
 * - `responses`：xAI 官方推荐端点，也是历史默认值。
 * - `chat-completions`：只实现 `/chat/completions` 的第三方 Grok 中转。
 *
 * 订阅 OAuth 走 Pi 内置 xAI provider，不受该字段影响。
 */
export type XaiApiProtocol = 'responses' | 'chat-completions'

// AGENT_COMPATIBLE_PROVIDERS 从能力描述符派生（运行时依赖，单向）
import { PROVIDER_CAPABILITIES } from './provider-capability'

export type ProviderType =
  | 'anthropic'
  | 'anthropic-compatible'
  | 'openai'
  | 'openai-responses'
  | 'deepseek'
  | 'google'
  | 'kimi-api'
  | 'kimi-coding'
  | 'opencode-go-openai'
  | 'zhipu'
  | 'zhipu-coding'
  | 'zhipu-coding-team'
  | 'ark-coding-plan'
  | 'minimax'
  | 'doubao'
  | 'qwen'
  | 'qwen-anthropic'
  | 'xiaomi'
  | 'xiaomi-token-plan'
  | 'openai-codex'
  | 'xai'
  | 'ollama'
  | 'local'
  | 'custom'

/**
 * 各供应商的默认 Base URL
 */
export const PROVIDER_DEFAULT_URLS: Record<ProviderType, string> = {
  anthropic: 'https://api.anthropic.com',
  'anthropic-compatible': '',
  openai: 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com',
  google: 'https://generativelanguage.googleapis.com',
  'kimi-api': 'https://api.moonshot.cn/anthropic',
  'kimi-coding': 'https://api.kimi.com/coding/v1',
  'opencode-go-openai': 'https://opencode.ai/zen/go/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  'zhipu-coding': 'https://open.bigmodel.cn/api/anthropic',
  'zhipu-coding-team': 'https://open.bigmodel.cn/api/anthropic',
  'ark-coding-plan': 'https://ark.cn-beijing.volces.com/api/plan',
  minimax: 'https://api.minimaxi.com/anthropic',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  'qwen-anthropic': 'https://dashscope.aliyuncs.com/apps/anthropic',
  xiaomi: 'https://api.xiaomimimo.com/anthropic',
  'xiaomi-token-plan': 'https://token-plan-cn.xiaomimimo.com/anthropic',
  'openai-codex': '',
  xai: 'https://api.x.ai/v1',
  ollama: 'http://127.0.0.1:11434',
  // 本地服务端口各不相同，统一由表单预设填充，避免把某一家服务伪装成默认值。
  local: '',
  custom: ''
}

/**
 * Agent 模式使用的 Anthropic 兼容 Base URL。
 *
 * `PROVIDER_DEFAULT_URLS` 永远表示 Chat / 模型列表使用的 Base URL，
 * 这里单独维护 Agent SDK 入口，避免 DeepSeek 这类双协议供应商混用端点。
 */
export const PROVIDER_DEFAULT_AGENT_URLS: Partial<Record<ProviderType, string>> = {
  anthropic: 'https://api.anthropic.com',
  deepseek: 'https://api.deepseek.com/anthropic',
  'kimi-api': 'https://api.moonshot.cn/anthropic',
  'kimi-coding': 'https://api.kimi.com/coding/v1',
  'zhipu-coding': 'https://open.bigmodel.cn/api/anthropic',
  minimax: 'https://api.minimaxi.com/anthropic',
  xiaomi: 'https://api.xiaomimimo.com/anthropic',
  'xiaomi-token-plan': 'https://token-plan-cn.xiaomimimo.com/anthropic',
  ollama: 'http://127.0.0.1:11434',
}

/**
 * 供应商显示名称
 */
export const PROVIDER_LABELS: Record<ProviderType, string> = {
  anthropic: 'Anthropic',
  'anthropic-compatible': 'Anthropic 兼容格式',
  openai: 'OpenAI',
  'openai-responses': 'OpenAI Responses 格式',
  deepseek: 'DeepSeek',
  google: 'Google',
  'kimi-api': 'Kimi API (Anthropic 协议)',
  'kimi-coding': 'Kimi Coding Plan',
  'opencode-go-openai': 'OpenCode Go (OpenAI 协议)',
  zhipu: '智谱 AI',
  'zhipu-coding': '智谱 Coding Plan',
  'zhipu-coding-team': '智谱 Coding Plan 团队版',
  'ark-coding-plan': '火山方舟 Coding Plan',
  minimax: 'MiniMax (API&编程包)',
  doubao: '豆包',
  qwen: '通义千问',
  'qwen-anthropic': '通义千问 (Anthropic 协议)',
  xiaomi: '小米 MiMo (API)',
  'xiaomi-token-plan': '小米 MiMo Token Plan',
  'openai-codex': 'ChatGPT 订阅 (Codex)',
  xai: 'xAI / Grok',
  ollama: 'Ollama 本地模型',
  local: '本地模型（OpenAI 兼容）',
  custom: 'OpenAI 兼容格式',
}

/**
 * 支持 Claude 内核的供应商类型。
 *
 * Claude 只懂 Anthropic Messages 协议，因此集合按「原生协议是否为
 * anthropic-messages」从能力描述符（provider-capability.ts）派生，
 * 不再手工枚举。Pi 内核不受此集合限制（Pi 支持四种协议）。
 */
export const AGENT_COMPATIBLE_PROVIDERS: ReadonlySet<ProviderType> = new Set<ProviderType>(
  (Object.keys(PROVIDER_CAPABILITIES) as ProviderType[]).filter(
    (provider) => PROVIDER_CAPABILITIES[provider].isAnthropicProtocol,
  ),
)

/**
 * 判断供应商是否兼容 Claude 内核（原生协议为 anthropic-messages）。
 */
export function isAgentCompatibleProvider(provider: ProviderType): boolean {
  return AGENT_COMPATIBLE_PROVIDERS.has(provider)
}

/**
 * 本地模型服务：API Key 可以留空，空值用本地哨兵而不是空 Bearer。
 *
 * Ollama 同时提供原生目录与 Anthropic 兼容入口，单独保留；local 覆盖
 * LM Studio / Unsloth Studio / llama.cpp / vLLM 等 OpenAI 兼容的本地服务。
 */
export function isLocalModelProvider(provider: ProviderType): boolean {
  return provider === 'ollama' || provider === 'local'
}

/**
 * 本地服务的空凭据哨兵。
 *
 * 多数本地服务忽略 Authorization，但个别客户端/反代不接受空 Bearer；
 * 用固定值占位，既不发真实密钥，也不让请求头退化成 `Bearer `。
 */
export function resolveLocalModelApiKey(provider: ProviderType, apiKey: string): string {
  const trimmed = apiKey.trim()
  if (trimmed) return apiKey
  if (provider === 'ollama') return 'ollama'
  if (provider === 'local') return 'profer-local'
  return apiKey
}

/** Agent 内核标识。 */
export type AgentRuntimeMode = 'pi' | 'claude'

/**
 * 老配置缺字段时的内核推导。
 *
 * Pi 是唯一执行内核：渠道配置并启用即同时用于 Chat 与 Agent，不再按 provider
 * 或实验开关收窄资格。保留该函数只为兼容旧数据读取。
 */
export function inferAgentRuntimeModes(
  _channel: Pick<Channel, 'provider' | 'agentExperimentalEnabled'>,
): AgentRuntimeMode[] {
  return ['pi']
}

/** Chat 资格判定只需要这几个字段；代管字段可选，方便未持久化的临时对象复用。 */
export type ChatEligibilityChannel = Pick<Channel, 'provider' | 'enabled' | 'credentialMode'>
  & Partial<Pick<Channel, 'serverManaged' | 'directDataPlane' | 'id'>>
  & {
    /**
     * 渠道 DTO 可能不带 `baseUrl`：远程配对 Core 的 `/channels`（pairedChannelDisplay）会脱敏该字段。
     * 判定不能假定它一定存在。
     */
    baseUrl?: string | null
    /**
     * Core 给出的权威判定结果。
     *
     * 远程配对 Core 不下发 `baseUrl`，桌面无法本地推导，因此由持有完整配置的 Core 随 DTO 下发结果；
     * `undefined` 表示未提供（本机 Core / 桌面自有配置），此时走本地计算。
     */
    chatUnavailableReason?: ChatUnavailableReason | null
  }

/** Chat 不可用的原因；`null` 表示可以发送。 */
export type ChatUnavailableReason =
  /** 渠道已停用。 */
  | 'disabled'
  /** 订阅凭据（Codex / xAI OAuth）只有 Pi 实现，Chat 没有对应端点。 */
  | 'subscription-only'
  /** 自配渠道没填 Chat 端点（典型是只填了 Anthropic Agent 端点的 Claude-only 渠道）。 */
  | 'no-endpoint'

/**
 * 渠道是否配置了可用的 Chat 端点。
 *
 * Chat 请求直接用渠道的 `baseUrl` 拼端点（不像 Agent 会推导默认地址），所以自配渠道
 * 只要 `baseUrl` 为空就没有 Chat 能力——只勾 Claude 的渠道允许 `baseUrl` 为空，
 * 它的 `agentBaseUrl` 只服务 Agent，不能拿来发 Chat。
 *
 * 官方代管渠道豁免：它们经 Team Server Relay 转发，`baseUrl` 为空也能发送。
 * 但 `directDataPlane` 渠道绕开 Relay 直连数据面，仍然需要自己的 `baseUrl`。
 */
export function hasChatEndpoint(
  channel: { baseUrl?: string | null } & Partial<Pick<Channel, 'serverManaged' | 'directDataPlane' | 'id'>>,
): boolean {
  // 与官方渠道判定（serverManaged 或历史 newapi-* 前缀）保持一致，但直连数据面不享受豁免。
  const managedByRelay = (channel.serverManaged === true || channel.id?.startsWith('newapi-') === true)
    && channel.directDataPlane !== true
  // `baseUrl` 缺失只可能来自被脱敏的 Core DTO；正常路径（含远程 Core）由 chatUnavailableReason 短路，
  // 不会走到这里。仍保留防御，避免任何调用方把缺失字段变成渲染期异常。
  const baseUrl = typeof channel.baseUrl === 'string' ? channel.baseUrl : ''
  return managedByRelay || baseUrl.trim() !== ''
}

/**
 * Chat 不可用的原因；可用时返回 `null`。
 *
 * UI 与主进程共用这一份判定，避免「选择器能选到、发送时才失败」，
 * 也避免把「没配 Chat 端点」误报成「仅支持 Pi Agent」。
 */
export function getChatUnavailableReason(channel: ChatEligibilityChannel): ChatUnavailableReason | null {
  // Core 权威判定优先：远程配对 Core 脱敏了 baseUrl，桌面无法也不应自行推导。
  if (channel.chatUnavailableReason !== undefined) return channel.chatUnavailableReason
  if (!channel.enabled) return 'disabled'
  // 历史 xAI OAuth 标识由主进程读取时补齐。
  if (channel.provider === 'openai-codex'
    || (channel.provider === 'xai' && channel.credentialMode === 'oauth')) return 'subscription-only'
  return hasChatEndpoint(channel) ? null : 'no-endpoint'
}

/** Chat 不接受仅供 Pi 的订阅凭据，也不接受没有 Chat 端点的渠道。 */
export function isChannelEnabledForChat(channel: ChatEligibilityChannel): boolean {
  return getChatUnavailableReason(channel) === null
}

/**
 * 该渠道在指定 Agent 内核下是否可用。
 *
 * Pi 是唯一执行内核：渠道配置并启用后同时用于 Chat 与 Agent，不再有单独的
 * 「用于 Agent」开关。`agentRuntimes` / `agentExperimentalEnabled` 只是旧配置
 * 保留字段，不参与资格判定；Claude 已退役，恒不可用；Chat 资格仍由
 * `isChannelEnabledForChat` 按协议与凭据独立判定。
 */
export function isChannelEnabledForRuntime(
  channel: Pick<Channel, 'provider' | 'enabled' | 'agentExperimentalEnabled' | 'agentRuntimes'>,
  runtime: AgentRuntimeMode,
): boolean {
  // 退役引擎：不再有可执行资格，旧记录里的 claude 只是历史数据。
  if (runtime === 'claude') return false
  return channel.enabled === true
}

/**
 * 该渠道是否可用于任一 Agent 内核。
 *
 * Claude 已退役，因此等价于「该渠道是否可用于 Pi」。渠道列表、默认 Agent 渠道
 * 派生等「有没有 Agent 能力」的场景必须用这个判据。
 */
export function isChannelEnabledForAnyRuntime(
  channel: Pick<Channel, 'provider' | 'enabled' | 'agentExperimentalEnabled' | 'agentRuntimes'>,
): boolean {
  return isChannelEnabledForRuntime(channel, 'pi')
}

/** 新会话只继承完整且仍启用的渠道／模型对。显式单参由宿主解析，不能混入另一半偏好。 */
export function resolveSessionModelPreference<T extends Pick<Channel, 'id'> & Partial<Pick<Channel, 'enabled' | 'models'>>>(
  requested: { channelId?: string; modelId?: string },
  preferred: { channelId: string; modelId: string } | undefined,
  channels: readonly T[],
  eligible?: (channel: T) => boolean,
) {
  if (requested.channelId !== undefined || requested.modelId !== undefined || !preferred) return requested
  const channel = channels.find(c => c.id === preferred.channelId)
  if (!channel || channel.enabled === false || (eligible && !eligible(channel))) return requested
  return channel.models?.some(m => m.enabled && m.id === preferred.modelId) ? preferred : requested
}

/** 解析 xAI 渠道的认证模式；历史渠道按密文内容兼容识别。 */
export function resolveXaiCredentialMode(mode: XaiCredentialMode | undefined, secret: string): XaiCredentialMode {
  // 结构化 OAuth 凭据优先，避免坏配置把 refresh token 当作 API Key 发到 Chat。
  if (parseXaiCredentials(secret)) return 'oauth'
  return mode === 'oauth' ? 'oauth' : 'api-key'
}

/**
 * @deprecated 恒为 false（Claude 已退役）。
 *
 * 判断「能否用于 Agent」请用 `isChannelEnabledForAnyRuntime`；判断具体内核请用
 * `isChannelEnabledForRuntime`。新代码不要再调用本函数。
 */
export function isAgentEnabledForChannel(
  channel: Pick<Channel, 'provider' | 'enabled' | 'agentExperimentalEnabled' | 'agentRuntimes'>,
): boolean {
  return isChannelEnabledForRuntime(channel, 'claude')
}


export interface ZhipuTeamCredentials {
  apiKey: string
  organization?: string
  project?: string
}

function normalizeZhipuCredentialKey(key: string): string {
  return key.trim().toLowerCase().replace(/[_-]/g, '')
}

/** Parse the structured secret used by the Zhipu Coding Plan team channel. */
export function parseZhipuTeamCredentials(secret: string): ZhipuTeamCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  const pick = (record: Record<string, unknown>): ZhipuTeamCredentials | null => {
    const normalized = new Map<string, string>()
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'string' && value.trim()) normalized.set(normalizeZhipuCredentialKey(key), value.trim())
    }
    const apiKey = normalized.get('apikey') ?? normalized.get('apitoken') ?? normalized.get('token')
      ?? normalized.get('authorization') ?? normalized.get('auth') ?? normalized.get('bearer')
    if (!apiKey) return null
    return { apiKey, organization: normalized.get('bigmodelorganization') ?? normalized.get('organization') ?? normalized.get('org'), project: normalized.get('bigmodelproject') ?? normalized.get('project') }
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return pick(parsed as Record<string, unknown>)
    } catch { return null }
  }
  const entries: Record<string, string> = {}
  for (const part of trimmed.split(/[;\n]+/)) {
    const index = part.indexOf('=')
    if (index > 0) entries[part.slice(0, index).trim()] = part.slice(index + 1).trim()
  }
  return pick(entries)
}

export function extractZhipuCodingTeamApiToken(secret: string): string {
  const token = parseZhipuTeamCredentials(secret)?.apiKey
  return token || secret.trim() || secret
}

/** OAuth credentials stored (encrypted) in Channel.apiKey for the Pi Codex provider. */
export interface CodexOAuthCredentials {
  access: string
  refresh: string
  expires: number
  accountId?: string
}

export function serializeCodexCredentials(credentials: CodexOAuthCredentials): string {
  return JSON.stringify(credentials)
}

export function parseCodexCredentials(secret: string): CodexOAuthCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<CodexOAuthCredentials>
    if (typeof parsed.access === 'string' && parsed.access
      && typeof parsed.refresh === 'string' && parsed.refresh
      && typeof parsed.expires === 'number') {
      return {
        access: parsed.access,
        refresh: parsed.refresh,
        expires: parsed.expires,
        ...(typeof parsed.accountId === 'string' && parsed.accountId ? { accountId: parsed.accountId } : {}),
      }
    }
  } catch {
    return null
  }
  return null
}

export function isCodexCredentialExpired(credentials: CodexOAuthCredentials, skewMs = 60_000): boolean {
  return Date.now() >= credentials.expires - skewMs
}

/**
 * xAI（Grok/X 订阅）OAuth 凭据。
 *
 * 与 Codex 一样序列化后放入 Channel.apiKey，并由 Electron safeStorage 加密。
 * Pi 的内置 xAI provider 使用 access / refresh / expires 来自动续期。
 */
export interface XaiOAuthCredentials {
  access: string
  refresh: string
  expires: number
}

export function serializeXaiCredentials(credentials: XaiOAuthCredentials): string {
  return JSON.stringify(credentials)
}

export function parseXaiCredentials(secret: string): XaiOAuthCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<XaiOAuthCredentials>
    if (typeof parsed.access === 'string' && parsed.access
      && typeof parsed.refresh === 'string' && parsed.refresh
      && typeof parsed.expires === 'number') {
      return { access: parsed.access, refresh: parsed.refresh, expires: parsed.expires }
    }
  } catch {
    return null
  }
  return null
}

export function isXaiCredentialExpired(credentials: XaiOAuthCredentials, skewMs = 60_000): boolean {
  return Date.now() >= credentials.expires - skewMs
}

/** xAI device-code 授权信息（用于浏览器未预填时手动填写）。 */
export interface XaiOAuthDeviceCode {
  userCode: string
  verificationUri: string
  /** 可扫码交给另一台可联网设备完成授权。 */
  qrCodeData?: string
}

/**
 * 渠道中的模型配置
 */
export interface ChannelModel {
  /** 模型唯一标识（如 claude-sonnet-4-5-20250929） */
  id: string
  /** 模型显示名称 */
  name: string
  /** 是否启用 */
  enabled: boolean
  /**
   * 1M 上下文偏好（三态，由渠道配置里的「1M」勾选控制）：
   * - 缺省：按模型 + provider 白名单自动判定（历史行为）
   * - true：强制开启（未验证的第三方网关也允许，能否真协商由端点决定）
   * - false：强制关闭（即使模型 / 渠道验证支持也不按 1M 处理）
   */
  context1m?: boolean
  /**
   * 来源标记：手动添加的模型在拉取供应商列表时保留，不会被覆盖清除。
   * - 'fetched'：从供应商公网 API 实时拉取
   * - 'manual'：用户手填
   * - 'builtin-catalog'：OAuth 订阅的内置目录（Codex / xAI 订阅），
   *   不是用户可拉取的 vendor API，此前被误标为 'fetched'
   */
  source?: 'manual' | 'fetched' | 'builtin-catalog'
  /** 服务端代管模式下，当前登录用户实际可见的模型倍率。 */
  multiplier?: number
}

/**
 * 渠道配置
 *
 * 存储在 ~/.profer/channels.json 中，apiKey 字段为加密后的 base64 字符串
 */
export interface Channel {
  /** 渠道唯一标识 */
  id: string
  /** 渠道名称（用户自定义） */
  name: string
  /** AI 供应商类型 */
  provider: ProviderType
  /** API Base URL（Chat 模式 / OpenAI 兼容端点） */
  baseUrl: string
  /** xAI 认证模式；缺失时兼容识别历史 OAuth 渠道。 */
  credentialMode?: XaiCredentialMode
  /** xAI API Key 渠道的请求协议；缺失时按 responses（官方推荐）处理。 */
  apiProtocol?: XaiApiProtocol
  /** 旧 xAI Agent 实验开关；仅为兼容旧配置保留，不再参与资格判定。 */
  agentExperimentalEnabled?: boolean
  /** Agent 模式 Anthropic 兼容端点（为空则自动推导） */
  agentBaseUrl?: string
  /** 用户确认用于 Pi 的独立 Agent 地址，变更地址后须重新确认。 */
  confirmedPiAgentBaseUrl?: string
  /**
   * 旧配置的 Agent 内核勾选记录；仅为兼容旧数据保留，不再参与资格判定。
   *
   * Pi 是唯一执行内核，渠道配置并启用即同时用于 Chat 与 Agent。
   */
  agentRuntimes?: AgentRuntimeMode[]
  /** 加密后的 API Key（base64 编码） */
  apiKey: string
  /** 可用模型列表 */
  models: ChannelModel[]
  /** 是否启用 */
  enabled: boolean
  /** 是否由服务端统一管理（商业模式下从 /v1/account/channels 同步的渠道）。服务端删除后本地自动清理 */
  serverManaged?: boolean
  /** 官方渠道是否直接请求 New API 数据面；false 时通过 Team Server Relay。 */
  directDataPlane?: boolean
  /**
   * Chat 可用性判定结果，仅由 Core 在渠道 DTO 中下发。
   *
   * 远程配对 Core 的 `/channels` 会脱敏 `baseUrl`，桌面无法也不应本地推导 Chat 资格；
   * 桌面自有配置不写该字段，缺失时走本地判定。
   */
  chatUnavailableReason?: ChatUnavailableReason | null
  /** 服务端管理渠道的语义类型；model-family 表示按模型族汇流的官方模型池。 */
  managedType?: 'model-family' | 'legacy'
  /** 模型族模型池的稳定标识，仅由服务端目录提供。 */
  familyId?: string
  /** 创建时间戳 */
  createdAt: number
  /** 更新时间戳 */
  updatedAt: number
}

/**
 * 创建渠道时的输入数据（apiKey 为明文）
 */
export interface ChannelCreateInput {
  name: string
  provider: ProviderType
  baseUrl: string
  credentialMode?: XaiCredentialMode
  apiProtocol?: XaiApiProtocol
  agentExperimentalEnabled?: boolean
  agentBaseUrl?: string
  /** 用户确认用于 Pi 的独立 Agent 地址，变更地址后须重新确认。 */
  confirmedPiAgentBaseUrl?: string
  /** 该渠道允许用于哪些 Agent 内核；不传则按 provider 规则推导。 */
  agentRuntimes?: AgentRuntimeMode[]
  /** 明文 API Key，主进程会加密后存储 */
  apiKey: string
  models: ChannelModel[]
  enabled: boolean
}

/**
 * 更新渠道时的输入数据（所有字段可选）
 */
export interface ChannelUpdateInput {
  name?: string
  provider?: ProviderType
  baseUrl?: string
  credentialMode?: XaiCredentialMode
  apiProtocol?: XaiApiProtocol
  agentExperimentalEnabled?: boolean
  agentBaseUrl?: string
  /** 用户确认用于 Pi 的独立 Agent 地址，变更地址后须重新确认。 */
  confirmedPiAgentBaseUrl?: string
  /** 该渠道允许用于哪些 Agent 内核。 */
  agentRuntimes?: AgentRuntimeMode[]
  /** 明文 API Key，为空字符串表示不更新 */
  apiKey?: string
  models?: ChannelModel[]
  enabled?: boolean
}

/**
 * 渠道配置文件格式
 */
export interface ChannelsConfig {
  /** 配置版本号 */
  version: number
  /** 渠道列表 */
  channels: Channel[]
  /** 已执行的一次性预设模型更新，避免重复追加用户主动移除的候选模型。 */
  appliedPresetModelUpdates?: string[]
}

/**
 * 连接测试结果
 */
export interface ChannelTestResult {
  /** 请求主动取消；不作为供应商故障展示。 */
  cancelled?: boolean
  /** 是否成功 */
  success: boolean
  /** 结果消息 */
  message: string
}

/** 官方模型最近请求的单次可用性采样。 */
export interface ModelAvailabilitySample {
  status: 'success' | 'degraded' | 'failure'
  durationMs: number
  createdAt: number
}

/** 官方模型最近请求的可用性摘要。 */
export interface ModelAvailability {
  modelId: string
  availability: number | null
  sampleCount: number
  avgLatencyMs: number | null
  updatedAt: number | null
  samples: ModelAvailabilitySample[]
}

/** 官方渠道下的模型可用性数据。 */
export interface OfficialChannelHealth {
  channelId: string
  models: ModelAvailability[]
  updatedAt: number | null
}

/**
 * 拉取模型的输入参数（无需已保存的渠道，直接传入凭证）
 */
export interface FetchModelsInput {
  /** 跨地址 Pi 探测仅使用用户已确认的目标。 */
  confirmedPiAgentBaseUrl?: string
  /** 可选请求标识；取消仅作用于发起该请求的窗口。 */
  requestId?: string
  provider: ProviderType
  baseUrl: string
  /** 明文 API Key */
  apiKey: string
  /** xAI API Key 渠道的请求协议；不传时按 responses 处理。 */
  apiProtocol?: XaiApiProtocol
  /** 连接测试可选：验证指定模型生成；未指定时仅检查模型目录。 */
  modelId?: string
  /** 连接测试/模型发现可选：Claude 使用独立 Anthropic 端点，Pi 使用渠道原生协议。 */
  runtime?: AgentRuntimeMode
  /** 连接测试/模型发现可选：独立 Anthropic 端点；Claude 以及 Anthropic 协议的 Pi 会消费它。 */
  agentBaseUrl?: string
}

/**
 * 拉取模型的结果
 */
export interface FetchModelsResult {
  /** 请求主动取消；取消时不返回部分模型目录。 */
  cancelled?: boolean
  /** 是否成功 */
  success: boolean
  /** 结果消息 */
  message: string
  /** 获取到的模型列表 */
  models: ChannelModel[]
}

/** xAI 已有渠道重新授权，或授权成功后创建新渠道。 */
export type XaiOAuthLoginInput = string | Omit<ChannelCreateInput, 'apiKey' | 'provider' | 'credentialMode'>

/** 已有渠道重新授权，或授权成功后才创建新渠道；不从 Renderer 接收 OAuth 凭据。 */
export type CodexOAuthLoginInput = string | Omit<ChannelCreateInput, 'apiKey' | 'provider'>

/**
 * 渠道相关 IPC 通道常量
 */
export const CHANNEL_IPC_CHANNELS = {
  /** 获取所有渠道列表 */
  LIST: 'channel:list',
  /** 获取官方模型最近可用性 */
  GET_OFFICIAL_HEALTH: 'channel:get-official-health',
  /** 创建渠道 */
  CREATE: 'channel:create',
  /** 更新渠道 */
  UPDATE: 'channel:update',
  /** 删除渠道 */
  DELETE: 'channel:delete',
  /** 解密获取明文 API Key */
  DECRYPT_KEY: 'channel:decrypt-key',
  /** 测试渠道连接 */
  TEST: 'channel:test',
  /** 从供应商拉取可用模型列表 */
  FETCH_MODELS: 'channel:fetch-models',
  /** 直接测试连接（无需已保存渠道，传入明文凭证） */
  TEST_DIRECT: 'channel:test-direct',
  /** 从服务端同步渠道 */
  SYNC_FROM_SERVER: 'channel:sync-from-server',
  /** ChatGPT Codex 登录成功后才创建或更新渠道。 */
  CODEX_LOGIN: 'channel:codex-login',
  /** 按当前窗口与 requestId 取消测试/发现，不影响其它请求。 */
  CANCEL_REQUEST: 'channel:cancel-request',
  /** 取消当前进行中的 ChatGPT Codex OAuth 登录。 */
  CODEX_LOGIN_CANCEL: 'channel:codex-login-cancel',
  /** 获取 Pi 当前内置的 ChatGPT Codex 模型目录。 */
  CODEX_MODELS: 'channel:codex-models',
  /** 检查是否处于商业模式 */
  GET_COMMERCIAL_MODE: 'channel:get-commercial-mode',
  /** 获取构建目标（oss/commercial） */
  GET_BUILD_TARGET: 'channel:get-build-target',
  /** xAI 授权成功后创建或更新渠道，由主进程加密保存。 */
  XAI_LOGIN: 'channel:xai-login',
  /** 获取账号能力（商业模式+自配权限+账号类型） */
  /** 取消当前 xAI 订阅授权。 */
  XAI_LOGIN_CANCEL: 'channel:xai-login-cancel',
  /** Pi 内置 xAI 目录，订阅模型可用性仍取决于账号。 */
  XAI_MODELS: 'channel:xai-models',
  GET_ACCOUNT_CAPABILITIES: 'channel:get-account-capabilities',
  /** 查询订阅 Plan 额度 */
  GET_PLAN_QUOTA: 'channel:get-plan-quota',
} as const

/**
 * 订阅 Plan 的窗口型额度。
 *
 * 用于展示类似「每 5 小时」和「每周」这类限频窗口的剩余比例。
 */
export interface ChannelPlanQuotaWindow {
  /** 窗口类型标识 */
  type: '5h' | 'weekly' | 'custom'
  /** 展示标签 */
  label: string
  /** 剩余额度百分比，0-100 */
  remainingPercent: number
  /** 已使用百分比，0-100 */
  usedPercent: number
  /** 覆盖展示值。用于余额等无法自然转成百分比的额度。 */
  remainingLabel?: string
  /** 是否展示进度条。默认展示。 */
  showProgress?: boolean
  /** 重置时间戳（毫秒） */
  resetAt?: number
}

/**
 * 渠道订阅 Plan 额度查询结果。
 */
export interface ChannelPlanQuotaResult {
  /** 当前渠道是否支持订阅额度查询 */
  supported: boolean
  /** 渠道供应商类型 */
  provider: ProviderType
  /** Plan 展示名称 */
  planName?: string
  /** 查询到的窗口额度列表 */
  windows: ChannelPlanQuotaWindow[]
  /** 查询时间戳（毫秒） */
  updatedAt: number
  /** 渠道更新时间戳（毫秒），用于 renderer 侧缓存 key 校验渠道是否变更 */
  channelUpdatedAt?: number
  /** 不支持或查询失败时的用户可读原因 */
  message?: string
}
