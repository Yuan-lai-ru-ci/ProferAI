/**
 * ChannelForm - 模型配置编辑表单
 *
 * 支持创建和编辑模型配置，包含：
 * - 基本信息（名称、供应商、Base URL、API Key）
 * - 模型列表：已启用模型置顶 + 可用模型搜索
 * - 连接测试
 *
 * 编辑模式下修改即时保存（auto-save），创建模式仍需手动提交。
 */

import * as React from 'react'
import {
  ArrowLeft,
  Eye,
  EyeOff,
  Plus,
  X,
  Loader2,
  CheckCircle2,
  XCircle,
  Zap,
  Download,
  Search,
} from 'lucide-react'
import { toast } from 'sonner'
import { useAtomValue, useSetAtom } from 'jotai'
import { channelFormControllerAtom, channelFormDirtyAtom } from '@/atoms/settings-tab'
import { channelsAtom } from '@/atoms/chat-atoms'
import { coreChannelsAtom, coreTargetsAtom } from '@/atoms/core-target-atoms'
import { buildChannelDraftPatch, buildPiAgentConfirmationPatch, confirmedPiAgentBaseUrlFor, createSerialDraftQueue, displayedAgentEndpoint, isCurrentAsyncRequest, piAgentEndpointConfirmation, usesOAuthCredentials, validateChannelCreation } from '@/lib/channel-form-async'
import { cn } from '@/lib/utils'
import { Button } from '@profer/ui/primitives/button'
import { Input } from '@profer/ui/primitives/input'
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_DEFAULT_AGENT_URLS,
  PROVIDER_DEFAULT_URLS,
  PROVIDER_LABELS,
  isChannelEnabledForAnyRuntime,
  isLocalModelProvider,
  resolveProviderNativeProtocol,
} from '@profer/shared'
import type {
  AgentRuntimeMode,
  Channel,
  ChannelCreateInput,
  ChannelUpdateInput,
  ChannelModel,
  ChannelTestResult,
  FetchModelsInput,
  FetchModelsResult,
  ProviderType,
  XaiApiProtocol,
} from '@profer/shared'
import { inferAgentBaseUrl, isAnthropicShapedEndpoint, normalizeBaseUrl, normalizeGoogleBaseUrl, resolveAnthropicMessagesUrl, resolveOpenAIChatCompletionsUrl, resolveOpenAIResponsesUrl } from '@profer/core'
import { getProviderLogo } from '@/lib/model-logo'
import { LOCAL_RUNTIME_PRESETS, localRuntimePresetBaseUrl, resolveLocalRuntimePresetId } from '@/lib/local-runtime-presets'
import { applyModelDiscoveryResult, buildModelDiscoveryAttemptKey, shouldAutoDiscoverModels } from '@/lib/channel-model-discovery'
import { addManualModel } from '@/lib/channel-manual-model'
import { resolveModel1MToggleState } from '@/lib/model-1m-toggle'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@profer/ui/primitives/alert-dialog'
import {
  SettingsSection,
  SettingsCard,
  SettingsInput,
  SettingsSelect,
  SettingsToggle,
} from './primitives'

interface ChannelFormProps {
  /** 编辑模式下传入已有渠道，创建模式传 null */
  channel: Channel | null
  remoteCore?: boolean
  onSaved: (channel?: Channel) => void
  onAgentEligibilityChange?: (channel: Channel, eligible: boolean) => void | Promise<void>
  onCancel: () => void
  /** 仅允许填 API Key（官方渠道只设 Key，不修改名称/供应商/模型） */
  apiKeyOnly?: boolean
}

/** 国内供应商（优先推荐） */
const CN_PROVIDERS: ProviderType[] = ['deepseek', 'qwen', 'qwen-anthropic', 'zhipu', 'zhipu-coding', 'zhipu-coding-team', 'doubao', 'ark-coding-plan', 'kimi-api', 'kimi-coding', 'minimax', 'xiaomi', 'xiaomi-token-plan']

/** 境外供应商 */
const GLOBAL_PROVIDERS: ProviderType[] = ['anthropic', 'openai', 'openai-responses', 'opencode-go-openai', 'google', 'xai', 'anthropic-compatible', 'openai-codex', 'ollama', 'local', 'custom']

/** 所有可选供应商 */
const PROVIDER_OPTIONS: ProviderType[] = [...CN_PROVIDERS, ...GLOBAL_PROVIDERS]

/** 供应商选项（用于 SettingsSelect） */
const PROVIDER_SELECT_OPTIONS = PROVIDER_OPTIONS.map((p) => {
  const label = PROVIDER_LABELS[p]
  const icon = getProviderLogo(p)
  if (CN_PROVIDERS.includes(p)) {
    return { value: p, label: `${label}（国内 · 推荐）`, icon }
  }
  return { value: p, label, icon }
})

/** 各供应商的 Chat 端点路径，用于 Base URL 预览。从能力描述符派生，不再单独维护。 */
const PROVIDER_CHAT_PATHS: Record<ProviderType, string> = Object.fromEntries(
  (Object.keys(PROVIDER_CAPABILITIES) as ProviderType[]).map((p) => [p, PROVIDER_CAPABILITIES[p].chatPath]),
) as Record<ProviderType, string>

/** Chat 维度走 Anthropic 协议的供应商集合（共用 /v1/messages 形态端点）。
 * 从能力描述符的 chatProtocol 派生；Ollama 仅用于 Agent。
 * 注意：DeepSeek 的 Chat 走 OpenAI 兼容协议（/chat/completions），只有 Agent 走
 * Anthropic 兼容入口，因此不在此集合内。 */
const ANTHROPIC_PROTOCOL_PROVIDERS: ReadonlySet<ProviderType> = new Set<ProviderType>(
  (Object.keys(PROVIDER_CAPABILITIES) as ProviderType[]).filter((p) => PROVIDER_CAPABILITIES[p].chatProtocol === 'anthropic'),
)

/** 两个端点是否等价：只忽略首尾空白与末尾斜杠，不做路径猜测。 */
function isSameEndpoint(left: string, right: string): boolean {
  return normalizeBaseUrl(left) === normalizeBaseUrl(right)
}

/** 根据本地服务地址提示请求是否会离开本机。 */
function getLocalNetworkScope(baseUrl: string): string {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase()
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return '仅本机访问'
    if (hostname.endsWith('.local') || hostname.startsWith('10.') || hostname.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)) {
      return '请求将发送到局域网设备'
    }
    return '请求将发送到远程服务，请确认网络与隐私设置'
  } catch {
    return '无法识别地址范围，请填写有效 URL'
  }
}

/**
 * 生成 API 端点预览 URL
 *
 * 复用真实 adapter 的端点解析函数，完整端点与 query 不重复拼接，
 * 与运行时 channel-manager / AnthropicAdapter 的规范化逻辑保持一致。
 */
function buildPreviewUrl(baseUrl: string, provider: ProviderType, xaiApiProtocol: XaiApiProtocol = 'responses'): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (provider === 'ollama') {
    return `${trimmed.replace(/\/v1$/, '')}/v1/chat/completions（Agent: /v1/messages）`
  }
  if (provider === 'local') {
    return `${resolveOpenAIChatCompletionsUrl(baseUrl, provider)}（Chat / Pi 同端点）`
  }
  // 官方厂商端点（Anthropic / Gemini）挂在 OpenAI 兼容渠道上时，运行时按原生协议发请求
  // （见 core 的 getAdapter）；预览必须跟着切，否则会把并不存在的 /chat/completions
  // 展示成真实地址。只对静态协议为 openai-completions 的渠道生效，DeepSeek 等
  // 自带 Anthropic 入口的供应商仍走下方各自的专门分支。
  if (PROVIDER_CAPABILITIES[provider].nativeProtocol === 'openai-completions') {
    const nativeProtocol = resolveProviderNativeProtocol(provider, baseUrl, xaiApiProtocol)
    if (nativeProtocol === 'anthropic-messages') {
      return `${resolveAnthropicMessagesUrl(baseUrl, 'anthropic')}；官方 Anthropic 端点，按 Messages 协议请求`
    }
    if (nativeProtocol === 'google-generative-ai') {
      return `${normalizeGoogleBaseUrl(trimmed)}${PROVIDER_CHAT_PATHS.google}；官方 Gemini 端点，按原生协议请求`
    }
  }
  // 通用兼容渠道填写完整请求端点，与真实 adapter 共用 URL 解析。
  if (provider === 'custom') {
    const resolved = resolveOpenAIChatCompletionsUrl(baseUrl, provider)
    const trimmed = baseUrl.trim().replace(/\/+$/, '')
    // 地址本身就是 Responses / Anthropic 端点时，Chat 的 OpenAI 兼容协议用不了，必须换渠道类型。
    if (/\/(responses|messages)$/i.test(resolved)) {
      return `${resolved}；这不是 OpenAI Chat Completions 端点，Chat 请改用「OpenAI Responses 格式」或「Anthropic 兼容格式」渠道`
    }
    // 协议根地址（/v1、裸域名）会被 adapter 自动补全；其它自定义路径原样请求，需用户自行确认。
    return resolved === trimmed
      ? `${resolved}；按原地址请求，请确认它是完整请求端点`
      : `${resolved}；已按协议根地址补全 /chat/completions`
  }
  if (provider === 'deepseek') {
    // DeepSeek 的协议跟随端点形态：官方/`/anthropic` 走 Anthropic，
    // 第三方 OpenAI 兼容网关走 OpenAI。预览必须如实展示，
    // 否则用户无从得知 Agent 会向哪个端点、用哪种协议发请求。
    const usesAnthropicPath = isAnthropicShapedEndpoint(trimmed)
    const isOfficial = /(^|\/\/)api\.deepseek\.com([:/]|$)/i.test(trimmed)
    const agentEndpoint = usesAnthropicPath || (!isOfficial && trimmed !== '')
      ? trimmed
      : PROVIDER_DEFAULT_AGENT_URLS.deepseek ?? ''
    const agentProtocol = isAnthropicShapedEndpoint(agentEndpoint) ? 'Anthropic' : 'OpenAI 兼容'
    // 提示已知不对称：DeepSeek 渠道的 Chat 固定走 OpenAI 兼容协议（仅 Agent 跟随端点形态）。
    // 用户把 Base URL 填成 Anthropic 端点时，Chat 会打错协议，必须显式引导。
    const hint = usesAnthropicPath
      ? '；注意：DeepSeek 渠道的 Chat 固定走 OpenAI 兼容协议，此地址下 Chat 不可用；若需 Chat 也走 Anthropic，请改用「Anthropic 兼容格式」'
      : ''
    return `Chat：${trimmed}${PROVIDER_CHAT_PATHS.deepseek}；Agent：${agentEndpoint}（${agentProtocol}）${hint}`
  }
  if (ANTHROPIC_PROTOCOL_PROVIDERS.has(provider)) {
    return resolveAnthropicMessagesUrl(baseUrl, provider)
  }
  if (provider === 'xai') {
    // xAI 支持两套协议；预览必须跟随用户选择，不能把 Chat Completions 渠道
    // 展示成 /responses，否则用户会以为中转站不兼容。
    return xaiApiProtocol === 'chat-completions'
      ? resolveOpenAIChatCompletionsUrl(baseUrl, provider)
      : resolveOpenAIResponsesUrl(baseUrl, provider)
  }
  if (provider === 'openai-responses') return resolveOpenAIResponsesUrl(baseUrl, provider)
  if (provider === 'google') return `${normalizeGoogleBaseUrl(trimmed)}${PROVIDER_CHAT_PATHS[provider]}`
  return resolveOpenAIChatCompletionsUrl(baseUrl, provider)
}

/**
 * 生成 Anthropic 协议端点预览。
 *
 * 与 OpenAI 端点预览同构：必须显示运行时实际请求的完整地址和自动补全的尾缀，
 * 否则用户只能靠猜判断自己填的是协议根地址还是完整端点。
 */
function buildAnthropicPreviewUrl(endpoint: string, provider: ProviderType): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  // 与 Pi 的 Anthropic 协议路径共用同一份 SDK 推导：SDK 会自行拼接 /v1/messages，
  // 因此预览必须展示「规范化根地址 + /v1/messages」，不能按 Chat 的 /messages 推导。
  let resolved: string
  try {
    resolved = resolveAnthropicMessagesUrl(trimmed, provider, 'sdk')
  } catch (error) {
    // 不回显地址：query 中可能带路由凭据，与 assertSdkBaseUrlSupportsRouting 的约束一致。
    return error instanceof Error ? error.message : '该地址不能用于 Agent SDK'
  }
  if (resolved === trimmed) return `${resolved}；按原地址请求，请确认它是完整请求端点`
  const suffix = appendedPathSuffix(trimmed, resolved)
  return suffix
    ? `${resolved}；已按协议根地址补全 ${suffix}`
    : `${resolved}；已自动补全请求路径`
}

/** 取出 resolved 相对 source 自动追加的 path 尾缀；含 query/hash 等无法安全比较时返回空串。 */
function appendedPathSuffix(source: string, resolved: string): string {
  try {
    const before = new URL(source).pathname.replace(/\/+$/, '')
    const after = new URL(resolved).pathname.replace(/\/+$/, '')
    return after.startsWith(before) ? after.slice(before.length) : ''
  } catch {
    return ''
  }
}

/**
 * 地址形态与渠道协议不匹配时的提示。
 *
 * 这些误填不会报错，只会拼出一个不存在的地址（例如把 Responses 端点填进 OpenAI 兼容渠道
 * 会得到 `/v1/responses/chat/completions`），用户要到真正聊天失败才发现。
 * 预览里必须说清楚，而不是展示一个看起来很正常的 URL。
 */
function describeEndpointMismatch(baseUrl: string, provider: ProviderType, xaiApiProtocol: XaiApiProtocol = 'responses'): string {
  const raw = baseUrl.trim().replace(/\/+$/, '')
  if (!raw) return ''
  const path = (() => {
    try { return new URL(raw).pathname.toLowerCase() } catch { return raw.toLowerCase() }
  })()

  if (provider === 'anthropic-compatible' && !/\/messages$/.test(path)) {
    return '；Anthropic 兼容渠道必须填写完整请求端点（以 /v1/messages 结尾），否则请求会打到错误路径'
  }
  if (provider === 'ollama' && /\/(chat\/completions|messages)$/.test(path)) {
    return '；Ollama 只填服务根地址（如 http://127.0.0.1:11434），不要带请求端点'
  }
  if (provider === 'local' && /\/(messages|responses)$/.test(path)) {
    return '；本地模型渠道应填 OpenAI 兼容地址（通常以 /v1 结尾）；Anthropic / Responses 端点不能用于此渠道'
  }
  if (provider === 'google' && /(chat\/completions|\/responses|\/messages)/.test(path)) {
    return '；Gemini 渠道应填协议根地址（如 https://host），不要填写 OpenAI / Anthropic 端点'
  }
  if ((provider === 'openai' || provider === 'deepseek') && /\/messages$/.test(path)) {
    return '；这是 Anthropic 协议的端点，此渠道走 OpenAI 兼容协议，请改用「Anthropic 兼容格式」'
  }
  if (provider === 'openai' && /\/responses$/.test(path)) {
    return '；检测到 Responses 端点，将按 Responses 协议请求'
  }
  if (provider === 'custom' && /\/responses$/.test(path)) {
    return '；检测到 Responses 端点，将按 Responses 协议请求，无需改用其他渠道类型'
  }
  if (provider === 'deepseek' && /\/responses$/.test(path)) {
    return '；这是 Responses 协议的端点，请改用「OpenAI Responses 格式」渠道'
  }
  if (provider === 'xai' && xaiApiProtocol === 'chat-completions' && /\/responses$/.test(path)) {
    return '；当前选择 Chat Completions 协议，不要填写 /responses 端点'
  }
  if ((provider === 'openai-responses' || (provider === 'xai' && xaiApiProtocol !== 'chat-completions')) && /\/chat\/completions$/.test(path)) {
    return '；此渠道使用 Responses 协议，不要填写 Chat Completions 端点'
  }
  return ''
}

/** auto-save 防抖延迟 */
const AUTO_SAVE_DELAY = 600

/** 自动模型发现的防抖延迟：等用户把 API Key / 地址敲完再请求端点 */
const AUTO_DISCOVERY_DELAY = 700

function isAgentEligibleChannel(channel: Pick<Channel, 'provider' | 'enabled' | 'agentExperimentalEnabled' | 'agentRuntimes'>): boolean {
  return isChannelEnabledForAnyRuntime(channel)
}

/**
 * 模型行上的「1M 上下文」开关。
 *
 * 显示的是**生效结果**：自动判定的模型（如已验证的 DeepSeek V4）也会显示为开启。
 * 实线边 = 自动判定，虚线边 = 用户手动强开 / 强关；点击写入显式偏好。
 *
 * 可辨识性要求：带文字标签和状态圆点，开启/关闭在配色与圆点填充上都有区别，
 * 避免只靠一个 10px 的「1M」小字让用户看不出这是可点的开关。
 */
function Model1MToggle({
  model,
  provider,
  onToggle,
}: {
  model: ChannelModel
  provider: ProviderType
  onToggle: (modelId: string) => void
}): React.ReactElement {
  const state = resolveModel1MToggleState(model, provider)

  return (
    <button
      type="button"
      aria-pressed={state.enabled}
      aria-label={`1M 上下文（${state.enabled ? '已开启' : '已关闭'}）`}
      title={state.title}
      onClick={(event) => {
        event.stopPropagation()
        onToggle(model.id)
      }}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4 transition-colors',
        'focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-focus/15',
        state.enabled
          ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/25 dark:border-emerald-400/40 dark:bg-emerald-400/15 dark:text-emerald-300 dark:hover:bg-emerald-400/25'
          : 'border-border bg-muted/60 text-foreground/70 hover:border-foreground/25 hover:bg-muted hover:text-foreground',
        state.source !== 'auto' && 'border-dashed',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'size-1.5 shrink-0 rounded-full transition-colors',
          state.enabled ? 'bg-emerald-500 dark:bg-emerald-400' : 'border border-current bg-transparent',
        )}
      />
      <span>1M 上下文</span>
    </button>
  )
}

export function ChannelForm({ channel, remoteCore = false, onSaved, onAgentEligibilityChange, onCancel }: ChannelFormProps): React.ReactElement {
  const isEdit = channel !== null

  // 表单状态
  const [name, setName] = React.useState(channel?.name ?? '')
  const [provider, setProvider] = React.useState<ProviderType>(channel?.provider ?? 'anthropic')
  const [baseUrl, setBaseUrl] = React.useState(channel?.baseUrl ?? PROVIDER_DEFAULT_URLS.anthropic)
  const [credentialMode, setCredentialMode] = React.useState<'api-key' | 'oauth'>(channel?.credentialMode ?? 'api-key')
  // xAI API Key 渠道的请求协议：官方默认 Responses，第三方 Grok 中转可切 Chat Completions。
  const [apiProtocol, setApiProtocol] = React.useState<XaiApiProtocol>(channel?.apiProtocol ?? 'responses')
  const [oauthConfigured, setOauthConfigured] = React.useState(channel?.provider === 'xai' && channel.credentialMode === 'oauth')
  const [agentBaseUrl, setAgentBaseUrl] = React.useState(channel?.agentBaseUrl ?? '')
  /**
   * 用户是否显式指定过 Anthropic 端点；未显式指定就不回传，交给主进程按主地址推导。
   *
   * 编辑已有渠道时，如果持久化的 agentBaseUrl 与当前主地址的推导值不同，它本身就是
   * 用户/服务端的显式覆盖，必须视为已编辑；否则改主地址会把它误清空。
   */
  const agentBaseUrlEditedRef = React.useRef(
    Boolean(channel?.agentBaseUrl?.trim())
      && !isSameEndpoint(
        channel!.agentBaseUrl!.trim(),
        inferAgentBaseUrl(channel!.provider, channel!.baseUrl, undefined) ?? '',
      ),
  )
  /**
   * 用户明确确认过的独立 Agent 地址（确切 B 字符串）。
   *
   * - 初值取自已保存的 confirmedPiAgentBaseUrl；
   * - 只有点击确认才写入；B 改动 / 换供应商即失效；
   * - 确认前不写确认字段、不发凭据，也不自动把旧确认带出。
   */
  const [confirmedAgentBaseUrl, setConfirmedAgentBaseUrl] = React.useState<string>(channel?.confirmedPiAgentBaseUrl ?? '')
  /** 刚由用户点击确认、尚待随保存补丁发出的确认值。 */
  const [pendingConfirmedTarget, setPendingConfirmedTarget] = React.useState<string>('')
  // 地址按真实协议显示：Chat 主地址恒展示（同时是 Chat 请求地址）；
  // Anthropic 协议的渠道另有「独立 Agent 地址」字段（Anthropic 协议的 Pi 消费它）。
  const anthropicProtocol = resolveProviderNativeProtocol(provider, baseUrl, apiProtocol) === 'anthropic-messages'
  const showOpenAIEndpoint = provider !== 'openai-codex'
  const showAnthropicEndpoint = anthropicProtocol && provider !== 'openai-codex'
  const piConsumesAnthropicEndpoint = anthropicProtocol
  // Agent 端点就绪判定：Anthropic 协议的 Pi 吃 Anthropic/Agent 端点，
  // 与主进程 resolveAgentRuntimeBaseUrl 同规则。
  const agentEndpoint = inferAgentBaseUrl(provider, baseUrl, agentBaseUrl)
  const agentEndpointReady = Boolean(agentEndpoint?.trim())
  /** 当前表单中独立 Agent 地址的确切 B 字符串（输入值优先，输入为空时用推导值）。 */
  const currentAgentBaseUrl = displayedAgentEndpoint({ provider, baseUrl, agentBaseUrl })
  /**
   * Core 旧 A（Chat 主地址）与 B（独立 Agent 地址）不同的 Anthropic 协议渠道：
   * 用于 Agent 前必须由用户明确确认目标 B，确认只对那一刻的确切 B 字符串有效。
   */
  const confirmationState = piAgentEndpointConfirmation({
    provider, baseUrl, agentBaseUrl, serverManaged: channel?.serverManaged,
    // 已确认状态只看当前确切 B：旧确认对不上 B 就失效。
    confirmedPiAgentBaseUrl: confirmedAgentBaseUrl === currentAgentBaseUrl && currentAgentBaseUrl !== '' ? confirmedAgentBaseUrl : undefined,
  })
  const agentConfirmationConfirmed = confirmationState.confirmed
    // 用户刚点击确认、保存尚未返回：本页内也视为已确认，不再禁用发现/测试。
    || (confirmationState.required && currentAgentBaseUrl !== '' && pendingConfirmedTarget === currentAgentBaseUrl)
  const pendingConfirmation = confirmationState.required && !agentConfirmationConfirmed
  /** Pi 真正消费的端点是否就绪：Anthropic 协议看 Agent 端点，其余看主地址。 */
  const piEndpointReady = (): boolean => piConsumesAnthropicEndpoint ? agentEndpointReady : Boolean(baseUrl.trim())
  /**
   * 模型发现/目录探测只在「明确走 Anthropic Agent 端点」时传 runtime=pi：
   * 其余情况按 Chat 主地址探测；不再请求 runtime=claude。
   * 未确认独立 Agent 地址（A≠B）前，发现/测试一律只打 Chat 主地址 A，
   * 不向未确认的 B 自动发送凭据。
   */
  const discoveryRuntime: AgentRuntimeMode | undefined = piConsumesAnthropicEndpoint && !pendingConfirmation ? 'pi' : undefined
  /** 目录请求与自动发现去重键使用的地址：Agent 运行时用推导后的 Agent 端点，否则用主地址。 */
  const discoveryBaseUrl = discoveryRuntime ? agentEndpoint ?? '' : baseUrl
  const discoveryEndpointReady = discoveryRuntime ? piEndpointReady() : Boolean(baseUrl.trim())
  const testEndpointReady = piEndpointReady()
  const agentEndpointPreview = agentEndpoint ? buildAnthropicPreviewUrl(agentEndpoint, provider) : ''
  // 端点字段标签按协议语义动态化，不再固定叫「OpenAI 端点」：Anthropic 协议渠道
  // 的主地址其实是 Anthropic 端点，写「OpenAI 端点」是误导。
  const primaryEndpointLabel = PROVIDER_CAPABILITIES[provider].chatProtocol === 'anthropic'
    ? 'Chat 地址（Anthropic 协议）'
    : 'Chat 地址'
  // 独立 Agent 地址按实际协议命名。
  const agentEndpointLabel = anthropicProtocol ? '独立 Agent 地址（Anthropic 协议）' : '独立 Agent 地址'
  const [apiKey, setApiKey] = React.useState('')
  const keyEditedRef = React.useRef(false)
  const keyRevisionRef = React.useRef(0)
  const [keyEdited, setKeyEdited] = React.useState(false)
  const oauthCredentials = usesOAuthCredentials(provider, credentialMode)
  const [showApiKey, setShowApiKey] = React.useState(false)
  const [oauthLoggingIn, setOauthLoggingIn] = React.useState(false)
  const oauthLoginActiveRef = React.useRef(false)
  const [oauthError, setOauthError] = React.useState<string | null>(null)
  const creationRef = React.useRef<Promise<Channel | null> | null>(null)
  const createdChannelRef = React.useRef<Channel | null>(null)
  const handleCredentialModeChange = (value: string): void => {
    if (value === credentialMode || oauthLoginActiveRef.current) return
    discoveryRequestRef.current += 1
    testRequestRef.current += 1
    const nextMode = value as 'api-key' | 'oauth'
    setCredentialMode(nextMode)
    setOauthConfigured(nextMode === 'oauth' && channel?.provider === 'xai' && channel.credentialMode === 'oauth')
    keyRevisionRef.current += 1
    keyEditedRef.current = true
    setKeyEdited(true)
    setApiKey('')
  }
  const [models, setModels] = React.useState<ChannelModel[]>(channel?.models ?? [])
  const [enabled, setEnabled] = React.useState(channel?.enabled ?? true)

  // 新模型输入
  const [newModelId, setNewModelId] = React.useState('')
  const [newModelName, setNewModelName] = React.useState('')

  // 模型搜索过滤
  const [modelFilter, setModelFilter] = React.useState('')

  // UI 状态
  const [saving, setSaving] = React.useState(false)
  const [testing, setTesting] = React.useState(false)
  const [testResult, setTestResult] = React.useState<ChannelTestResult | null>(null)
  const [fetchingModels, setFetchingModels] = React.useState(false)
  const [fetchResult, setFetchResult] = React.useState<FetchModelsResult | null>(null)
  /** 已自动尝试过发现的「供应商 + 地址 + 凭证」组合，避免同一组合反复请求 */
  const autoDiscoveryKeyRef = React.useRef<string | null>(null)
  /** 用户手动增删过模型后不再自动发现，避免把用户清空的清单又塞回来 */
  const modelsUserEditedRef = React.useRef(false)
  const [apiKeyLoaded, setApiKeyLoaded] = React.useState(false)
  const [showExitDialog, setShowExitDialog] = React.useState(false)

  const setChannelFormDirty = useSetAtom(channelFormDirtyAtom)
  const setFormController = useSetAtom(channelFormControllerAtom)
  const target = useAtomValue(coreTargetsAtom)
  const setLocalChannels = useSetAtom(channelsAtom)
  const setCoreChannels = useSetAtom(coreChannelsAtom)
  const setChannels = remoteCore ? setCoreChannels : setLocalChannels
  const oauthScope = React.useMemo(() => ({ targetId: target.currentId, generation: target.generation }), [target.currentId, target.generation])
  const loginCodex = React.useCallback((input: import('@profer/shared').CodexOAuthLoginInput) => window.electronAPI.loginCodexOAuth(input, oauthScope), [oauthScope])
  const loginXai = React.useCallback((input: import('@profer/shared').XaiOAuthLoginInput) => window.electronAPI.loginXaiOAuth(input, oauthScope), [oauthScope])
  const remoteCall = React.useCallback(<T,>(remote: () => Promise<T>, local: () => Promise<T>): Promise<T> => remoteCore ? remote() : local(), [remoteCore])
  const updateChannel = React.useCallback((id: string, patch: ChannelUpdateInput) => remoteCall(
    () => window.electronAPI.updateCoreChannel(id, patch) as Promise<Channel>,
    () => window.electronAPI.updateChannel(id, patch),
  ), [remoteCall])
  const createChannel = React.useCallback((input: ChannelCreateInput) => remoteCall(
    () => window.electronAPI.createCoreChannel(input) as Promise<Channel>,
    () => window.electronAPI.createChannel(input),
  ), [remoteCall])
  const fetchModels = React.useCallback((input: FetchModelsInput) => remoteCall(
    () => window.electronAPI.fetchCoreChannelModels(input),
    () => window.electronAPI.fetchModels(input),
  ), [remoteCall])
  const testDirect = React.useCallback((input: FetchModelsInput) => remoteCall(
    () => window.electronAPI.testCoreChannel(input),
    () => window.electronAPI.testChannelDirect(input),
  ), [remoteCall])
  const lastAgentEligibleRef = React.useRef(channel ? isAgentEligibleChannel(channel) : false)

  React.useEffect(() => {
    lastAgentEligibleRef.current = channel ? isAgentEligibleChannel(channel) : false
  }, [channel])

  const mountedRef = React.useRef(true)
  const discoveryRequestRef = React.useRef(0)
  const testRequestRef = React.useRef(0)
  const formRequestScopeRef = React.useRef<string>()
  formRequestScopeRef.current ??= crypto.randomUUID()
  const activeNetworkRequestsRef = React.useRef(new Map<string, 'discovery' | 'test'>())
  const cancelNetworkRequests = React.useCallback((kind?: 'discovery' | 'test'): void => {
    for (const [id, requestKind] of activeNetworkRequestsRef.current) {
      if (kind && requestKind !== kind) continue
      activeNetworkRequestsRef.current.delete(id)
      void window.electronAPI.cancelChannelRequest(id).catch(() => {})
    }
  }, [])
  const requestKey = JSON.stringify([provider, baseUrl, agentBaseUrl, apiKey, credentialMode, apiProtocol])
  const requestKeyRef = React.useRef(requestKey)
  requestKeyRef.current = requestKey
  const testKey = JSON.stringify([requestKey, agentBaseUrl, models.find((model) => model.enabled)?.id])
  const testKeyRef = React.useRef(testKey)
  testKeyRef.current = testKey
  const discardedRef = React.useRef(false)
  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      discoveryRequestRef.current += 1
      testRequestRef.current += 1
      cancelNetworkRequests()
      if (oauthLoginActiveRef.current) {
        void window.electronAPI.cancelCodexOAuthLogin().catch(() => {})
        void window.electronAPI.cancelXaiOAuthLogin().catch(() => {})
      }
    }
  }, [])

  /** OAuth 只由授权链路管理；慢解密不能覆盖用户输入或切供应商后的草稿。 */
  React.useEffect(() => {
    if (!channel || remoteCore || usesOAuthCredentials(channel.provider, channel.credentialMode)) {
      setApiKeyLoaded(true)
      return
    }
    let cancelled = false
    const revision = keyRevisionRef.current
    void window.electronAPI.decryptApiKey(channel.id).then((key) => {
      if (!cancelled && revision === keyRevisionRef.current && !keyEditedRef.current) setApiKey(key)
    }).catch(() => {
      if (!cancelled) toast.error('凭据读取失败；原凭据不会被覆盖，可输入新 Key 后重试')
    }).finally(() => {
      if (!cancelled) setApiKeyLoaded(true)
    })
    return () => { cancelled = true }
  }, [channel?.id])

  // 返回和导航读取同一份 latest draft，不依赖防抖闭包。
  /** 用户在表单里输入的“独立 Agent 地址”字面值；确认与展示都用它，不自动推导、不改写。 */
  const handleAgentBaseUrlChange = (value: string): void => {
    agentBaseUrlEditedRef.current = true
    setAgentBaseUrl(value)
    if (pendingConfirmedTarget && pendingConfirmedTarget !== value.trim()) { setPendingConfirmedTarget(''); confirmSubmittedRef.current = undefined }
    if (confirmedAgentBaseUrl && confirmedAgentBaseUrl !== value.trim()) setConfirmedAgentBaseUrl('')
  }
  const handleConfirmAgentBaseUrl = (): void => {
    if (!confirmationState.required) return
    setPendingConfirmedTarget(confirmationState.target)
  }
  /**
   * 保存补丁里的确认字段：只来自本次用户点击确认、且目标仍是当前 B，
   * 不来自初始已确认值（避免普通编辑反复重发旧确认）。
   * 若确认的是推导出的 B（输入框留空），把确切 B 同步写入 agentBaseUrl，
   * 保证 Core 校验「confirmation === agentBaseUrl」与运行时使用同一端点。
   */
  const confirmationPatch = pendingConfirmedTarget
    ? buildPiAgentConfirmationPatch({
        confirmed: pendingConfirmedTarget === confirmationState.target,
        needsConfirmation: confirmationState.required,
        target: pendingConfirmedTarget,
      })
    : undefined
  /** 已由 effect 触发过保存的确认值：避免同一确认在保存尚未返回时被重复携带、重复请求。 */
  const confirmSubmittedRef = React.useRef<string | undefined>(undefined)
  const draft = React.useMemo<ChannelUpdateInput>(() => ({
    name, provider, baseUrl, models, enabled,
    ...(agentBaseUrlEditedRef.current ? { agentBaseUrl: agentBaseUrl.trim() } : {}),
    ...(provider === 'xai' && (credentialMode !== 'oauth' || oauthConfigured)
      ? { credentialMode, ...(credentialMode !== 'oauth' ? { apiProtocol } : {}) } : {}),
    ...(!oauthCredentials && keyEdited && apiKey.trim() ? { apiKey } : {}),
  }), [name, provider, baseUrl, agentBaseUrl, models, enabled, credentialMode, apiProtocol, oauthConfigured, oauthCredentials, keyEdited, apiKey])
  const draftRef = React.useRef(draft)
  draftRef.current = draft
  const confirmationPatchRef = React.useRef<ChannelUpdateInput['confirmedPiAgentBaseUrl']>(undefined)
  confirmationPatchRef.current = confirmationPatch
  const baselineRef = React.useRef<ChannelUpdateInput>(draft)
  const [saveRevision, setSaveRevision] = React.useState(0)
  const [saveError, setSaveError] = React.useState<string | null>(null)
  const [leaving, setLeaving] = React.useState(false)
  const autoSaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveDraftRef = React.useRef<(next: ChannelUpdateInput) => Promise<void>>(async () => {})
  const queue = React.useMemo(() => createSerialDraftQueue<ChannelUpdateInput>((next) => saveDraftRef.current(next)), [channel?.id])
  saveDraftRef.current = async (next) => {
    if (!channel) return
    if (next.provider === 'xai' && next.credentialMode === 'api-key' && channel.credentialMode === 'oauth' && !next.apiKey) {
      throw new Error('切换 API Key 认证后请填写新的 API Key')
    }
    const patch = buildChannelDraftPatch(baselineRef.current, next)
    // 确认字段只随用户显式确认后的保存一次性写出；未确认、改址或同址都不带出。
    // 确认的 B 就是即将保存的 agentBaseUrl：同时把该确切字符串写进 agentBaseUrl，
    // 这样 Core 校验「confirmedPiAgentBaseUrl === agentBaseUrl」与运行时用同一个 B。
    if (confirmationPatchRef.current !== undefined) {
      patch.confirmedPiAgentBaseUrl = confirmationPatchRef.current
      patch.agentBaseUrl = confirmationPatchRef.current
    }
    if (Object.keys(patch).length === 0) return
    // 确认字段一旦开始发送即销掉待发标记，避免 effect 重跑重复携带与重复请求。
    if (confirmationPatchRef.current !== undefined) confirmationPatchRef.current = undefined
    if (next.provider !== undefined && next.provider !== channel.provider && !isLocalModelProvider(next.provider) && !next.apiKey && !usesOAuthCredentials(next.provider, next.credentialMode)) {
      throw new Error('更换供应商后请填写新的 API Key')
    }
    setSaving(true)
    try {
      const savedChannel = await updateChannel(channel.id, patch)
      setChannels((current) => current.map((item) => item.id === savedChannel.id ? savedChannel : item))
      const eligible = isAgentEligibleChannel(savedChannel)
      if (eligible !== lastAgentEligibleRef.current) {
        await onAgentEligibilityChange?.(savedChannel, eligible)
        lastAgentEligibleRef.current = eligible
      }
      baselineRef.current = next
      // 确认字段已随本次保存落盘；已落盘的确认保留在表单状态里，
      // 后续显式保存不会因地址未变而反复重写。
      if (patch.confirmedPiAgentBaseUrl && savedChannel.confirmedPiAgentBaseUrl === patch.confirmedPiAgentBaseUrl && draftRef.current === next) {
        setConfirmedAgentBaseUrl(savedChannel.confirmedPiAgentBaseUrl)
        setPendingConfirmedTarget('')
        confirmSubmittedRef.current = undefined
        // 表单输入与基线对齐到实际保存的 B，避免下一次普通编辑重复带出 agentBaseUrl。
        if (savedChannel.agentBaseUrl) setAgentBaseUrl(savedChannel.agentBaseUrl)
        agentBaseUrlEditedRef.current = true
        // 下次增量以已保存结果为基线，不再重复携带确认与地址。
        baselineRef.current = {
          ...next,
          ...(savedChannel.agentBaseUrl ? { agentBaseUrl: savedChannel.agentBaseUrl } : {}),
          ...(savedChannel.confirmedPiAgentBaseUrl ? { confirmedPiAgentBaseUrl: savedChannel.confirmedPiAgentBaseUrl } : {}),
        }
      }
      if (mountedRef.current) {
        setSaveError(null)
        setSaveRevision((revision) => revision + 1)
      }
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }
  const pendingOAuth = isEdit && provider === 'xai' && credentialMode === 'oauth' && !oauthConfigured
  const pendingOAuthRef = React.useRef(pendingOAuth)
  pendingOAuthRef.current = pendingOAuth
  const flushEdit = React.useCallback(async (): Promise<boolean> => {
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
    if (pendingOAuthRef.current) {
      setSaveError('请先完成订阅登录，再保存认证方式变更')
      return false
    }
    queue.replace(draftRef.current)
    try {
      await queue.flush()
      return true
    } catch (error) {
      if (mountedRef.current) setSaveError(error instanceof Error ? error.message : '保存失败，请重试')
      return false
    }
  }, [queue])

  React.useEffect(() => {
    if (!isEdit || discardedRef.current || oauthLoggingIn) return
    const pendingConfirm = confirmationPatch !== undefined && confirmSubmittedRef.current !== confirmationPatch
    // 正在保存时由在途 drain 收尾：不能把草稿再塞进队列，否则 drain 会立刻重复发送同一确认。
    if (saving && !pendingConfirm) return
    if (Object.keys(buildChannelDraftPatch(baselineRef.current, draft)).length === 0 && !pendingConfirm) {
      queue.cancel()
      return
    }
    queue.replace(draft)
    // 失败草稿保持 dirty，由用户重试；不在错误状态循环发请求。
    if (saveError) return
    // 用户刚点的「确认」是一次显式操作：立即保存，不等防抖。
    if (pendingConfirm) { confirmSubmittedRef.current = confirmationPatch; void flushEdit(); return }
    autoSaveTimerRef.current = setTimeout(() => { void flushEdit() }, AUTO_SAVE_DELAY)
    return () => { if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current) }
  }, [isEdit, draft, confirmationPatch, queue, flushEdit, saveRevision, saveError, saving, oauthLoggingIn])

  React.useEffect(() => () => {
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
    queue.cancel()
  }, [queue])

  // 配置改变后旧测试/发现不再属于当前草稿，允许立即发起新请求。
  React.useEffect(() => {
    discoveryRequestRef.current += 1
    testRequestRef.current += 1
    cancelNetworkRequests()
    setFetchingModels(false)
    setTesting(false)
    setFetchResult(null)
    setTestResult(null)
  }, [requestKey])

  React.useEffect(() => {
    testRequestRef.current += 1
    cancelNetworkRequests('test')
    setTesting(false)
    setTestResult(null)
  }, [testKey, cancelNetworkRequests])

  // 切换供应商时自动更新 Base URL 与名称，Anthropic 兼容渠道自动添加预设模型
  const handleProviderChange = (newProvider: string): void => {
    if (isEdit && newProvider === 'openai-codex' && channel.provider !== 'openai-codex') {
      toast.info('请新建 ChatGPT 订阅渠道并完成授权')
      return
    }
    if (oauthLoginActiveRef.current) return
    discoveryRequestRef.current += 1
    testRequestRef.current += 1
    const p = newProvider as ProviderType
    // 若 name 为空或仍是上一个 provider 的默认名称，则用新 provider 的名称覆盖；用户手动改过的 name 不动
    const trimmedName = name.trim()
    if (!trimmedName || trimmedName === PROVIDER_LABELS[provider]) {
      setName(PROVIDER_LABELS[p])
    }
    setProvider(p)
    setBaseUrl(PROVIDER_DEFAULT_URLS[p])
    keyRevisionRef.current += 1
    keyEditedRef.current = true
    setKeyEdited(true)
    setApiKey('')
    autoDiscoveryKeyRef.current = null
    modelsUserEditedRef.current = false
    setCredentialMode('api-key')
    setApiProtocol('responses')
    setOauthConfigured(false)
    agentBaseUrlEditedRef.current = false
    setAgentBaseUrl('')
    setConfirmedAgentBaseUrl('')
    setTestResult(null)
    setFetchResult(null)
    setModelFilter('')
    // 换供应商意味着协议和模型命名空间都变了：清空旧模型，由端点发现或用户手填重新确定清单。
    // 这里不预置任何「这家供应商大概有哪些模型」的清单——预置清单会冒充真实端点能力，
    // 用户看起来像已配置完成，实际可能拿不到服务，也看不到账号真实的可用模型。
    setModels([])
  }

  /**
   * 主地址（OpenAI / Anthropic 端点）变化。
   *
   * Agent 端点是由主地址推导的派生值：如果把它当显式值留在表单里，保存时会写回持久化，
   * 之后运行时优先用它，表现为「换了地址，Agent 还打旧地址」。因此只要用户没有真正
   * 覆盖（未手改过，或填的就是旧地址的推导值），就清空字段并重置「已编辑」标记；
   * 用户填了与旧推导不同的显式 Agent 入口时保留。
   */
  const handleBaseUrlChange = (value: string): void => {
    discoveryRequestRef.current += 1
    testRequestRef.current += 1
    const explicitAgentUrl = agentBaseUrl.trim()
    const derivedFromPreviousBaseUrl = inferAgentBaseUrl(provider, baseUrl, undefined)
    const followsDerivedValue = explicitAgentUrl === ''
      || (derivedFromPreviousBaseUrl !== undefined && isSameEndpoint(explicitAgentUrl, derivedFromPreviousBaseUrl))
    setBaseUrl(value)
    if (!agentBaseUrlEditedRef.current || followsDerivedValue) {
      agentBaseUrlEditedRef.current = false
      setAgentBaseUrl('')
    }
    // 主地址变了，旧确认失效（旧 A≠B 必须重新确认）。
    if (confirmedAgentBaseUrl && confirmedAgentBaseUrl !== confirmedPiAgentBaseUrlFor(value)) {
      setConfirmedAgentBaseUrl('')
      setPendingConfirmedTarget('')
      confirmSubmittedRef.current = undefined
    }
  }

  /**
   * 切换本地服务预设：只覆盖 OpenAI 兼容端点。
   *
   * 「自定义地址」不覆写输入框，方便用户先选预设再改端口。名称仅在仍是
   * 默认名或上一个预设名时才跟着变，避免覆盖用户自己起的渠道名。
   */
  const handleLocalRuntimePresetChange = (presetId: string): void => {
    const presetBaseUrl = localRuntimePresetBaseUrl(presetId)
    if (!presetBaseUrl) return
    handleBaseUrlChange(presetBaseUrl)
    const presetLabel = LOCAL_RUNTIME_PRESETS.find((preset) => preset.id === presetId)?.label
    const trimmedName = name.trim()
    const followsPresetLabel = LOCAL_RUNTIME_PRESETS.some((preset) => preset.label === trimmedName)
    if (presetLabel && (!trimmedName || trimmedName === PROVIDER_LABELS.local || followsPresetLabel)) {
      setName(presetLabel)
    }
  }

  /** 添加模型 */
  const handleAddModel = (): void => {
    const result = addManualModel(models, newModelId, newModelName)
    if (result.kind === 'empty') return
    if (result.kind === 'invalid') {
      toast.warning('模型 ID 不能包含空格或换行', { id: 'invalid-model-id-warn' })
      return
    }
    if (result.kind === 'duplicate') {
      toast.warning(`模型 ${result.id} 已在列表中`, { id: 'duplicate-model-warn' })
      return
    }

    modelsUserEditedRef.current = true
    setModels(result.models)
    setNewModelId('')
    setNewModelName('')
  }

  /** 删除模型 */
  const handleRemoveModel = (modelId: string): void => {
    modelsUserEditedRef.current = true
    setModels((prev) => prev.filter((m) => m.id !== modelId))
  }

  /** 切换模型启用状态（点击可用模型 → 启用，点击已启用模型 → 禁用） */
  const handleToggleModel = (modelId: string): void => {
    setModels((prev) =>
      prev.map((m) => (m.id === modelId ? { ...m, enabled: !m.enabled } : m))
    )
  }

  /**
   * 切换模型上的 1M 上下文偏好。
   *
   * 写入的是显式强开 / 强关；模型未手动设置过时显示的是自动判定结果。
   */
  const handleToggleModel1M = (modelId: string): void => {
    setModels((prev) => prev.map((model) => (
      model.id === modelId
        ? { ...model, context1m: resolveModel1MToggleState(model, provider).nextExplicit }
        : model
    )))
  }

  /**
   * 是否具备发起模型发现的条件。
   *
   * Ollama 走本机 /api/tags，不需要 Key；其余供应商必须同时有地址与凭证。
   */
  // 未确认独立 Agent 地址（A≠B）时不能自动发现/手动拉取：确认前不得自动向 B 发出凭据请求。
  const canDiscoverModels = discoveryEndpointReady
    && (isLocalModelProvider(provider) || Boolean(apiKey.trim()))
    && !oauthCredentials
    && !pendingConfirmation

  /**
   * 从供应商 API 拉取可用模型列表（自动发现与手动点击共用）。
   *
   * 远端发现失败只反馈结果，不能把失败误当成权威空列表，
   * 否则编辑模式的 auto-save 会错误覆盖用户现有模型配置。
   */
  const runModelDiscovery = React.useCallback(async (options?: { keepPreviousResult?: boolean }): Promise<void> => {
    if (!canDiscoverModels) return
    cancelNetworkRequests('discovery')
    const requestId = ++discoveryRequestRef.current
    const networkId = `${formRequestScopeRef.current}-discovery-${requestId}`
    activeNetworkRequestsRef.current.set(networkId, 'discovery')
    const key = requestKeyRef.current

    setFetchingModels(true)
    if (!options?.keepPreviousResult) setFetchResult(null)

    try {
      // 目录探测：Anthropic 协议的 Pi 用 Agent 端点，其余用主地址。
      const result = await fetchModels({
        requestId: networkId,
        provider,
        baseUrl,
        apiKey,
        ...(provider === 'xai' && credentialMode !== 'oauth' ? { apiProtocol } : {}),
        ...(discoveryRuntime ? { runtime: discoveryRuntime, agentBaseUrl: agentEndpoint } : {}),
        ...(discoveryRuntime && agentConfirmationConfirmed ? { confirmedPiAgentBaseUrl: currentAgentBaseUrl } : {}),
      })

      if (!mountedRef.current || !isCurrentAsyncRequest(requestId, discoveryRequestRef.current, key, requestKeyRef.current)) return
      setFetchResult(result)

      if (!result.success) return

      setModels((prev) => applyModelDiscoveryResult(prev, result))
    } catch (error) {
      // IPC 异常同样只显示失败，保留用户当前全部模型配置。
      if (!mountedRef.current || !isCurrentAsyncRequest(requestId, discoveryRequestRef.current, key, requestKeyRef.current)) return
      setFetchResult({ success: false, message: '拉取模型请求失败', models: [] })
    } finally {
      activeNetworkRequestsRef.current.delete(networkId)
      if (mountedRef.current && isCurrentAsyncRequest(requestId, discoveryRequestRef.current, key, requestKeyRef.current)) setFetchingModels(false)
    }
  }, [canDiscoverModels, provider, baseUrl, apiKey, apiProtocol, credentialMode, discoveryRuntime, agentEndpoint, agentConfirmationConfirmed, currentAgentBaseUrl])

  /** 手动「从供应商获取」：覆盖上一次结果提示，并记下尝试键避免与自动发现重复请求 */
  const handleFetchModels = (): void => {
    autoDiscoveryKeyRef.current = buildModelDiscoveryAttemptKey({
      provider,
      baseUrl: discoveryBaseUrl,
      apiKey,
    })
    void runModelDiscovery()
  }

  /**
   * 自动从供应商发现模型清单。
   *
   * 渠道不再预置任何模型，清单必须来自端点本身：地址与凭证就绪且当前没有任何模型时自动拉取一次。
   * 同一个「供应商 + 地址 + 凭证」组合只尝试一次，错误凭证不会反复打点；
   * 改地址 / 改 Key / 手动点击「从供应商获取」都会重新发起。
   */
  React.useEffect(() => {
    const attemptKey = buildModelDiscoveryAttemptKey({
      provider,
      baseUrl: discoveryBaseUrl,
      apiKey,
    })
    const shouldDiscover = shouldAutoDiscoverModels({
      canDiscover: canDiscoverModels,
      modelCount: models.length,
      fetching: fetchingModels,
      awaitingCredentials: isEdit && !apiKeyLoaded,
      userEditedModels: modelsUserEditedRef.current,
      attemptKey,
      lastAttemptKey: autoDiscoveryKeyRef.current,
    })
    if (!shouldDiscover) return

    const timer = setTimeout(() => {
      autoDiscoveryKeyRef.current = attemptKey
      void runModelDiscovery({ keepPreviousResult: true })
    }, AUTO_DISCOVERY_DELAY)
    return () => clearTimeout(timer)
  }, [isEdit, apiKeyLoaded, models.length, fetchingModels, canDiscoverModels, provider, baseUrl, apiKey, credentialMode, discoveryRuntime, discoveryBaseUrl, runModelDiscovery])

  /** 测试连接（直接使用表单当前值，无需先保存） */
  const handleTest = async (): Promise<void> => {
    if (oauthCredentials) return
    if ((!isLocalModelProvider(provider) && !apiKey.trim()) || !testEndpointReady) return

    cancelNetworkRequests('test')
    setTesting(true)
    const requestId = ++testRequestRef.current
    const networkIds: string[] = []
    const key = testKeyRef.current
    setTestResult(null)

    try {
      const selectedModel = models.find((model) => model.enabled)?.id
      // 只测一次：启用 Agent 且为 Anthropic 协议时测独立 Agent 地址（runtime=pi），
      // 其余情况测 Chat 主地址（不传 runtime）；不再请求 runtime=claude。
      const runtime: AgentRuntimeMode | undefined = piConsumesAnthropicEndpoint && !pendingConfirmation ? 'pi' : undefined
      const networkId = `${formRequestScopeRef.current}-test-${requestId}-${runtime ?? 'chat'}`
      networkIds.push(networkId)
      activeNetworkRequestsRef.current.set(networkId, 'test')
      const result = await testDirect({
        requestId: networkId,
        provider, baseUrl, apiKey, ...(runtime ? { runtime } : {}),
        ...(provider === 'xai' && credentialMode !== 'oauth' ? { apiProtocol } : {}),
        ...(selectedModel ? { modelId: selectedModel } : {}),
        ...(runtime ? { agentBaseUrl: agentEndpoint } : {}),
        ...(runtime && agentConfirmationConfirmed ? { confirmedPiAgentBaseUrl: currentAgentBaseUrl } : {}),
      })
      const resultWithLabel = { ...result, message: `${runtime === 'pi' ? 'Pi / Chat' : 'Chat'}：${result.message}` }
      if (mountedRef.current && isCurrentAsyncRequest(requestId, testRequestRef.current, key, testKeyRef.current)) setTestResult(resultWithLabel)
    } catch (error) {
      // 某一 IPC 异常时也中断同轮尚未结束的其它内核请求，不影响新一轮。
      for (const id of networkIds) {
        if (!activeNetworkRequestsRef.current.has(id)) continue
        activeNetworkRequestsRef.current.delete(id)
        void window.electronAPI.cancelChannelRequest(id).catch(() => {})
      }
      if (mountedRef.current && isCurrentAsyncRequest(requestId, testRequestRef.current, key, testKeyRef.current)) setTestResult({ success: false, message: '测试请求失败' })
    } finally {
      for (const id of networkIds) activeNetworkRequestsRef.current.delete(id)
      if (mountedRef.current && isCurrentAsyncRequest(requestId, testRequestRef.current, key, testKeyRef.current)) setTesting(false)
    }
  }

  const loadCodexModels = React.useCallback(async (): Promise<void> => {
    const requestId = ++discoveryRequestRef.current
    const key = requestKeyRef.current
    setFetchingModels(true)
    try {
      const catalog = await window.electronAPI.listCodexModels()
      if (!mountedRef.current || !isCurrentAsyncRequest(requestId, discoveryRequestRef.current, key, requestKeyRef.current)) return
      setModels((previous) => applyModelDiscoveryResult(previous, { success: true, message: 'Pi Codex 模型目录', models: catalog }, 'builtin-catalog'))
      setFetchResult({ success: true, message: 'Pi Codex 模型目录（账号可用性以实际订阅为准）', models: catalog })
    } catch {
      if (mountedRef.current && isCurrentAsyncRequest(requestId, discoveryRequestRef.current, key, requestKeyRef.current)) {
        setFetchResult({ success: false, message: 'Codex 模型目录读取失败，请重试', models: [] })
      }
    } finally {
      if (mountedRef.current && isCurrentAsyncRequest(requestId, discoveryRequestRef.current, key, requestKeyRef.current)) setFetchingModels(false)
    }
  }, [])
  const loadXaiModels = React.useCallback(async (): Promise<void> => {
    const requestId = ++discoveryRequestRef.current
    const key = requestKeyRef.current
    setFetchingModels(true)
    try {
      const catalog = await window.electronAPI.listXaiModels()
      if (!mountedRef.current || !isCurrentAsyncRequest(requestId, discoveryRequestRef.current, key, requestKeyRef.current)) return
      setModels((previous) => applyModelDiscoveryResult(previous, { success: true, message: 'Pi xAI 模型目录', models: catalog }, 'builtin-catalog'))
      setFetchResult({ success: true, message: 'Pi xAI 模型目录（账号可用性以实际订阅为准）', models: catalog })
    } catch {
      if (mountedRef.current && isCurrentAsyncRequest(requestId, discoveryRequestRef.current, key, requestKeyRef.current)) setFetchResult({ success: false, message: 'xAI 模型目录读取失败，请重试', models: [] })
    } finally {
      if (mountedRef.current && isCurrentAsyncRequest(requestId, discoveryRequestRef.current, key, requestKeyRef.current)) setFetchingModels(false)
    }
  }, [])
  React.useEffect(() => {
    if (provider === 'openai-codex') void loadCodexModels()
    if (provider === 'xai' && credentialMode === 'oauth') void loadXaiModels()
  }, [provider, credentialMode, loadCodexModels, loadXaiModels])

  const handleCodexReauthorize = async (): Promise<void> => {
    if (!channel) {
      await handleCreate()
      return
    }
    if (!channel || oauthLoginActiveRef.current) return
    oauthLoginActiveRef.current = true
    setOauthLoggingIn(true)
    setOauthError(null)
    try {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
      queue.cancel()
      await queue.settle()
      const updated = await loginCodex(channel.id)
      if (!mountedRef.current) return
      setChannels((current) => current.map((item) => item.id === updated.id ? updated : item))
      toast.success('ChatGPT 订阅授权成功')
    } catch (error) {
      if (mountedRef.current) setOauthError(error instanceof Error ? error.message : 'Codex 授权失败，请重试')
    } finally {
      oauthLoginActiveRef.current = false
      if (mountedRef.current) setOauthLoggingIn(false)
    }
  }
  const handleCancelCodexLogin = async (): Promise<void> => {
    try {
      await window.electronAPI.cancelCodexOAuthLogin()
    } catch {
      setOauthError('取消授权失败，请重试')
    }
  }

  /** 执行创建渠道 */
  const doCreate = React.useCallback(async (): Promise<Channel | null> => {
    if (createdChannelRef.current) return createdChannelRef.current
    if (creationRef.current) return creationRef.current
    if (saving || oauthLoginActiveRef.current) return null
    const input: ChannelCreateInput = {
      name,
      provider,
      baseUrl,
      agentBaseUrl: agentBaseUrl.trim() || undefined,
      // 创建时同样：只有用户明确确认过独立 Agent 地址才写确认字段。
      // 确认针对“表单展示的确切 B”：输入为空时按主地址推导，确认串必须与即将保存的地址一致。
      ...(confirmationPatch !== undefined ? { agentBaseUrl: confirmationPatch, confirmedPiAgentBaseUrl: confirmationPatch } : {}),
      ...(provider === 'xai' && {
        credentialMode,
        ...(credentialMode !== 'oauth' ? { apiProtocol } : {}),
      }),
      apiKey,
      models,
      enabled,
    }
    const validation = validateChannelCreation(input)
    if (validation) {
      toast.warning(validation, { id: 'channel-validation' })
      return null
    }
    setSaving(true)
    setOauthError(null)
    if (oauthCredentials) {
      oauthLoginActiveRef.current = true
      setOauthLoggingIn(true)
    }
    const operation = (async (): Promise<Channel | null> => {
    try {
      const { apiKey: _key, provider: _provider, credentialMode: _mode, ...oauthInput } = input
      const savedChannel = provider === 'openai-codex'
        ? await loginCodex(oauthInput)
        : provider === 'xai' && credentialMode === 'oauth'
          ? await loginXai(oauthInput)
          : await createChannel(input)
      if (!mountedRef.current) return null
      createdChannelRef.current = savedChannel
      if (isAgentEligibleChannel(savedChannel)) {
        try {
          await onAgentEligibilityChange?.(savedChannel, true)
        } catch {
          toast.error('渠道已创建，但 Agent 默认配置更新失败')
        }
      }
      toast.success('渠道创建成功')
      return savedChannel
    } catch (error) {
      console.error('[模型配置表单] 创建失败:', error)
      toast.error('渠道创建失败，请检查配置后重试')
      if (oauthCredentials && mountedRef.current) setOauthError(error instanceof Error ? error.message : '订阅授权失败，请重试')
      return null
    } finally {
      oauthLoginActiveRef.current = false
      if (mountedRef.current) { setSaving(false); setOauthLoggingIn(false) }
    }
    })()
    creationRef.current = operation
    try { return await operation }
    finally { if (creationRef.current === operation) creationRef.current = null }
  }, [name, provider, baseUrl, agentBaseUrl, credentialMode, apiProtocol, apiKey, models, enabled, saving, oauthCredentials, onAgentEligibilityChange, loginCodex, loginXai, createChannel, confirmationPatch])

  /** 创建渠道（仅新建模式） */
  const handleCreate = async (): Promise<void> => {
    const savedChannel = await doCreate()
    if (savedChannel && mountedRef.current) onSaved(savedChannel)
  }

  /** 检测表单是否有未保存内容 */
  const isDirty = isEdit
    ? saving || pendingOAuth || saveError !== null || Object.keys(buildChannelDraftPatch(baselineRef.current, draft)).length > 0
    : name.trim() !== '' || apiKey.trim() !== '' || models.length > 0 || provider !== 'anthropic' || baseUrl !== PROVIDER_DEFAULT_URLS.anthropic || agentBaseUrl.trim() !== '' || !enabled
  const hasNoModels = !isEdit && !models.some((model) => model.enabled)

  /** 返回按钮：创建模式下有未保存内容时拦截 */
  const handleBack = async (): Promise<void> => {
    if (leaving) return
    if (!isEdit && isDirty) {
      setShowExitDialog(true)
      return
    }
    if (isEdit) {
      setLeaving(true)
      const success = await flushEdit()
      setLeaving(false)
      if (success) onSaved()
      else setShowExitDialog(true)
    } else {
      onCancel()
    }
  }

  /** 放弃编辑 */
  const handleDiscard = async (): Promise<void> => {
    discardedRef.current = true
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
    queue.cancel()
    discoveryRequestRef.current += 1
    testRequestRef.current += 1
    cancelNetworkRequests()
    await queue.settle()
    setShowExitDialog(false)
    onCancel()
  }

  /** 保存并关闭（从弹窗触发） */
  const handleSaveAndClose = async (): Promise<void> => {
    if (isEdit) {
      if (await flushEdit()) { setShowExitDialog(false); onSaved() }
      return
    }
    const savedChannel = await doCreate()
    if (savedChannel) {
      setShowExitDialog(false)
      onSaved(savedChannel)
    }
  }

  React.useLayoutEffect(() => {
    setFormController({
      busy: saving || leaving || oauthLoggingIn,
      flush: isEdit ? flushEdit : async () => (await doCreate()) !== null,
      discard: async () => {
        discardedRef.current = true
        if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
        queue.cancel()
        discoveryRequestRef.current += 1
        testRequestRef.current += 1
        cancelNetworkRequests()
        await queue.settle()
      },
    })
    return () => setFormController(null)
  }, [isEdit, flushEdit, doCreate, queue, setFormController, saving, leaving, oauthLoggingIn])

  // 同步表单 dirty 状态到全局 atom（供 SettingsPanel 拦截侧边栏导航）
  React.useLayoutEffect(() => {
    setChannelFormDirty(isDirty)
    return () => { setChannelFormDirty(false) }
  }, [isDirty, setChannelFormDirty])

  // 拦截窗口关闭（Cmd+W / Alt+F4 / 点击窗口 X）
  React.useEffect(() => {
    if (!isDirty) return
    const handler = (e: BeforeUnloadEvent): void => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [isDirty])

  // ===== 模型分区 =====
  const enabledModels = models.filter((m) => m.enabled)
  const availableModels = React.useMemo(() => {
    const disabled = models.filter((m) => !m.enabled)
    if (!modelFilter.trim()) return disabled
    const keyword = modelFilter.trim().toLowerCase()
    return disabled.filter(
      (m) => m.id.toLowerCase().includes(keyword) || m.name.toLowerCase().includes(keyword)
    )
  }, [models, modelFilter])

  return (
    <div className="space-y-6">
      {/* 标题栏 */}
      <div className="flex items-center gap-3">
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={handleBack}
          disabled={leaving || (!isEdit && saving) || oauthLoggingIn}
          aria-label="返回渠道列表"
          title="返回渠道列表"
        >
          <ArrowLeft size={18} />
        </Button>
        <h3 className="text-lg font-medium text-foreground flex-1">
          {isEdit ? '编辑模型配置' : '添加模型配置'}
        </h3>
        {/* 新建模式：创建按钮 */}
        {isEdit && (
          <Button size="sm" onClick={() => { void flushEdit() }} disabled={saving || leaving || oauthLoggingIn || !isDirty}>
            {saving && <Loader2 size={14} className="animate-spin" />}
            <span>{saveError ? '重试保存' : '保存'}</span>
          </Button>
        )}
        {!isEdit && (
          <Button
            size="sm"
            onClick={handleCreate}
            disabled={saving || oauthLoggingIn || !name.trim() || (!isLocalModelProvider(provider) && !oauthCredentials && !apiKey.trim())}
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            <span>{oauthCredentials ? '登录并创建' : '创建'}</span>
          </Button>
        )}
      </div>

      {/* 基本信息卡片 */}
      {isEdit && (
        <div role={saveError ? 'alert' : 'status'} aria-live="polite" className={cn('text-sm', saveError ? 'text-destructive' : 'text-muted-foreground')}>
          {saveError ? `未保存：${saveError}` : saving ? '保存中…' : isDirty ? '有未保存的更改' : '已保存'}
        </div>
      )}
      <SettingsSection title="基本信息">
        <SettingsCard>
          <SettingsSelect
            label="供应商类型"
            disabled={oauthLoggingIn || saving}
            value={provider}
            onValueChange={handleProviderChange}
            options={PROVIDER_SELECT_OPTIONS}
            placeholder="选择供应商"
          />
          {provider === 'local' && (
            <SettingsSelect
              label="本地服务"
              disabled={oauthLoggingIn || saving}
              value={resolveLocalRuntimePresetId(baseUrl)}
              onValueChange={handleLocalRuntimePresetChange}
              options={LOCAL_RUNTIME_PRESETS.map((preset) => ({ value: preset.id, label: preset.label }))}
              placeholder="选择本地服务"
              description="预设只填入 OpenAI 兼容端点（通常为 /v1）；端口不同可直接改下方地址，不影响连接方式。"
            />
          )}
          <SettingsInput
            label="供应商名称"
            value={name}
            onChange={setName}
            placeholder="例如: My Anthropic"
            required
          />
          {provider === 'xai' && (
            <SettingsSelect
              label="xAI 认证方式"
              disabled={oauthLoggingIn || saving}
              value={credentialMode}
              onValueChange={handleCredentialModeChange}
              options={[
                { value: 'api-key', label: 'xAI API Key（Chat + Agent）' },
                { value: 'oauth', label: 'Grok/X 订阅 OAuth（仅 Agent）' },
              ]}
              description="API Key 由 xAI API 计费；订阅 OAuth 使用 SuperGrok 或 X Premium。"
            />
          )}
          {provider === 'xai' && credentialMode !== 'oauth' && (
            <SettingsSelect
              label="API 协议"
              disabled={oauthLoggingIn || saving}
              value={apiProtocol}
              onValueChange={(value) => setApiProtocol(value as XaiApiProtocol)}
              options={[
                { value: 'responses', label: 'Responses（xAI 官方推荐）' },
                { value: 'chat-completions', label: 'Chat Completions（第三方中转）' },
              ]}
              description="官方 API 与支持 Responses 的中转选第一项；只实现 /chat/completions 的 Grok 中转选第二项。"
            />
          )}
          {showOpenAIEndpoint && (
            <SettingsInput
              label={primaryEndpointLabel}
              value={baseUrl}
              onChange={(value) => handleBaseUrlChange(value)}
              placeholder={provider === 'local' ? 'http://127.0.0.1:1234/v1' : 'https://api.example.com/v1'}
              description={baseUrl.trim()
                ? isLocalModelProvider(provider)
                  ? `预览：${buildPreviewUrl(baseUrl, provider, apiProtocol)}；${getLocalNetworkScope(baseUrl)}${describeEndpointMismatch(baseUrl, provider, apiProtocol)}`
                  : `预览：${buildPreviewUrl(baseUrl, provider, apiProtocol)}${describeEndpointMismatch(baseUrl, provider, apiProtocol)}`
                : undefined}
            />
          )}
          {/*
            留空时的真实行为（主进程 inferAgentBaseUrl，已实跑核对）：
            - 有官方默认入口的供应商 → 用官方入口（即 placeholder 显示的值）
            - custom / anthropic-compatible / openai 等 → 沿用渠道的 OpenAI 端点
            - deepseek 按地址形态分：官方地址用官方入口，第三方地址沿用 OpenAI 端点
            文案必须与运行时一致，不写一个不会生效的示例地址。
          */}
          {showAnthropicEndpoint && (
            <SettingsInput
              label={agentEndpointLabel}
              value={agentBaseUrl}
              onChange={handleAgentBaseUrlChange}
              placeholder={PROVIDER_DEFAULT_AGENT_URLS[provider]}
              description={(() => {
                const guidance = provider === 'deepseek'
                  ? 'Agent 使用；留空自动推导：官方地址用官方入口，第三方地址沿用主地址'
                  : PROVIDER_DEFAULT_AGENT_URLS[provider]
                    ? 'Agent 使用；留空用官方默认入口'
                    : 'Agent 使用；留空沿用主地址'
                return agentEndpointPreview ? `预览：${agentEndpointPreview}；${guidance}` : guidance
              })()}
            />
          )}
          {showAnthropicEndpoint && confirmationState.required && (
            <div className="px-4 py-3 space-y-2" role="group" aria-label="确认 Agent 地址">
              {agentConfirmationConfirmed ? (
                <div role="status" className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-sm font-medium text-foreground">已确认 Agent 使用此地址</p>
                    <p className="break-all text-xs text-muted-foreground">{confirmationState.target}</p>
                  </div>
                  <Button type="button" variant="outline" size="sm" disabled={oauthLoggingIn || saving} onClick={handleConfirmAgentBaseUrl}>
                    重新确认
                  </Button>
                </div>
              ) : (
                <div role="alert" className="space-y-2">
                  <p className="text-sm font-medium text-foreground">Agent 使用与 Chat 不同的地址，请确认目标</p>
                  <p className="break-all text-xs text-muted-foreground">{confirmationState.target}</p>
                  <div className="flex items-center gap-2">
                    <Button type="button" size="sm" disabled={oauthLoggingIn || saving || !name.trim()} onClick={handleConfirmAgentBaseUrl}>
                      仅将此地址用于 Agent
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
          {/* API Key + 测试连接同行 */}
          <div className="px-4 py-3 space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor={oauthCredentials ? undefined : 'channel-api-key'} className="text-sm font-medium text-foreground">{oauthCredentials ? '订阅凭据' : `API Key${isLocalModelProvider(provider) ? '（可选）' : ''}`}</label>
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={testing ? () => {
                  testRequestRef.current += 1
                  cancelNetworkRequests('test')
                  setTesting(false)
                  setTestResult({ success: false, cancelled: true, message: '测试已取消' })
                } : handleTest}
                disabled={oauthCredentials || (!isLocalModelProvider(provider) && !apiKey.trim()) || !testEndpointReady}
                className="h-7 text-xs"
              >
                {testing ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Zap size={12} />
                )}
                <span>{testing ? '取消测试' : '测试连接'}</span>
              </Button>
            </div>
            {provider === 'xai' && credentialMode === 'oauth' ? (
              <div className="space-y-2" aria-busy={oauthLoggingIn}>
              <Button type="button" variant="outline" className="w-full" disabled={oauthLoggingIn || saving} onClick={async () => {
                if (!channel) { await handleCreate(); return }
                if (oauthLoginActiveRef.current) return
                oauthLoginActiveRef.current = true
                const loginKey = requestKeyRef.current
                setOauthLoggingIn(true)
                setOauthError(null)
                try {
                  if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
                  queue.cancel()
                  await queue.settle()
                  const updated = await loginXai(channel.id)
                  if (!mountedRef.current || loginKey !== requestKeyRef.current) return
                  setOauthConfigured(true)
                  setApiKey('')
                  setModels(updated.models)
                  setChannels((current) => current.map((item) => item.id === updated.id ? updated : item))
                  setSaveError(null)
                  toast.success('xAI 订阅登录成功')
                } catch (error) {
                  if (mountedRef.current) setOauthError(error instanceof Error ? error.message : 'xAI 订阅登录失败，请重试')
                } finally {
                  oauthLoginActiveRef.current = false
                  if (mountedRef.current) setOauthLoggingIn(false)
                }
              }}>
                {oauthLoggingIn ? <Loader2 size={14} className="animate-spin" /> : <Zap size={14} />}
                <span>{oauthLoggingIn ? '等待浏览器授权...' : isEdit ? '重新授权 Grok/X 订阅' : '登录并创建 Grok/X 订阅'}</span>
              </Button>
              {oauthLoggingIn && <Button type="button" variant="outline" className="w-full" onClick={async () => {
                try { await window.electronAPI.cancelXaiOAuthLogin() }
                catch { setOauthError('取消授权失败，请重试') }
              }}>取消授权</Button>}
              {oauthLoggingIn && <p role="status" aria-live="polite" className="sr-only">等待 Grok/X 订阅授权</p>}
              {oauthError && <p role="alert" className="text-xs text-destructive">{oauthError}</p>}
              </div>
            ) : provider === 'openai-codex' ? (
              <div className="space-y-2">
                <Button type="button" variant="outline" className="w-full" disabled={oauthLoggingIn || saving}
                  onClick={handleCodexReauthorize}>
                  {oauthLoggingIn ? <Loader2 size={14} className="animate-spin" /> : <Zap size={14} />}
                  <span>{oauthLoggingIn ? '等待 ChatGPT 授权...' : isEdit ? '重新授权 ChatGPT 订阅' : '创建时登录 ChatGPT 订阅'}</span>
                </Button>
                {oauthLoggingIn && <Button type="button" variant="outline" className="w-full" onClick={handleCancelCodexLogin}>取消授权</Button>}
                {oauthLoggingIn && <p role="status" aria-live="polite" className="sr-only">等待 ChatGPT 订阅授权</p>}
                {oauthError && <p role="alert" className="text-xs text-destructive">{oauthError}</p>}
              </div>
            ) : <div className="relative">
              <Input
                id="channel-api-key"
                type={showApiKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => { discoveryRequestRef.current += 1; testRequestRef.current += 1; keyRevisionRef.current += 1; keyEditedRef.current = true; setKeyEdited(true); setApiKey(e.target.value) }}
                placeholder={isLocalModelProvider(provider) ? '本地服务通常无需 Key；要求认证时填写它生成的 Key' : (isEdit ? '留空则不更新' : '输入 API Key')}
                required={!isEdit && !isLocalModelProvider(provider)}
                className="pr-10"
              />
              <button
                type="button"
                onClick={() => setShowApiKey(!showApiKey)}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground transition-colors"
                aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                aria-pressed={showApiKey}
              >
                {showApiKey ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>}
            {provider === 'xai' && credentialMode === 'oauth' && (
              <div className="text-xs text-muted-foreground">OAuth 凭据只保存在本机加密存储中，Chat 需要单独配置 xAI API Key。</div>
            )}
            {testResult && (
              <div role="status" aria-live="polite" className={cn(
                'flex items-center gap-1.5 text-xs',
                testResult.cancelled ? 'text-muted-foreground' : testResult.success ? 'text-emerald-600' : 'text-destructive'
              )}>
                {testResult.success ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                <span>{testResult.message}</span>
              </div>
            )}
          </div>
          <SettingsToggle
            label="启用此配置"
            description="关闭后该配置的模型不会在选择列表中出现"
            checked={enabled}
            onCheckedChange={setEnabled}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 已启用模型 */}
      <SettingsSection
        title="已启用模型"
        description={
          enabledModels.length > 0
            ? `${enabledModels.length} 个模型 · 点右侧「1M 上下文」可切换长上下文窗口`
            : undefined
        }
      >
        <SettingsCard divided={false}>
          {enabledModels.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm text-muted-foreground">
              {models.length === 0
                ? provider === 'openai-codex'
                  ? 'Codex 模型目录尚未加载'
                  : isLocalModelProvider(provider)
                    ? '还没有模型清单：选择本地服务并填写地址后会自动读取，也可以手动添加模型 ID'
                    : '还没有模型清单：填写 API Key 后会自动从供应商获取，也可以手动添加模型 ID'
                : '还没有启用任何模型，从下方可用模型中选择'}
            </div>
          ) : (
            <div className="divide-y divide-border/50">
              {enabledModels.map((model) => (
                <div
                  key={model.id}
                  className="flex items-center gap-2 px-4 py-2.5 group"
                >
                  <CheckCircle2 size={14} className="text-emerald-500 flex-shrink-0" />
                  <span className="text-sm text-foreground flex-1">
                    {model.name}
                    {model.name !== model.id && (
                      <span className="text-muted-foreground ml-1">({model.id})</span>
                    )}
                  </span>
                  <Model1MToggle model={model} provider={provider} onToggle={handleToggleModel1M} />
                  <button
                    type="button"
                    onClick={() => handleToggleModel(model.id)}
                    className="p-0.5 text-muted-foreground hover:text-destructive transition-colors opacity-0 group-hover:opacity-100"
                    title="取消启用"
                  >
                    <X size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </SettingsCard>
      </SettingsSection>

      {/* 可用模型 */}
      <SettingsSection
        title="可用模型"
        action={
          <Button
            variant="outline"
            size="sm"
            type="button"
            onClick={fetchingModels ? () => {
              discoveryRequestRef.current += 1
              cancelNetworkRequests('discovery')
              setFetchingModels(false)
              setFetchResult({ success: false, cancelled: true, message: '模型获取已取消', models: [] })
            } : provider === 'openai-codex' ? loadCodexModels : provider === 'xai' && credentialMode === 'oauth' ? loadXaiModels : handleFetchModels}
            disabled={!fetchingModels && !oauthCredentials && !canDiscoverModels}
            className="h-7 text-xs"
          >
            {fetchingModels ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Download size={12} />
            )}
            <span>{fetchingModels ? '取消获取' : provider === 'openai-codex' ? '读取 Codex 目录' : provider === 'xai' && credentialMode === 'oauth' ? '读取 xAI 目录' : isLocalModelProvider(provider) ? '读取本机模型' : '从供应商获取'}</span>
          </Button>
        }
      >
        {/* 拉取结果提示 */}
        {fetchResult && (
          <div role="status" aria-live="polite" className={cn(
            'flex items-center gap-1.5 text-xs px-1',
            fetchResult.cancelled ? 'text-muted-foreground' : fetchResult.success ? 'text-emerald-600' : 'text-destructive'
          )}>
            {fetchResult.success ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
            <span>{fetchResult.message}</span>
          </div>
        )}

        <SettingsCard divided={false}>
          {/* 模型搜索过滤 */}
          {models.filter((m) => !m.enabled).length > 5 && (
            <div className="px-4 pt-3 pb-1">
              <div className="relative">
                <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={modelFilter}
                  onChange={(e) => setModelFilter(e.target.value)}
                  placeholder="搜索可用模型..."
                  className="h-8 text-sm pl-8"
                />
              </div>
            </div>
          )}

          {/* 可用模型计数 */}
          {models.filter((m) => !m.enabled).length > 0 && (
            <div className="px-4 pt-2 pb-1 text-xs text-muted-foreground">
              {modelFilter.trim()
                ? `${availableModels.length} / ${models.filter((m) => !m.enabled).length} 个可用模型`
                : `${models.filter((m) => !m.enabled).length} 个可用模型`}
            </div>
          )}

          <ScrollRegion className={cn('overflow-y-auto', availableModels.length > 8 ? 'h-[280px]' : undefined)}>
            <div className="divide-y divide-border/50">
              {availableModels.map((model) => (
                <div
                  key={model.id}
                  className="flex items-center gap-2 px-4 py-2.5 group cursor-pointer hover:bg-muted/30 transition-colors"
                  onClick={() => handleToggleModel(model.id)}
                >
                  <Plus size={14} className="text-muted-foreground flex-shrink-0" />
                  <span className="text-sm text-foreground flex-1">
                    {model.name}
                    {model.name !== model.id && (
                      <span className="text-muted-foreground ml-1">({model.id})</span>
                    )}
                  </span>
                  <Model1MToggle model={model} provider={provider} onToggle={handleToggleModel1M} />
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); handleRemoveModel(model.id) }}
                    className="p-0.5 text-muted-foreground hover:text-destructive transition-colors opacity-0 group-hover:opacity-100"
                    title="删除"
                  >
                    <X size={14} />
                  </button>
                </div>
              ))}

              {/* 搜索无结果提示 */}
              {modelFilter.trim() && availableModels.length === 0 && (
                <div className="px-4 py-6 text-center text-sm text-muted-foreground">
                  未找到匹配的模型
                </div>
              )}

              {/* 无可用模型提示 */}
              {!modelFilter.trim() && models.filter((m) => !m.enabled).length === 0 && models.length > 0 && (
                <div className="px-4 py-6 text-center text-sm text-muted-foreground">
                  所有模型已启用
                </div>
              )}
            </div>
          </ScrollRegion>

          {/* 手动添加模型 */}
          <div className="flex items-center gap-2 px-4 py-2.5 border-t border-border/50">
            <Input
              value={newModelId}
              onChange={(e) => setNewModelId(e.target.value)}
              placeholder="模型 ID（如 claude-opus-4-6）"
              className="flex-1 h-8 text-sm"
              onKeyDown={(e) => {
                // 中文输入法组词期间的 Enter 是确认候选词，不能当成「添加模型」
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleAddModel()
                }
              }}
            />
            <Input
              value={newModelName}
              onChange={(e) => setNewModelName(e.target.value)}
              placeholder="显示名称（可选）"
              className="flex-1 h-8 text-sm"
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleAddModel()
                }
              }}
            />
            <Button
              variant="ghost"
              size="icon"
              type="button"
              onClick={handleAddModel}
              disabled={!newModelId.trim()}
              className="h-8 w-8 flex-shrink-0"
            >
              <Plus size={18} />
            </Button>
          </div>
        </SettingsCard>
      </SettingsSection>

      {/* 退出拦截弹窗 */}
      <AlertDialog open={showExitDialog} onOpenChange={setShowExitDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>放弃未保存的更改？</AlertDialogTitle>
            <AlertDialogDescription>
              {hasNoModels
                ? '当前尚未启用任何模型，该渠道不会出现在模型选择列表中。'
                : '您填写的内容尚未保存，确定要放弃编辑吗？'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={(event) => { event.preventDefault(); void handleDiscard() }}>放弃未保存更改</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => { event.preventDefault(); void handleSaveAndClose() }}
              disabled={saving || oauthLoggingIn || !name.trim() || (!isEdit && !isLocalModelProvider(provider) && !oauthCredentials && !apiKey.trim())}
            >
              {saving ? <><Loader2 size={14} className="animate-spin" /> 保存中...</> : '保存并关闭'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
