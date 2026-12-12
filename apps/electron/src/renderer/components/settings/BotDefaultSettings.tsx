/**
 * BotDefaultSettings - 机器人用法与默认配置
 *
 * 跨平台共享的默认设置（如默认工作区）和通用机器人命令说明。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { toast } from 'sonner'
import { agentWorkspacesAtom } from '@/atoms/agent-atoms'
import { getVisibleAgentWorkspaces } from '@/lib/product-feature-flags'
import { SettingsSection } from './primitives/SettingsSection'
import { SettingsCard } from './primitives/SettingsCard'
import { SettingsSelect } from './primitives/SettingsSelect'
import { Button } from '@profer/ui/primitives/button'
import { Skeleton, SkeletonGroup } from '@profer/ui'

export function BotDefaultSettings(): React.ReactElement {
  const allWorkspaces = useAtomValue(agentWorkspacesAtom)
  const workspaces = React.useMemo(() => getVisibleAgentWorkspaces(allWorkspaces), [allWorkspaces])

  const [defaultWorkspaceId, setDefaultWorkspaceId] = React.useState('')
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)

  // 加载当前设置
  React.useEffect(() => {
    window.electronAPI.getSettings().then((settings) => {
      const savedWorkspaceId = settings.agentWorkspaceId
      setDefaultWorkspaceId(workspaces.some((workspace) => workspace.id === savedWorkspaceId) ? savedWorkspaceId ?? '' : '')
      setLoading(false)
    }).catch(() => {
      setError('加载默认工作区失败，请重试')
      setLoading(false)
    })
  }, [workspaces])

  const workspaceOptions = React.useMemo(
    () => workspaces.map((w) => ({ value: w.id, label: w.name })),
    [workspaces],
  )

  const handleSave = React.useCallback(async () => {
    setSaving(true)
    setError(null)
    try {
      await window.electronAPI.updateSettings({
        agentWorkspaceId: defaultWorkspaceId || undefined,
      })
      toast.success('默认配置已保存')
    } catch {
      setError('保存失败，请重试')
      toast.error('保存失败')
    } finally {
      setSaving(false)
    }
  }, [defaultWorkspaceId])

  if (loading) return <SkeletonGroup label="正在加载默认配置" className="space-y-3 py-3"><Skeleton className="h-14 w-full rounded-xl" /></SkeletonGroup>

  return (
    <>
      <SettingsSection
        title="默认配置"
        description="所有机器人平台发起新会话时使用的默认设置"
      >
        <div className="mb-3 rounded-lg border border-border/50 bg-muted/30 px-3 py-2 text-xs leading-5 text-muted-foreground">
          工作区按三层决定，优先级从高到低：
          <br />1. 该聊天的绑定（在「远程连接」对应平台的「聊天绑定」里查看或解除）
          <br />2. 该 Bot 的默认工作区（在聊天里用 <code className="font-mono">/ws</code> 切换会写回 Bot 配置）
          <br />3. 这里的全局默认工作区（上面两层都没设置时才生效）
        </div>
        <SettingsCard>
          {workspaceOptions.length > 0 ? (
            <SettingsSelect
              label="默认工作区"
              description="通过机器人发起新会话时自动使用的工作区"
              value={defaultWorkspaceId}
              onValueChange={setDefaultWorkspaceId}
              options={workspaceOptions}
              placeholder="选择工作区"
            />
          ) : (
            <div className="py-3 text-sm text-muted-foreground">
              暂无工作区。请先在「配置」中创建工作区。
            </div>
          )}
        </SettingsCard>
        {error && <p className="mt-3 text-sm text-destructive" role="alert">{error}</p>}

        <div className="mt-3 flex items-center">
          <Button size="sm" onClick={() => void handleSave()} disabled={saving}>
            {saving ? '保存中...' : '保存默认配置'}
          </Button>
        </div>
      </SettingsSection>

      <div className="my-6 border-t border-border/50" />

      <SettingsSection
        title="机器人命令"
        description="在任意机器人平台中发送以下命令（括号内为简写）"
      >
        <SettingsCard divided={false}>
          <div className="px-4 py-3 space-y-2 text-sm text-muted-foreground">
            <div className="grid grid-cols-[minmax(110px,140px)_minmax(0,1fr)] gap-x-4 gap-y-1.5">
              <code className="text-foreground/80 font-mono">/help (/h)</code>
              <span>显示帮助</span>
              <code className="text-foreground/80 font-mono">/new (/n)</code>
              <span>创建新 Agent 会话</span>
              <code className="text-foreground/80 font-mono">/list (/ls)</code>
              <span>列出所有会话</span>
              <code className="text-foreground/80 font-mono">/stop (/s)</code>
              <span>停止当前 Agent</span>
              <code className="text-foreground/80 font-mono">/switch (/sw)</code>
              <span>切换到已有会话（序号）</span>
              <code className="text-foreground/80 font-mono">/workspace (/ws)</code>
              <span>设置默认工作区</span>
              <code className="text-foreground/80 font-mono">/model (/m)</code>
              <span>查看或切换渠道 / 模型</span>
              <code className="text-foreground/80 font-mono">/now</code>
              <span>查看当前状态（工作区、会话、模型、MCP、Skills）</span>
            </div>
            <p className="pt-2 text-xs">
              直接发送文本会自动创建新会话或发送到当前绑定的会话。
            </p>
          </div>
        </SettingsCard>
      </SettingsSection>
    </>
  )
}
