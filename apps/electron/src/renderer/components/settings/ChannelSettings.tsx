/**
 * ChannelSettings - 渠道配置页
 *
 * 管理所有渠道的添加、编辑、删除与启用状态；每个渠道直接展示可用的 Agent Core。
 * Chat 与 Agent 视觉上统一为一个列表，Agent 兼容性通过内联标签展示。
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { Plus, Pencil, Trash2, RefreshCw, ChevronDown } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@profer/ui/primitives/button'
import { Switch } from '@profer/ui/primitives/switch'
import { PROVIDER_LABELS, isChannelEnabledForAnyRuntime, isChannelEnabledForRuntime } from '@profer/shared'
import type { Channel, OfficialChannelHealth, ProviderType } from '@profer/shared'
import { getChannelLogo } from '@/lib/model-logo'
import { resolvePiCoreState } from '@/lib/channel-model-groups'
import { agentChannelIdAtom, agentModelIdAtom, agentChannelIdsAtom, agentRuntimeAtom } from '@/atoms/agent-atoms'
import { channelsAtom, selectedModelAtom } from '@/atoms/chat-atoms'
import { coreTargetsAtom, coreChannelsAtom, usesIndependentLocalCore } from '@/atoms/core-target-atoms'
import { resolveAgentModelSelection } from '@/lib/agent-channel-selection'
import { authStatusAtom } from '@/atoms/identity-atoms'
import { SettingsSection, SettingsCard, SettingsRow } from './primitives'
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
import { ChannelForm } from './ChannelForm'
import { ModelAvailabilityBar } from './ModelAvailabilityBar'
import { getOfficialChannelDisplayName, isOfficialChannel, isModelFamilyChannel } from '@/lib/channel-model-groups'
import { aggregateModelHealth } from '@/lib/channel-health-aggregation'

/** 组件视图模式 */
type ViewMode = 'list' | 'create' | 'edit'

export function ChannelSettings(): React.ReactElement {
  const [localChannels, setChannels] = useAtom(channelsAtom)
  const coreTargets = useAtomValue(coreTargetsAtom)
  const independent = usesIndependentLocalCore(coreTargets)
  const remoteCore = coreTargets.currentId !== 'local' || independent
  const remoteChannels = useAtomValue(coreChannelsAtom)
  const channels = remoteCore ? remoteChannels : localChannels
  const setCoreChannels = useSetAtom(coreChannelsAtom)
  const activeCoreTarget = coreTargets.targets.find(target => target.id === coreTargets.currentId)
  const independentStatus = independent ? activeCoreTarget?.status : undefined
  const [officialHealth, setOfficialHealth] = React.useState<OfficialChannelHealth[]>([])
  const [viewMode, setViewMode] = React.useState<ViewMode>('list')
  const [editingChannel, setEditingChannel] = React.useState<Channel | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState('')
  const [agentChannelId, setAgentChannelId] = useAtom(agentChannelIdAtom)
  const [agentModelId, setAgentModelId] = useAtom(agentModelIdAtom)
  const [agentChannelIds, setAgentChannelIds] = useAtom(agentChannelIdsAtom)
  const authStatus = useAtomValue(authStatusAtom)
  const runtime = useAtomValue(agentRuntimeAtom)
  const [selectedChatModel, setSelectedChatModel] = useAtom(selectedModelAtom)
  const [deleteTarget, setDeleteTarget] = React.useState<Channel | null>(null)
  const [busyIds, setBusyIds] = React.useState<string[]>([])
  const pendingMutations = React.useRef(new Set<string>())
  const requestVersion = React.useRef(0)
  const currentAccount = React.useRef(authStatus)
  currentAccount.current = authStatus
  const currentChannels = React.useRef(channels)
  currentChannels.current = channels
  const mounted = React.useRef(true)
  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      requestVersion.current += 1
    }
  }, [])
  const agentChannelIdsRef = React.useRef(agentChannelIds)
  const agentChannelIdRef = React.useRef(agentChannelId)

  React.useEffect(() => {
    agentChannelIdsRef.current = agentChannelIds
  }, [agentChannelIds])

  React.useEffect(() => {
    agentChannelIdRef.current = agentChannelId
  }, [agentChannelId])

  /** 加载渠道列表（未登录时隐藏服务端托管的官方渠道，避免残留缓存展示给未登录用户） */
  const loadChannels = React.useCallback(async (localOnly = false): Promise<Channel[]> => {
    const version = ++requestVersion.current
    const account = currentAccount.current
    const previousChannels = currentChannels.current
    setLoading(true)
    setLoadError('')
    try {
      const list = remoteCore
        ? await window.electronAPI.listCoreChannels() as Channel[]
        : await window.electronAPI.listChannels({ localOnly })
      if (version !== requestVersion.current || account !== currentAccount.current) return []
      // 读取期间目录事件可能已提交更新快照，不用旧 LIST 结果覆盖它。
      if (previousChannels !== currentChannels.current) return currentChannels.current
      const listed = remoteCore || account.isLoggedIn ? list : list.filter((c) => !isOfficialChannel(c))
      const visible = remoteCore
        ? listed.map(channel => ({ ...channel, apiKey: '', baseUrl: channel.baseUrl ?? '', models: channel.models ?? [], enabled: channel.enabled !== false, createdAt: 0, updatedAt: 0 })) as Channel[]
        : listed
      if (remoteCore) {
        setCoreChannels(visible)
      } else {
        setChannels(visible)
      }
      return visible
    } catch (error) {
      console.error('[渠道设置] 加载渠道列表失败:', error)
      if (version === requestVersion.current && account === currentAccount.current) setLoadError('模型配置加载失败，当前数据未改变，请重试')
      return []
    } finally {
      if (version === requestVersion.current && account === currentAccount.current) setLoading(false)
    }
  }, [authStatus, remoteCore, coreTargets.currentId, coreTargets.generation, setChannels, setCoreChannels])

  React.useEffect(() => {
    let active = true
    loadChannels()
    if (!independent && authStatus.isLoggedIn) {
      window.electronAPI.getOfficialModelHealth().then((health) => { if (active) setOfficialHealth(health) })
        .catch(() => { if (active) setOfficialHealth([]) })
    } else {
      setOfficialHealth([])
    }
    return () => { active = false; requestVersion.current += 1 }
  }, [loadChannels, authStatus.isLoggedIn, independent, independentStatus])

  // 渠道启用/可用内核变化 → 自动同步 Agent 渠道列表。
  // 判据必须覆盖任一内核：主推 Pi 后，只勾选 Pi 的渠道（典型是 xAI）也必须进入列表；
  // 具体内核的过滤交给模型选择器的协议过滤，不在这里用 Claude 白名单一刀切。
  React.useEffect(() => {
    if (loading || loadError || remoteCore) return
    const derivedIds = channels
      .filter((c) => isChannelEnabledForAnyRuntime(c))
      .map((c) => c.id)
    const currentIds = agentChannelIdsRef.current
    const unchanged =
      derivedIds.length === currentIds.length &&
      derivedIds.every((id, index) => id === currentIds[index])
    if (unchanged) return
    agentChannelIdsRef.current = derivedIds
    setAgentChannelIds(derivedIds)
    window.electronAPI.updateSettings({ agentChannelIds: derivedIds }).catch(console.error)
  }, [channels, loading, loadError, remoteCore, setAgentChannelIds])
  React.useEffect(() => {
    if (loading || loadError || remoteCore) return
    const selection = resolveAgentModelSelection(channels, runtime, agentChannelIds,
      agentChannelId && agentModelId ? { channelId: agentChannelId, modelId: agentModelId } : null)
    if (selection?.channelId !== (agentChannelId ?? undefined) || selection?.modelId !== (agentModelId ?? undefined)) {
      setAgentChannelId(selection?.channelId ?? null)
      setAgentModelId(selection?.modelId ?? null)
      void window.electronAPI.updateSettings({ agentChannelId: selection?.channelId, agentModelId: selection?.modelId })
        .catch(() => toast.error('默认模型更新失败，请重新选择'))
    }
    if (selectedChatModel) {
      const selectedChannel = channels.find((channel) => channel.id === selectedChatModel.channelId)
      if (!selectedChannel?.enabled || !selectedChannel.models.some((model) => model.id === selectedChatModel.modelId && model.enabled)) {
        setSelectedChatModel(null)
      }
    }
  }, [channels, loading, loadError, remoteCore, runtime, agentChannelIds, agentChannelId, agentModelId, selectedChatModel, setAgentChannelId, setAgentModelId, setSelectedChatModel])

  const syncAgentChannelEligibility = React.useCallback(async (
    channel: Channel,
    eligible: boolean,
  ): Promise<void> => {
    if (remoteCore) return
    const currentIds = agentChannelIdsRef.current

    if (eligible) {
      if (currentIds.includes(channel.id)) return
      const newIds = [...currentIds, channel.id]
      agentChannelIdsRef.current = newIds
      setAgentChannelIds(newIds)
      if (!remoteCore) await window.electronAPI.updateSettings({ agentChannelIds: newIds }).catch(console.error)
      return
    }

    if (!currentIds.includes(channel.id)) return
    const newIds = currentIds.filter((id) => id !== channel.id)
    agentChannelIdsRef.current = newIds
    setAgentChannelIds(newIds)

    const updates: Parameters<typeof window.electronAPI.updateSettings>[0] = {
      agentChannelIds: newIds,
    }
    if (!remoteCore) await window.electronAPI.updateSettings(updates).catch(console.error)
  }, [setAgentChannelIds, setAgentChannelId, setAgentModelId, remoteCore])

  const deleteRemoteChannel = React.useCallback((id: string) => remoteCore
    ? window.electronAPI.deleteCoreChannel(id)
    : window.electronAPI.deleteChannel(id), [remoteCore])
  const updateRemoteChannel = React.useCallback((id: string, patch: import('@profer/shared').ChannelUpdateInput) => remoteCore
    ? window.electronAPI.updateCoreChannel(id, patch) as Promise<Channel>
    : window.electronAPI.updateChannel(id, patch), [remoteCore])

  /** 删除渠道 */
  const handleDeleteRequest = (channel: Channel): void => {
    setDeleteTarget(channel)
  }

  const handleDeleteConfirm = async (): Promise<void> => {
    if (!deleteTarget) return
    const target = deleteTarget
    if (pendingMutations.current.has(target.id)) return
    pendingMutations.current.add(target.id)
    setBusyIds([...pendingMutations.current])
    const account = currentAccount.current
    try {
      await deleteRemoteChannel(target.id)
      if (!mounted.current || account !== currentAccount.current) return

      if (!remoteCore) {
        const newIds = agentChannelIds.filter((id) => id !== target.id)
        setAgentChannelIds(newIds)
      }

      setDeleteTarget(null)
      if (!remoteCore && agentChannelId === target.id) {
        setAgentChannelId(null)
        setAgentModelId(null)
      }

      if (!remoteCore) await window.electronAPI.updateSettings({
        agentChannelIds: agentChannelIds.filter((id) => id !== target.id),
        ...(agentChannelId === target.id && { agentChannelId: undefined, agentModelId: undefined }),
      }).catch(() => toast.error('渠道已删除，但默认模型设置保存失败'))

      if (!mounted.current || account !== currentAccount.current) return
      await loadChannels(true)
    } catch (error) {
      console.error('[渠道设置] 删除渠道失败:', error)
      toast.error('渠道删除失败，请重试')
    } finally {
      pendingMutations.current.delete(target.id)
      if (mounted.current) setBusyIds([...pendingMutations.current])
    }
  }

  /** 切换渠道启用状态 — 同时自动同步 Agent 兼容性 */
  const handleToggle = async (channel: Channel): Promise<void> => {
    if (pendingMutations.current.has(channel.id)) return
    pendingMutations.current.add(channel.id)
    setBusyIds([...pendingMutations.current])
    const account = currentAccount.current
    try {
      const savedChannel = await updateRemoteChannel(channel.id, { enabled: !channel.enabled })
      if (!mounted.current || account !== currentAccount.current) return
      await syncAgentChannelEligibility(
        savedChannel,
        isChannelEnabledForAnyRuntime(savedChannel),
      )
      if (!mounted.current || account !== currentAccount.current) return
      await loadChannels(true)
    } catch (error) {
      console.error('[渠道设置] 切换渠道状态失败:', error)
      toast.error('渠道状态保存失败，请重试')
    } finally {
      pendingMutations.current.delete(channel.id)
      if (mounted.current) setBusyIds([...pendingMutations.current])
    }
  }

  /** 表单保存回调 */
  const handleToggleModel = async (channel: Channel, modelId: string): Promise<void> => {
    if (pendingMutations.current.has(channel.id)) return
    pendingMutations.current.add(channel.id)
    setBusyIds([...pendingMutations.current])
    const account = currentAccount.current
    try {
      await updateRemoteChannel(channel.id, {
        models: channel.models.map((model) => model.id === modelId ? { ...model, enabled: !model.enabled } : model),
      })
      if (!mounted.current || account !== currentAccount.current) return
      await loadChannels(true)
    } catch (error) {
      console.error('[渠道设置] 切换模型状态失败:', error)
      toast.error('模型状态保存失败，请重试')
    } finally {
      pendingMutations.current.delete(channel.id)
      if (mounted.current) setBusyIds([...pendingMutations.current])
    }
  }

  const handleFormSaved = async (): Promise<void> => {
    setViewMode('list')
    setEditingChannel(null)
    await loadChannels()
  }

  /** 取消表单 */
  const handleFormCancel = (): void => {
    setViewMode('list')
    setEditingChannel(null)
  }

  React.useEffect(() => {
    setViewMode('list')
    setEditingChannel(null)
  }, [coreTargets.currentId, coreTargets.generation])

  if (independent && !activeCoreTarget?.capabilities?.includes('channels.oauth')) {
    return (
      <SettingsSection title="模型配置" description="模型和 Key 由本机 Core 保存。配置完成后，点「刷新目录」即可在 Agent 中选用。"
        action={<Button size="sm" variant="outline" disabled={loading} onClick={() => { void loadChannels() }}>刷新目录</Button>}>
        <SettingsCard divided={false} className="space-y-2 p-4 text-sm">
          <p>在终端用新版 Profer CLI 添加模型，按提示输入 Key：</p>
          <code className="block break-words select-text">profer channel add --name NAME --provider PROVIDER --model MODEL_ID</code>
          <p className="text-muted-foreground">如果找不到 <code>channel</code> 命令，请用当前应用安装包内的 <code>bin/profer</code>：macOS 在应用的 <code>Contents/Resources</code> 下，Linux 在安装目录的 <code>resources</code> 下。</p>
          <p className="text-muted-foreground">开发版加 <code>--dev</code>；如果桌面使用自定义数据目录，CLI 加 <code>--config-dir 目录</code> 指向同一个目录。更换 Key 用 <code>profer channel rotate-key</code>。</p>
        </SettingsCard>
        {loading ? <p role="status">正在读取模型目录…</p> : loadError ? <p role="alert" className="text-destructive">{loadError}</p> : channels.length === 0 ? (
          <p className="text-sm text-muted-foreground">尚未配置模型渠道。</p>
        ) : (
          <SettingsCard>
            <ul className="divide-y divide-border">
              {channels.map(channel => <li key={channel.id} className="px-4 py-3">
                <div className="text-sm font-medium">{channel.name}{!channel.enabled && '（已停用）'}</div>
                <div className="text-sm text-muted-foreground">{channel.models.filter(model => model.enabled).map(model => model.name).join('、') || '无启用模型'}</div>
              </li>)}
            </ul>
          </SettingsCard>
        )}
      </SettingsSection>
    )
  }

  // 表单视图
  if (viewMode === 'create' || viewMode === 'edit') {
    return (
      <ChannelForm
        key={`${coreTargets.currentId}:${coreTargets.generation}:${editingChannel?.id ?? 'new'}`}
        channel={editingChannel}
        remoteCore={remoteCore}
        onSaved={handleFormSaved}
        onAgentEligibilityChange={syncAgentChannelEligibility}
        onCancel={handleFormCancel}
      />
    )
  }

  // 列表视图
  return (
    <div className="space-y-8">
      {/* 模型配置（Chat 与 Agent 统一） */}
      <SettingsSection
        title="模型配置"
        description={remoteCore
          ? `配置保存在所属内核：${activeCoreTarget?.name ?? 'Core'}。凭据由该内核持有。`
          : '管理 AI 供应商连接，配置 API Key 和可用模型。支持 Agent 的渠道会显示对应标签'}
        action={
          <Button size="sm" disabled={loading || Boolean(loadError)} onClick={() => setViewMode('create')}>
            <Plus size={16} />
            <span>添加配置</span>
          </Button>
        }
      >
        {loading ? (
          <div className="text-sm text-muted-foreground py-8 text-center">加载中...</div>
        ) : loadError ? (
          <SettingsCard divided={false}>
            <div className="flex flex-col items-center gap-3 py-10 text-center">
              <p role="alert" className="text-sm text-destructive">{loadError}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => { void loadChannels() }}>
                <RefreshCw size={14} />
                <span>重试</span>
              </Button>
            </div>
          </SettingsCard>
        ) : channels.length === 0 ? (
          <SettingsCard divided={false}>
            <div className="text-sm text-muted-foreground py-12 text-center">
              还没有配置任何模型，点击上方"添加配置"开始
            </div>
          </SettingsCard>
        ) : (
          <>
            <SettingsCard>
              {(() => {
                const officialChannels = channels.filter(isOfficialChannel)
                const selfConfiguredChannels = channels.filter((channel) => !isOfficialChannel(channel))
                return <>
                  {groupOfficialChannels(officialChannels).map((group) => <OfficialChannelGroupRow key={`${group.name}:${group.provider}:${group.channels[0]?.familyId ?? ''}`} channels={group.channels} health={officialHealth} isModelFamily={group.isModelFamily} onToggleChannel={handleToggle} onToggleModel={handleToggleModel} />)}
                  {selfConfiguredChannels.map((channel) => (
                    <ChannelRow
                      key={channel.id}
                      channel={channel}
                      busy={busyIds.includes(channel.id)}
                      onEdit={() => { setEditingChannel(channel); setViewMode('edit') }}
                      onDelete={() => handleDeleteRequest(channel)}
                      onToggle={() => handleToggle(channel)}
                      health={officialHealth.find((item) => item.channelId === channel.id)}
                    />
                  ))}
                </>
              })()}
            </SettingsCard>
          </>
        )}
      </SettingsSection>

      {/* 删除确认弹窗 */}
      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open && !pendingMutations.current.has(deleteTarget?.id ?? '')) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确定删除渠道？</AlertDialogTitle>
            <AlertDialogDescription>
              确定删除渠道「{deleteTarget?.name}」？此操作不可恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={Boolean(deleteTarget && busyIds.includes(deleteTarget.id))} onClick={() => setDeleteTarget(null)}>取消</AlertDialogCancel>
            <AlertDialogAction disabled={Boolean(deleteTarget && busyIds.includes(deleteTarget.id))} onClick={(event) => { event.preventDefault(); void handleDeleteConfirm() }}>确认删除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

interface OfficialChannelGroup { name: string; provider: ProviderType; channels: Channel[]; isModelFamily: boolean }

function groupOfficialChannels(channels: Channel[]): OfficialChannelGroup[] {
  const groups = new Map<string, OfficialChannelGroup>()
  for (const channel of channels) {
    const name = channel.name.trim()
    const modelFamily = isModelFamilyChannel(channel)
    const key = modelFamily ? `family:${channel.familyId ?? channel.id}` : `${channel.provider}:${name}`
    const existing = groups.get(key)
    if (existing) existing.channels.push(channel)
    else groups.set(key, { name, provider: channel.provider, channels: [channel], isModelFamily: modelFamily })
  }
  return [...groups.values()]
}

function OfficialChannelGroupRow({ channels, health, isModelFamily, onToggleChannel, onToggleModel }: {
  channels: Channel[]
  health: OfficialChannelHealth[]
  isModelFamily: boolean
  onToggleChannel: (channel: Channel) => Promise<void>
  onToggleModel: (channel: Channel, modelId: string) => Promise<void>
}): React.ReactElement {
  const [expanded, setExpanded] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const runUpdate = async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try { await action() } finally { setBusy(false) }
  }
  const representative = channels[0]!
  const enabledModels = new Map<string, string>()
  for (const channel of channels) for (const model of channel.models) if (model.enabled) enabledModels.set(model.id, model.name)
  const modelsById = new Map<string, OfficialChannelHealth['models']>()
  for (const channel of channels) {
    const channelHealth = health.find((item) => item.channelId === channel.id)
    for (const model of channelHealth?.models ?? []) {
      const current = modelsById.get(model.modelId) ?? []
      current.push(model)
      modelsById.set(model.modelId, current)
    }
  }
  const groupedHealth = new Map([...modelsById].map(([modelId, models]) => [modelId, aggregateModelHealth(models)]))
  const supportsClaude = channels.some((channel) => isChannelEnabledForRuntime(channel, 'claude'))
  const multiple = channels.length > 1
  // 模型族是服务端合成的虚拟渠道，"渠道级开关"与模型级开关语义重叠、层级平级，
  // 会让用户分不清。这里把模型族的渠道开关提到折叠头部行（整族启停），
  // 展开区只保留模型级开关；非模型族（含自配渠道）保持原有两层结构。
  const familyChannel = isModelFamily ? channels[0] : null
  return (
    <div className="group border-b border-border/50 last:border-b-0">
      <div className="flex w-full items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/30">
        <button type="button" onClick={() => setExpanded((value) => !value)} className="flex min-w-0 flex-1 items-center gap-3 text-left" aria-expanded={expanded}>
          <img src={getChannelLogo(representative)} alt="" className="h-8 w-8 shrink-0 rounded" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{isModelFamily ? getOfficialChannelDisplayName(representative) : `${representative.name} · 官方`}{multiple ? ` · ${channels.length} 个渠道` : ''}</span>
            <span className="block truncate text-xs text-muted-foreground">{isModelFamily ? `${PROVIDER_LABELS[representative.provider]} 协议 · 当前账号 ${enabledModels.size} 个模型可用` : `${PROVIDER_LABELS[representative.provider]} · ${enabledModels.size} 个模型已启用`}</span>
          </span>
          <span className="flex items-center gap-1 shrink-0">
            {supportsClaude && <span className="inline-flex px-1.5 py-0.5 rounded text-[10px] bg-blue-500/10 text-blue-600">Claude</span>}
            {channels.some((channel) => isChannelEnabledForRuntime(channel, 'pi')) && <span className="inline-flex px-1.5 py-0.5 rounded text-[10px] bg-success/10 text-success">Pi</span>}
            <ChevronDown size={16} className={`ml-1 transition-transform ${expanded ? 'rotate-180' : ''}`} />
          </span>
        </button>
        {familyChannel && (
          <Switch
            disabled={busy}
            checked={familyChannel.enabled}
            onCheckedChange={() => { void runUpdate(() => onToggleChannel(familyChannel)) }}
            aria-label={`启用 ${getOfficialChannelDisplayName(representative)} 模型池`}
          />
        )}
      </div>
      {expanded && <div className="border-t border-border/50 bg-muted/20 px-5 py-3 pl-[68px] space-y-2">
        {isModelFamily ? <p className="text-xs text-muted-foreground">这是服务端汇流的模型池；普通/VIP 路由、上游主备与故障重试由后台自动处理。</p> : multiple ? <p className="text-xs text-muted-foreground">已合并 {channels.length} 个同名官方渠道；上游主备与重试由 New API 自动处理。</p> : null}
        {channels.map((channel) => (
          <div key={channel.id} className="space-y-3 py-2">
            {!isModelFamily && (
              <div className="flex items-center justify-between gap-3 text-sm">
                <span className="min-w-0 break-words font-medium">{channel.name}</span>
                <Switch disabled={busy} checked={channel.enabled} onCheckedChange={() => { void runUpdate(() => onToggleChannel(channel)) }} aria-label={`启用 ${channel.name} 渠道`} />
              </div>
            )}
            {channel.models.length === 0 && <p className="text-xs text-muted-foreground">当前渠道暂无模型</p>}
            {channel.models.map((model) => {
              const summary = groupedHealth.get(model.id)
              return <div key={model.id} className="space-y-1">
                <div className="flex items-center gap-3 text-xs">
                  <span className="min-w-0 flex-1 break-words text-foreground">{model.name}</span>
                  <Switch disabled={busy} checked={model.enabled} onCheckedChange={() => { void runUpdate(() => onToggleModel(channel, model.id)) }} aria-label={`启用 ${channel.name} 的 ${model.name}`} />
                </div>
                {summary && <ModelAvailabilityBar model={summary.model} samples={summary.slots} compact />}
              </div>
            })}
          </div>
        ))}
      </div>}
    </div>
  )
}

// ===== 渠道行子组件 =====

interface ChannelRowProps {
  channel: Channel
  onEdit: () => void
  onDelete: () => void
  onToggle: () => void
  health?: OfficialChannelHealth
  busy?: boolean
}

function ChannelRow({ channel, onEdit, onDelete, onToggle, busy, health }: ChannelRowProps): React.ReactElement {
  const isOfficial = isOfficialChannel(channel)
  const [expanded, setExpanded] = React.useState(false)
  const enabledCount = channel.models.filter((m) => m.enabled).length
  const canExpand = isOfficial && !!health?.models.length
  const toggleExpanded = () => {
    if (canExpand) setExpanded((value) => !value)
  }
  const description = [
    PROVIDER_LABELS[channel.provider],
    enabledCount > 0 ? `${enabledCount} 个模型已启用` : undefined,
  ]
    .filter(Boolean)
    .join(' · ')

  const controls = (
    <div className="flex items-center gap-2.5" onClick={(event) => event.stopPropagation()}>
      {/* Agent Core 兼容性标签 */}
      <AgentCoreChips channel={channel} />

      {/* 操作按钮 */}
        {!isOfficial && (
          <>
            <button
              onClick={onEdit}
              disabled={busy}
              className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors opacity-0 group-hover:opacity-100"
              title="编辑"
            >
              <Pencil size={14} />
            </button>
            <button
              onClick={onDelete}
              disabled={busy}
              className="p-1.5 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors opacity-0 group-hover:opacity-100"
              title="删除"
            >
              <Trash2 size={14} />
            </button>
          </>
        )}

        {/* 启用/关闭开关 */}
      <Switch
        disabled={busy}
        aria-label={`启用 ${channel.name} 渠道`}
        checked={channel.enabled}
        onCheckedChange={onToggle}
      />
      {canExpand && (
        <button
          type="button"
          onClick={toggleExpanded}
          className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          aria-label={expanded ? `收起 ${channel.name} 模型可用性` : `展开 ${channel.name} 模型可用性`}
          aria-expanded={expanded}
        >
          <ChevronDown size={16} className={`transition-transform ${expanded ? 'rotate-180' : ''}`} />
        </button>
      )}
    </div>
  )

  if (!canExpand) {
    return (
      <SettingsRow
        label={channel.name + (isOfficial ? ' · 官方' : '')}
        icon={<img src={getChannelLogo(channel)} alt="" className="w-8 h-8 rounded" />}
        description={description}
        className="group"
      >
        {controls}
      </SettingsRow>
    )
  }

  return (
    <div className="group border-b border-border/50 last:border-b-0">
      <button
        type="button"
        onClick={toggleExpanded}
        className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/30"
        aria-expanded={expanded}
      >
        <img src={getChannelLogo(channel)} alt="" className="h-8 w-8 shrink-0 rounded" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{channel.name} · 官方</span>
          <span className="block truncate text-xs text-muted-foreground">{description}</span>
        </span>
        {controls}
      </button>
      {expanded && health && (
        <div className="border-t border-border/50 bg-muted/20 px-5 py-2 pl-[68px]">
          {health.models.map((model) => <ModelAvailabilityBar key={model.modelId} model={model} />)}
        </div>
      )}
    </div>
  )
}

// ===== Agent Core 兼容性标签 =====

function AgentCoreChips({ channel }: { channel: Pick<Channel, 'provider' | 'enabled' | 'agentExperimentalEnabled' | 'agentRuntimes'> }): React.ReactElement {
  const supportsClaude = isChannelEnabledForRuntime(channel, 'claude')
  const piCoreState = resolvePiCoreState(channel)
  const isExperimentalXai = piCoreState !== 'active'

  return (
    <span className="flex items-center gap-1 shrink-0">
      {supportsClaude && (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20">
          Claude
        </span>
      )}
      {isChannelEnabledForRuntime(channel, 'pi') && <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium ${isExperimentalXai ? 'bg-warning/10 text-warning border border-warning/20' : 'bg-success/10 text-success border border-success/20'}`}>
        {isExperimentalXai ? (piCoreState === 'experimental-active' ? 'Pi 实验' : 'Pi 实验未启用') : 'Pi'}
      </span>}
    </span>
  )
}
