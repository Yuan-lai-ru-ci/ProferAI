/**
 * ModelSelector - 模型选择器（Dialog + Command 搜索）
 *
 * 现代化设计：
 * - 大尺寸 Dialog，宽敞易读
 * - 按渠道分组，灰色背景供应商标题行
 * - 选中项左侧绿色竖条高亮
 * - 触发按钮：模型 logo + 模型名 + Chevron
 */

import * as React from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { ownsCoreChat, coreTargetsAtom, coreChannelsAtom, coreChannelsLoadedAtom, coreCatalogRevisionAtom } from '@/atoms/core-target-atoms'
import { ChevronDown, Cpu, Search, Layers2 } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@profer/ui/primitives/dialog'
import {
  conversationsAtom,
  selectedModelAtom,
  channelsAtom,
  channelsLoadedAtom,
  channelCatalogRefreshAtom,
  modelSelectorRequestAtom,
} from '@/atoms/chat-atoms'
import { authStatusAtom } from '@/atoms/identity-atoms'
import { useConversationModelOptional } from '@/hooks/useConversationSettings'
import { useAgentSessionIdOptional, useConversationIdOptional } from '@/contexts/session-context'
import { getModelLogo, getChannelLogo, DefaultLogo } from '@/lib/model-logo'
import { navigationController } from '@/lib/navigation-controller'
import { cn } from '@/lib/utils'
import { ChannelPlanQuotaBadge } from './ChannelPlanQuotaBadge'
import { AgentComposerToolTooltip, getAgentComposerToolTriggerClass } from '@/components/ai-elements/composer/ComposerTool'
import { updateChatComposerModel } from '@/domains/composer/composer-api'
import { isChannelEnabledForChat, isChannelEnabledForRuntime, runtimeDisplayName, type AgentRuntime, type Channel, type ModelOption } from '@profer/shared'
import { getChannelProtocol, getChannelSource, getOfficialChannelDisplayName, isOfficialChannel, isModelFamilyChannel, supportsChannelProtocol, type ChannelProtocol } from '@/lib/channel-model-groups'

/** 紧凑模式 Context — 窄面板中 ModelSelector 只显示圆形 logo */
export const CompactModelSelectorCtx = React.createContext(false)

/**
 * 从渠道列表构建扁平化的模型选项。
 *
 * 官方托管渠道可能属于同一个平台网关（例如多个 New API 渠道），
 * 它们提供的同名模型在用户界面上只应出现一次。用户自配渠道则始终
 * 保留独立选项，避免不同自配端点被错误地视为同一个路由。
 */
function buildModelOptions(
  channels: Channel[],
  filterChannelId?: string,
  filterChannelIds?: string[],
  preferredProtocol: ChannelProtocol = 'openai',
  strictProtocolFilter = false,
  runtime?: AgentRuntime,
): ModelOption[] {
  const optionsByModel = new Map<string, ModelOption>()

  // 官方同名模型「保留第一个匹配项作为代表渠道」，遍历顺序直接决定发送落点。
  // 按 channel.id 排序让代表渠道确定，避免渠道列表顺序变化导致同一模型的
  // 发送落点漂移（last-writer-wins 不确定性）。
  const orderedChannels = [...channels].sort((a, b) => a.id.localeCompare(b.id))
  for (const channel of orderedChannels) {
    if (!channel.enabled) continue
    if (!strictProtocolFilter && !isChannelEnabledForChat(channel)) continue
    if (filterChannelId && channel.id !== filterChannelId) continue
    if (filterChannelIds && filterChannelIds.length > 0 && !filterChannelIds.includes(channel.id)) continue

    const protocol = getChannelProtocol(channel.provider)
    // 指定内核（Agent 输入区）时，跨内核渠道不再直接隐藏：选项置灰并附原因，
    // 让用户看得见「为什么这个模型不能选」，而不是以为模型被删了。
    if (strictProtocolFilter && !supportsChannelProtocol(channel, preferredProtocol) && runtime === undefined) continue
    const runtimeCompatible = runtime === undefined ? true : isChannelEnabledForRuntime(channel, runtime)
    const runtimeUnavailableReason = runtimeCompatible || runtime === undefined
      ? undefined
      : (`仅支持 ${runtimeDisplayName(runtime === 'pi' ? 'claude' : 'pi')} 引擎` as const)
    // 同分时保留旧行为（协议优先的已有项胜出，否则后出现者胜）；额外规则：
    // 「本内核可用」的代表渠道必须赢过「不可用」的，否则模型明明有可用渠道却被置灰。
    const score = (option: ModelOption): number =>
      (option.runtimeCompatible === false ? 0 : 2) + (option.protocol === preferredProtocol ? 1 : 0)

    for (const model of channel.models) {
      if (!model.enabled) continue
      const source = getChannelSource(channel)
      // 只有官方托管渠道进入模型池；用户自配渠道按 channel + model 独立展示。
      const key = source === 'official'
        ? `${source}:${model.id}`
        : `${source}:${channel.id}:${model.id}`
      const existing = optionsByModel.get(key)
      if (existing) {
        existing.channelCount = (existing.channelCount ?? 0) + 1
        // 官方同名模型优先选当前运行时需要的协议；同协议重复保留第一个作为代表渠道。
        const existingScore = score(existing)
        const candidateScore = score({
          channelId: channel.id,
          channelName: channel.name,
          modelId: model.id,
          modelName: model.name,
          provider: channel.provider,
          protocol,
          runtimeCompatible,
        })
        if (existingScore > candidateScore) continue
        if (existingScore === candidateScore && existing.protocol === preferredProtocol) continue
      }

      optionsByModel.set(key, {
        channelId: channel.id,
        channelName: channel.name,
        modelId: model.id,
        modelName: model.name,
        provider: channel.provider,
        multiplier: model.multiplier,
        protocol,
        channelCount: existing ? existing.channelCount : 1,
        ...(runtime === undefined ? {} : { runtimeCompatible }),
        ...(runtimeUnavailableReason ? { runtimeUnavailableReason } : {}),
      })
    }
  }

  return Array.from(optionsByModel.values())
}

/** 按渠道分组模型选项 */
function groupByChannel(options: ModelOption[]): Map<string, ModelOption[]> {
  const groups = new Map<string, ModelOption[]>()

  for (const option of options) {
    const key = option.channelId
    const group = groups.get(key) ?? []
    group.push(option)
    groups.set(key, group)
  }

  return groups
}

/** ModelSelector 可选属性 */
interface ModelSelectorProps {
  updateDefaultModel?: boolean
  /** 可选的远程 Core 渠道快照；传入后选择器不读写本机渠道目录。 */
  channelsOverride?: Channel[]
  /** 仅显示此渠道的模型 */
  filterChannelId?: string
  /** 仅显示这些渠道的模型（多渠道过滤） */
  filterChannelIds?: string[]
  /** 外部选中模型（不传则用内部 selectedModelAtom） */
  externalSelectedModel?: { channelId: string; modelId: string } | null
  /** 外部选择回调 */
  onModelSelect?: (option: ModelOption) => void
  /** 触发按钮是否显示「渠道 · 模型」（默认只显示模型名） */
  showChannelInTrigger?: boolean
  /** 紧凑模式：只显示圆形 logo，不显示文字（窄面板用） */
  compact?: boolean
  /**
   * 目标内核对应的协议标识：'openai' 代指 Pi 内核，'anthropic' 代指 Claude 内核。
   * 注意这里「协议」只是内核的标签——严格过滤实际走的是
   * supportsChannelProtocol → isChannelEnabledForRuntime（按用户勾选的内核判定），
   * 不是按渠道的真实请求协议。Pi 对 Anthropic 协议渠道同样合法，勾了 Pi 的
   * Anthropic 渠道在 'openai' 下仍会正确通过（判的是 Pi 勾选，不是协议）。
   */
  preferredProtocol?: 'openai' | 'anthropic'
  /** Agent runtime 按目标内核严格过滤；Chat 等通用选择器默认保留多协议模型。 */
  strictProtocolFilter?: boolean
  /**
   * 会话固定的内核。传入时跨内核渠道仍展示但**不可选**，并标出原因
   * （仍按 `strictProtocolFilter` 的协议偏好排序代表渠道）。
   */
  runtime?: AgentRuntime
  /** Agent 输入区使用统一的 Composer hover/focus/Tooltip 外壳，Chat 默认不变。 */
  composerTool?: boolean
  /** 弹层底部固定区域（如推理强度），不随模型列表滚动。 */
  footer?: React.ReactNode
  /** 触发按钮上模型名右侧的附加内容（如当前推理档位）。compact 下不渲染。 */
  triggerExtra?: React.ReactNode
  /** 选中后保持弹层打开，让用户在同一面板里接着调档位。 */
  keepOpenOnSelect?: boolean
  /** 锁定模型切换（Agent 运行中）：行置灰且点击不生效，footer 仍可交互。 */
  disabled?: boolean
  /** 外部直接受控开关 Dialog。 */
  open?: boolean
  /** 弹层开合通知；宿主据此复位二级视图。 */
  onOpenChange?: (open: boolean) => void
  /** 只渲染 Dialog，不渲染触发按钮（宿主已自带触发器时用）。 */
  hideTrigger?: boolean
}

export function ModelSelector({
  channelsOverride,
  filterChannelId,
  filterChannelIds,
  externalSelectedModel,
  onModelSelect,
  showChannelInTrigger = false,
  compact: compactProp,
  preferredProtocol = 'openai',
  strictProtocolFilter = false,
  composerTool = false,
  updateDefaultModel = true,
  runtime,
  footer,
  triggerExtra,
  keepOpenOnSelect = false,
  disabled = false,
  open: controlledOpen,
  onOpenChange,
  hideTrigger = false,
}: ModelSelectorProps = {}): React.ReactElement {
  const compactCtx = React.useContext(CompactModelSelectorCtx)
  const compact = compactProp ?? compactCtx
  const [conversationModel, setConversationModel] = useConversationModelOptional()
  const conversationId = useConversationIdOptional()
  const agentSessionId = useAgentSessionIdOptional()
  const setConversations = useSetAtom(conversationsAtom)
  const setGlobalModel = useSetAtom(selectedModelAtom)
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false)
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen
  const handleOpenChange = React.useCallback((next: boolean): void => {
    if (controlledOpen === undefined) {
      setUncontrolledOpen(next)
    }
    onOpenChange?.(next)
  }, [controlledOpen, onOpenChange])
  const target = useAtomValue(coreTargetsAtom)
  const catalogStatus = target.targets.find(item => item.id === target.currentId)?.status
  const catalogRevision = useAtomValue(coreCatalogRevisionAtom)
  const coreChannels = useAtomValue(coreChannelsAtom)
  const coreLoaded = useAtomValue(coreChannelsLoadedAtom)
  const setCoreChannels = useSetAtom(coreChannelsAtom)
  const setCoreLoaded = useSetAtom(coreChannelsLoadedAtom)
  const usesCoreCatalog = !channelsOverride && (ownsCoreChat(target) || Boolean(conversationId?.startsWith('core-chat:')))
  const localChannels = useAtomValue(channelsAtom)
  const channels = channelsOverride ?? (usesCoreCatalog ? coreChannels : localChannels)
  const authStatus = useAtomValue(authStatusAtom)
  const localChannelsLoaded = useAtomValue(channelsLoadedAtom)
  const channelsLoaded = usesCoreCatalog ? coreLoaded?.targetId === target.currentId && coreLoaded.generation === target.generation : localChannelsLoaded
  const modelSelectorRequest = useAtomValue(modelSelectorRequestAtom)
  const [search, setSearch] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const selectionInFlightRef = React.useRef(false)
  const store = useStore()
  const requestCatalogRefresh = useSetAtom(channelCatalogRefreshAtom)
  const selectionGenerationRef = React.useRef(0)
  const mountedRef = React.useRef(true)
  React.useEffect(() => {
    mountedRef.current = true
    const unsubscribe = store.sub(authStatusAtom, () => { selectionGenerationRef.current += 1 })
    const unsubscribeCore = store.sub(coreTargetsAtom, () => { selectionGenerationRef.current += 1 })
    return () => { mountedRef.current = false; selectionGenerationRef.current += 1; unsubscribe(); unsubscribeCore() }
  }, [store, conversationId])

  React.useEffect(() => {
    if (!usesCoreCatalog) return
    let active = true
    setCoreChannels([])
    setCoreLoaded(null)
    const isCurrent = (): boolean => {
      const current = store.get(coreTargetsAtom)
      return active && current.currentId === target.currentId && current.generation === target.generation
    }
    void window.electronAPI.listCoreChannels().then(items => {
      if (!isCurrent()) return
      setCoreChannels(items.map(item => ({ ...item, apiKey: '', baseUrl: item.baseUrl ?? '', models: item.models ?? [], enabled: item.enabled !== false, createdAt: 0, updatedAt: 0 } as Channel)))
      setCoreLoaded({ targetId: target.currentId, generation: target.generation })
    }).catch((error: unknown) => { if (isCurrent()) toast.error(error instanceof Error ? error.message : '读取 Core 模型目录失败') })
    return () => { active = false }
  }, [usesCoreCatalog, target.currentId, target.generation, catalogStatus, catalogRevision, store, setCoreChannels, setCoreLoaded])

  // 外部请求打开（ErrorMessage 的 select_model 恢复操作）：seq 变化时打开 Dialog。
  // 组件挂载时先记录当前 seq（不弹窗），后续新请求（seq+1）才会触发。
  // 定向请求（带 agentSessionId）只打开目标会话的选择器，分屏下不会两边同时弹窗。
  const lastConsumedModelSelectorSeqRef = React.useRef(modelSelectorRequest.seq)
  React.useEffect(() => {
    if (modelSelectorRequest.seq <= lastConsumedModelSelectorSeqRef.current) return
    lastConsumedModelSelectorSeqRef.current = modelSelectorRequest.seq
    if (modelSelectorRequest.agentSessionId && modelSelectorRequest.agentSessionId !== agentSessionId) return
    handleOpenChange(true)
  }, [modelSelectorRequest, agentSessionId, handleOpenChange])

  // 外部模型优先 → per-conversation 模型
  const selectedModel = externalSelectedModel !== undefined ? externalSelectedModel : conversationModel

  // 目录由全局 catalog listener 统一水合和刷新，弹窗只读当前快照。
  React.useEffect(() => {
    if (!open) return
    setSearch('')
    if (!channelsOverride && !usesCoreCatalog) requestCatalogRefresh((revision) => revision + 1)
  }, [open, channelsOverride, usesCoreCatalog, requestCatalogRefresh])

  // 未登录时隐藏服务端托管的官方渠道，避免残留缓存渠道展示给未登录用户
  const visibleChannels = React.useMemo(() => {
    if (usesCoreCatalog || channelsOverride || authStatus.isLoggedIn) return channels
    return channels.filter((c) => !isOfficialChannel(c))
  }, [channels, usesCoreCatalog, channelsOverride, authStatus.isLoggedIn])

  const modelOptions = React.useMemo(
    () => buildModelOptions(visibleChannels, filterChannelId, filterChannelIds, preferredProtocol, strictProtocolFilter, runtime),
    [visibleChannels, filterChannelId, filterChannelIds, preferredProtocol, strictProtocolFilter, runtime],
  )
  const grouped = React.useMemo(() => groupByChannel(modelOptions), [modelOptions])

  // 搜索过滤
  const filteredGrouped = React.useMemo(() => {
    if (!search.trim()) return grouped

    const query = search.toLowerCase()
    const filtered = new Map<string, ModelOption[]>()

    for (const [channelId, options] of grouped.entries()) {
      const matchedOptions = options.filter(
        (o) =>
          o.modelName.toLowerCase().includes(query) ||
          o.channelName.toLowerCase().includes(query)
      )
      if (matchedOptions.length > 0) {
        filtered.set(channelId, matchedOptions)
      }
    }

    return filtered
  }, [grouped, search])

  // 扁平化过滤后的模型列表，用于键盘导航（跨内核项不可选，也不进入导航序列）
  const flatOptions = React.useMemo(() => {
    const result: ModelOption[] = []
    for (const options of filteredGrouped.values()) {
      result.push(...options.filter((option) => option.runtimeCompatible !== false))
    }
    return result
  }, [filteredGrouped])

  // 键盘高亮索引
  const [highlightIndex, setHighlightIndex] = React.useState(-1)
  const itemRefs = React.useRef<Map<number, HTMLButtonElement>>(new Map())

  // 搜索变化时重置高亮
  React.useEffect(() => {
    setHighlightIndex(-1)
  }, [search])

  // 高亮项变化时滚动到可见区域
  React.useEffect(() => {
    if (highlightIndex < 0) return
    const el = itemRefs.current.get(highlightIndex)
    el?.scrollIntoView({ block: 'nearest' })
  }, [highlightIndex])

  // 查找当前选中的模型信息
  const currentModelInfo = React.useMemo(() => {
    if (!selectedModel || (filterChannelId && filterChannelId !== selectedModel.channelId)) return null
    // 官方池只合并菜单项；已有有效绑定仍显示自己的渠道，不依赖代表渠道。
    return buildModelOptions(visibleChannels, selectedModel.channelId, filterChannelIds, preferredProtocol, strictProtocolFilter, runtime)
      .find((option) => option.modelId === selectedModel.modelId) ?? null
  }, [selectedModel, visibleChannels, filterChannelId, filterChannelIds, preferredProtocol, strictProtocolFilter, runtime])

  // 账号切换/目录重载期间也不展示上个账号的缓存模型。
  const displayModelInfo = channelsLoaded ? currentModelInfo : null
  const displayChannelName = displayModelInfo
    ? getOfficialChannelDisplayName(channels.find((channel) => channel.id === displayModelInfo.channelId) ?? {
      id: displayModelInfo.channelId,
      name: displayModelInfo.channelName,
      managedType: undefined,
    })
    : null

  /** 选择模型并持久化到当前对话 */
  const handleSelect = (option: ModelOption): void => {
    if (disabled || selectionInFlightRef.current || (!channelsOverride && !channelsLoaded)) return
    const currentChannels = (channelsOverride ?? (usesCoreCatalog ? store.get(coreChannelsAtom) : store.get(channelsAtom))).filter((channel) => usesCoreCatalog || channelsOverride || store.get(authStatusAtom).isLoggedIn || !isOfficialChannel(channel))
    const currentOption = buildModelOptions(currentChannels, option.channelId, filterChannelIds, preferredProtocol, strictProtocolFilter, runtime)
      .find((item) => item.modelId === option.modelId)
    if (!currentOption) {
      toast.error('模型配置已变化，请重新选择')
      return
    }
    // 逐层校验：UI 已置灰跨内核项，这里仍再拒一次（键盘/程序化选择也必须守住）。
    if (currentOption.runtimeCompatible === false) {
      toast.error(currentOption.runtimeUnavailableReason ?? '该模型不能用于当前会话')
      return
    }
    if (onModelSelect) {
      onModelSelect(currentOption)
      if (!keepOpenOnSelect) handleOpenChange(false)
      return
    }

    const commit = (): void => {
      setConversationModel?.({ channelId: option.channelId, modelId: option.modelId })
      if (updateDefaultModel) setGlobalModel({ channelId: option.channelId, modelId: option.modelId })
      if (!keepOpenOnSelect) handleOpenChange(false)
    }
    if (!conversationId) { commit(); return }

    // 保存成功才提交选择；失败保留原绑定，连续点击不能产生乱序 metadata 回执。
    selectionInFlightRef.current = true
    setSaving(true)
    const generation = selectionGenerationRef.current
    updateChatComposerModel(conversationId, option.modelId, option.channelId)
      .then((updated) => {
        if (generation !== selectionGenerationRef.current) return
        setConversations((prev) => prev.map((conversation) => conversation.id === updated.id ? updated : conversation))
        commit()
      })
      .catch((error: unknown) => {
        if (generation !== selectionGenerationRef.current) return
        console.error('[模型选择] 保存会话模型失败:', error)
        toast.error('模型选择保存失败，请重试')
      })
      .finally(() => { selectionInFlightRef.current = false; if (mountedRef.current) setSaving(false) })
  }

  /** 搜索框键盘导航 */
  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (flatOptions.length === 0) return

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlightIndex((prev) => (prev < flatOptions.length - 1 ? prev + 1 : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlightIndex((prev) => (prev > 0 ? prev - 1 : flatOptions.length - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const target = flatOptions[highlightIndex >= 0 ? highlightIndex : 0]
      if (target) handleSelect(target)
    }
  }

  React.useEffect(() => {
    if (!open) return
    return navigationController.register((action) => {
      if (action === 'back') {
        handleOpenChange(false)
        return true
      }
      if (action === 'previous' || action === 'next') {
        if (flatOptions.length === 0) return true
        setHighlightIndex((prev) => {
          if (action === 'next') return prev < flatOptions.length - 1 ? prev + 1 : 0
          return prev > 0 ? prev - 1 : flatOptions.length - 1
        })
        return true
      }
      if (action === 'confirm') {
        const target = flatOptions[highlightIndex >= 0 ? highlightIndex : 0]
        if (target) handleSelect(target)
        return true
      }
      return false
    }, 100)
  }, [open, flatOptions, highlightIndex, handleSelect])

  if (!channelsOverride && channelsLoaded && modelOptions.length === 0) {
    if (hideTrigger) return <></>
    return (
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground px-2 py-1">
        <Cpu className="size-3.5" />
        <span>暂无可用模型</span>
      </div>
    )
  }

  return (
    <>
      {/* 触发按钮 */}
      {!hideTrigger && composerTool && (
        <AgentComposerToolTooltip label={displayModelInfo
          ? `模型 · ${showChannelInTrigger ? `${displayChannelName} · ${displayModelInfo.modelName}` : displayModelInfo.modelName}`
          : '选择模型'}>
          <button
            type="button"
            onClick={() => handleOpenChange(true)}
            aria-label={displayModelInfo
              ? (showChannelInTrigger ? `${displayChannelName} · ${displayModelInfo.modelName}` : displayModelInfo.modelName)
              : '选择模型'}
            className={cn(
              getAgentComposerToolTriggerClass('default', 'model-selector-trigger'),
              compact
                ? 'justify-center'
                : 'flex w-auto items-center gap-1.5 px-2 text-xs',
            )}
          >
            {displayModelInfo ? (
              <img src={getModelLogo(displayModelInfo.modelId, displayModelInfo.provider)} alt={displayModelInfo.modelName} className="size-5 rounded object-cover" />
            ) : <Cpu className="size-5" />}
            {!compact && <><span className="max-w-[200px] truncate">{displayModelInfo ? (showChannelInTrigger ? `${displayChannelName} · ${displayModelInfo.modelName}` : displayModelInfo.modelName) : '选择模型'}</span>{triggerExtra}<ChevronDown className="size-3" /></>}
          </button>
        </AgentComposerToolTooltip>
      )}
      {!hideTrigger && !composerTool && <button
        type="button"
        onClick={() => handleOpenChange(true)}
        className={cn(
          'model-selector-trigger flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors',
          compact && 'justify-center rounded-full size-7 px-0',
        )}
        title={displayModelInfo
          ? (showChannelInTrigger ? `${displayChannelName} · ${displayModelInfo.modelName}` : displayModelInfo.modelName)
          : '选择模型'}
      >
        {displayModelInfo ? (
          <img
            src={getModelLogo(displayModelInfo.modelId, displayModelInfo.provider)}
            alt={displayModelInfo.modelName}
            className="size-4 rounded object-cover"
          />
        ) : (
          <Cpu className={cn('size-3.5', !compact && '')} />
        )}
        {!compact && (
          <>
            <span className="max-w-[200px] truncate">
              {displayModelInfo
                ? (showChannelInTrigger ? `${displayChannelName} · ${displayModelInfo.modelName}` : displayModelInfo.modelName)
                : '选择模型'}
            </span>
            {triggerExtra}
            <ChevronDown className="size-3" />
          </>
        )}
      </button>}

      {/* 模型选择 Dialog */}
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="p-0 gap-0 max-w-lg" aria-describedby={undefined}>
          <DialogHeader className="sr-only">
            <DialogTitle>选择模型</DialogTitle>
          </DialogHeader>

          {/* 搜索栏 */}
          <div className="flex items-center gap-2.5 px-4 py-3 border-b border-border/60">
            <Search className="size-5 text-muted-foreground/60 flex-shrink-0" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              aria-label="搜索模型"
              placeholder="搜索模型..."
              className="flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground/50"
              autoFocus
            />
          </div>

          {/* 模型列表 */}
          <div className="max-h-[420px] overflow-y-auto scrollbar-thin">
            {filteredGrouped.size === 0 ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                未找到模型
              </div>
            ) : (
              (() => {
                let flatIndex = 0
                return Array.from(filteredGrouped.entries()).map(([channelId, options]) => {
                const first = options[0]
                if (!first) return null

                return (
                  <div key={channelId}>
                    {/* 供应商标题行 - 灰色背景 */}
                    <div className="flex items-center gap-2 px-4 py-2 bg-muted/50 border-b border-border/30">
                      <img
                        src={(() => {
                          const ch = channels.find((c) => c.id === channelId)
                          return ch ? getChannelLogo(ch) : DefaultLogo
                        })()}
                        alt={first.channelName}
                        className="size-5 rounded object-cover"
                      />
                      <span className="text-sm font-medium text-muted-foreground">
                        {(() => {
                          const ch = channels.find((c) => c.id === channelId)
                          return ch ? getOfficialChannelDisplayName(ch) : first.channelName
                        })()}
                      </span>
                      {(() => {
                        const ch = channels.find((c) => c.id === channelId)
                        return ch ? <ChannelPlanQuotaBadge channel={ch} /> : null
                      })()}
                    </div>

                    {/* 该渠道下的模型列表 */}
                    {options.map((option) => {
                      const isSelected =
                        selectedModel?.channelId === option.channelId &&
                        selectedModel?.modelId === option.modelId
                      const currentFlatIndex = flatIndex++
                      const isHighlighted = currentFlatIndex === highlightIndex
                      // 跨内核（当前会话引擎用不了）的渠道仍在列表里，但不可选也不可高亮。
                      const incompatible = option.runtimeCompatible === false

                      return (
                        <button
                          key={`${option.channelId}:${option.modelId}`}
                          ref={(el) => {
                            if (el) itemRefs.current.set(currentFlatIndex, el)
                            else itemRefs.current.delete(currentFlatIndex)
                          }}
                          type="button"
                          disabled={saving || disabled || incompatible}
                          title={incompatible ? option.runtimeUnavailableReason : undefined}
                          onClick={() => handleSelect(option)}
                          onMouseEnter={() => { if (!incompatible) setHighlightIndex(currentFlatIndex) }}
                          className={cn(
                            'flex items-center gap-3 w-[calc(100%-1rem)] px-4 py-1.5 mx-2 rounded-lg text-left transition-colors',
                            'hover:bg-accent',
                            isHighlighted && 'bg-accent',
                            incompatible && 'opacity-45 hover:bg-transparent cursor-not-allowed',
                            isSelected && 'bg-foreground/10 border-l-3 border-l-primary'
                          )}
                        >
                          <img
                            src={getModelLogo(option.modelId, option.provider)}
                            alt={option.modelName}
                            className="size-5 rounded object-cover flex-shrink-0"
                          />
                          <span className={cn(
                            'flex-1 text-sm truncate',
                            isSelected ? 'font-medium text-foreground' : 'text-foreground/80'
                          )}>
                              {option.modelName}
                          </span>
                          <span className="shrink-0 text-[10px] text-muted-foreground/70 uppercase">
                            {/* 严格按协议过滤时，标签应反映运行时实际使用的协议：
                                DeepSeek 同时在 OpenAI 与 Anthropic 两侧可用，
                                其 display 值（openai）会在 Claude 模式下误导用户。 */}
                            {incompatible ? '不可选' : (strictProtocolFilter ? preferredProtocol : option.protocol)}
                          </span>
                          {incompatible && (
                            <span className="shrink-0 text-[10px] text-muted-foreground/70">
                              {option.runtimeUnavailableReason}
                            </span>
                          )}
                          {(option.channelCount ?? 0) > 1 && (
                            <span className="shrink-0 inline-flex items-center gap-1 text-[10px] text-muted-foreground" title={`已合并 ${option.channelCount} 个渠道`}>
                              <Layers2 size={12} />{option.channelCount}
                            </span>
                          )}
                          {Number.isFinite(option.multiplier) && (
                            <span className="shrink-0 text-xs tabular-nums text-muted-foreground" title={isModelFamilyChannel(channels.find((c) => c.id === option.channelId) ?? { id: option.channelId, managedType: undefined }) ? 'New API 计费倍率' : '模型倍率'}>
                              {option.multiplier!.toFixed(2)}x
                            </span>
                          )}
                        </button>
                      )
                    })}
                  </div>
                )
              })
              })()
            )}
          </div>
          {footer ? <div className="border-t border-border/60">{footer}</div> : null}
        </DialogContent>
      </Dialog>
    </>
  )
}
